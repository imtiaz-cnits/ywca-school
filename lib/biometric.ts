import prisma from '@/lib/prisma';
import { getDhakaAttendanceInfo, isKnownTestId } from '@/lib/timezone';

export type BiometricHealthState = 'ONLINE' | 'DEVICE_OFFLINE' | 'OFFLINE';

export interface BiometricDeviceHealthSummary {
  id: number;
  name: string;
  ipAddress: string;
  port: number;
  status: string;
  lastSyncAt: string | null;
  lastSyncDhaka: string | null;
  minutesSinceLastSync: number | null;
  health: BiometricHealthState;
  healthLabel: string;
}

export interface EnrichedRecentPunch {
  id: number;
  biometricUserId: string;
  punchTime: string;
  verifyMode: number | null;
  processed: boolean;
  personName: string;
  personType: 'EMPLOYEE' | 'STUDENT' | 'QUARANTINED' | 'UNMAPPED';
  personCode: string | null;
  designation: string | null;
  formattedDate: string;
  formattedTime12h: string;
  formattedDateTime: string;
}

const DEFAULT_DEV_SYNC_SECRET = 'ywca_zkteco_k40_bridge_sync_token_secret_9988';
const HEARTBEAT_ONLINE_WINDOW_MS = 3 * 60 * 1000; // 3 minutes (bridge heartbeats every 30s)
const STALE_COMMAND_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes auto-recovery for crashed mid-pull commands

export function getBiometricSyncSecret(): string {
  return (process.env.BIOMETRIC_SYNC_SECRET || DEFAULT_DEV_SYNC_SECRET).trim();
}

export function computeDeviceHealth(device: {
  id: number;
  name: string;
  ipAddress: string;
  port: number;
  status: string;
  lastSyncAt: Date | null;
}): BiometricDeviceHealthSummary {
  const nowMs = Date.now();
  const lastSyncMs = device.lastSyncAt ? device.lastSyncAt.getTime() : null;
  const diffMs = lastSyncMs !== null ? Math.max(0, nowMs - lastSyncMs) : null;
  const minutesSinceLastSync = diffMs !== null ? Math.floor(diffMs / 60000) : null;

  let health: BiometricHealthState = 'OFFLINE';
  let healthLabel = 'Bridge Offline (No Heartbeat)';

  if (diffMs !== null && diffMs <= HEARTBEAT_ONLINE_WINDOW_MS) {
    if (device.status === 'device_offline') {
      health = 'DEVICE_OFFLINE';
      healthLabel = 'Bridge PC Online • K60 Unreachable on LAN';
    } else {
      health = 'ONLINE';
      healthLabel = 'Live Sync Active (Online)';
    }
  } else if (lastSyncMs !== null) {
    health = 'OFFLINE';
    healthLabel = 'Bridge Disconnected';
  }

  let lastSyncDhaka: string | null = null;
  if (device.lastSyncAt) {
    const info = getDhakaAttendanceInfo(device.lastSyncAt);
    lastSyncDhaka = `${info.dateOnlyStr} • ${info.formattedTime12h}`;
  }

  return {
    id: device.id,
    name: device.name,
    ipAddress: device.ipAddress,
    port: device.port,
    status: device.status,
    lastSyncAt: device.lastSyncAt ? device.lastSyncAt.toISOString() : null,
    lastSyncDhaka,
    minutesSinceLastSync,
    health,
    healthLabel,
  };
}

export async function getOrCreatePrimaryBiometricDevice() {
  let device = await prisma.biometricDevice.findFirst({
    orderBy: { id: 'asc' },
  });

  if (!device) {
    device = await prisma.biometricDevice.create({
      data: {
        name: 'Main Gate K60 Device',
        ipAddress: '192.168.0.134',
        port: 4370,
        secretKey: getBiometricSyncSecret(),
        status: 'active',
      },
    });
  }

  return device;
}

/**
 * Automatically expires any RUNNING bridge command stuck for > 15 minutes
 * (e.g. school PC power outage mid-pull) so admins are never permanently blocked.
 */
export async function expireStaleRunningCommands(): Promise<number> {
  try {
    const cutoff = new Date(Date.now() - STALE_COMMAND_TIMEOUT_MS);
    const result = await prisma.bridgeCommand.updateMany({
      where: {
        status: 'RUNNING',
        updatedAt: { lt: cutoff },
      },
      data: {
        status: 'FAILED',
        completedAt: new Date(),
        errorMessage: 'Timed out after 15 minutes without completion update (bridge PC disconnected mid-pull).',
      },
    });
    return result.count;
  } catch (err) {
    console.error('Failed to expire stale bridge commands:', err);
    return 0;
  }
}

export function formatDhakaDateTime(dateInput?: Date | string | null): string | null {
  if (!dateInput) return null;
  try {
    const info = getDhakaAttendanceInfo(dateInput);
    return `${info.dateOnlyStr} • ${info.formattedTime12h}`;
  } catch {
    return null;
  }
}

