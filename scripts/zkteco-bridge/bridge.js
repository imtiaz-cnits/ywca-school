/**
 * YWCA Nursery School - ZKTeco K60 Biometric Sync Bridge Agent (v2.1)
 *
 * Runs on a school Windows PC connected to the same LAN / WiFi as the physical ZKTeco K60 device.
 * Polls the device for new attendance punches and securely syncs them to the Next.js Cloud API.
 *
 * Production & Safety Guarantees:
 * 1. Persistent State (bridge_state.json): Tracks last processed punch time across reboots
 *    using crash-safe atomic file replacement and timezone-independent Asia/Dhaka (+06:00) timestamps.
 * 2. In-Loop Offline Queue Auto-Flush (offline_punches.json): Retries queued punches automatically
 *    during recurring poll cycles, advances checkpoint on flush, preserves partial failures,
 *    and maintains strict chronological order.
 * 3. Chunked Batch Uploads: Splits large backlogs into manageable batches (default 50/request)
 *    to avoid HTTP timeouts on school broadband links.
 * 4. Cloud Heartbeat & Remote Command Queue (v2.1): Sends heartbeat every 30s, reports K60 LAN
 *    reachability, picks up queued admin PULL_SINCE commands, locks normal 10s polling via
 *    isCommandRunning to prevent port 4370 collisions, pulls logs without rolling back the live
 *    checkpoint, and reports exact completion counts back to the cloud.
 * 5. Explicit External Endpoint Approval: Restricts to localhost by default; blocks non-localhost
 *    URLs unless ALLOW_EXTERNAL_API=true is explicitly configured.
 * 6. Fail-Safe Authentication: Requires BIOMETRIC_SYNC_SECRET from environment/.env (never prints secrets).
 * 7. Daily Rotating File Logs (logs/bridge-YYYY-MM-DD.log) & Graceful Shutdown (SIGINT/SIGTERM).
 */

const path = require('path');
const os = require('os');
// Priority: Shell env > local scripts/zkteco-bridge/.env > parent repo ../../.env
require('dotenv').config({ path: path.join(__dirname, '.env') });
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const ZKLib = require('node-zklib');
const axios = require('axios');
const fs = require('fs');

const BRIDGE_VERSION = '2.1.0';
const STATE_FILE = path.join(__dirname, 'bridge_state.json');
const CACHE_FILE = path.join(__dirname, 'offline_punches.json');
const LOGS_DIR = path.join(__dirname, 'logs');
const LOG_RETENTION_DAYS = 14;

/**
 * Formats a Date into Asia/Dhaka (+06:00) string for readable logs regardless of PC timezone.
 */
function formatDhakaLogTimestamp(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Dhaka',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} +06:00`;
  } catch {
    return date.toISOString();
  }
}

function getDhakaDateOnly(date = new Date()) {
  return formatDhakaLogTimestamp(date).slice(0, 10);
}

let fileLoggingEnabled = false;

function pruneOldLogs(logsDir = LOGS_DIR, keepDays = LOG_RETENTION_DAYS) {
  try {
    if (!fs.existsSync(logsDir)) return;
    const cutoffMs = Date.now() - keepDays * 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(logsDir)) {
      if (!name.startsWith('bridge-') || !name.endsWith('.log')) continue;
      const fullPath = path.join(logsDir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffMs) fs.unlinkSync(fullPath);
      } catch {}
    }
  } catch {}
}

function writeLogLine(level, message) {
  const stamp = formatDhakaLogTimestamp(new Date());
  const line = `[${stamp}] [${level}] ${message}`;
  if (level === 'ERROR') {
    console.error(line);
  } else if (level === 'WARN') {
    console.warn(line);
  } else {
    console.log(line);
  }

  if (!fileLoggingEnabled) return;
  try {
    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }
    const logFile = path.join(LOGS_DIR, `bridge-${getDhakaDateOnly()}.log`);
    fs.appendFileSync(logFile, `${line}\n`, 'utf8');
  } catch {}
}

/**
 * Validates target API endpoint.
 * Strict Rule: Only localhost/127.0.0.1 permitted by default.
 * External URLs require explicit ALLOW_EXTERNAL_API=true.
 */
function validateTargetUrl(rawUrl, allowExternal = false) {
  const urlToTest = rawUrl || 'http://localhost:3000/api/attendance/sync';
  let parsed;
  try {
    parsed = new URL(urlToTest);
  } catch (err) {
    throw new Error(`Invalid Target API URL format: "${urlToTest}"`);
  }

  const hostname = parsed.hostname.toLowerCase();
  const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1';

  if (!isLocalhost && !allowExternal) {
    throw new Error(
      `🚨 SAFETY VIOLATION: External target API "${urlToTest}" is blocked! External endpoints require explicit ALLOW_EXTERNAL_API=true.`
    );
  }

  return urlToTest;
}

/**
 * Parses an optional --since / INITIAL_SYNC_SINCE value ("today" or "YYYY-MM-DD")
 * into an Asia/Dhaka start-of-day ISO string and Date.
 */
