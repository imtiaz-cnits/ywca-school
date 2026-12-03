import prisma from '@/lib/prisma';
import { formatDhakaTime12h, getDhakaAttendanceInfo } from '@/lib/timezone';
import { NextResponse } from 'next/server';

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatDisplayDate(yyyyMmDd: string): string {
  const parts = yyyyMmDd.split('-');
  if (parts.length !== 3) return yyyyMmDd;
  const year = parts[0];
  const monthIdx = parseInt(parts[1], 10) - 1;
  const day = parts[2];
  const monthName = MONTH_SHORT[monthIdx] || parts[1];
  return `${day} ${monthName} ${year}`;
}

function formatDdMmYyyy(yyyyMmDd: string): string {
  const parts = yyyyMmDd.split('-');
  if (parts.length !== 3) return yyyyMmDd;
  return `${parts[2]}-${parts[1]}-${parts[0]}`;
}

function normalizeDateStr(s: string): string {
  const match = s.trim().match(/^(\d{2})-(\d{2})-(\d{4})/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : s.trim();
}

function enumerateDatesClamped(fromIso: string, toIso: string, minIso: string, maxIso: string): string[] {
  const startStr = fromIso < minIso ? minIso : fromIso;
  const endStr = toIso > maxIso ? maxIso : toIso;
  if (startStr > endStr) return [];

  const dates: string[] = [];
  const cursor = new Date(`${startStr}T00:00:00.000Z`);
  const endDt = new Date(`${endStr}T00:00:00.000Z`);

  let safety = 0;
  while (cursor.getTime() <= endDt.getTime() && safety < 400) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    safety++;
  }
  return dates;
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const type = searchParams.get('type');
    const dateParam = searchParams.get('date') || getDhakaAttendanceInfo(new Date()).dateOnlyStr;

    let startDateStr = dateParam;
    let endDateStr = dateParam;
    if (dateParam.includes(' to ')) {
      const parts = dateParam.split(' to ');
      startDateStr = parts[0].trim();
      endDateStr = (parts[1] || parts[0]).trim();
    }

    startDateStr = normalizeDateStr(startDateStr);
    endDateStr = normalizeDateStr(endDateStr);

    // Ensure startDateStr <= endDateStr
    if (startDateStr > endDateStr) {
      const tmp = startDateStr;
      startDateStr = endDateStr;
      endDateStr = tmp;
    }

    const isRange = startDateStr !== endDateStr;

    // Database EmployeeAttendance uses date @db.Date, mapped at midnight UTC
    const startOfDay = new Date(`${startDateStr}T00:00:00.000Z`);
    const endOfDay = new Date(`${endDateStr}T00:00:00.000Z`);

    // Precise Asia/Dhaka day boundaries (+06:00) for bounding AttendanceLog query
    const dhakaDayStartUtc = new Date(`${startDateStr}T00:00:00+06:00`);
    const dhakaDayEndUtc = new Date(`${endDateStr}T23:59:59.999+06:00`);

    const where: any = { status: 'active' };
    if (type) where.type = type;

    // Parallel fetch: active employees with bounded attendance rows + bounded raw logs
    const [employees, rawLogs] = await Promise.all([
      prisma.employee.findMany({
        where,
        orderBy: { id: 'asc' },
        include: {
          attendances: {
            where: {
              date: {
                gte: startOfDay,
                lte: endOfDay,
              },
            },
            orderBy: { date: 'desc' },
          },
        },
      }),
      prisma.attendanceLog.findMany({
        where: {
          punchTime: {
            gte: dhakaDayStartUtc,
            lte: dhakaDayEndUtc,
          },
        },
        select: {
          biometricUserId: true,
          punchTime: true,
        },
        orderBy: {
          punchTime: 'asc',
        },
      }),
    ]);

    // Group raw punch timestamps by (biometricUserId | YYYY-MM-DD Asia/Dhaka)
    const activeBioIds = new Set(
      employees.map((e) => (e.biometricId ? String(e.biometricId).trim() : '')).filter(Boolean)
    );
    const rawLogsByBioAndDate = new Map<string, Date[]>();
    const rawPunchDates = new Set<string>();

    for (const log of rawLogs) {
      const bId = String(log.biometricUserId).trim();
      const dateStr = getDhakaAttendanceInfo(log.punchTime).dateOnlyStr;
      if (dateStr < startDateStr || dateStr > endDateStr) continue;

      const key = `${bId}|${dateStr}`;
      if (!rawLogsByBioAndDate.has(key)) {
        rawLogsByBioAndDate.set(key, []);
      }
      rawLogsByBioAndDate.get(key)!.push(log.punchTime);

      if (activeBioIds.has(bId)) {
        rawPunchDates.add(dateStr);
      }
    }

    // Query approved leaves overlapping [startDateStr, endDateStr] via Prisma client
    let leavesList: Array<{ employeeId: number; leaveType: string; startDate: Date; endDate: Date }> = [];
    try {
      leavesList = await prisma.leave.findMany({
        where: {
          status: 'APPROVED',
          startDate: { lte: endOfDay },
          endDate: { gte: startOfDay },
        },
        select: {
          employeeId: true,
          leaveType: true,
          startDate: true,
          endDate: true,
        },
      });
    } catch {
      // Leave table might not exist yet in some legacy envs
    }

    // Map approved leaves per (employeeId | YYYY-MM-DD)
    const activeEmployeeIds = new Set(employees.map((e) => e.id));
    const leaveByEmpAndDate = new Map<string, string>();
    const leaveDates = new Set<string>();

    for (const l of leavesList) {
      const lStart = l.startDate.toISOString().slice(0, 10);
      const lEnd = l.endDate.toISOString().slice(0, 10);
      const coveredDates = enumerateDatesClamped(lStart, lEnd, startDateStr, endDateStr);
      for (const dStr of coveredDates) {
        leaveByEmpAndDate.set(`${l.employeeId}|${dStr}`, String(l.leaveType));
        if (activeEmployeeIds.has(l.employeeId)) {
          leaveDates.add(dStr);
        }
      }
    }

    // Build an employee attendance lookup map per (employeeId | YYYY-MM-DD)
    const attByEmpAndDate = new Map<string, (typeof employees)[number]['attendances'][number]>();
    const storedAttDates = new Set<string>();

    for (const emp of employees) {
      for (const att of emp.attendances) {
        const dStr = att.date.toISOString().slice(0, 10);
        attByEmpAndDate.set(`${emp.id}|${dStr}`, att);
        storedAttDates.add(dStr);
      }
    }

    // Helper to build a single (employee, dateStr) attendance row consistently
    const buildRecord = (emp: (typeof employees)[number], dateStr: string) => {
      const att = attByEmpAndDate.get(`${emp.id}|${dateStr}`) || null;
      const bioId = emp.biometricId ? String(emp.biometricId).trim() : null;
      const empPunches = bioId ? rawLogsByBioAndDate.get(`${bioId}|${dateStr}`) || [] : [];
      const hasStoredAtt = !!att;
      let leaveType = leaveByEmpAndDate.get(`${emp.id}|${dateStr}`) || '-';

      // Fallback 1: Extract from stored remark if remark contains 'Approved Leave: ...'
      if (leaveType === '-' && att?.remark) {
        const remarkMatch = att.remark.match(/(?:Approved\s+)?Leave:\s*(.+)$/i);
        if (remarkMatch && remarkMatch[1]) {
          leaveType = remarkMatch[1].trim();
        } else if (att.remark.toLowerCase().includes('leave')) {
          leaveType = att.remark.trim();
        }
      }

      // Fallback 2: If status is EXCUSED but leaveType is still '-', default to Casual Leave
      if (leaveType === '-' && att?.status === 'EXCUSED') {
        leaveType = 'Casual Leave';
      }

      let status = leaveType !== '-' || att?.status === 'EXCUSED' ? 'EXCUSED' : 'ABSENT';
      let inTime = '-';
      let outTime = '-';
      let source = 'MANUAL';
      let remark = att?.remark || (leaveType !== '-' ? `Approved Leave: ${leaveType}` : null);

      if (leaveType !== '-' || att?.status === 'EXCUSED') {
        status = 'EXCUSED';
        source = att?.source || 'LEAVE_SYSTEM';
        remark = att?.remark || `Approved Leave: ${leaveType}`;
        if (hasStoredAtt) {
          inTime = formatDhakaTime12h(att.inTime);
          outTime = formatDhakaTime12h(att.outTime);
        }
      } else if (hasStoredAtt) {
        status = att.status;
        inTime = formatDhakaTime12h(att.inTime);
        outTime = formatDhakaTime12h(att.outTime);
        source = att.source;
      } else if (empPunches.length > 0) {
        status = 'UNDER_REVIEW';
        source = 'BIOMETRIC';
        inTime = formatDhakaTime12h(empPunches[0]);
        outTime = empPunches.length > 1 ? formatDhakaTime12h(empPunches[empPunches.length - 1]) : '-';
        remark =
          empPunches.length === 1
            ? 'Single raw scan recorded; review pending'
            : `${empPunches.length} raw scans recorded; review pending`;
      }

      return {
        recordKey: `${emp.id}_${dateStr}`,
        date: dateStr,
        displayDate: formatDisplayDate(dateStr),
        dateDdMmYyyy: formatDdMmYyyy(dateStr),
        employeeId: emp.id,
        employeeCode: emp.employeeCode,
        biometricId: emp.biometricId,
        name: emp.name,
        designation: emp.designation,
        type: emp.type,
        phone: emp.phone,
        photo: emp.photo,
        attendanceId: att?.id || null,
        status,
        inTime,
        outTime,
        leaveType,
        fixedInTime: '08:30 AM',
        fixedOutTime: '02:00 PM',
        lateThreshold: '08:35 AM',
        source,
        rawPunchCount: empPunches.length,
        rawPunches: empPunches.map((p) => formatDhakaTime12h(p)),
        remark,
      };
    };

    let report: ReturnType<typeof buildRecord>[] = [];
    let activeDaysCount = 1;

    if (!isRange) {
      // Single Day Mode: Preserve exact 1-row-per-employee daily register
      report = employees.map((emp) => buildRecord(emp, startDateStr));
    } else {
      // Multi-Day Range Mode:
      // Collect every active school date in the range that has at least 1 stored attendance,
      // raw biometric punch, or approved leave (excludes Fridays/holidays with zero activity).
      const activeDatesSet = new Set<string>([...storedAttDates, ...rawPunchDates, ...leaveDates]);
      const sortedDatesDesc = Array.from(activeDatesSet).sort((a, b) => b.localeCompare(a));
      activeDaysCount = sortedDatesDesc.length;

      // Sort employees by employeeCode ascending (natural numeric order)
      const sortedEmployees = [...employees].sort((a, b) =>
        (a.employeeCode || '').localeCompare(b.employeeCode || '', undefined, { numeric: true })
      );

      for (const dateStr of sortedDatesDesc) {
        for (const emp of sortedEmployees) {
          report.push(buildRecord(emp, dateStr));
        }
      }
    }

    const summary = {
      total: report.length,
      present: report.filter((r) => r.status === 'PRESENT').length,
      late: report.filter((r) => r.status === 'LATE').length,
      underReview: report.filter((r) => r.status === 'UNDER_REVIEW').length,
      absent: report.filter((r) => r.status === 'ABSENT').length,
      excused: report.filter((r) => r.status === 'EXCUSED').length,
    };

    return NextResponse.json({
      success: true,
      date: dateParam,
      startDate: startDateStr,
      endDate: endDateStr,
      isRange,
      activeDaysCount,
      employeeCount: employees.length,
      summary,
      report,
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
