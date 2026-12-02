import prismaInstance from "../../db/index.js";
const prisma = prismaInstance!;
import { v4 as uuidv4 } from "uuid";
import { AttendanceStatus } from "@prisma/client";

type AttendanceRow = { status: string; remark: string | null };

function normalizeRemark(remark: string | null | undefined): string | null {
  if (remark === undefined || remark === null) return null;
  const trimmed = String(remark).trim();
  return trimmed === "" ? null : trimmed;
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

export class AttendanceService {
  // ================= ALIAS HANDLERS =================
  static async getStudentAttendanceAlias(
    filters: { sessionId?: string; studentId?: string } = {},
  ) {
    const where: any = {};
    if (filters.sessionId) where.session_id = String(filters.sessionId);
    if (filters.studentId) where.student_id = String(filters.studentId);

    const hasFilter = Object.keys(where).length > 0;

    return await prisma.student_attendance.findMany({
      where,
      include: { student: { select: { full_name: true, class_grade: true } } },
      orderBy: hasFilter
        ? { student: { full_name: "asc" } }
        : { marked_at: "desc" },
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
      orderBy: hasFilter
        ? { volunteer: { name: "asc" } }
        : { marked_at: "desc" },
      ...(hasFilter ? {} : { take: 100 }),
    });
  }

  // ================= STUDENT ATTENDANCE =================
  static async getStudentAttendance(sessionId: string) {
    return await prisma.student_attendance.findMany({
      where: { session_id: sessionId },
      include: { student: { select: { full_name: true, class_grade: true } } },
      orderBy: { student: { full_name: "asc" } },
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
      throw new Error("Session ID, student ID, and status are required");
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
      throw new Error("Session ID and attendance records are required");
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

        const byStudentId = new Map(
          existingRows.map((row) => [row.student_id, row]),
        );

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
      throw new Error("Session ID and attendance records are required");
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

        const byVolunteerId = new Map(
          existingRows.map((row) => [row.volunteer_id, row]),
        );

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
      orderBy: { volunteer: { name: "asc" } },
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
      throw new Error("Session ID, volunteer ID, and status are required");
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
  static async getSessionAssignments(sessionId: string) {
    return await prisma.session_assignments.findMany({
      where: { session_id: sessionId },
      include: {
        volunteer: { select: { name: true } },
        student: { select: { full_name: true } },
      },
    });
  }

  static async getStudentAssigment(studentId: string) {
    return await prisma.session_assignments.findMany({
      where: {
        student_id: studentId,
      },
      include: {
        volunteer: { select: { name: true } },
        student: { select: { full_name: true } },
      },
    });
  }

  static async createSessionAssignment(
    data: {
      sessionId: string;
      volunteerId: string;
      studentId: string;
    },
    userId?: string,
  ) {
    if (!data.sessionId || !data.volunteerId || !data.studentId) {
      throw new Error("Session ID, volunteer ID, and student ID are required");
    }

    const markedBy = userId ?? null;

    return await prisma.$transaction(async (tx) => {
      // Serialize concurrent requests per (session, volunteer) and (session, student)
      // in deterministic vol -> stu order to avoid duplicate attendance inserts.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`vol:${data.sessionId}:${data.volunteerId}`}))`;
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stu:${data.sessionId}:${data.studentId}`}))`;

      const existing = await tx.session_assignments.findFirst({
        where: {
          session_id: data.sessionId,
          volunteer_id: data.volunteerId,
          student_id: data.studentId,
        },
      });

      if (existing) {
        throw new Error("Assignment already exists");
      }

      const assignment = await tx.session_assignments.create({
        data: {
          id: uuidv4(),
          session_id: data.sessionId,
          volunteer_id: data.volunteerId,
          student_id: data.studentId,
        },
      });

      await ensurePresentAttendance(
        () =>
          tx.volunteer_attendance.findFirst({
            where: {
              session_id: data.sessionId,
              volunteer_id: data.volunteerId,
            },
            select: { id: true, status: true },
          }),
        () =>
          tx.volunteer_attendance.create({
            data: {
              id: uuidv4(),
              session_id: data.sessionId,
              volunteer_id: data.volunteerId,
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

      return assignment;
    });
  }

  static async deleteSessionAssignment(id: string) {
    const existing = await prisma.session_assignments.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new Error("Assignment not found");
    }

    await prisma.session_assignments.delete({ where: { id } });
    return true;
  }
}