function parseInitialSinceDate(sinceRaw) {
  if (!sinceRaw || typeof sinceRaw !== 'string') return null;
  const val = sinceRaw.trim().toLowerCase();
  if (!val) return null;

  if (val === 'today') {
    const todayDhaka = getDhakaDateOnly(new Date());
    const iso = `${todayDhaka}T00:00:00+06:00`;
    return { iso, date: new Date(iso) };
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
    const iso = `${val}T00:00:00+06:00`;
    const d = new Date(iso);
    if (isNaN(d.getTime())) {
      throw new Error(`Invalid --since date: "${sinceRaw}"`);
    }
    return { iso, date: d };
  }

  const parsed = new Date(sinceRaw.trim());
  if (isNaN(parsed.getTime())) {
    throw new Error(`Invalid --since format: "${sinceRaw}". Use "today" or "YYYY-MM-DD".`);
  }
  return { iso: parsed.toISOString(), date: parsed };
}

/**
 * Validates and returns the active configuration.
 * Supports both DEVICE_IP/K60_IP, DEVICE_PORT/K60_PORT, and POLL_INTERVAL_SEC/POLL_INTERVAL_MS.
 */
function getBridgeConfig() {
  const secret = process.env.BIOMETRIC_SYNC_SECRET || process.env.BRIDGE_SECRET_TOKEN;
  if (!secret || !secret.trim()) {
    throw new Error(
      '❌ Configuration Error: BIOMETRIC_SYNC_SECRET environment variable is missing. Set it in .env or environment.'
    );
  }

  const allowExternal = process.env.ALLOW_EXTERNAL_API === 'true';

  // Determine raw endpoint
  let rawEndpoint = process.env.CLOUD_API_URL;
  if (!rawEndpoint) {
    if (process.env.NEXT_PUBLIC_APP_URL) {
      try {
        const appUrl = new URL(process.env.NEXT_PUBLIC_APP_URL);
        const host = appUrl.hostname.toLowerCase();
        if (host === 'localhost' || host === '127.0.0.1' || allowExternal) {
          rawEndpoint = `${process.env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, '')}/api/attendance/sync`;
        }
      } catch {}
    }
  }

  const validatedUrl = validateTargetUrl(rawEndpoint || 'http://localhost:3000/api/attendance/sync', allowExternal);

  const deviceIp = (process.env.DEVICE_IP || process.env.K60_IP || '192.168.0.134').trim();
  const devicePort = parseInt(process.env.DEVICE_PORT || process.env.K60_PORT || '4370', 10) || 4370;

  let pollIntervalSec = 10;
  if (process.env.POLL_INTERVAL_SEC) {
    pollIntervalSec = Math.max(5, parseInt(process.env.POLL_INTERVAL_SEC, 10) || 10);
  } else if (process.env.POLL_INTERVAL_MS) {
    pollIntervalSec = Math.max(5, Math.round((parseInt(process.env.POLL_INTERVAL_MS, 10) || 10000) / 1000));
  }

  // Default 30s heartbeat & remote command poll interval (minimum 15s)
  const heartbeatIntervalSec = Math.max(15, parseInt(process.env.HEARTBEAT_INTERVAL_SEC || '30', 10) || 30);
  const syncBatchSize = Math.max(1, Math.min(200, parseInt(process.env.SYNC_BATCH_SIZE || '50', 10) || 50));

  return {
    deviceIp,
    devicePort,
    cloudApiUrl: validatedUrl,
    bridgeSecretToken: secret.trim(),
    pollIntervalSec,
    heartbeatIntervalSec,
    syncBatchSize,
    initialSyncSince: (process.env.INITIAL_SYNC_SINCE || '').trim() || null,
    allowExternalApi: allowExternal,
    stateFile: STATE_FILE,
    cacheFile: CACHE_FILE,
  };
}

/**
 * Splits an array into fixed-size chunks.
 */
function chunkArray(items, chunkSize = 50) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const size = Math.max(1, chunkSize);
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Writes JSON file atomically via temporary file replacement to avoid corruption on abrupt crash.
 */
function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${filePath}.${Date.now()}.${Math.random().toString(36).substring(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {}
    throw err;
  }
}

/**
 * Deduplicates an array of punch objects by userId and timestamp, sorting chronologically ascending.
 */
