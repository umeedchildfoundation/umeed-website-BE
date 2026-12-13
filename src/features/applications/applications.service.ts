import prismaInstance from '../../db/index.js';
const prisma = prismaInstance!;
import { VolunteerStatus } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { AppsScriptEmailService } from '../notifications/appsScriptEmail.service.js';

export class ApplicationConflictError extends Error {
  statusCode = 409;

  constructor(message: string) {
    super(message);
    this.name = 'ApplicationConflictError';
  }
}

function normalizePhone(phone?: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  return digits;
}

type ContactStatusRecord = {
  id: string;
  status: VolunteerStatus;
  phone: string | null;
};

const EXISTING_RECORD_ERROR =
  'An application or volunteer record with these details already exists.';

function mergeContactMatches(
  byEmail: ContactStatusRecord[],
  withPhone: ContactStatusRecord[],
  normalizedPhone: string | null,
): ContactStatusRecord[] {
  const matched = new Map<string, ContactStatusRecord>();
  for (const record of byEmail) {
    matched.set(record.id, record);
  }
  if (normalizedPhone) {
    for (const record of withPhone) {
      if (normalizePhone(record.phone) === normalizedPhone) {
        matched.set(record.id, record);
      }
    }
  }
  return Array.from(matched.values());
}

function formatListField(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.filter(Boolean).join(', ') || null;
    }
  } catch {
    // Plain string value; return as-is
  }
  return value;
}

export class ApplicationsService {
  static async getAllApplications(status?: string) {
    const where: any = {};
    if (status) {
      where.status = status;
    }

    return await prisma.volunteer_applications.findMany({
      where,
      orderBy: { created_at: 'desc' },
    });
  }

  static async getApplicationByEmail(email: string) {
    const trimmed = email?.trim();
    if (!trimmed) return null;
    return await prisma.volunteer_applications.findFirst({
      where: { email: { equals: trimmed, mode: 'insensitive' } },
      orderBy: { created_at: 'desc' },
    });
  }

  static async getApplicationById(id: string) {
    return await prisma.volunteer_applications.findUnique({
      where: { id },
    });
  }

  static async submitApplication(dataParams: any) {
    const {
      full_name,
      email,
      phone,
      age,
      gender,
      address,
      occupation,
      availability,
      motivation,
      skills_subjects,
      preferred_languages,
      status = 'pending',
    } = dataParams;

    if (!full_name?.trim() || !email?.trim()) throw new Error('Name and email are required');

    const normalizedEmail = String(email).trim().toLowerCase();
    const trimmedPhone = typeof phone === 'string' ? phone.trim() : '';
    const normalizedPhone = normalizePhone(trimmedPhone);

    const [volunteersByEmail, volunteersWithPhone, applicationsByEmail, applicationsWithPhone] =
      await Promise.all([
        prisma.volunteers.findMany({
          where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
          select: { id: true, status: true, phone: true },
        }),
        normalizedPhone
          ? prisma.volunteers.findMany({
              where: { phone: { not: null } },
              select: { id: true, status: true, phone: true },
            })
          : Promise.resolve([]),
        prisma.volunteer_applications.findMany({
          where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
          select: { id: true, status: true, phone: true },
        }),
        normalizedPhone
          ? prisma.volunteer_applications.findMany({
              where: { phone: { not: null } },
              select: { id: true, status: true, phone: true },
            })
          : Promise.resolve([]),
      ]);

    const matchingVolunteers = mergeContactMatches(
      volunteersByEmail,
      volunteersWithPhone,
      normalizedPhone,
    );
    const hasActiveOrPendingVolunteer = matchingVolunteers.some(
      (v) => v.status === 'approved' || v.status === 'pending',
    );
    if (hasActiveOrPendingVolunteer) {
      throw new ApplicationConflictError(EXISTING_RECORD_ERROR);
    }

    const matchingApps = mergeContactMatches(
      applicationsByEmail,
      applicationsWithPhone,
      normalizedPhone,
    );
    const hasPendingApp = matchingApps.some((a) => a.status === 'pending');
    if (hasPendingApp) {
      throw new ApplicationConflictError(EXISTING_RECORD_ERROR);
    }

    // Only block on an approved application if there is no matching rejected/inactive volunteer record
    const hasApprovedApp = matchingApps.some((a) => a.status === 'approved');
    if (hasApprovedApp && matchingVolunteers.length === 0) {
      throw new ApplicationConflictError(EXISTING_RECORD_ERROR);
    }

    const skills = Array.isArray(skills_subjects)
      ? JSON.stringify(skills_subjects)
      : skills_subjects;
    const languages = Array.isArray(preferred_languages)
      ? JSON.stringify(preferred_languages)
      : preferred_languages;

    const createdApplication = await prisma.volunteer_applications.create({
      data: {
        id: uuidv4(),
        full_name: String(full_name).trim(),
        email: normalizedEmail,
        phone: trimmedPhone || null,
        age: age || null,
        gender: gender || null,
        address: address || null,
        occupation: occupation || null,
        availability: availability || null,
        motivation: motivation || null,
        skills_subjects: skills || null,
        preferred_languages: languages || null,
        status: status as VolunteerStatus,
      },
    });

    await this.notifyAdminsOfNewApplication(createdApplication);

    return createdApplication;
  }

