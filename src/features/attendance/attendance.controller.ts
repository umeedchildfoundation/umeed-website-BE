import chalk from 'chalk';
import { Request, Response } from 'express';
import { AssignmentForbiddenError, AttendanceService } from './attendance.service.js';
import { attendanceValidators } from '../../validators/attendance.validator.js';

function prismaErrorMessage(error: unknown): string | null {
  const code = (error as { code?: string })?.code;
  if (code === 'P2003') return 'Invalid session or student/volunteer reference';
  if (code === 'P2025') return 'Record not found';
  return null;
}

export class AttendanceController {
  // ================= ALIAS HANDLERS =================
  static async getAlias(req: Request, res: Response) {
    try {
      if (req.baseUrl.endsWith('student_attendance')) {
        const attendance = await AttendanceService.getStudentAttendanceAlias({
          sessionId: req.query.session_id as string,
          studentId: req.query.student_id as string,
        });
        res.json(attendance);
      } else if (req.baseUrl.endsWith('volunteer_attendance')) {
        const attendance = await AttendanceService.getVolunteerAttendanceAlias({
          sessionId: req.query.session_id as string,
          volunteerId: req.query.volunteer_id as string,
        });
        res.json(attendance);
      } else {
        res.status(404).json({ error: 'Not found' });
      }
    } catch (error) {
      console.error(chalk.red('[Attendance] Get alias error:'), error);
      res.status(500).json({ error: 'Failed to fetch attendance' });
    }
  }

  static async postAlias(req: Request, res: Response) {
    try {
      if (req.baseUrl.endsWith('student_attendance')) {
        const { error, value } = attendanceValidators.markStudent.validate(req.body, {
          abortEarly: false,
          stripUnknown: true,
        });
        if (error) {
          return res.status(400).json({ error: error.details.map((d) => d.message).join(', ') });
        }
        await AttendanceService.markStudentAttendance(value, req.user!.id);
        res.json({ message: 'Attendance marked successfully' });
      } else if (req.baseUrl.endsWith('volunteer_attendance')) {
        const { error, value } = attendanceValidators.markVolunteer.validate(req.body, {
          abortEarly: false,
          stripUnknown: true,
        });
        if (error) {
          return res.status(400).json({ error: error.details.map((d) => d.message).join(', ') });
        }
        await AttendanceService.markVolunteerAttendance(value, req.user!.id);
        res.json({ message: 'Attendance marked successfully' });
      } else {
        res.status(404).json({ error: 'Not found' });
      }
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Create alias error:'), error);
      const prismaMsg = prismaErrorMessage(error);
      if (prismaMsg) return res.status(400).json({ error: prismaMsg });
      if (error.message?.includes('are required'))
        return res.status(400).json({ error: error.message });
      res.status(500).json({ error: 'Failed to mark attendance' });
    }
  }

  static async markBulkAlias(req: Request, res: Response) {
    try {
      if (req.baseUrl.endsWith('student_attendance')) {
        const { error, value } = attendanceValidators.bulkMarkStudent.validate(req.body, {
          abortEarly: false,
          stripUnknown: true,
        });
        if (error) {
          return res.status(400).json({ error: error.details.map((d) => d.message).join(', ') });
        }
        await AttendanceService.markBulkStudentAttendance(
          value.sessionId,
          value.attendanceRecords,
          req.user!.id,
        );
      } else if (req.baseUrl.endsWith('volunteer_attendance')) {
        const { error, value } = attendanceValidators.bulkMarkVolunteer.validate(req.body, {
          abortEarly: false,
          stripUnknown: true,
        });
        if (error) {
          return res.status(400).json({ error: error.details.map((d) => d.message).join(', ') });
        }
        await AttendanceService.markBulkVolunteerAttendance(
          value.sessionId,
          value.attendanceRecords,
          req.user!.id,
        );
      } else {
        return res.status(404).json({ error: 'Not found' });
      }
      res.json({ message: 'Bulk attendance marked successfully' });
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Bulk alias error:'), error);
      const prismaMsg = prismaErrorMessage(error);
      if (prismaMsg) return res.status(400).json({ error: prismaMsg });
      if (error.message?.includes('are required'))
        return res.status(400).json({ error: error.message });
      res.status(500).json({ error: 'Failed to mark bulk attendance' });
    }
  }