function deduplicateAndSortPunches(punches) {
  if (!Array.isArray(punches)) return [];
  const seen = new Set();
  const result = [];

  for (const p of punches) {
    if (!p || !p.userId || !p.timestamp) continue;
    const key = `${String(p.userId).trim()}_${String(p.timestamp).trim()}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push({
        userId: String(p.userId).trim(),
        timestamp: String(p.timestamp).trim(),
        verifyMode: typeof p.verifyMode === 'number' ? p.verifyMode : 1,
      });
    }
  }

  result.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  return result;
}

/**
 * Serializes node-zklib recordTime to explicit Asia/Dhaka (+06:00) ISO string.
 * Extracts local date getters from the K60 wall-clock numbers.
 */
function serializeDeviceRecordTimeToDhakaIso(recordTime) {
  const d = recordTime instanceof Date ? recordTime : new Date(recordTime);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hours = String(d.getHours()).padStart(2, '0');
  const minutes = String(d.getMinutes()).padStart(2, '0');
  const seconds = String(d.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}+06:00`;
}

/**
 * Converts a node-zklib recordTime into BOTH canonical Asia/Dhaka ISO (+06:00)
 * and its true UTC epoch milliseconds, making filtering 100% independent of PC timezone.
 */
function resolveRecordDhakaTimestamp(recordTime) {
  const dhakaIso = serializeDeviceRecordTimeToDhakaIso(recordTime);
  const utcMs = new Date(dhakaIso).getTime();
  return { dhakaIso, utcMs };
}

/**
 * Safely formats any error (ZKError, Error, string, object, or rejected promise)
 * into a clear diagnostic string without leaking secrets or biometric data.
 */
function formatDiagnosticError(err, secretToRedact = '') {
  if (err === null || err === undefined) {
    return 'Unknown error (null or undefined)';
  }

  let summary = '';
  let code = '';
  let command = '';
  let ip = '';

  // node-zklib ZKError detection
  if (typeof err === 'object' && ('command' in err || 'err' in err)) {
    command = err.command ? ` [Command: ${err.command}]` : '';
    ip = err.ip ? ` [Device: ${err.ip}]` : '';

    const inner = err.err;
    if (inner instanceof Error) {
      summary = inner.message;
      code = inner.code || '';
    } else if (typeof inner === 'string') {
      summary = inner;
    } else if (inner && typeof inner === 'object') {
      summary = inner.message || inner.code || JSON.stringify(inner);
      code = inner.code || '';
    } else if (typeof err.toast === 'function') {
      try {
        summary = err.toast();
      } catch {}
    }

    if (!summary) summary = 'Connection or communication error';
  } else if (err instanceof Error) {
    summary = `${err.name}: ${err.message}`;
    code = err.code || '';
  } else if (typeof err === 'string') {
    summary = err;
  } else if (typeof err === 'object') {
    try {
      summary = err.message || JSON.stringify(err);
      code = err.code || '';
    } catch {
      summary = String(err);
    }
  } else {
    summary = String(err);
  }

  const codeStr = code ? ` (code: ${code})` : '';
  let result = command || ip ? `ZKError${command}${ip}: ${summary}${codeStr}` : `${summary}${codeStr}`;

  // Safe redaction of secret tokens
  if (secretToRedact && typeof secretToRedact === 'string' && secretToRedact.length > 0) {
    result = result.split(secretToRedact).join('[REDACTED_SECRET]');
  }

  return result;
}

/**
 * Safely extracts attendance records array from node-zklib getAttendances() return value.
 */
function extractAttendanceRecords(logs) {
  if (!logs) return [];
  if (Array.isArray(logs.data)) return logs.data;
  if (Array.isArray(logs)) return logs;
  return [];
}

/**
 * Detects whether a Prisma error is specifically a P2002 Unique Constraint violation
 * on AttendanceLog's (biometricUserId, punchTime) composite key.
 */
function isAttendanceLogDuplicateError(err) {
  if (!err || typeof err !== 'object' || err.code !== 'P2002') {
    return false;
  }

  const target = err.meta?.target;
  const modelName = err.meta?.modelName;

  if (modelName && modelName !== 'AttendanceLog') {
    return false;
  }

  if (Array.isArray(target)) {
    return target.includes('biometricUserId') && target.includes('punchTime');
  }

  if (typeof target === 'string') {
    const hasBiometric = target.includes('biometricUserId');
    const hasPunchTime = target.includes('punchTime');
    const isAttendanceLogs = target.includes('attendance_logs') || target.includes('AttendanceLog');
    return (hasBiometric && hasPunchTime) || (isAttendanceLogs && hasBiometric && hasPunchTime);
  }

  if (typeof err.message === 'string') {
    const msg = err.message;
    const hasBiometric = msg.includes('biometricUserId');
    const hasPunchTime = msg.includes('punchTime');
    return hasBiometric && hasPunchTime;
  }

  return false;
}

function loadBridgeState(filePath = STATE_FILE) {
  try {
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(data);
    }
  } catch (err) {
    writeLogLine('WARN', `Error reading bridge state file: ${err.message}`);
  }
  return null;
}

function saveBridgeState(state, filePath = STATE_FILE) {
  try {
    atomicWriteJson(filePath, state);
  } catch (err) {
    writeLogLine('WARN', `Error saving bridge state file: ${err.message}`);
  }
}

function loadOfflineCache(filePath = CACHE_FILE) {
  try {
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? deduplicateAndSortPunches(parsed) : [];
    }
  } catch (err) {
    writeLogLine('WARN', `Error reading offline cache: ${err.message}`);
  }
  return [];
}

function saveOfflineCache(punches, filePath = CACHE_FILE) {
  try {
    const sorted = deduplicateAndSortPunches(punches);
    atomicWriteJson(filePath, sorted);
  } catch (err) {
    writeLogLine('WARN', `Error writing offline cache: ${err.message}`);
  }
}

/**
 * Helper to cleanly disconnect and destroy TCP/UDP sockets on a node-zklib instance.
 */
async function destroyZkSocket(zkInstance) {
  if (!zkInstance) return;
  try {
    await zkInstance.disconnect();
  } catch {}
  try {
    if (zkInstance.zklibTcp && zkInstance.zklibTcp.socket) {
      zkInstance.zklibTcp.socket.destroy();
      zkInstance.zklibTcp.socket = null;
    }
    if (zkInstance.zklibUdp && zkInstance.zklibUdp.socket) {
      zkInstance.zklibUdp.socket.close();
      zkInstance.zklibUdp.socket = null;
    }
  } catch {}
}

