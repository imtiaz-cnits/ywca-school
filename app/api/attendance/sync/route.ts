import { expireStaleRunningCommands } from '@/lib/biometric';
import prisma from '@/lib/prisma';
import {
  evaluateLateness,
  getDhakaAttendanceInfo,
  isAttendanceLogDuplicateError,
  isKnownTestId,
  normalizePunchTimestamp,
  parseShiftCutoff,
} from '@/lib/timezone';
import { NextResponse } from 'next/server';

const DEFAULT_DEV_SYNC_SECRET = 'ywca_zkteco_k40_bridge_sync_token_secret_9988';

function getActiveSyncSecret(): string {
  return (process.env.BIOMETRIC_SYNC_SECRET || DEFAULT_DEV_SYNC_SECRET).trim();
}

function extractBridgeToken(request: Request): string {
  const headerToken = request.headers.get('x-bridge-token');
  if (headerToken) return headerToken.trim();
  const auth = request.headers.get('authorization');
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

interface PunchItem {
  userId: string; // Biometric User ID / Badge number in K60
  timestamp: string; // ISO string or local wall-clock string
  verifyMode?: number;
}

interface HeartbeatMeta {
  deviceIp?: string;
  devicePort?: number;
  deviceReachable?: boolean;
  queueLength?: number;
  hostname?: string;
  bridgeVersion?: string;
}

/**
 * Updates the primary BiometricDevice heartbeat/sync timestamp and status safely.
 * Never throws so punch persistence is never blocked by device metadata updates.
 */
async function touchBiometricDeviceHealth(meta: HeartbeatMeta = {}): Promise<{
  id: number;
  name: string;
  ipAddress: string;
  port: number;
  status: string;
  lastSyncAt: Date | null;
} | null> {
  try {
    const now = new Date();
    const desiredStatus = meta.deviceReachable === false ? 'device_offline' : 'active';
    const existing = await prisma.biometricDevice.findFirst({
      orderBy: { id: 'asc' },
    });

    if (existing) {
      return await prisma.biometricDevice.update({
        where: { id: existing.id },
        data: {
          lastSyncAt: now,
          status: desiredStatus,
          ...(meta.deviceIp ? { ipAddress: String(meta.deviceIp).trim().slice(0, 50) } : {}),
          ...(meta.devicePort && Number.isInteger(meta.devicePort) && meta.devicePort > 0 && meta.devicePort <= 65535
            ? { port: meta.devicePort }
            : {}),
        },
        select: {
          id: true,
          name: true,
          ipAddress: true,
          port: true,
          status: true,
          lastSyncAt: true,
        },
      });
    }

    return await prisma.biometricDevice.create({
      data: {
        name: 'Main Gate K60 Device',
        ipAddress: (meta.deviceIp && String(meta.deviceIp).trim().slice(0, 50)) || '192.168.0.134',
        port: meta.devicePort && Number.isInteger(meta.devicePort) ? meta.devicePort : 4370,
        secretKey: getActiveSyncSecret(),
        status: desiredStatus,
        lastSyncAt: now,
      },
      select: {
        id: true,
        name: true,
        ipAddress: true,
        port: true,
        status: true,
        lastSyncAt: true,
      },
    });
  } catch (err) {
    console.error('Failed to update BiometricDevice health:', err);
    return null;
  }
}

/**
 * GET /api/attendance/sync
 * Read-only connectivity & authentication check for the school PC bridge (check_setup.js).
 * Verifies x-bridge-token without modifying any attendance or log records.
 */
export async function GET(request: Request) {
  try {
    const providedToken = extractBridgeToken(request);
    if (!providedToken || providedToken !== getActiveSyncSecret()) {
      return NextResponse.json({ success: false, message: 'Invalid bridge secret token' }, { status: 401 });
    }

    const device = await prisma.biometricDevice.findFirst({
      orderBy: { id: 'asc' },
      select: {
        id: true,
        name: true,
        ipAddress: true,
        port: true,
        status: true,
        lastSyncAt: true,
      },
    });

    const dhakaNow = getDhakaAttendanceInfo(new Date());

    return NextResponse.json({
      success: true,
      message: 'Bridge authentication and cloud endpoint verified.',
      serverTimeUtc: new Date().toISOString(),
      serverTimeDhaka: `${dhakaNow.dateOnlyStr} ${dhakaNow.formattedTime12h} (Asia/Dhaka)`,
      device: device || null,
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

/**
 * Safely inserts an AttendanceLog entry.
 * If a concurrent race condition triggers a P2002 unique constraint conflict on
 * (biometricUserId, punchTime), detects it as an existing duplicate punch,
 * returning { created: false, isDuplicate: true }.
 * If an unrelated database error occurs, re-throws to ensure genuine data integrity errors are never swallowed.
 */
async function safeCreateAttendanceLog(data: {
  biometricUserId: string;
  punchTime: Date;
  verifyMode?: number | null;
  rawPayload?: string | null;
  processed: boolean;
}): Promise<{ created: boolean; isDuplicate: boolean }> {
  try {
    await prisma.attendanceLog.create({ data });
    return { created: true, isDuplicate: false };
  } catch (err: any) {
    if (isAttendanceLogDuplicateError(err)) {
      return { created: false, isDuplicate: true };
    }
    throw err;
  }
}

export async function POST(request: Request) {
  try {
    const providedToken = extractBridgeToken(request);
    if (!providedToken || providedToken !== getActiveSyncSecret()) {
      return NextResponse.json({ success: false, message: 'Invalid bridge secret token' }, { status: 401 });
    }

    const body = await request.json();

    // Handle Bridge Remote Command Lifecycle Updates (RUNNING / COMPLETED / FAILED)
    if (body && body.type === 'command_status') {
      const commandId = Number(body.commandId);
      const nextStatus = String(body.status || '').trim().toUpperCase();
      const allowedStatuses = new Set(['RUNNING', 'COMPLETED', 'FAILED']);

      if (!Number.isInteger(commandId) || commandId <= 0 || !allowedStatuses.has(nextStatus)) {
        return NextResponse.json(
          { success: false, message: 'Invalid commandId or status (must be RUNNING, COMPLETED, or FAILED).' },
          { status: 400 }
        );
      }

      const existingCmd = await prisma.bridgeCommand.findUnique({ where: { id: commandId } });
      if (!existingCmd) {
        return NextResponse.json({ success: false, message: `Bridge command #${commandId} not found.` }, { status: 404 });
      }

      const toSafeInt = (val: any, fallback: number) =>
        typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.floor(val) : fallback;

      const updateData: any = {
        status: nextStatus,
        totalFetched: toSafeInt(body.totalFetched, existingCmd.totalFetched),
        syncedCount: toSafeInt(body.syncedCount, existingCmd.syncedCount),
        duplicateCount: toSafeInt(body.duplicateCount, existingCmd.duplicateCount),
        unmappedCount: toSafeInt(body.unmappedCount, existingCmd.unmappedCount),
        quarantinedCount: toSafeInt(body.quarantinedCount, existingCmd.quarantinedCount),
      };

      if (nextStatus === 'RUNNING') {
        updateData.startedAt = existingCmd.startedAt || new Date();
        updateData.errorMessage = null;
      } else if (nextStatus === 'COMPLETED') {
        updateData.startedAt = existingCmd.startedAt || new Date();
        updateData.completedAt = new Date();
        updateData.errorMessage = null;
      } else if (nextStatus === 'FAILED') {
        updateData.startedAt = existingCmd.startedAt || new Date();
        updateData.completedAt = new Date();
        updateData.errorMessage = body.errorMessage
          ? String(body.errorMessage).slice(0, 1000)
          : 'Command execution failed on school PC bridge.';
      }

      const updatedCmd = await prisma.bridgeCommand.update({
        where: { id: commandId },
        data: updateData,
      });

      await touchBiometricDeviceHealth({
        deviceIp: body.deviceIp,
        devicePort: typeof body.devicePort === 'number' ? body.devicePort : undefined,
        deviceReachable: nextStatus !== 'FAILED' || body.deviceReachable !== false,
      });

      return NextResponse.json({
        success: true,
        type: 'command_status',
        message: `Command #${commandId} updated to ${nextStatus}.`,
        command: {
          id: updatedCmd.id,
          status: updatedCmd.status,
          totalFetched: updatedCmd.totalFetched,
          syncedCount: updatedCmd.syncedCount,
          duplicateCount: updatedCmd.duplicateCount,
          unmappedCount: updatedCmd.unmappedCount,
          quarantinedCount: updatedCmd.quarantinedCount,
        },
      });
    }

    // Handle lightweight Bridge Heartbeat (zero attendance mutations; returns any PENDING remote command)
    if (body && (body.type === 'heartbeat' || body.heartbeat === true)) {
      const updatedDevice = await touchBiometricDeviceHealth({
        deviceIp: body.deviceIp,
        devicePort: typeof body.devicePort === 'number' ? body.devicePort : undefined,
        deviceReachable: body.deviceReachable !== false,
        queueLength: typeof body.queueLength === 'number' ? body.queueLength : undefined,
        hostname: body.hostname,
        bridgeVersion: body.bridgeVersion,
      });

      await expireStaleRunningCommands();

      // Only dispatch a PENDING command if no command is currently RUNNING
      let pendingCommand: { id: number; commandType: string; targetDate: string } | null = null;
      const runningCmd = await prisma.bridgeCommand.findFirst({
        where: { status: 'RUNNING' },
        select: { id: true },
      });

      if (!runningCmd) {
        const nextPending = await prisma.bridgeCommand.findFirst({
          where: { status: 'PENDING' },
          orderBy: { createdAt: 'asc' },
          select: { id: true, commandType: true, targetDate: true },
        });
        if (nextPending) {
          pendingCommand = nextPending;
        }
      }

      const dhakaNow = getDhakaAttendanceInfo(new Date());
      return NextResponse.json({
        success: true,
        type: 'heartbeat',
        message: body.deviceReachable === false
          ? 'Heartbeat recorded (Bridge online, K60 device unreachable on school LAN).'
          : 'Heartbeat recorded (Bridge and K60 device online).',
        serverTimeDhaka: `${dhakaNow.dateOnlyStr} ${dhakaNow.formattedTime12h}`,
        device: updatedDevice,
        pendingCommand,
      });
    }

    const punches: PunchItem[] = Array.isArray(body?.punches) ? body.punches : body?.userId ? [body] : [];

    // Update BiometricDevice lastSyncAt on valid sync traffic
    await touchBiometricDeviceHealth({
      deviceIp: body?.deviceIp,
      devicePort: typeof body?.devicePort === 'number' ? body.devicePort : undefined,
      deviceReachable: true,
    });

    if (punches.length === 0) {
      return NextResponse.json({ success: true, message: 'No punches provided', processedCount: 0 });
    }

    let processedCount = 0;
    let duplicateCount = 0;
    let quarantinedCount = 0;
    let unmappedCount = 0;
    const errors: any[] = [];

    for (const punch of punches) {
      try {
        const { userId, timestamp, verifyMode } = punch;
        if (!userId || !timestamp) continue;

        const biometricUserId = String(userId).trim();
        const punchDate = normalizePunchTimestamp(timestamp);
        const { startOfDay, dhakaHour, dhakaMinute } = getDhakaAttendanceInfo(punchDate);

        // 1. Quarantine known setup / test IDs (e.g. historical test ID "2")
        if (isKnownTestId(biometricUserId)) {
          quarantinedCount++;
          const existingTestLog = await prisma.attendanceLog.findFirst({
            where: {
              biometricUserId,
              punchTime: punchDate,
            },
          });

          if (!existingTestLog) {
            await safeCreateAttendanceLog({
              biometricUserId,
              punchTime: punchDate,
              verifyMode: verifyMode || 1,
              rawPayload: JSON.stringify({ ...punch, status: 'QUARANTINED', reason: 'KNOWN_TEST_ID' }),
              processed: false,
            });
          }
          // Never assign to real students or employees, never send SMS
          continue;
        }

        // 2. Exact raw punch deduplication (check if this identical punch was already logged)
        const existingLog = await prisma.attendanceLog.findFirst({
          where: {
            biometricUserId,
            punchTime: punchDate,
          },
        });

        if (existingLog) {
          duplicateCount++;
          continue;
        }

        // 3. Match against Student records
        const student = await prisma.student.findFirst({
          where: {
            OR: [
              { biometricId: biometricUserId },
              { studentCode: biometricUserId },
              { admissionNo: biometricUserId },
            ],
          },
          include: {
            guardian: true,
            enrollments: {
              orderBy: { id: 'desc' },
              take: 1,
              include: {
                shift: true,
                class: true,
                section: true,
              },
            },
          },
        });

        if (student && student.enrollments.length > 0) {
          // Record raw punch in attendance_logs as processed: true
          const logResult = await safeCreateAttendanceLog({
            biometricUserId,
            punchTime: punchDate,
            verifyMode: verifyMode || 1,
            rawPayload: JSON.stringify(punch),
            processed: true,
          });

          // Concurrent collision: another worker already recorded this exact punch log!
          if (logResult.isDuplicate) {
            duplicateCount++;
            continue;
          }

          const enrollment = student.enrollments[0];
          const existingAtt = await prisma.studentAttendance.findUnique({
            where: {
              enrollmentId_date: {
                enrollmentId: enrollment.id,
                date: startOfDay,
              },
            },
          });

          if (!existingAtt) {
            // First punch of the day: In-Time
            const cutoff = parseShiftCutoff(enrollment.shift?.startTime);
            const status = evaluateLateness(dhakaHour, dhakaMinute, cutoff.cutoffHour, cutoff.cutoffMinute);

            await prisma.studentAttendance.create({
              data: {
                studentId: student.id,
                enrollmentId: enrollment.id,
                date: startOfDay,
                inTime: punchDate,
                status,
                source: 'BIOMETRIC',
                smsSent: false,
              },
            });
            // Biometric attendance SMS notifications are disabled per school policy.
          } else {
            // Subsequent punch: Handle missing inTime or Exit / Out-Time
            if (!existingAtt.inTime) {
              const cutoff = parseShiftCutoff(enrollment.shift?.startTime);
              const status = existingAtt.status === 'EXCUSED'
                ? 'EXCUSED'
                : evaluateLateness(dhakaHour, dhakaMinute, cutoff.cutoffHour, cutoff.cutoffMinute);
              await prisma.studentAttendance.update({
                where: { id: existingAtt.id },
                data: {
                  inTime: punchDate,
                  status,
                },
              });
              processedCount++;
              continue;
            }

            // 1. Exact in-time replay isolation: If timestamp is identical to inTime, do not touch outTime
            if (punchDate.getTime() === existingAtt.inTime.getTime()) {
              processedCount++;
              continue;
            }

            // 2. Exact out-time replay isolation: If timestamp is identical to existing outTime, skip
            if (existingAtt.outTime && punchDate.getTime() === existingAtt.outTime.getTime()) {
              processedCount++;
              continue;
            }

            // 3. Legitimate subsequent punch: Update outTime only if strictly after inTime and existing outTime
            const prevOutMs = existingAtt.outTime ? existingAtt.outTime.getTime() : 0;
            if (punchDate.getTime() > existingAtt.inTime.getTime() && punchDate.getTime() > prevOutMs) {
              await prisma.studentAttendance.update({
                where: { id: existingAtt.id },
                data: {
                  outTime: punchDate,
                },
              });
            }
          }

          processedCount++;
          continue;
        }

        // 4. Match against Employee records
        const employee = await prisma.employee.findFirst({
          where: {
            OR: [
              { biometricId: biometricUserId },
              { employeeCode: biometricUserId },
            ],
          },
        });

        if (employee) {
          // Record raw punch in attendance_logs as processed: true
          const logResult = await safeCreateAttendanceLog({
            biometricUserId,
            punchTime: punchDate,
            verifyMode: verifyMode || 1,
            rawPayload: JSON.stringify(punch),
            processed: true,
          });

          // Concurrent collision: another worker already recorded this exact punch log!
          if (logResult.isDuplicate) {
            duplicateCount++;
            continue;
          }

          const existingAtt = await prisma.employeeAttendance.findUnique({
            where: {
              employeeId_date: {
                employeeId: employee.id,
                date: startOfDay,
              },
            },
          });

          if (!existingAtt) {
            // First punch of the day: In-Time (Default staff cutoff: 08:30 AM + grace via lib/timezone.ts)
            const status = evaluateLateness(dhakaHour, dhakaMinute, 8, 30);
            await prisma.employeeAttendance.create({
              data: {
                employeeId: employee.id,
                date: startOfDay,
                inTime: punchDate,
                status,
                source: 'BIOMETRIC',
                smsSent: false,
              },
            });
          } else {
            // Subsequent punch: Handle missing inTime or Exit / Out-Time
            if (!existingAtt.inTime) {
              const status = existingAtt.status === 'EXCUSED'
                ? 'EXCUSED'
                : evaluateLateness(dhakaHour, dhakaMinute, 8, 30);
              await prisma.employeeAttendance.update({
                where: { id: existingAtt.id },
                data: {
                  inTime: punchDate,
                  status,
                },
              });
              processedCount++;
              continue;
            }

            // 1. Exact in-time replay isolation: If timestamp is identical to inTime, do not touch outTime
            if (punchDate.getTime() === existingAtt.inTime.getTime()) {
              processedCount++;
              continue;
            }

            // 2. Exact out-time replay isolation: If timestamp is identical to existing outTime, skip
            if (existingAtt.outTime && punchDate.getTime() === existingAtt.outTime.getTime()) {
              processedCount++;
              continue;
            }

            // 3. Legitimate subsequent punch: Update outTime only if strictly after inTime and existing outTime
            const prevOutMs = existingAtt.outTime ? existingAtt.outTime.getTime() : 0;
            if (punchDate.getTime() > existingAtt.inTime.getTime() && punchDate.getTime() > prevOutMs) {
              await prisma.employeeAttendance.update({
                where: { id: existingAtt.id },
                data: {
                  outTime: punchDate,
                },
              });
            }
          }

          processedCount++;
          continue;
        }

        // 5. Unmapped biometric ID (neither Student nor Employee)
        // Preserve raw punch for auditing, clearly marked as processed: false & reviewRequired: true
        const logResult = await safeCreateAttendanceLog({
          biometricUserId,
          punchTime: punchDate,
          verifyMode: verifyMode || 1,
          rawPayload: JSON.stringify({ ...punch, status: 'UNMAPPED_USER', reviewRequired: true }),
          processed: false,
        });

        if (logResult.isDuplicate) {
          duplicateCount++;
          continue;
        }

        unmappedCount++;
      } catch (err: any) {
        console.error('Punch processing error:', err);
        errors.push({ punch, error: err.message });
      }
    }

    return NextResponse.json({
      success: true,
      message: `Processed ${processedCount} biometric punches (duplicates: ${duplicateCount}, quarantined: ${quarantinedCount}, unmapped: ${unmappedCount}).`,
      processedCount,
      duplicateCount,
      quarantinedCount,
      unmappedCount,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}