export function serializeBridgeCommand(cmd: {
  id: number;
  deviceId: number | null;
  commandType: string;
  targetDate: string;
  status: string;
  requestedBy: string | null;
  totalFetched: number;
  syncedCount: number;
  duplicateCount: number;
  unmappedCount: number;
  quarantinedCount: number;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: cmd.id,
    deviceId: cmd.deviceId,
    commandType: cmd.commandType,
    targetDate: cmd.targetDate,
    status: cmd.status,
    requestedBy: cmd.requestedBy,
    totalFetched: cmd.totalFetched,
    syncedCount: cmd.syncedCount,
    duplicateCount: cmd.duplicateCount,
    unmappedCount: cmd.unmappedCount,
    quarantinedCount: cmd.quarantinedCount,
    errorMessage: cmd.errorMessage,
    startedAt: cmd.startedAt ? cmd.startedAt.toISOString() : null,
    completedAt: cmd.completedAt ? cmd.completedAt.toISOString() : null,
    createdAt: cmd.createdAt.toISOString(),
    createdAtDhaka: formatDhakaDateTime(cmd.createdAt),
    startedAtDhaka: formatDhakaDateTime(cmd.startedAt),
    completedAtDhaka: formatDhakaDateTime(cmd.completedAt),
  };
}

export async function enrichRecentAttendanceLogs(
  logs: Array<{
    id: number;
    biometricUserId: string;
    punchTime: Date;
    verifyMode: number | null;
    processed: boolean;
  }>
): Promise<EnrichedRecentPunch[]> {
  if (logs.length === 0) return [];

  const bioIds = Array.from(
    new Set(logs.map((l) => String(l.biometricUserId).trim()).filter(Boolean))
  );

  const [employees, students] = await Promise.all([
    prisma.employee.findMany({
      where: {
        OR: [{ biometricId: { in: bioIds } }, { employeeCode: { in: bioIds } }],
      },
      select: {
        name: true,
        employeeCode: true,
        biometricId: true,
        designation: true,
      },
    }),
    prisma.student.findMany({
      where: {
        OR: [
          { biometricId: { in: bioIds } },
          { studentCode: { in: bioIds } },
          { admissionNo: { in: bioIds } },
        ],
      },
      select: {
        nameEn: true,
        studentCode: true,
        admissionNo: true,
        biometricId: true,
        enrollments: {
          orderBy: { id: 'desc' },
          take: 1,
          include: {
            class: { select: { name: true } },
            section: { select: { name: true } },
          },
        },
      },
    }),
  ]);

  const empMap = new Map<string, (typeof employees)[number]>();
  for (const e of employees) {
    if (e.biometricId) empMap.set(e.biometricId.trim(), e);
    if (e.employeeCode) empMap.set(e.employeeCode.trim(), e);
  }

  const stuMap = new Map<string, (typeof students)[number]>();
  for (const s of students) {
    if (s.biometricId) stuMap.set(s.biometricId.trim(), s);
    if (s.studentCode) stuMap.set(s.studentCode.trim(), s);
    if (s.admissionNo) stuMap.set(s.admissionNo.trim(), s);
  }

  return logs.map((log) => {
    const bioId = String(log.biometricUserId).trim();
    const dhaka = getDhakaAttendanceInfo(log.punchTime);
    const formattedDateTime = `${dhaka.dateOnlyStr} • ${dhaka.formattedTime12h}`;

    if (isKnownTestId(bioId)) {
      return {
        id: log.id,
        biometricUserId: bioId,
        punchTime: log.punchTime.toISOString(),
        verifyMode: log.verifyMode,
        processed: log.processed,
        personName: `Test Device ID (${bioId})`,
        personType: 'QUARANTINED',
        personCode: null,
        designation: 'Quarantined Setup ID',
        formattedDate: dhaka.dateOnlyStr,
        formattedTime12h: dhaka.formattedTime12h,
        formattedDateTime,
      };
    }

    const emp = empMap.get(bioId);
    if (emp) {
      return {
        id: log.id,
        biometricUserId: bioId,
        punchTime: log.punchTime.toISOString(),
        verifyMode: log.verifyMode,
        processed: log.processed,
        personName: emp.name,
        personType: 'EMPLOYEE',
        personCode: emp.employeeCode,
        designation: emp.designation || 'Staff',
        formattedDate: dhaka.dateOnlyStr,
        formattedTime12h: dhaka.formattedTime12h,
        formattedDateTime,
      };
    }

    const stu = stuMap.get(bioId);
    if (stu) {
      const enr = stu.enrollments[0];
      const clsLabel = enr
        ? `${enr.class?.name || ''}${enr.section?.name ? ` (${enr.section.name})` : ''}`.trim()
        : 'Student';
      return {
        id: log.id,
        biometricUserId: bioId,
        punchTime: log.punchTime.toISOString(),
        verifyMode: log.verifyMode,
        processed: log.processed,
        personName: stu.nameEn,
        personType: 'STUDENT',
        personCode: stu.studentCode,
        designation: clsLabel || 'Student',
        formattedDate: dhaka.dateOnlyStr,
        formattedTime12h: dhaka.formattedTime12h,
        formattedDateTime,
      };
    }

    return {
      id: log.id,
      biometricUserId: bioId,
      punchTime: log.punchTime.toISOString(),
      verifyMode: log.verifyMode,
      processed: log.processed,
      personName: `Unmapped ID (${bioId})`,
      personType: 'UNMAPPED',
      personCode: null,
      designation: 'Needs Employee/Student Mapping',
      formattedDate: dhaka.dateOnlyStr,
      formattedTime12h: dhaka.formattedTime12h,
      formattedDateTime,
    };
  });
}