/**
 * Posts an array of punches to the Attendance Sync API in safe fixed-size chunks.
 * Aggregates exact server-reported processed/duplicate/unmapped/quarantined counts.
 * Handles partial failures by isolating and returning only unprocessed/failed punches.
 */
async function sendPunchesToCloud(punches, config = null, httpClient = axios) {
  if (!punches || punches.length === 0) {
    return {
      success: true,
      remainingPunches: [],
      syncedCount: 0,
      processedCount: 0,
      duplicateCount: 0,
      unmappedCount: 0,
      quarantinedCount: 0,
    };
  }
  const cfg = config || getBridgeConfig();
  const batchSize = cfg.syncBatchSize || 50;
  const chunks = chunkArray(punches, batchSize);

  const failedPunches = [];
  let syncedCount = 0;
  let processedCount = 0;
  let duplicateCount = 0;
  let unmappedCount = 0;
  let quarantinedCount = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const batchTag = chunks.length > 1 ? ` [batch ${i + 1}/${chunks.length}]` : '';

    try {
      writeLogLine('INFO', `📡 Sending ${chunk.length} punch(es)${batchTag} to server (${cfg.cloudApiUrl})...`);
      const response = await httpClient.post(
        cfg.cloudApiUrl,
        {
          punches: chunk,
          deviceIp: cfg.deviceIp,
          devicePort: cfg.devicePort,
        },
        {
          headers: {
            'Content-Type': 'application/json',
            'x-bridge-token': cfg.bridgeSecretToken,
          },
          timeout: 30000,
        }
      );

      if (response.data && response.data.success) {
        const serverErrors = response.data.errors;
        if (typeof response.data.processedCount === 'number') processedCount += response.data.processedCount;
        if (typeof response.data.duplicateCount === 'number') duplicateCount += response.data.duplicateCount;
        if (typeof response.data.unmappedCount === 'number') unmappedCount += response.data.unmappedCount;
        if (typeof response.data.quarantinedCount === 'number') quarantinedCount += response.data.quarantinedCount;

        if (Array.isArray(serverErrors) && serverErrors.length > 0) {
          writeLogLine(
            'WARN',
            `⚠️ Partial server sync${batchTag}: ${chunk.length - serverErrors.length} processed, ${serverErrors.length} failed.`
          );
          const failedKeySet = new Set(
            serverErrors
              .filter((e) => e && e.punch)
              .map((e) => `${String(e.punch.userId).trim()}_${String(e.punch.timestamp).trim()}`)
          );
          const remainingFromChunk = chunk.filter((p) => failedKeySet.has(`${p.userId}_${p.timestamp}`));
          failedPunches.push(...remainingFromChunk);
          syncedCount += chunk.length - remainingFromChunk.length;
        } else {
          syncedCount += chunk.length;
          writeLogLine(
            'INFO',
            `✅ Synced ${chunk.length} punch(es)${batchTag}! (Server: ${response.data.message || 'OK'})`
          );
        }
      } else {
        writeLogLine('ERROR', `⚠️ Server returned error status${batchTag}: ${JSON.stringify(response.data)}`);
        failedPunches.push(...chunk);
        for (let j = i + 1; j < chunks.length; j++) {
          failedPunches.push(...chunks[j]);
        }
        return {
          success: false,
          partial: syncedCount > 0,
          remainingPunches: failedPunches,
          syncedCount,
          processedCount,
          duplicateCount,
          unmappedCount,
          quarantinedCount,
        };
      }
    } catch (error) {
      const safeErr = formatDiagnosticError(error, cfg.bridgeSecretToken);
      writeLogLine('ERROR', `❌ Cloud Sync Failed${batchTag} (${safeErr}). Preserving in offline queue.`);
      failedPunches.push(...chunk);
      for (let j = i + 1; j < chunks.length; j++) {
        failedPunches.push(...chunks[j]);
      }
      return {
        success: false,
        partial: syncedCount > 0,
        remainingPunches: failedPunches,
        syncedCount,
        processedCount,
        duplicateCount,
        unmappedCount,
        quarantinedCount,
        error: safeErr,
      };
    }
  }

  if (failedPunches.length > 0) {
    return {
      success: false,
      partial: syncedCount > 0,
      remainingPunches: failedPunches,
      syncedCount,
      processedCount,
      duplicateCount,
      unmappedCount,
      quarantinedCount,
    };
  }

  return {
    success: true,
    remainingPunches: [],
    syncedCount,
    processedCount,
    duplicateCount,
    unmappedCount,
    quarantinedCount,
  };
}

/**
 * Sends a lightweight heartbeat to the cloud server so the Dashboard & Biometric Settings
 * reflect real-time bridge PC and K60 LAN health, and returns any PENDING remote command.
 */