  // ================= STUDENT ATTENDANCE =================
  static async getStudentAttendance(req: Request, res: Response) {
    try {
      const attendance = await AttendanceService.getStudentAttendance(req.params.sessionId);
      res.json(attendance);
    } catch (error) {
      console.error(chalk.red('[Attendance] Get student attendance error:'), error);
      res.status(500).json({ error: 'Failed to get attendance' });
    }
  }

  static async markStudentAttendance(req: Request, res: Response) {
    try {
      await AttendanceService.markStudentAttendance(req.body, req.user!.id);
      res.json({ message: 'Attendance marked successfully' });
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Mark student attendance error:'), error);
      if (error.message.includes('are required'))
        return res.status(400).json({ error: error.message });
      res.status(500).json({ error: 'Failed to mark attendance' });
    }
  }

  static async markBulkStudentAttendance(req: Request, res: Response) {
    try {
      await AttendanceService.markBulkStudentAttendance(
        req.body.sessionId,
        req.body.attendanceRecords,
        req.user!.id,
      );
      res.json({ message: 'Bulk attendance marked successfully' });
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Bulk student attendance error:'), error);
      const prismaMsg = prismaErrorMessage(error);
      if (prismaMsg) return res.status(400).json({ error: prismaMsg });
      if (error.message?.includes('are required'))
        return res.status(400).json({ error: error.message });
      res.status(500).json({ error: 'Failed to mark bulk attendance' });
    }
  }

  static async markBulkVolunteerAttendance(req: Request, res: Response) {
    try {
      await AttendanceService.markBulkVolunteerAttendance(
        req.body.sessionId,
        req.body.attendanceRecords,
        req.user!.id,
      );
      res.json({ message: 'Bulk attendance marked successfully' });
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Bulk volunteer attendance error:'), error);
      const prismaMsg = prismaErrorMessage(error);
      if (prismaMsg) return res.status(400).json({ error: prismaMsg });
      if (error.message?.includes('are required'))
        return res.status(400).json({ error: error.message });
      res.status(500).json({ error: 'Failed to mark bulk attendance' });
    }
  }

  // ================= VOLUNTEER ATTENDANCE =================
  static async getVolunteerAttendance(req: Request, res: Response) {
    try {
      const attendance = await AttendanceService.getVolunteerAttendance(req.params.sessionId);
      res.json(attendance);
    } catch (error) {
      console.error(chalk.red('[Attendance] Get volunteer attendance error:'), error);
      res.status(500).json({ error: 'Failed to get attendance' });
    }
  }

  static async markVolunteerAttendance(req: Request, res: Response) {
    try {
      await AttendanceService.markVolunteerAttendance(req.body, req.user!.id);
      res.json({ message: 'Attendance marked successfully' });
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Mark volunteer attendance error:'), error);
      if (error.message.includes('are required'))
        return res.status(400).json({ error: error.message });
      res.status(500).json({ error: 'Failed to mark attendance' });
    }
  }

  // ================= SESSION ASSIGNMENTS =================
  static async getStudentAssignmentProgress(req: Request, res: Response) {
    try {
      const result = await AttendanceService.getStudentAssignmentProgress({
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        classGrade: typeof req.query.classGrade === 'string' ? req.query.classGrade : undefined,
        locationCode:
          typeof req.query.locationCode === 'string' ? req.query.locationCode : undefined,
        subject: typeof req.query.subject === 'string' ? req.query.subject : undefined,
        trend: typeof req.query.trend === 'string' ? req.query.trend : undefined,
        ratingBand: typeof req.query.ratingBand === 'string' ? req.query.ratingBand : undefined,
        dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined,
        dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined,
      });
      res.json(result);
    } catch (error) {
      console.error(chalk.red('[Attendance] Get student progress error:'), error);
      res.status(500).json({ error: 'Failed to get student assignment progress' });
    }
  }

