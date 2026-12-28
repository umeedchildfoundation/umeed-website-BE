import prismaInstance from '../../db/index.js';
const prisma = prismaInstance!;
import { v4 as uuidv4 } from 'uuid';
import { AttendanceStatus } from '@prisma/client';

type AttendanceRow = { status: string; remark: string | null };

export type AssignmentActor = {
  id: string;
  email: string;
  role: string;
};

export class AssignmentForbiddenError extends Error {
  statusCode = 403;

  constructor(message: string) {
    super(message);
    this.name = 'AssignmentForbiddenError';
  }
}

async function resolveActingVolunteer(
  actor?: AssignmentActor,
): Promise<{ id: string; status: string; ownedIds: Set<string> } | null> {
  if (!actor) return null;
  const role = actor.role?.toLowerCase();
  if (role === 'admin' || role === 'super_admin') {
    return null;
  }

  const matches = await prisma.volunteers.findMany({
    where: {
      OR: [{ user_id: actor.id }, { email: { equals: actor.email, mode: 'insensitive' } }],
    },
    select: { id: true, status: true, user_id: true },
    orderBy: { created_at: 'desc' },
  });

  if (matches.length === 0) {
    throw new AssignmentForbiddenError('Volunteer profile not found for your account');
  }

  const activeMatches = matches.filter((v) => v.status !== 'rejected' && v.status !== 'inactive');

  if (activeMatches.length === 0) {
    throw new AssignmentForbiddenError('Your volunteer account is not active');
  }

  const primary = activeMatches.find((v) => v.user_id === actor.id) ?? activeMatches[0];

  return {
    id: primary.id,
    status: primary.status,
    ownedIds: new Set(activeMatches.map((v) => v.id)),
  };
}

function normalizeRemark(remark: string | null | undefined): string | null {
  if (remark === undefined || remark === null) return null;
  const trimmed = String(remark).trim();
  return trimmed === '' ? null : trimmed;
}

/** Skip DB write when status/remark match what is already stored. */
function attendanceRowChanged(
  existing: AttendanceRow,
  next: { status: string; remark?: string | null },
): boolean {
  if (existing.status !== next.status) return true;
  return normalizeRemark(existing.remark) !== normalizeRemark(next.remark);
}