async function sendHeartbeatToCloud(config, status = {}, httpClient = axios) {
  const cfg = config || getBridgeConfig();
  const payload = {
    type: 'heartbeat',
    heartbeat: true,
    deviceIp: cfg.deviceIp,
    devicePort: cfg.devicePort,
    deviceReachable: status.deviceReachable !== false,
    queueLength: typeof status.queueLength === 'number' ? status.queueLength : 0,
    hostname: os.hostname(),
    bridgeVersion: BRIDGE_VERSION,
  };

  try {
    const response = await httpClient.post(cfg.cloudApiUrl, payload, {
      headers: {
        'Content-Type': 'application/json',
        'x-bridge-token': cfg.bridgeSecretToken,
      },
      timeout: 15000,
    });

    if (response.data && response.data.success) {
      const pendingCommand = response.data.pendingCommand || null;
      writeLogLine(
        'INFO',
        `💓 Heartbeat OK (K60 LAN: ${payload.deviceReachable ? 'Reachable' : 'UNREACHABLE'}, Queue: ${payload.queueLength}${pendingCommand ? `, Pending Cmd #${pendingCommand.id}` : ''})`
      );
      return { success: true, data: response.data, pendingCommand };
    }
    return { success: false, error: response.data?.message || 'Unknown heartbeat response', pendingCommand: null };
  } catch (error) {
    const safeErr = formatDiagnosticError(error, cfg.bridgeSecretToken);
    writeLogLine('WARN', `⚠️ Heartbeat failed (${safeErr})`);
    return { success: false, error: safeErr, pendingCommand: null };
  }
}

/**
 * Reports lifecycle status (RUNNING / COMPLETED / FAILED) for a remote command back to the cloud server.
 */
async function reportCommandStatusToCloud(config, statusPayload, httpClient = axios) {
  const cfg = config || getBridgeConfig();
  const body = {
    type: 'command_status',
    commandId: statusPayload.commandId,
    status: statusPayload.status,
    totalFetched: statusPayload.totalFetched ?? 0,
    syncedCount: statusPayload.syncedCount ?? 0,
    duplicateCount: statusPayload.duplicateCount ?? 0,
    unmappedCount: statusPayload.unmappedCount ?? 0,
    quarantinedCount: statusPayload.quarantinedCount ?? 0,
    errorMessage: statusPayload.errorMessage || null,
    deviceIp: cfg.deviceIp,
    devicePort: cfg.devicePort,
    deviceReachable: statusPayload.deviceReachable !== false,
  };

  try {
    const response = await httpClient.post(cfg.cloudApiUrl, body, {
      headers: {
        'Content-Type': 'application/json',
        'x-bridge-token': cfg.bridgeSecretToken,
      },
      timeout: 15000,
    });

    if (response.data && response.data.success) {
      writeLogLine('INFO', `📋 Command #${body.commandId} acknowledged as ${body.status}.`);
      return { success: true, data: response.data };
    }
    return { success: false, error: response.data?.message || 'Failed to update command status' };
  } catch (error) {
    const safeErr = formatDiagnosticError(error, cfg.bridgeSecretToken);
    writeLogLine('WARN', `⚠️ Failed to report Command #${body.commandId} (${body.status}): ${safeErr}`);
    return { success: false, error: safeErr };
  }
}

/**
 * Executes a remote PULL_SINCE command queued from the live Admin Dashboard.
 *
 * Safety Guarantees:
 * - Pulls logs from K60 filtered from targetDate 00:00:00+06:00 (Asia/Dhaka).
 * - Immediately disconnects K60 socket before cloud batch upload so hardware is never held open.
 * - Uploads in 50-punch batches via sendPunchesToCloud.
 * - NEVER mutates the live bridge_state.json checkpoint backwards (only advances forward via callback).
 * - Reports RUNNING -> COMPLETED / FAILED with exact counts back to the cloud API.
 */