  static async getSessionAssignments(req: Request, res: Response) {
    try {
      const assignments = await AttendanceService.getSessionAssignments(
        req.params.sessionId,
        req.user,
      );
      res.json(assignments);
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Get assignments error:'), error);
      if (error instanceof AssignmentForbiddenError || error?.statusCode === 403)
        return res.status(403).json({ error: error.message });
      res.status(500).json({ error: 'Failed to get assignments' });
    }
  }

  static async getAssigmentByStudent(req: Request, res: Response) {
    try {
      const rawStudentId = req.query.student_id ?? req.query.studentId;
      const studentId = typeof rawStudentId === 'string' ? rawStudentId.trim() : '';
      if (!studentId) {
        return res.status(400).json({ error: 'Missing student id' });
      }
      const assignment = await AttendanceService.getStudentAssigment(studentId, req.user);
      res.json(assignment);
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Get student assignments error:'), error);
      if (error instanceof AssignmentForbiddenError || error?.statusCode === 403)
        return res.status(403).json({ error: error.message });
      res.status(500).json({ error: 'Failed to get student assignments' });
    }
  }

  static async createSessionAssignment(req: Request, res: Response) {
    try {
      const assignment = await AttendanceService.createSessionAssignment(req.body, req.user);
      res.status(201).json(assignment);
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Create assignment error:'), error);
      if (error instanceof AssignmentForbiddenError || error?.statusCode === 403)
        return res.status(403).json({ error: error.message });
      if (error.message.includes('are required'))
        return res.status(400).json({ error: error.message });
      if (error.message === 'Session not found')
        return res.status(404).json({ error: error.message });
      if (
        error.message === 'Assignment already exists' ||
        error.message.includes('already assigned')
      )
        return res.status(409).json({ error: error.message });
      res.status(500).json({ error: 'Failed to create assignment' });
    }
  }

  static async createBulkSessionAssignments(req: Request, res: Response) {
    try {
      const result = await AttendanceService.createBulkSessionAssignments(req.body, req.user);
      res.status(201).json(result);
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Bulk create assignments error:'), error);
      if (error instanceof AssignmentForbiddenError || error?.statusCode === 403)
        return res.status(403).json({ error: error.message });
      if (error.message.includes('are required'))
        return res.status(400).json({ error: error.message });
      if (error.message === 'Session not found')
        return res.status(404).json({ error: error.message });
      res.status(500).json({ error: 'Failed to create assignments' });
    }
  }

  static async updateSessionAssignment(req: Request, res: Response) {
    try {
      const assignment = await AttendanceService.updateSessionAssignment(
        req.params.id,
        req.body,
        req.user,
      );
      res.json(assignment);
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Update assignment error:'), error);
      if (error instanceof AssignmentForbiddenError || error?.statusCode === 403)
        return res.status(403).json({ error: error.message });
      if (error.message === 'Assignment not found')
        return res.status(404).json({ error: error.message });
      res.status(500).json({ error: 'Failed to update assignment' });
    }
  }

  static async deleteSessionAssignment(req: Request, res: Response) {
    try {
      await AttendanceService.deleteSessionAssignment(req.params.id, req.user);
      res.json({ message: 'Assignment deleted successfully' });
    } catch (error: any) {
      console.error(chalk.red('[Attendance] Delete assignment error:'), error);
      if (error instanceof AssignmentForbiddenError || error?.statusCode === 403)
        return res.status(403).json({ error: error.message });
      if (error.message === 'Assignment not found')
        return res.status(404).json({ error: error.message });
      res.status(500).json({ error: 'Failed to delete assignment' });
    }
  }
}