  private static getAdminNotificationRecipients(): string[] {
    const configuredEmails = (process.env.ADMIN_NOTIFICATION_EMAIL || '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);

    return Array.from(new Set(configuredEmails));
  }

  private static async notifyAdminsOfNewApplication(application: {
    id: string;
    full_name: string;
    email: string;
    phone: string | null;
    occupation: string | null;
    availability: string | null;
    skills_subjects: string | null;
    preferred_languages: string | null;
    motivation: string | null;
  }): Promise<void> {
    if (!AppsScriptEmailService.isConfigured()) {
      console.warn(
        '[Applications] Skipping admin notification email: APPS_SCRIPT_URL or APPS_SCRIPT_SECRET is not configured',
      );
      return;
    }

    const recipients = this.getAdminNotificationRecipients();
    if (!recipients.length) {
      console.warn(
        '[Applications] Skipping admin notification email: ADMIN_NOTIFICATION_EMAIL is not configured',
      );
      return;
    }

    try {
      const frontendBaseUrl = (
        process.env.FRONTEND_URL || 'https://www.umeedchildfoundation.in'
      ).replace(/\/$/, '');
      const applicationsUrl = `${frontendBaseUrl}/dashboard/applications`;

      const skills = formatListField(application.skills_subjects);
      const languages = formatListField(application.preferred_languages);

      const results = await Promise.allSettled(
        recipients.map((toEmail) =>
          AppsScriptEmailService.sendApplicationNotificationEmail({
            toEmail,
            applicantName: application.full_name,
            applicantEmail: application.email,
            phone: application.phone,
            occupation: application.occupation,
            availability: application.availability,
            skills,
            languages,
            motivation: application.motivation,
            applicationId: application.id,
            applicationsUrl,
          }),
        ),
      );

      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          console.error(
            `[Applications] Failed to send admin notification email to ${recipients[index]}:`,
            result.reason,
          );
        }
      });
    } catch (error) {
      console.error('[Applications] Failed to dispatch admin notification email:', error);
    }
  }

  static async updateApplicationStatus(id: string, status: string, reviewedBy?: string) {
    const existing = await prisma.volunteer_applications.findUnique({
      where: { id },
    });

    if (!existing) throw new Error('Application not found');

    if (!status) return existing;

    return await prisma.volunteer_applications.update({
      where: { id },
      data: {
        status: status as VolunteerStatus,
        reviewed_by: reviewedBy ?? existing.reviewed_by,
        reviewed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
  }

  static async deleteApplication(id: string) {
    const existing = await prisma.volunteer_applications.findUnique({
      where: { id },
    });

    if (!existing) throw new Error('Application not found');

    await prisma.volunteer_applications.delete({
      where: { id },
    });

    return true;
  }
}
