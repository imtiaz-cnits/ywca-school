import { POST as handleBiometricSyncPost } from '@/app/api/attendance/sync/route';
import { getSessionUser } from '@/lib/auth';
import {
  computeDeviceHealth,
  getBiometricSyncSecret,
  getOrCreatePrimaryBiometricDevice,
} from '@/lib/biometric';
import prisma from '@/lib/prisma';
import { getDhakaAttendanceInfo } from '@/lib/timezone';
import { NextResponse } from 'next/server';

const ADMIN_ROLES = new Set(['SUPER_ADMIN', 'ADMIN']);

function resolveSyncEndpointUrl(request: Request): string {
  const forwardedHost = request.headers.get('x-forwarded-host');
  const forwardedProto = request.headers.get('x-forwarded-proto') || 'https';

  if (forwardedHost) {
    return `${forwardedProto}://${forwardedHost}/api/attendance/sync`;
  }

  try {
    const reqUrl = new URL(request.url);
    if (reqUrl.origin && reqUrl.origin !== 'null') {
      return `${reqUrl.origin}/api/attendance/sync`;
    }
  } catch {
    // fallback below
  }

  const envUrl = (process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
  return `${envUrl}/api/attendance/sync`;
}

export async function GET(request: Request) {
  try {
    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 });
    }

    const canManage = ADMIN_ROLES.has(String(user.role).toUpperCase());
    const device = await getOrCreatePrimaryBiometricDevice();
    const health = computeDeviceHealth(device);

    const dhakaToday = getDhakaAttendanceInfo(new Date());
    const dhakaDayStartUtc = new Date(`${dhakaToday.dateOnlyStr}T00:00:00+06:00`);
    const dhakaDayEndUtc = new Date(`${dhakaToday.dateOnlyStr}T23:59:59.999+06:00`);

    const [todayTotalLogs, todayProcessedLogs, todayUnmappedLogs, latestLog] = await Promise.all([
      prisma.attendanceLog.count({
        where: { punchTime: { gte: dhakaDayStartUtc, lte: dhakaDayEndUtc } },
      }),
      prisma.attendanceLog.count({
        where: { punchTime: { gte: dhakaDayStartUtc, lte: dhakaDayEndUtc }, processed: true },
      }),
      prisma.attendanceLog.count({
        where: { punchTime: { gte: dhakaDayStartUtc, lte: dhakaDayEndUtc }, processed: false },
      }),
      prisma.attendanceLog.findFirst({
        orderBy: { punchTime: 'desc' },
        select: { biometricUserId: true, punchTime: true, processed: true },
      }),
    ]);

    const syncEndpointUrl = resolveSyncEndpointUrl(request);
    const envSecretRaw = (process.env.BIOMETRIC_SYNC_SECRET || '').trim();
    const activeSecret = getBiometricSyncSecret();
    const secretConfigured = envSecretRaw.length > 0;
    const secretPreview =
      activeSecret.length > 8
        ? `${activeSecret.slice(0, 4)}••••••••${activeSecret.slice(-4)}`
        : '••••••••';

    let latestPunchDhaka: string | null = null;
    if (latestLog?.punchTime) {
      const info = getDhakaAttendanceInfo(latestLog.punchTime);
      latestPunchDhaka = `${info.dateOnlyStr} • ${info.formattedTime12h}`;
    }

    return NextResponse.json({
      success: true,
      canManage,
      device: health,
      config: {
        syncEndpointUrl,
        secretConfigured,
        secretPreview: canManage ? secretPreview : null,
        timezone: 'Asia/Dhaka (UTC+06:00)',
        staffCutoff: '08:30 AM (5 min grace -> 08:35 AM)',
        autoSmsEnabled: false,
        heartbeatIntervalSec: 120,
      },
      stats: {
        todayDate: dhakaToday.dateOnlyStr,
        todayTotalLogs,
        todayProcessedLogs,
        todayUnmappedLogs,
        latestPunchUserId: latestLog?.biometricUserId || null,
        latestPunchDhaka,
      },
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  try {
    const user = await getSessionUser();
    if (!user || !ADMIN_ROLES.has(String(user.role).toUpperCase())) {
      return NextResponse.json({ success: false, message: 'Admin permission required' }, { status: 403 });
    }

    const body = await request.json();
    const name = String(body.name || '').trim();
    const ipAddress = String(body.ipAddress || '').trim();
    const port = Number(body.port || 4370);

    if (!name || name.length > 100) {
      return NextResponse.json({ success: false, message: 'Valid device name is required (max 100 chars).' }, { status: 400 });
    }
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ipAddress)) {
      return NextResponse.json({ success: false, message: 'Valid IPv4 address is required (e.g. 192.168.0.134).' }, { status: 400 });
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return NextResponse.json({ success: false, message: 'Port must be a number between 1 and 65535.' }, { status: 400 });
    }

    const existing = await getOrCreatePrimaryBiometricDevice();
    const updated = await prisma.biometricDevice.update({
      where: { id: existing.id },
      data: {
        name,
        ipAddress,
        port,
      },
    });

    return NextResponse.json({
      success: true,
      message: 'Biometric device configuration updated successfully.',
      device: computeDeviceHealth(updated),
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const user = await getSessionUser();
    if (!user || !ADMIN_ROLES.has(String(user.role).toUpperCase())) {
      return NextResponse.json({ success: false, message: 'Admin permission required' }, { status: 403 });
    }

    const body = await request.json();
    if (body?.action === 'simulate_punch') {
      const userId = String(body.userId || '').trim();
      if (!userId) {
        return NextResponse.json({ success: false, message: 'Biometric User ID is required' }, { status: 400 });
      }

      const internalRequest = new Request('http://internal/api/attendance/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-bridge-token': getBiometricSyncSecret(),
        },
        body: JSON.stringify({
          userId,
          timestamp: body.timestamp || new Date().toISOString(),
          verifyMode: 1,
        }),
      });

      return handleBiometricSyncPost(internalRequest);
    }

    return NextResponse.json({ success: false, message: 'Unsupported action' }, { status: 400 });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
