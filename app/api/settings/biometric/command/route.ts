import { getSessionUser } from '@/lib/auth';
import {
  expireStaleRunningCommands,
  getOrCreatePrimaryBiometricDevice,
  serializeBridgeCommand,
} from '@/lib/biometric';
import prisma from '@/lib/prisma';
import { getDhakaAttendanceInfo } from '@/lib/timezone';
import { NextResponse } from 'next/server';

const ADMIN_ROLES = new Set(['SUPER_ADMIN', 'ADMIN']);
const ALLOWED_COMMANDS = new Set(['PULL_SINCE']);

function isValidCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * GET /api/settings/biometric/command
 * Strictly SUPER_ADMIN / ADMIN only.
 * Returns active command (PENDING/RUNNING) and recent command history.
 */
export async function GET() {
  try {
    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 });
    }
    if (!ADMIN_ROLES.has(String(user.role).toUpperCase())) {
      return NextResponse.json({ success: false, message: 'Admin permission required' }, { status: 403 });
    }

    await expireStaleRunningCommands();

    const commands = await prisma.bridgeCommand.findMany({
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    const serialized = commands.map(serializeBridgeCommand);
    const activeCommand =
      serialized.find((c) => c.status === 'RUNNING' || c.status === 'PENDING') || null;

    return NextResponse.json({
      success: true,
      activeCommand,
      commands: serialized,
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

/**
 * POST /api/settings/biometric/command
 * Strictly SUPER_ADMIN / ADMIN only.
 * Queues a PULL_SINCE remote command for the school PC bridge to pick up on its next heartbeat.
 * Rejects with 409 if another command is already PENDING or RUNNING.
 */
export async function POST(request: Request) {
  try {
    const user = await getSessionUser();
    if (!user) {
      return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 });
    }
    if (!ADMIN_ROLES.has(String(user.role).toUpperCase())) {
      return NextResponse.json({ success: false, message: 'Admin permission required' }, { status: 403 });
    }

    await expireStaleRunningCommands();

    const body = await request.json();
    const commandType = String(body?.commandType || 'PULL_SINCE').trim().toUpperCase();
    const targetDate = String(body?.targetDate || '').trim();

    if (!ALLOWED_COMMANDS.has(commandType)) {
      return NextResponse.json(
        { success: false, message: `Unsupported command type: ${commandType}` },
        { status: 400 }
      );
    }

    if (!isValidCalendarDate(targetDate)) {
      return NextResponse.json(
        { success: false, message: 'Valid targetDate in YYYY-MM-DD format is required.' },
        { status: 400 }
      );
    }

    const todayDhaka = getDhakaAttendanceInfo(new Date()).dateOnlyStr;
    if (targetDate > todayDhaka) {
      return NextResponse.json(
        { success: false, message: `Target date (${targetDate}) cannot be in the future (today in Dhaka is ${todayDhaka}).` },
        { status: 400 }
      );
    }

    // Reject if another command is already PENDING or RUNNING
    const existingActive = await prisma.bridgeCommand.findFirst({
      where: {
        status: { in: ['PENDING', 'RUNNING'] },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (existingActive) {
      return NextResponse.json(
        {
          success: false,
          message: `Command #${existingActive.id} (${existingActive.commandType} from ${existingActive.targetDate}) is already ${existingActive.status}. Please wait for it to finish.`,
          activeCommand: serializeBridgeCommand(existingActive),
        },
        { status: 409 }
      );
    }

    const device = await getOrCreatePrimaryBiometricDevice();
    const created = await prisma.bridgeCommand.create({
      data: {
        deviceId: device.id,
        commandType,
        targetDate,
        status: 'PENDING',
        requestedBy: (user.name || user.email || `User #${user.userId}`).slice(0, 100),
      },
    });

    return NextResponse.json(
      {
        success: true,
        message: `Queued historical pull from ${targetDate}. School PC bridge will start within ~30 seconds.`,
        command: serializeBridgeCommand(created),
      },
      { status: 201 }
    );
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