/** Create or upgrade an attendance row to `present` without overwriting an existing `present` row. */
async function ensurePresentAttendance(
  findExisting: () => Promise<{ id: string; status: AttendanceStatus } | null>,
  createRow: () => Promise<unknown>,
  updateRow: (id: string) => Promise<unknown>,
): Promise<void> {
  const existing = await findExisting();
  if (!existing) {
    await createRow();
    return;
  }
  if (existing.status !== AttendanceStatus.present) {
    await updateRow(existing.id);
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatStudentAssignment<
  T extends {
    volunteers?: { name: string | null } | null;
    students?: { full_name: string | null } | null;
  },
>(row: T) {
  return {
    ...row,
    volunteer: row.volunteers ?? null,
    student: row.students ?? null,
  };
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

type ProgressTrend = 'improving' | 'declining' | 'stable' | 'insufficient_data';

function computeRatingTrend(ratings: number[]): { trend: ProgressTrend; delta: number | null } {
  const count = ratings.length;
  if (count < 2) {
    return { trend: 'insufficient_data', delta: null };
  }

  if (count < 4) {
    const earlier = ratings.slice(0, -1);
    const earlierAvg = earlier.reduce((sum, r) => sum + r, 0) / earlier.length;
    const latest = ratings[count - 1];
    const delta = roundOneDecimal(latest - earlierAvg);
    if (delta >= 0.5) return { trend: 'improving', delta };
    if (delta <= -0.5) return { trend: 'declining', delta };
    return { trend: 'stable', delta };
  }

  const recent = ratings.slice(-3);
  const earlier = ratings.slice(0, -3);
  const recentAvg = recent.reduce((sum, r) => sum + r, 0) / recent.length;
  const earlierAvg = earlier.reduce((sum, r) => sum + r, 0) / earlier.length;
  const delta = roundOneDecimal(recentAvg - earlierAvg);

  if (delta >= 0.4) return { trend: 'improving', delta };
  if (delta <= -0.4) return { trend: 'declining', delta };
  return { trend: 'stable', delta };
}

export interface StudentProgressFilters {
  search?: string;
  classGrade?: string;
  locationCode?: string;
  subject?: string;
  trend?: string;
  ratingBand?: string;
  dateFrom?: string;
  dateTo?: string;
}

async function resolveAssignmentSessionDate(
  sessionId: string,
  sessionDate?: string | Date | null,
): Promise<Date> {
  const session = await prisma.sessions.findUnique({
    where: { id: sessionId },
    select: { id: true, date: true, session_date: true },
  });

  if (!session) {
    throw new Error('Session not found');
  }

  return sessionDate ? new Date(sessionDate) : (session.session_date ?? session.date);
}

async function markVolunteerPresentTx(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  sessionId: string,
  volunteerId: string,
  markedBy: string | null,
): Promise<void> {
  await ensurePresentAttendance(
    () =>
      tx.volunteer_attendance.findFirst({
        where: { session_id: sessionId, volunteer_id: volunteerId },
        select: { id: true, status: true },
      }),
    () =>
      tx.volunteer_attendance.create({
        data: {
          id: uuidv4(),
          session_id: sessionId,
          volunteer_id: volunteerId,
          status: AttendanceStatus.present,
          marked_by: markedBy,
        },
      }),
    (id) =>
      tx.volunteer_attendance.update({
        where: { id },
        data: {
          status: AttendanceStatus.present,
          marked_at: new Date(),
          marked_by: markedBy,
        },
      }),
  );
}

export class AttendanceService {
  // ================= ALIAS HANDLERS =================
  static async getStudentAttendanceAlias(filters: { sessionId?: string; studentId?: string } = {}) {
    const where: any = {};
    if (filters.sessionId) where.session_id = String(filters.sessionId);
    if (filters.studentId) where.student_id = String(filters.studentId);

    const hasFilter = Object.keys(where).length > 0;

    return await prisma.student_attendance.findMany({
      where,
      include: { student: { select: { full_name: true, class_grade: true } } },
      orderBy: hasFilter ? { student: { full_name: 'asc' } } : { marked_at: 'desc' },
      ...(hasFilter ? {} : { take: 100 }),
    });
  }

  static async getVolunteerAttendanceAlias(
    filters: { sessionId?: string; volunteerId?: string } = {},
  ) {
    const where: any = {};
    if (filters.sessionId) where.session_id = String(filters.sessionId);
    if (filters.volunteerId) where.volunteer_id = String(filters.volunteerId);

    const hasFilter = Object.keys(where).length > 0;

    return await prisma.volunteer_attendance.findMany({
      where,
      include: { volunteer: { select: { name: true } } },
      orderBy: hasFilter ? { volunteer: { name: 'asc' } } : { marked_at: 'desc' },
      ...(hasFilter ? {} : { take: 100 }),
    });
  }

  // ================= STUDENT ATTENDANCE =================
  static async getStudentAttendance(sessionId: string) {
    return await prisma.student_attendance.findMany({
      where: { session_id: sessionId },
      include: { student: { select: { full_name: true, class_grade: true } } },
      orderBy: { student: { full_name: 'asc' } },
    });
  }

  static async markStudentAttendance(
    data: {
      sessionId: string;
      studentId: string;
      status: string;
      remark?: string;
    },
    userId: string,
  ) {
    if (!data.sessionId || !data.studentId || !data.status) {
      throw new Error('Session ID, student ID, and status are required');
    }

    const existing = await prisma.student_attendance.findFirst({
      where: { session_id: data.sessionId, student_id: data.studentId },
    });

    const remark = normalizeRemark(data.remark);

    if (existing) {
      if (!attendanceRowChanged(existing, { status: data.status, remark })) {
        return true;
      }
      await prisma.student_attendance.update({
        where: { id: existing.id },
        data: {
          status: data.status as AttendanceStatus,
          remark,
          marked_at: new Date().toISOString(),
          marked_by: userId,
        },
      });
    } else {
      await prisma.student_attendance.create({
        data: {
          id: uuidv4(),
          session_id: data.sessionId,
          student_id: data.studentId,
          status: data.status as AttendanceStatus,
          remark,
          marked_by: userId,
        },
      });
    }
    return true;
  }

  static async markBulkStudentAttendance(
    sessionId: string,
    attendanceRecords: any[],
    userId: string,
  ) {
    if (!sessionId || !Array.isArray(attendanceRecords)) {
      throw new Error('Session ID and attendance records are required');
    }

    if (attendanceRecords.length === 0) {
      return true;
    }

    await prisma.$transaction(
      async (tx) => {
        const existingRows = await tx.student_attendance.findMany({
          where: { session_id: sessionId },
          select: {
            id: true,
            student_id: true,
            status: true,
            remark: true,
          },
        });

        const byStudentId = new Map(existingRows.map((row) => [row.student_id, row]));

        const recordsToCreate: any[] = [];
        const recordsToUpdate: any[] = [];

        for (const record of attendanceRecords) {
          const { studentId, status, remark: rawRemark } = record;

          const remark = normalizeRemark(rawRemark);
          const existing = byStudentId.get(studentId);

          if (!existing) {
            recordsToCreate.push({
              id: uuidv4(),
              session_id: sessionId,
              student_id: studentId,
              status: status as AttendanceStatus,
              remark,
              marked_by: userId,
            });

            continue;
          }

          if (!attendanceRowChanged(existing, { status, remark })) {
            continue;
          }

          recordsToUpdate.push({
            id: existing.id,
            status: status as AttendanceStatus,
            remark,
          });
        }

        // Bulk insert
        if (recordsToCreate.length > 0) {
          await tx.student_attendance.createMany({
            data: recordsToCreate,
          });
        }

        // Bulk update using individual updates
        if (recordsToUpdate.length > 0) {
          await Promise.all(
            recordsToUpdate.map((record) =>
              tx.student_attendance.update({
                where: { id: record.id },
                data: {
                  status: record.status,
                  remark: record.remark,
                  marked_at: new Date(),
                  marked_by: userId,
                },
              }),
            ),
          );
        }
      },
      {
        maxWait: 5000,
        timeout: 15000,
      },
    );

    return true;
  }

  // static async markBulkStudentAttendance(sessionId: string, attendanceRecords: any[], userId: string) {
  //     if (!sessionId || !Array.isArray(attendanceRecords)) {
  //         throw new Error('Session ID and attendance records are required');
  //     }

  //     await prisma.$transaction(async (tx) => {
  //         const existingRows = await tx.student_attendance.findMany({
  //             where: { session_id: sessionId },
  //             select: { id: true, student_id: true, status: true, remark: true },
  //         });
  //         const byStudentId = new Map(existingRows.map((row) => [row.student_id, row]));

  //         for (const record of attendanceRecords) {
  //             const { studentId, status, remark: rawRemark } = record;
  //             const remark = normalizeRemark(rawRemark);
  //             const existing = byStudentId.get(studentId);

  //             if (existing) {
  //                 if (!attendanceRowChanged(existing, { status, remark })) {
  //                     continue;
  //                 }
  //                 await tx.student_attendance.update({
  //                     where: { id: existing.id },
  //                     data: {
  //                         status: status as AttendanceStatus,
  //                         remark,
  //                         marked_at: new Date().toISOString(),
  //                         marked_by: userId,
  //                     },
  //                 });
  //                 byStudentId.set(studentId, {
  //                     ...existing,
  //                     status: status as AttendanceStatus,
  //                     remark,
  //                 });
  //             } else {
  //                 const created = await tx.student_attendance.create({
  //                     data: {
  //                         id: uuidv4(),
  //                         session_id: sessionId,
  //                         student_id: studentId,
  //                         status: status as AttendanceStatus,
  //                         remark,
  //                         marked_by: userId,
  //                     },
  //                     select: { id: true, student_id: true, status: true, remark: true },
  //                 });
  //                 byStudentId.set(studentId, created);
  //             }
  //         }
  //     });

  //     return true;
  // }

  // static async markBulkVolunteerAttendance(
  //   sessionId: string,
  //   attendanceRecords: {
  //     volunteerId: string;
  //     status: string;
  //     remark?: string | null;
  //   }[],
  //   userId: string,
  // ) {
  //   if (!sessionId || !Array.isArray(attendanceRecords)) {
  //     throw new Error("Session ID and attendance records are required");
  //   }

  //   await prisma.$transaction(async (tx) => {
  //     const existingRows = await tx.volunteer_attendance.findMany({
  //       where: { session_id: sessionId },
  //       select: { id: true, volunteer_id: true, status: true, remark: true },
  //     });
  //     const byVolunteerId = new Map(
  //       existingRows.map((row) => [row.volunteer_id, row]),
  //     );

  //     for (const record of attendanceRecords) {
  //       const { volunteerId, status, remark: rawRemark } = record;
  //       const remark = normalizeRemark(rawRemark);
  //       const existing = byVolunteerId.get(volunteerId);

  //       if (existing) {
  //         if (!attendanceRowChanged(existing, { status, remark })) {
  //           continue;
  //         }
  //         await tx.volunteer_attendance.update({
  //           where: { id: existing.id },
  //           data: {
  //             status: status as AttendanceStatus,
  //             remark,
  //             marked_at: new Date().toISOString(),
  //             marked_by: userId,
  //           },
  //         });
  //         byVolunteerId.set(volunteerId, {
  //           ...existing,
  //           status: status as AttendanceStatus,
  //           remark,
  //         });
  //       } else {
  //         const created = await tx.volunteer_attendance.create({
  //           data: {
  //             id: uuidv4(),
  //             session_id: sessionId,
  //             volunteer_id: volunteerId,
  //             status: status as AttendanceStatus,
  //             remark,
  //             marked_by: userId,
  //           },
  //           select: {
  //             id: true,
  //             volunteer_id: true,
  //             status: true,
  //             remark: true,
  //           },
  //         });
  //         byVolunteerId.set(volunteerId, created);
  //       }
  //     }
  //   });

  //   return true;
  // }

  static async markBulkVolunteerAttendance(
    sessionId: string,
    attendanceRecords: {
      volunteerId: string;
      status: string;
      remark?: string | null;
    }[],
    userId: string,
  ) {
    if (!sessionId || !Array.isArray(attendanceRecords)) {
      throw new Error('Session ID and attendance records are required');
    }

    if (attendanceRecords.length === 0) {
      return true;
    }

    await prisma.$transaction(
      async (tx) => {
        const existingRows = await tx.volunteer_attendance.findMany({
          where: { session_id: sessionId },
          select: {
            id: true,
            volunteer_id: true,
            status: true,
            remark: true,
          },
        });

        const byVolunteerId = new Map(existingRows.map((row) => [row.volunteer_id, row]));

        const recordsToCreate: {
          id: string;
          session_id: string;
          volunteer_id: string;
          status: AttendanceStatus;
          remark: string | null;
          marked_by: string;
        }[] = [];

        const recordsToUpdate: {
          id: string;
          status: AttendanceStatus;
          remark: string | null;
        }[] = [];

        for (const record of attendanceRecords) {
          const { volunteerId, status, remark: rawRemark } = record;

          const remark = normalizeRemark(rawRemark);
          const existing = byVolunteerId.get(volunteerId);

          if (!existing) {
            recordsToCreate.push({
              id: uuidv4(),
              session_id: sessionId,
              volunteer_id: volunteerId,
              status: status as AttendanceStatus,
              remark,
              marked_by: userId,
            });

            continue;
          }

          if (!attendanceRowChanged(existing, { status, remark })) {
            continue;
          }

          recordsToUpdate.push({
            id: existing.id,
            status: status as AttendanceStatus,
            remark,
          });
        }

        // Bulk insert new attendance records
        if (recordsToCreate.length > 0) {
          await tx.volunteer_attendance.createMany({
            data: recordsToCreate,
          });
        }

        // Update changed attendance records
        if (recordsToUpdate.length > 0) {
          const markedAt = new Date();

          await Promise.all(
            recordsToUpdate.map((record) =>
              tx.volunteer_attendance.update({
                where: { id: record.id },
                data: {
                  status: record.status,
                  remark: record.remark,
                  marked_at: markedAt,
                  marked_by: userId,
                },
              }),
            ),
          );
        }
      },
      {
        maxWait: 5000,
        timeout: 15000,
      },
    );

    return true;
  }

  // ================= VOLUNTEER ATTENDANCE =================
  static async getVolunteerAttendance(sessionId: string) {
    return await prisma.volunteer_attendance.findMany({
      where: { session_id: sessionId },
      include: { volunteer: { select: { name: true } } },
      orderBy: { volunteer: { name: 'asc' } },
    });
  }

  static async markVolunteerAttendance(
    data: {
      sessionId: string;
      volunteerId: string;
      status: string;
      remark?: string;
    },
    userId: string,
  ) {
    if (!data.sessionId || !data.volunteerId || !data.status) {
      throw new Error('Session ID, volunteer ID, and status are required');
    }

    const existing = await prisma.volunteer_attendance.findFirst({
      where: { session_id: data.sessionId, volunteer_id: data.volunteerId },
    });

    const remark = normalizeRemark(data.remark);

    if (existing) {
      if (!attendanceRowChanged(existing, { status: data.status, remark })) {
        return true;
      }
      await prisma.volunteer_attendance.update({
        where: { id: existing.id },
        data: {
          status: data.status as AttendanceStatus,
          remark,
          marked_at: new Date().toISOString(),
          marked_by: userId,
        },
      });
    } else {
      await prisma.volunteer_attendance.create({
        data: {
          id: uuidv4(),
          session_id: data.sessionId,
          volunteer_id: data.volunteerId,
          status: data.status as AttendanceStatus,
          remark,
          marked_by: userId,
        },
      });
    }
    return true;
  }

  // ================= SESSION ASSIGNMENTS =================
  static async getStudentAssignmentProgress(filters: StudentProgressFilters = {}) {
    const assignmentWhere: any = {};

    if (filters.dateFrom || filters.dateTo) {
      assignmentWhere.session_date = {};
      if (filters.dateFrom) {
        const from = new Date(filters.dateFrom);
        if (!Number.isNaN(from.getTime())) assignmentWhere.session_date.gte = from;
      }
      if (filters.dateTo) {
        const to = new Date(filters.dateTo);
        if (!Number.isNaN(to.getTime())) assignmentWhere.session_date.lte = to;
      }
    }

    if (filters.subject && filters.subject !== 'all') {
      assignmentWhere.subject = { equals: filters.subject.trim(), mode: 'insensitive' };
    }

    const [students, assignments] = await Promise.all([
      prisma.students.findMany({
        where: { status: 'active' },
        select: {
          id: true,
          full_name: true,
          roll_number: true,
          class_grade: true,
          location_code: true,
          image_url: true,
          status: true,
        },
        orderBy: { full_name: 'asc' },
      }),
      prisma.student_assignments.findMany({
        where: assignmentWhere,
        include: {
          volunteers: { select: { id: true, name: true } },
          sessions: { select: { id: true, title: true, session_date: true, location: true } },
        },
        orderBy: [{ session_date: 'asc' }, { created_at: 'asc' }],
      }),
    ]);

    const assignmentsByStudent = new Map<string, typeof assignments>();
    const subjectSet = new Set<string>();

    for (const item of assignments) {
      const subjectLabel = normalizeRemark(item.subject);
      if (subjectLabel) subjectSet.add(subjectLabel);

      const list = assignmentsByStudent.get(item.student_id) ?? [];
      list.push(item);
      assignmentsByStudent.set(item.student_id, list);
    }

    const classSet = new Set<string>();
    const locationSet = new Set<string>();

    const allProgress = students.map((student) => {
      if (student.class_grade) classSet.add(student.class_grade);
      if (student.location_code) locationSet.add(student.location_code);

      const studentAssignments = assignmentsByStudent.get(student.id) ?? [];
      const rated = studentAssignments.filter(
        (a): a is typeof a & { rating: number } =>
          typeof a.rating === 'number' && a.rating >= 1 && a.rating <= 5,
      );

      const ratings = rated.map((a) => a.rating);
      const ratedCount = ratings.length;
      const averageRating =
        ratedCount > 0
          ? roundOneDecimal(ratings.reduce((sum, val) => sum + val, 0) / ratedCount)
          : null;
      const latestRating = ratedCount > 0 ? ratings[ratedCount - 1] : null;
      const previousRating = ratedCount > 1 ? ratings[ratedCount - 2] : null;
      const { trend, delta } = computeRatingTrend(ratings);

      const needsAttention =
        ratedCount > 0 &&
        (trend === 'declining' ||
          (averageRating !== null && averageRating <= 2.5) ||
          (latestRating !== null && latestRating <= 2));

      const subjectBuckets = new Map<string, number[]>();
      for (const item of rated) {
        const key = normalizeRemark(item.subject) ?? 'General';
        const bucket = subjectBuckets.get(key) ?? [];
        bucket.push(item.rating);
        subjectBuckets.set(key, bucket);
      }

      const subjectBreakdown = Array.from(subjectBuckets.entries())
        .map(([subject, scores]) => ({
          subject,
          averageRating: roundOneDecimal(scores.reduce((s, r) => s + r, 0) / scores.length),
          latestRating: scores[scores.length - 1],
          count: scores.length,
        }))
        .sort((a, b) => a.averageRating - b.averageRating);

      const history = studentAssignments.map((a) => ({
        id: a.id,
        sessionId: a.session_id,
        sessionTitle: a.sessions?.title ?? null,
        sessionDate: a.session_date.toISOString().slice(0, 10),
        location: a.sessions?.location ?? null,
        volunteerId: a.volunteer_id,
        volunteerName: a.volunteers?.name ?? 'Unknown Volunteer',
        subject: a.subject ?? null,
        topic: a.topic ?? null,
        notes: a.notes ?? null,
        status: a.status ?? 'assigned',
        rating: a.rating ?? null,
      }));

      return {
        studentId: student.id,
        fullName: student.full_name,
        rollNumber: student.roll_number,
        classGrade: student.class_grade,
        locationCode: student.location_code,
        imageUrl: student.image_url,
        totalAssignments: studentAssignments.length,
        ratedCount,
        averageRating,
        latestRating,
        previousRating,
        delta,
        trend,
        needsAttention,
        weakestSubject: subjectBreakdown[0] ?? null,
        strongestSubject:
          subjectBreakdown.length > 0 ? subjectBreakdown[subjectBreakdown.length - 1] : null,
        subjectBreakdown,
        history,
      };
    });

    const filtered = allProgress.filter((item) => {
      if (filters.search) {
        const q = filters.search.trim().toLowerCase();
        const matchesName = item.fullName.toLowerCase().includes(q);
        const matchesRoll = (item.rollNumber ?? '').toLowerCase().includes(q);
        if (!matchesName && !matchesRoll) return false;
      }

      if (filters.classGrade && filters.classGrade !== 'all') {
        if ((item.classGrade ?? '') !== filters.classGrade) return false;
      }

      if (filters.locationCode && filters.locationCode !== 'all') {
        if ((item.locationCode ?? '') !== filters.locationCode) return false;
      }

      if (filters.subject && filters.subject !== 'all' && item.totalAssignments === 0) {
        return false;
      }

      if (filters.trend && filters.trend !== 'all') {
        if (filters.trend === 'needs_attention') {
          if (!item.needsAttention) return false;
        } else if (item.trend !== filters.trend) {
          return false;
        }
      }

      if (filters.ratingBand && filters.ratingBand !== 'all') {
        if (filters.ratingBand === 'unrated') {
          if (item.ratedCount > 0) return false;
        } else if (item.averageRating === null) {
          return false;
        } else if (filters.ratingBand === 'high' && item.averageRating < 4) {
          return false;
        } else if (
          filters.ratingBand === 'medium' &&
          (item.averageRating < 3 || item.averageRating >= 4)
        ) {
          return false;
        } else if (filters.ratingBand === 'low' && item.averageRating >= 3) {
          return false;
        }
      }

      return true;
    });

    const ratedStudents = allProgress.filter((s) => s.averageRating !== null);
    const overallAverageRating =
      ratedStudents.length > 0
        ? roundOneDecimal(
            ratedStudents.reduce((sum, s) => sum + (s.averageRating ?? 0), 0) /
              ratedStudents.length,
          )
        : null;

    return {
      summary: {
        totalStudents: allProgress.length,
        ratedStudentsCount: ratedStudents.length,
        overallAverageRating,
        improvingCount: allProgress.filter((s) => s.trend === 'improving').length,
        decliningCount: allProgress.filter((s) => s.trend === 'declining').length,
        needsAttentionCount: allProgress.filter((s) => s.needsAttention).length,
        totalRatedSessions: allProgress.reduce((sum, s) => sum + s.ratedCount, 0),
      },
      filterOptions: {
        subjects: Array.from(subjectSet).sort((a, b) => a.localeCompare(b)),
        classes: Array.from(classSet).sort((a, b) => a.localeCompare(b)),
        locations: Array.from(locationSet).sort((a, b) => a.localeCompare(b)),
      },
      students: filtered,
    };
  }

  static async getSessionAssignments(sessionId: string, actor?: AssignmentActor) {
    const actingVolunteer = await resolveActingVolunteer(actor);
    const rows = await prisma.student_assignments.findMany({
      where: {
        session_id: sessionId,
        ...(actingVolunteer ? { volunteer_id: { in: Array.from(actingVolunteer.ownedIds) } } : {}),
      },
      include: {
        volunteers: { select: { name: true } },
        students: { select: { full_name: true } },
      },
      orderBy: { created_at: 'desc' },
    });
    return rows.map(formatStudentAssignment);
  }

  static async getStudentAssigment(studentId: string, actor?: AssignmentActor) {
    const actingVolunteer = await resolveActingVolunteer(actor);
    const rows = await prisma.student_assignments.findMany({
      where: {
        student_id: studentId,
        ...(actingVolunteer ? { volunteer_id: { in: Array.from(actingVolunteer.ownedIds) } } : {}),
      },
      include: {
        volunteers: { select: { name: true } },
        students: { select: { full_name: true } },
        sessions: {
          select: {
            id: true,
            title: true,
            date: true,
            session_date: true,
            location: true,
          },
        },
      },
      orderBy: { session_date: 'desc' },
    });
    return rows.map(formatStudentAssignment);
  }

  static async createSessionAssignment(
    data: {
      sessionId: string;
      volunteerId: string;
      studentId: string;
      sessionDate?: string | Date | null;
      subject?: string | null;
      topic?: string | null;
      notes?: string | null;
      status?: string | null;
      rating?: number | null;
    },
    actor?: AssignmentActor,
  ) {
    if (!data.sessionId || !data.volunteerId || !data.studentId) {
      throw new Error('Session ID, volunteer ID, and student ID are required');
    }

    const actingVolunteer = await resolveActingVolunteer(actor);
    if (actingVolunteer && !actingVolunteer.ownedIds.has(data.volunteerId)) {
      throw new AssignmentForbiddenError('Volunteers can only assign students to themselves');
    }

    const markedBy = actor?.id ?? null;
    const resolvedSessionDate = await resolveAssignmentSessionDate(
      data.sessionId,
      data.sessionDate,
    );

    return await prisma.$transaction(
      async (tx) => {
        // Serialize concurrent requests per (session, volunteer) and (session, student)
        // in deterministic vol -> stu order to prevent duplicate attendance rows.
        // Use $executeRaw so Postgres `void` return from pg_advisory_xact_lock is not deserialized.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vol:${data.sessionId}:${data.volunteerId}`})), pg_advisory_xact_lock(hashtext(${`stu:${data.sessionId}:${data.studentId}`}))`;

        const existing = await tx.student_assignments.findFirst({
          where: {
            OR: [
              {
                session_id: data.sessionId,
                volunteer_id: data.volunteerId,
                student_id: data.studentId,
              },
              {
                student_id: data.studentId,
                session_date: resolvedSessionDate,
              },
            ],
          },
          select: { session_id: true, volunteer_id: true },
        });

        if (existing) {
          if (
            existing.session_id === data.sessionId &&
            existing.volunteer_id === data.volunteerId
          ) {
            throw new Error('Assignment already exists');
          }
          throw new Error('Student is already assigned to a volunteer on this session date');
        }

        const assignment = await tx.student_assignments.create({
          data: {
            id: uuidv4(),
            session_id: data.sessionId,
            volunteer_id: data.volunteerId,
            student_id: data.studentId,
            session_date: resolvedSessionDate,
            subject: normalizeRemark(data.subject),
            topic: normalizeRemark(data.topic),
            notes: normalizeRemark(data.notes),
            status: normalizeRemark(data.status) ?? 'assigned',
            rating: data.rating ?? null,
          },
          include: {
            volunteers: { select: { name: true } },
            students: { select: { full_name: true } },
          },
        });

        await markVolunteerPresentTx(tx, data.sessionId, data.volunteerId, markedBy);

        await ensurePresentAttendance(
          () =>
            tx.student_attendance.findFirst({
              where: {
                session_id: data.sessionId,
                student_id: data.studentId,
              },
              select: { id: true, status: true },
            }),
          () =>
            tx.student_attendance.create({
              data: {
                id: uuidv4(),
                session_id: data.sessionId,
                student_id: data.studentId,
                status: AttendanceStatus.present,
                marked_by: markedBy,
              },
            }),
          (id) =>
            tx.student_attendance.update({
              where: { id },
              data: {
                status: AttendanceStatus.present,
                marked_at: new Date(),
                marked_by: markedBy,
              },
            }),
        );

        return formatStudentAssignment(assignment);
      },
      {
        maxWait: 10000,
        timeout: 20000,
      },
    );
  }

  static async createBulkSessionAssignments(
    data: {
      sessionId: string;
      volunteerId: string;
      studentIds: string[];
      sessionDate?: string | Date | null;
      subject?: string | null;
      topic?: string | null;
      notes?: string | null;
      status?: string | null;
      rating?: number | null;
    },
    actor?: AssignmentActor,
  ) {
    if (!data.sessionId || !data.volunteerId || !data.studentIds?.length) {
      throw new Error('Session ID, volunteer ID, and student IDs are required');
    }

    const actingVolunteer = await resolveActingVolunteer(actor);
    if (actingVolunteer && !actingVolunteer.ownedIds.has(data.volunteerId)) {
      throw new AssignmentForbiddenError('Volunteers can only assign students to themselves');
    }

    const markedBy = actor?.id ?? null;
    const uniqueStudentIds = Array.from(new Set(data.studentIds));
    const resolvedSessionDate = await resolveAssignmentSessionDate(
      data.sessionId,
      data.sessionDate,
    );

    const subject = normalizeRemark(data.subject);
    const topic = normalizeRemark(data.topic);
    const notes = normalizeRemark(data.notes);
    const status = normalizeRemark(data.status) ?? 'assigned';
    const rating = data.rating ?? null;

    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vol:${data.sessionId}:${data.volunteerId}`}))`;

        const existingAssignments = await tx.student_assignments.findMany({
          where: {
            student_id: { in: uniqueStudentIds },
            OR: [
              { session_date: resolvedSessionDate },
              {
                session_id: data.sessionId,
                volunteer_id: data.volunteerId,
              },
            ],
          },
          select: { student_id: true },
        });

        const alreadyAssignedIds = new Set(existingAssignments.map((row) => row.student_id));
        const toAssignIds = uniqueStudentIds.filter((id) => !alreadyAssignedIds.has(id));
        const skipped = uniqueStudentIds.length - toAssignIds.length;

        if (toAssignIds.length === 0) {
          return { created: 0, skipped, failed: 0 };
        }

        await tx.student_assignments.createMany({
          data: toAssignIds.map((studentId) => ({
            id: uuidv4(),
            session_id: data.sessionId,
            volunteer_id: data.volunteerId,
            student_id: studentId,
            session_date: resolvedSessionDate,
            subject,
            topic,
            notes,
            status,
            rating,
          })),
        });

        await markVolunteerPresentTx(tx, data.sessionId, data.volunteerId, markedBy);

        const existingStudentAttendance = await tx.student_attendance.findMany({
          where: {
            session_id: data.sessionId,
            student_id: { in: toAssignIds },
          },
          select: { id: true, student_id: true, status: true },
        });

        const existingAttendanceByStudent = new Map(
          existingStudentAttendance.map((row) => [row.student_id, row]),
        );

        const studentsToCreate = toAssignIds.filter(
          (studentId) => !existingAttendanceByStudent.has(studentId),
        );
        const attendanceIdsToUpdate = existingStudentAttendance
          .filter((row) => row.status !== AttendanceStatus.present)
          .map((row) => row.id);

        if (studentsToCreate.length > 0) {
          await tx.student_attendance.createMany({
            data: studentsToCreate.map((studentId) => ({
              id: uuidv4(),
              session_id: data.sessionId,
              student_id: studentId,
              status: AttendanceStatus.present,
              marked_by: markedBy,
            })),
          });
        }

        if (attendanceIdsToUpdate.length > 0) {
          await tx.student_attendance.updateMany({
            where: { id: { in: attendanceIdsToUpdate } },
            data: {
              status: AttendanceStatus.present,
              marked_at: new Date(),
              marked_by: markedBy,
            },
          });
        }

        return { created: toAssignIds.length, skipped, failed: 0 };
      },
      {
        maxWait: 10000,
        timeout: 20000,
      },
    );
  }

  static async updateSessionAssignment(
    id: string,
    data: {
      volunteerId?: string;
      subject?: string | null;
      topic?: string | null;
      notes?: string | null;
      status?: string | null;
      rating?: number | null;
    },
    actor?: AssignmentActor,
  ) {
    if (!UUID_REGEX.test(id)) {
      throw new Error('Assignment not found');
    }

    const existing = await prisma.student_assignments.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new Error('Assignment not found');
    }

    const actingVolunteer = await resolveActingVolunteer(actor);
    if (actingVolunteer) {
      if (!actingVolunteer.ownedIds.has(existing.volunteer_id)) {
        throw new AssignmentForbiddenError('You can only modify your own assignments');
      }
      if (data.volunteerId && !actingVolunteer.ownedIds.has(data.volunteerId)) {
        throw new AssignmentForbiddenError('Volunteers can only assign students to themselves');
      }
    }

    const updated = await prisma.student_assignments.update({
      where: { id },
      data: {
        ...(data.volunteerId ? { volunteer_id: data.volunteerId } : {}),
        ...(data.subject !== undefined ? { subject: normalizeRemark(data.subject) } : {}),
        ...(data.topic !== undefined ? { topic: normalizeRemark(data.topic) } : {}),
        ...(data.notes !== undefined ? { notes: normalizeRemark(data.notes) } : {}),
        ...(data.status !== undefined
          ? { status: normalizeRemark(data.status) ?? 'assigned' }
          : {}),
        ...(data.rating !== undefined ? { rating: data.rating } : {}),
      },
      include: {
        volunteers: { select: { name: true } },
        students: { select: { full_name: true } },
      },
    });

    return formatStudentAssignment(updated);
  }

  static async deleteSessionAssignment(id: string, actor?: AssignmentActor) {
    if (!UUID_REGEX.test(id)) {
      throw new Error('Assignment not found');
    }

    const existing = await prisma.student_assignments.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new Error('Assignment not found');
    }

    const actingVolunteer = await resolveActingVolunteer(actor);
    if (actingVolunteer && !actingVolunteer.ownedIds.has(existing.volunteer_id)) {
      throw new AssignmentForbiddenError('You can only remove your own assignments');
    }

    await prisma.student_assignments.delete({ where: { id } });
    return true;
  }
}