async function executeRemoteCommand(command, config, options = {}) {
  const cfg = config || getBridgeConfig();
  const httpClient = options.httpClient || axios;
  const createZkClient =
    options.createZkClient || (() => new ZKLib(cfg.deviceIp, cfg.devicePort, 20000, 4000));
  const onAdvanceCheckpoint = options.onAdvanceCheckpoint || null;

  if (!command || !command.id) {
    return { success: false, error: 'Invalid command object' };
  }

  const commandId = Number(command.id);
  const commandType = String(command.commandType || '').trim().toUpperCase();
  const targetDate = String(command.targetDate || '').trim();

  if (commandType !== 'PULL_SINCE' || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    const errMsg = `Unsupported command or invalid date: ${commandType} (${targetDate})`;
    await reportCommandStatusToCloud(
      cfg,
      { commandId, status: 'FAILED', errorMessage: errMsg },
      httpClient
    );
    return { success: false, error: errMsg };
  }

  const sinceMs = Date.parse(`${targetDate}T00:00:00+06:00`);
  if (isNaN(sinceMs)) {
    const errMsg = `Invalid targetDate timestamp: ${targetDate}`;
    await reportCommandStatusToCloud(
      cfg,
      { commandId, status: 'FAILED', errorMessage: errMsg },
      httpClient
    );
    return { success: false, error: errMsg };
  }

  writeLogLine('INFO', `🚀 Starting Remote Command #${commandId}: ${commandType} from ${targetDate} (+06:00)...`);

  // Step 1: Acknowledge RUNNING
  await reportCommandStatusToCloud(
    cfg,
    { commandId, status: 'RUNNING', totalFetched: 0, syncedCount: 0, duplicateCount: 0 },
    httpClient
  );

  // Step 2: Pull logs from K60 and immediately release TCP port 4370
  let zk = null;
  let allRecords = [];
  try {
    zk = createZkClient();
    await zk.createSocket();
    const rawLogs = await zk.getAttendances();
    allRecords = extractAttendanceRecords(rawLogs);
  } catch (err) {
    const diagMsg = formatDiagnosticError(err, cfg.bridgeSecretToken);
    writeLogLine('ERROR', `❌ Remote Command #${commandId} failed reading K60: ${diagMsg}`);
    await reportCommandStatusToCloud(
      cfg,
      {
        commandId,
        status: 'FAILED',
        errorMessage: `K60 read failed: ${diagMsg}`,
        deviceReachable: false,
      },
      httpClient
    );
    return { success: false, error: diagMsg };
  } finally {
    await destroyZkSocket(zk);
    zk = null;
  }

  // Step 3: Filter records >= targetDate 00:00:00+06:00 (timezone-immune)
  const filtered = [];
  for (const item of allRecords) {
    if (!item || !item.deviceUserId || !item.recordTime) continue;
    const { dhakaIso, utcMs } = resolveRecordDhakaTimestamp(item.recordTime);
    if (!isNaN(utcMs) && utcMs >= sinceMs) {
      filtered.push({
        userId: String(item.deviceUserId).trim(),
        timestamp: dhakaIso,
        verifyMode: 1,
      });
    }
  }

  const punchesPayload = deduplicateAndSortPunches(filtered);
  writeLogLine(
    'INFO',
    `📦 Remote Command #${commandId}: Found ${punchesPayload.length} punch(es) from ${targetDate} onward (out of ${allRecords.length} on K60).`
  );

  // Step 4: Upload in fixed-size batches (default 50/request)
  const uploadResult = await sendPunchesToCloud(punchesPayload, cfg, httpClient);

  if (uploadResult.success) {
    // Only advance live checkpoint FORWARD if pulled records contain a newer punch; NEVER roll backwards
    if (typeof onAdvanceCheckpoint === 'function' && punchesPayload.length > 0) {
      try {
        onAdvanceCheckpoint(punchesPayload);
      } catch {}
    }

    await reportCommandStatusToCloud(
      cfg,
      {
        commandId,
        status: 'COMPLETED',
        totalFetched: punchesPayload.length,
        syncedCount: uploadResult.processedCount,
        duplicateCount: uploadResult.duplicateCount,
        unmappedCount: uploadResult.unmappedCount,
        quarantinedCount: uploadResult.quarantinedCount,
        deviceReachable: true,
      },
      httpClient
    );

    writeLogLine(
      'INFO',
      `🎉 Remote Command #${commandId} COMPLETED (Fetched: ${punchesPayload.length}, New: ${uploadResult.processedCount}, Dup: ${uploadResult.duplicateCount}, Unmapped: ${uploadResult.unmappedCount}).`
    );
    return {
      success: true,
      totalFetched: punchesPayload.length,
      syncedCount: uploadResult.processedCount,
      duplicateCount: uploadResult.duplicateCount,
      unmappedCount: uploadResult.unmappedCount,
      quarantinedCount: uploadResult.quarantinedCount,
    };
  }

  const failReason =
    uploadResult.error ||
    `Upload incomplete (${uploadResult.remainingPunches.length} of ${punchesPayload.length} punches failed).`;
  await reportCommandStatusToCloud(
    cfg,
    {
      commandId,
      status: 'FAILED',
      totalFetched: punchesPayload.length,
      syncedCount: uploadResult.processedCount,
      duplicateCount: uploadResult.duplicateCount,
      unmappedCount: uploadResult.unmappedCount,
      quarantinedCount: uploadResult.quarantinedCount,
      errorMessage: failReason,
      deviceReachable: true,
    },
    httpClient
  );

  writeLogLine('ERROR', `❌ Remote Command #${commandId} FAILED: ${failReason}`);
  return { success: false, error: failReason };
}

// Concurrency lock for offline queue flushes
let isFlushingQueue = false;

/**
 * Retries and flushes pending offline queue.
 * Returns true if the queue is empty or successfully uploaded; false if items remain.
 */
async function flushOfflineQueue(config, onFlushed = null, httpClient = axios) {
  if (isFlushingQueue) return false;
  isFlushingQueue = true;

  try {
    const queue = loadOfflineCache(config.cacheFile);
    if (!queue || queue.length === 0) return true;

    writeLogLine('INFO', `🔄 Attempting to flush ${queue.length} pending offline punch(es)...`);
    const result = await sendPunchesToCloud(queue, config, httpClient);

    if (result.success) {
      saveOfflineCache([], config.cacheFile);
      writeLogLine('INFO', '✅ Offline queue fully flushed and cleared.');
      if (typeof onFlushed === 'function') {
        try {
          onFlushed(queue);
        } catch {}
      }
      return true;
    } else {
      saveOfflineCache(result.remainingPunches, config.cacheFile);
      writeLogLine('WARN', `⚠️ Offline queue flush incomplete. ${result.remainingPunches.length} punch(es) remain queued.`);
      return false;
    }
  } finally {
    isFlushingQueue = false;
  }
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    once: false,
    since: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--once') {
      opts.once = true;
    } else if (arg === '--since' && argv[i + 1]) {
      opts.since = argv[i + 1];
      i++;
    } else if (arg.startsWith('--since=')) {
      opts.since = arg.slice('--since='.length);
    }
  }
  return opts;
}

/**
 * Main Bridge Daemon Process
 */
async function runBridge(cliOptions = null) {
  const opts = cliOptions || parseCliArgs();
  const config = getBridgeConfig();

  fileLoggingEnabled = true;
  pruneOldLogs();

  writeLogLine('INFO', '================================================================');
  writeLogLine('INFO', `   YWCA Nursery School - ZKTeco K60 Bridge Daemon (v${BRIDGE_VERSION})`);
  writeLogLine('INFO', `   Host PC       : ${os.hostname()} (${os.platform()} ${os.release()})`);
  writeLogLine('INFO', `   Device Target : ${config.deviceIp}:${config.devicePort}`);
  writeLogLine('INFO', `   Sync Endpoint : ${config.cloudApiUrl} ${config.allowExternalApi ? '[EXTERNAL APPROVED]' : '[LOCAL ONLY]'}`);
  writeLogLine('INFO', `   Poll / HB     : Every ${config.pollIntervalSec}s / Heartbeat & Cmd Poll ${config.heartbeatIntervalSec}s`);
  writeLogLine('INFO', `   Batch Size    : ${config.syncBatchSize} punches/request`);
  writeLogLine('INFO', '================================================================');

  // Initialize or restore state
  let state = loadBridgeState(config.stateFile);
  let lastProcessedTime;

  const sinceSpec = parseInitialSinceDate(opts.since || (!state ? config.initialSyncSince : null));

  if (opts.since && sinceSpec) {
    lastProcessedTime = sinceSpec.date;
    state = {
      ...(state || {}),
      lastProcessedIso: sinceSpec.iso,
      lastSyncAt: new Date().toISOString(),
      totalSyncedCount: state?.totalSyncedCount || 0,
      initializedAt: state?.initializedAt || new Date().toISOString(),
    };
    saveBridgeState(state, config.stateFile);
    writeLogLine('INFO', `📅 Checkpoint set via --since: Monitoring punches AFTER ${state.lastProcessedIso}`);
  } else if (state && state.lastProcessedIso) {
    lastProcessedTime = new Date(state.lastProcessedIso);
    writeLogLine('INFO', `📂 Resumed state from bridge_state.json: Last synced punch at ${state.lastProcessedIso}`);
  } else if (sinceSpec) {
    lastProcessedTime = sinceSpec.date;
    state = {
      lastProcessedIso: sinceSpec.iso,
      lastSyncAt: new Date().toISOString(),
      totalSyncedCount: 0,
      initializedAt: new Date().toISOString(),
    };
    saveBridgeState(state, config.stateFile);
    writeLogLine('INFO', `🆕 Initialized new bridge state (INITIAL_SYNC_SINCE). Monitoring AFTER: ${state.lastProcessedIso}`);
  } else {
    lastProcessedTime = new Date();
    state = {
      lastProcessedIso: lastProcessedTime.toISOString(),
      lastSyncAt: new Date().toISOString(),
      totalSyncedCount: 0,
      initializedAt: new Date().toISOString(),
    };
    saveBridgeState(state, config.stateFile);
    writeLogLine('INFO', `🆕 Initialized new bridge state. Monitoring punches created AFTER: ${state.lastProcessedIso}`);
  }

  /**
   * Advances checkpoint ONLY forward — NEVER rolls back lastProcessedTime.
   */
  function advanceCheckpointFromPunches(flushedPunches) {
    if (!Array.isArray(flushedPunches) || flushedPunches.length === 0) return;
    const newest = flushedPunches[flushedPunches.length - 1];
    const newestMs = new Date(newest.timestamp).getTime();
    if (!isNaN(newestMs) && newestMs > lastProcessedTime.getTime()) {
      lastProcessedTime = new Date(newestMs);
      state.lastProcessedIso = newest.timestamp;
      state.lastSyncAt = new Date().toISOString();
      state.totalSyncedCount = (state.totalSyncedCount || 0) + flushedPunches.length;
      saveBridgeState(state, config.stateFile);
    }
  }

  // Initial startup flush of offline queue
  await flushOfflineQueue(config, advanceCheckpointFromPunches);

  let isPolling = false;
  let isCommandRunning = false;
  let isShuttingDown = false;
  let activeZk = null;
  let pollTimer = null;
  let lastHeartbeatSentMs = 0;
  let lastDeviceReachable = null;

  async function maybeSendHeartbeatAndGetCommand(deviceReachable) {
    const now = Date.now();
    const stateChanged = lastDeviceReachable !== null && lastDeviceReachable !== deviceReachable;
    const intervalElapsed =
      lastHeartbeatSentMs === 0 || now - lastHeartbeatSentMs >= config.heartbeatIntervalSec * 1000;

    let pendingCommand = null;
    if (stateChanged || intervalElapsed) {
      const queueLength = loadOfflineCache(config.cacheFile).length;
      const hb = await sendHeartbeatToCloud(config, { deviceReachable, queueLength });
      if (hb.success) {
        lastHeartbeatSentMs = now;
        pendingCommand = hb.pendingCommand || null;
      }
    }
    lastDeviceReachable = deviceReachable;
    return pendingCommand;
  }

  async function pollCycle() {
    if (isPolling || isCommandRunning || isShuttingDown) return;
    isPolling = true;
    let zk = null;
    let deviceReachable = false;
    let commandToRun = null;

    try {
      // 1. In-loop auto-flush: Always attempt to flush any pending offline queue first
      const pendingBefore = loadOfflineCache(config.cacheFile);
      if (pendingBefore.length > 0) {
        await flushOfflineQueue(config, advanceCheckpointFromPunches);
      }

      // 2. Instantiate fresh ZKLib per polling cycle to guarantee clean socket lifecycle
      zk = new ZKLib(config.deviceIp, config.devicePort, 10000, 4000);
      activeZk = zk;
      await zk.createSocket();
      const logs = await zk.getAttendances();
      deviceReachable = true;

      const allRecords = extractAttendanceRecords(logs);

      // Normalize EVERY recordTime using Asia/Dhaka (+06:00) so comparison is PC-timezone immune
      const newRecords = [];
      for (const item of allRecords) {
        if (!item || !item.deviceUserId || !item.recordTime) continue;
        const { dhakaIso, utcMs } = resolveRecordDhakaTimestamp(item.recordTime);
        if (!isNaN(utcMs) && utcMs > lastProcessedTime.getTime()) {
          newRecords.push({
            userId: String(item.deviceUserId).trim(),
            timestamp: dhakaIso,
            utcMs,
            verifyMode: 1,
          });
        }
      }

      if (newRecords.length > 0) {
        newRecords.sort((a, b) => a.utcMs - b.utcMs);

        const punchesPayload = newRecords.map((r) => ({
          userId: r.userId,
          timestamp: r.timestamp,
          verifyMode: r.verifyMode,
        }));

        const remainingQueue = loadOfflineCache(config.cacheFile);
        if (remainingQueue.length > 0) {
          const combined = deduplicateAndSortPunches([...remainingQueue, ...punchesPayload]);
          saveOfflineCache(combined, config.cacheFile);
          writeLogLine('INFO', `📦 Appended ${punchesPayload.length} new punch(es) to offline queue (Total queued: ${combined.length}).`);
        } else {
          writeLogLine('INFO', `🎯 Detected ${punchesPayload.length} new punch(es) on K60 device.`);
          const result = await sendPunchesToCloud(punchesPayload, config);

          if (result.success) {
            advanceCheckpointFromPunches(punchesPayload);
          } else {
            saveOfflineCache(result.remainingPunches, config.cacheFile);
          }
        }
      }
    } catch (err) {
      deviceReachable = false;
      const diagMsg = formatDiagnosticError(err, config.bridgeSecretToken);
      writeLogLine('WARN', `⚠️ Device poll error: ${diagMsg}`);
    } finally {
      // Release K60 TCP port 4370 BEFORE heartbeat/command dispatch
      await destroyZkSocket(zk);
      activeZk = null;
      zk = null;

      if (!isShuttingDown) {
        commandToRun = await maybeSendHeartbeatAndGetCommand(deviceReachable);
        if (commandToRun && !isCommandRunning) {
          // Atomic handoff: acquire isCommandRunning lock BEFORE releasing isPolling
          // so the 10s poll timer cannot enter port 4370 while remote pull runs!
          isCommandRunning = true;
        }
      }

      isPolling = false;
    }

    // Step 3: Execute queued remote command under exclusive isCommandRunning lock
    if (commandToRun && isCommandRunning && !isShuttingDown) {
      try {
        await executeRemoteCommand(commandToRun, config, {
          onAdvanceCheckpoint: advanceCheckpointFromPunches,
        });
      } catch (cmdErr) {
        writeLogLine('ERROR', `❌ Unhandled remote command error: ${formatDiagnosticError(cmdErr, config.bridgeSecretToken)}`);
      } finally {
        isCommandRunning = false;
      }
    }
  }

  const gracefulShutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    writeLogLine('INFO', `🛑 Received ${signal}. Shutting down bridge daemon gracefully...`);
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (activeZk) {
      await destroyZkSocket(activeZk);
      activeZk = null;
    }
    process.exit(0);
  };

  process.on('SIGINT', () => { gracefulShutdown('SIGINT'); });
  process.on('SIGTERM', () => { gracefulShutdown('SIGTERM'); });

  if (opts.once) {
    await pollCycle();
    writeLogLine('INFO', '✅ Single-cycle sync (--once) completed.');
    return;
  }

  pollTimer = setInterval(pollCycle, config.pollIntervalSec * 1000);
  await pollCycle();
}

module.exports = {
  BRIDGE_VERSION,
  getBridgeConfig,
  validateTargetUrl,
  parseInitialSinceDate,
  chunkArray,
  atomicWriteJson,
  deduplicateAndSortPunches,
  serializeDeviceRecordTimeToDhakaIso,
  resolveRecordDhakaTimestamp,
  formatDiagnosticError,
  extractAttendanceRecords,
  loadBridgeState,
  saveBridgeState,
  loadOfflineCache,
  saveOfflineCache,
  destroyZkSocket,
  sendPunchesToCloud,
  sendHeartbeatToCloud,
  reportCommandStatusToCloud,
  executeRemoteCommand,
  flushOfflineQueue,
  isAttendanceLogDuplicateError,
};

if (require.main === module) {
  runBridge().catch((err) => {
    writeLogLine('ERROR', `Fatal bridge daemon error: ${err.message}`);
    process.exit(1);
  });
}
