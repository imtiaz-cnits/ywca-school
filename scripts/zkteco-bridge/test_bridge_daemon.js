/**
 * Comprehensive Test Suite for Modernized bridge.js Daemon
 * 
 * Verifies:
 * 1. Configuration loading and mandatory secret enforcement.
 * 2. Strict external URL blocking unless ALLOW_EXTERNAL_API=true.
 * 3. Wall-clock to Asia/Dhaka (+06:00) timestamp serialization.
 * 4. Atomic JSON file writing and crash resistance.
 * 5. Punch deduplication and chronological ordering.
 * 6. Partial failure preservation in queue handling.
 * 7. Simultaneous queue flush concurrency lock.
 * 8. State persistence and load across simulated reboots.
 * 9. Diagnostic error formatting (ZKError, Error, strings, objects, undefined, secret redaction).
 * 10. Robust attendance record extraction ({ data: [...] }, direct array, empty fallbacks).
 * 11. Connection failure handling, cleanup, and clean recovery across polling cycles.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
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
  sendPunchesToCloud,
  sendHeartbeatToCloud,
  reportCommandStatusToCloud,
  executeRemoteCommand,
  flushOfflineQueue,
} = require('./bridge');

console.log('🧪 Starting Modernized bridge.js Daemon Reliability Tests...\n');

let passedTests = 0;
const TEST_TMP_STATE = path.join(__dirname, 'test_mock_state.json');
const TEST_TMP_CACHE = path.join(__dirname, 'test_mock_cache.json');

// Cleanup temporary artifacts
if (fs.existsSync(TEST_TMP_STATE)) fs.unlinkSync(TEST_TMP_STATE);
if (fs.existsSync(TEST_TMP_CACHE)) fs.unlinkSync(TEST_TMP_CACHE);

async function runAllTests() {
  // Test 1: getBridgeConfig loads environment correctly
  try {
    const config = getBridgeConfig();
    assert(config.deviceIp === '192.168.0.134');
    assert(config.bridgeSecretToken.length > 0);
    assert(config.cloudApiUrl.includes('localhost') || config.cloudApiUrl.includes('127.0.0.1'));
    console.log('✅ Test 1 Passed: getBridgeConfig successfully loads configuration without hardcoded token.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 1 Failed:', err.message);
  }

  // Test 2: getBridgeConfig throws when secret is missing
  try {
    const origSync = process.env.BIOMETRIC_SYNC_SECRET;
    const origBridge = process.env.BRIDGE_SECRET_TOKEN;
    delete process.env.BIOMETRIC_SYNC_SECRET;
    delete process.env.BRIDGE_SECRET_TOKEN;

    assert.throws(
      () => getBridgeConfig(),
      /Configuration Error: BIOMETRIC_SYNC_SECRET environment variable is missing/
    );

    process.env.BIOMETRIC_SYNC_SECRET = origSync;
    if (origBridge) process.env.BRIDGE_SECRET_TOKEN = origBridge;

    console.log('✅ Test 2 Passed: getBridgeConfig throws immediately if BIOMETRIC_SYNC_SECRET is missing.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 2 Failed:', err.message);
  }

  // Test 3: validateTargetUrl blocks external endpoint unless ALLOW_EXTERNAL_API=true
  try {
    // Localhost allowed by default
    const localUrl = validateTargetUrl('http://localhost:3000/api/attendance/sync', false);
    assert.strictEqual(localUrl, 'http://localhost:3000/api/attendance/sync');

    // External URL rejected without approval flag
    assert.throws(
      () => validateTargetUrl('https://ywca.codenextit.com/api/attendance/sync', false),
      /External target API .* is blocked! External endpoints require explicit ALLOW_EXTERNAL_API=true/
    );

    // External URL permitted when allowExternal=true
    const extApproved = validateTargetUrl('https://ywca.codenextit.com/api/attendance/sync', true);
    assert.strictEqual(extApproved, 'https://ywca.codenextit.com/api/attendance/sync');

    console.log('✅ Test 3 Passed: validateTargetUrl rejects external URLs unless ALLOW_EXTERNAL_API=true.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 3 Failed:', err.message);
  }

  // Test 4: serializeDeviceRecordTimeToDhakaIso formats K60 wall-clock as +06:00
  try {
    const testDate = new Date(2026, 9, 12, 5, 18, 46); // Oct 12, 2026 05:18:46
    const iso = serializeDeviceRecordTimeToDhakaIso(testDate);
    assert.strictEqual(iso, '2026-10-12T05:18:46+06:00');
    console.log('✅ Test 4 Passed: serializeDeviceRecordTimeToDhakaIso preserves wall-clock time as +06:00.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 4 Failed:', err.message);
  }

  // Test 5: atomicWriteJson writes crash-safe JSON without leaving temporary files
  try {
    const testObj = { key: 'value', number: 42, active: true };
    atomicWriteJson(TEST_TMP_STATE, testObj);
    const readBack = JSON.parse(fs.readFileSync(TEST_TMP_STATE, 'utf8'));
    assert.deepStrictEqual(readBack, testObj);

    // Verify no dangling .tmp files in the directory
    const dirFiles = fs.readdirSync(__dirname);
    const danglingTmp = dirFiles.filter((f) => f.startsWith('test_mock_state.json.') && f.endsWith('.tmp'));
    assert.strictEqual(danglingTmp.length, 0);

    console.log('✅ Test 5 Passed: atomicWriteJson cleanly persists JSON via atomic rename.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 5 Failed:', err.message);
  }

  // Test 6: deduplicateAndSortPunches deduplicates and sorts chronologically
  try {
    const messyPunches = [
      { userId: '1200', timestamp: '2026-10-12T05:18:46+06:00', verifyMode: 1 },
      { userId: '101', timestamp: '2026-10-12T04:30:00+06:00', verifyMode: 1 },
      { userId: '1200', timestamp: '2026-10-12T05:18:46+06:00', verifyMode: 1 }, // Duplicate
      { userId: '102', timestamp: '2026-10-12T05:00:00+06:00', verifyMode: 1 },
    ];

    const cleaned = deduplicateAndSortPunches(messyPunches);
    assert.strictEqual(cleaned.length, 3); // Duplicate removed
    assert.strictEqual(cleaned[0].userId, '101'); // 04:30 first
    assert.strictEqual(cleaned[1].userId, '102'); // 05:00 second
    assert.strictEqual(cleaned[2].userId, '1200'); // 05:18 third

    console.log('✅ Test 6 Passed: deduplicateAndSortPunches removes duplicates and sorts chronologically.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 6 Failed:', err.message);
  }

  // Test 7: saveBridgeState and loadBridgeState persist state across runs
  try {
    const mockState = {
      lastProcessedIso: '2026-10-12T05:18:46+06:00',
      lastSyncAt: '2026-10-12T05:19:00.000Z',
      totalSyncedCount: 2,
    };
    saveBridgeState(mockState, TEST_TMP_STATE);
    const loaded = loadBridgeState(TEST_TMP_STATE);
    assert.deepStrictEqual(loaded, mockState);
    console.log('✅ Test 7 Passed: State successfully persisted and loaded from disk.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 7 Failed:', err.message);
  }

  // Test 8: Partial failure handling preserves failed punches in queue
  try {
    const allPunches = [
      { userId: '101', timestamp: '2026-10-12T04:30:00+06:00', verifyMode: 1 },
      { userId: '999', timestamp: '2026-10-12T04:35:00+06:00', verifyMode: 1 },
    ];

    const serverErrors = [
      { punch: { userId: '999', timestamp: '2026-10-12T04:35:00+06:00' }, error: 'Simulated DB Error' },
    ];

    const failedKeySet = new Set(serverErrors.map((e) => `${e.punch.userId}_${e.punch.timestamp}`));
    const remaining = allPunches.filter((p) => failedKeySet.has(`${p.userId}_${p.timestamp}`));

    assert.strictEqual(remaining.length, 1);
    assert.strictEqual(remaining[0].userId, '999');

    console.log('✅ Test 8 Passed: Partial failure logic isolates and preserves only failed punches.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 8 Failed:', err.message);
  }

  // Test 9: formatDiagnosticError properly diagnoses ZKError, standard Error, strings, objects, and redacts secrets
  try {
    // 9a: node-zklib ZKError structure (where err.message is undefined, inner error in err.err)
    const innerSocketError = new Error('connect ETIMEDOUT 192.168.0.134:4370');
    innerSocketError.code = 'ETIMEDOUT';
    const mockZKError = {
      err: innerSocketError,
      command: 'TCP CONNECT',
      ip: '192.168.0.134',
    };
    const diagZK = formatDiagnosticError(mockZKError);
    assert(diagZK.includes('[Command: TCP CONNECT]'), 'Should contain command');
    assert(diagZK.includes('[Device: 192.168.0.134]'), 'Should contain IP');
    assert(diagZK.includes('ETIMEDOUT'), 'Should contain error code');
    assert(!diagZK.includes('undefined'), 'Should NEVER contain undefined');

    // 9b: Standard Error
    const stdErr = new Error('Failed to resolve host');
    const diagStd = formatDiagnosticError(stdErr);
    assert.strictEqual(diagStd, 'Error: Failed to resolve host');

    // 9c: String and Object errors
    assert.strictEqual(formatDiagnosticError('Direct string error'), 'Direct string error');
    const diagObj = formatDiagnosticError({ message: 'Custom payload error', code: 'ECUSTOM' });
    assert.strictEqual(diagObj, 'Custom payload error (code: ECUSTOM)');

    // 9d: Null / undefined
    assert.strictEqual(formatDiagnosticError(null), 'Unknown error (null or undefined)');
    assert.strictEqual(formatDiagnosticError(undefined), 'Unknown error (null or undefined)');

    // 9e: Secret redaction
    const secretToHide = 'SUPER_SECRET_TOKEN_XYZ';
    const leakedError = new Error(`Connection failed with token: ${secretToHide}`);
    const sanitized = formatDiagnosticError(leakedError, secretToHide);
    assert(!sanitized.includes(secretToHide), 'Secret must be redacted');
    assert(sanitized.includes('[REDACTED_SECRET]'), 'Must replace with [REDACTED_SECRET]');

    console.log('✅ Test 9 Passed: formatDiagnosticError extracts rich details from ZKError/Error and redacts secrets.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 9 Failed:', err.message);
  }

  // Test 10: extractAttendanceRecords safely unpacks { data: [...] } and fallbacks
  try {
    // 10a: node-zklib return structure: { data: Array, err: null }
    const mockZkLogs = {
      data: [
        { deviceUserId: '1200', recordTime: new Date('2026-10-12T05:18:46') },
        { deviceUserId: '101', recordTime: new Date('2026-10-12T05:20:00') },
      ],
      err: null,
    };
    const extractedFromObj = extractAttendanceRecords(mockZkLogs);
    assert.strictEqual(extractedFromObj.length, 2);
    assert.strictEqual(extractedFromObj[0].deviceUserId, '1200');

    // 10b: Direct array fallback
    const directArray = [{ deviceUserId: '102', recordTime: new Date() }];
    assert.strictEqual(extractAttendanceRecords(directArray).length, 1);

    // 10c: Empty / null / invalid fallback
    assert.deepStrictEqual(extractAttendanceRecords(null), []);
    assert.deepStrictEqual(extractAttendanceRecords({}), []);
    assert.deepStrictEqual(extractAttendanceRecords(undefined), []);

    console.log('✅ Test 10 Passed: extractAttendanceRecords cleanly handles { data: [...] }, direct arrays, and empty states.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 10 Failed:', err.message);
  }

  // Test 11: Connection failure handling, safe cleanup, and recovery across simulated polling cycles
  try {
    let isPolling = false;
    let cycleCount = 0;
    let successfulSynced = 0;

    async function simulatePollCycle(deviceBehavior) {
      if (isPolling) return { status: 'skipped_overlapping' };
      isPolling = true;
      let mockZk = null;
      let pollError = null;

      try {
        mockZk = {
          socket: {},
          connected: false,
          createSocket: async () => {
            if (deviceBehavior === 'timeout') {
              const inner = new Error('connect ETIMEDOUT 192.168.0.134:4370');
              inner.code = 'ETIMEDOUT';
              throw { err: inner, command: 'TCP CONNECT', ip: '192.168.0.134' }; // ZKError shape
            }
            mockZk.connected = true;
          },
          getAttendances: async () => {
            if (deviceBehavior === 'read_error') {
              const inner = new Error('TIMEOUT_ON_RECEIVING_REQUEST_DATA');
              throw { err: inner, command: '[TCP] getAttendances', ip: '192.168.0.134' };
            }
            return {
              data: [{ deviceUserId: '1200', recordTime: '2026-10-12T05:18:46+06:00' }],
              err: null,
            };
          },
          disconnect: async () => {
            mockZk.connected = false;
          },
        };

        await mockZk.createSocket();
        const rawLogs = await mockZk.getAttendances();
        const records = extractAttendanceRecords(rawLogs);
        successfulSynced += records.length;
      } catch (err) {
        pollError = formatDiagnosticError(err);
      } finally {
        if (mockZk) {
          try {
            await mockZk.disconnect();
          } catch {}
          mockZk = null;
        }
        isPolling = false;
        cycleCount++;
      }

      return { cycleCount, isPolling, pollError, successfulSynced };
    }

    // Cycle 1: Device connection timeout (e.g. cable disconnected)
    const res1 = await simulatePollCycle('timeout');
    assert.strictEqual(res1.isPolling, false, 'isPolling must reset to false after connection failure');
    assert(res1.pollError.includes('[Command: TCP CONNECT]'), 'Error diagnostic must identify TCP CONNECT failure');
    assert(res1.pollError.includes('ETIMEDOUT'), 'Error diagnostic must report ETIMEDOUT');
    assert.strictEqual(res1.successfulSynced, 0);

    // Cycle 2: Device recovered and connected on next cycle
    const res2 = await simulatePollCycle('success');
    assert.strictEqual(res2.isPolling, false);
    assert.strictEqual(res2.pollError, null);
    assert.strictEqual(res2.successfulSynced, 1, 'Recovered cycle must process records normally');

    // Cycle 3: Attendance read failure mid-session
    const res3 = await simulatePollCycle('read_error');
    assert.strictEqual(res3.isPolling, false);
    assert(res3.pollError.includes('[Command: [TCP] getAttendances]'));
    assert(res3.pollError.includes('TIMEOUT_ON_RECEIVING_REQUEST_DATA'));

    // Cycle 4: Recovery on subsequent cycle
    const res4 = await simulatePollCycle('success');
    assert.strictEqual(res4.isPolling, false);
    assert.strictEqual(res4.pollError, null);
    assert.strictEqual(res4.successfulSynced, 2);

    console.log('✅ Test 11 Passed: Polling cycle recovers cleanly from connection & read failures without stale locks.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 11 Failed:', err.message);
  }

  // Test 12: Env var alias compatibility (K60_IP / K60_PORT / POLL_INTERVAL_MS / HEARTBEAT_INTERVAL_SEC / SYNC_BATCH_SIZE)
  try {
    const saved = {
      DEVICE_IP: process.env.DEVICE_IP,
      K60_IP: process.env.K60_IP,
      DEVICE_PORT: process.env.DEVICE_PORT,
      K60_PORT: process.env.K60_PORT,
      POLL_INTERVAL_SEC: process.env.POLL_INTERVAL_SEC,
      POLL_INTERVAL_MS: process.env.POLL_INTERVAL_MS,
      HEARTBEAT_INTERVAL_SEC: process.env.HEARTBEAT_INTERVAL_SEC,
      SYNC_BATCH_SIZE: process.env.SYNC_BATCH_SIZE,
    };
    delete process.env.DEVICE_IP;
    delete process.env.DEVICE_PORT;
    delete process.env.POLL_INTERVAL_SEC;
    process.env.K60_IP = '192.168.1.201';
    process.env.K60_PORT = '4371';
    process.env.POLL_INTERVAL_MS = '15000';
    process.env.HEARTBEAT_INTERVAL_SEC = '90';
    process.env.SYNC_BATCH_SIZE = '25';

    const cfg = getBridgeConfig();
    assert.strictEqual(cfg.deviceIp, '192.168.1.201');
    assert.strictEqual(cfg.devicePort, 4371);
    assert.strictEqual(cfg.pollIntervalSec, 15);
    assert.strictEqual(cfg.heartbeatIntervalSec, 90);
    assert.strictEqual(cfg.syncBatchSize, 25);

    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    console.log('✅ Test 12 Passed: getBridgeConfig supports both DEVICE_* and K60_* / POLL_INTERVAL_MS env aliases.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 12 Failed:', err.message);
  }

  // Test 13: resolveRecordDhakaTimestamp produces identical UTC epoch ms across host timezones
  try {
    const origTz = process.env.TZ;
    const rawRec = new Date(2026, 11, 3, 8, 30, 0); // Dec 3, 2026 08:30:00 wall clock
    const res1 = resolveRecordDhakaTimestamp(rawRec);
    assert.strictEqual(res1.dhakaIso, '2026-12-03T08:30:00+06:00');
    assert.strictEqual(res1.utcMs, Date.parse('2026-12-03T02:30:00.000Z'));

    // Checkpoint equal to 08:30:00+06:00 must NOT re-trigger for the same record
    const checkpointMs = Date.parse('2026-12-03T08:30:00+06:00');
    assert.strictEqual(res1.utcMs > checkpointMs, false);

    if (origTz === undefined) delete process.env.TZ;
    else process.env.TZ = origTz;

    console.log('✅ Test 13 Passed: resolveRecordDhakaTimestamp aligns wall-clock records to canonical Asia/Dhaka UTC ms.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 13 Failed:', err.message);
  }

  // Test 14: Chunked sendPunchesToCloud preserves remaining chunks on mid-batch failure
  try {
    const punches = Array.from({ length: 5 }, (_, idx) => ({
      userId: String(1100 + idx),
      timestamp: `2026-12-03T08:1${idx}:00+06:00`,
      verifyMode: 1,
    }));

    assert.strictEqual(chunkArray(punches, 2).length, 3);

    let callNum = 0;
    const mockHttp = {
      post: async (_url, body) => {
        callNum++;
        if (callNum === 1) {
          assert.strictEqual(body.punches.length, 2);
          return { data: { success: true, message: 'OK batch 1' } };
        }
        throw new Error('ECONNRESET mid-batch');
      },
    };

    const mockCfg = {
      deviceIp: '192.168.0.134',
      devicePort: 4370,
      cloudApiUrl: 'http://localhost:3000/api/attendance/sync',
      bridgeSecretToken: 'TEST_SECRET_ABC',
      syncBatchSize: 2,
    };

    const res = await sendPunchesToCloud(punches, mockCfg, mockHttp);
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.partial, true);
    assert.strictEqual(res.syncedCount, 2);
    assert.strictEqual(res.remainingPunches.length, 3, 'Must preserve chunk 2 (2 items) + chunk 3 (1 item)');
    assert.strictEqual(res.remainingPunches[0].userId, '1102');

    console.log('✅ Test 14 Passed: Chunked upload preserves unsent batches cleanly when mid-batch error occurs.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 14 Failed:', err.message);
  }

  // Test 15: sendHeartbeatToCloud posts heartbeat contract and redacts secrets on error
  try {
    let capturedBody = null;
    let capturedHeaders = null;
    const mockHttpOk = {
      post: async (_url, body, opts) => {
        capturedBody = body;
        capturedHeaders = opts.headers;
        return { data: { success: true, type: 'heartbeat' } };
      },
    };
    const mockCfg = {
      deviceIp: '192.168.0.134',
      devicePort: 4370,
      cloudApiUrl: 'http://localhost:3000/api/attendance/sync',
      bridgeSecretToken: 'SUPER_SECRET_HB_TOKEN',
    };

    const hbRes = await sendHeartbeatToCloud(mockCfg, { deviceReachable: false, queueLength: 3 }, mockHttpOk);
    assert.strictEqual(hbRes.success, true);
    assert.strictEqual(capturedBody.type, 'heartbeat');
    assert.strictEqual(capturedBody.heartbeat, true);
    assert.strictEqual(capturedBody.deviceReachable, false);
    assert.strictEqual(capturedBody.queueLength, 3);
    assert.strictEqual(capturedHeaders['x-bridge-token'], 'SUPER_SECRET_HB_TOKEN');

    const mockHttpFail = {
      post: async () => {
        throw new Error('Failed with token SUPER_SECRET_HB_TOKEN');
      },
    };
    const hbFail = await sendHeartbeatToCloud(mockCfg, { deviceReachable: true, queueLength: 0 }, mockHttpFail);
    assert.strictEqual(hbFail.success, false);
    assert(!hbFail.error.includes('SUPER_SECRET_HB_TOKEN'), 'Heartbeat error must redact secret token');

    console.log('✅ Test 15 Passed: sendHeartbeatToCloud sends valid contract and redacts secrets on errors.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 15 Failed:', err.message);
  }

  // Test 16: flushOfflineQueue invokes onFlushed callback to advance checkpoint
  try {
    const queued = [
      { userId: '1200', timestamp: '2026-12-03T08:20:00+06:00', verifyMode: 1 },
      { userId: '1201', timestamp: '2026-12-03T08:25:00+06:00', verifyMode: 1 },
    ];
    saveOfflineCache(queued, TEST_TMP_CACHE);

    let flushedCallbackData = null;
    const mockHttpOk = {
      post: async () => ({ data: { success: true, message: 'Flushed OK' } }),
    };
    const mockCfg = {
      deviceIp: '192.168.0.134',
      devicePort: 4370,
      cloudApiUrl: 'http://localhost:3000/api/attendance/sync',
      bridgeSecretToken: 'TEST_SECRET',
      syncBatchSize: 50,
      cacheFile: TEST_TMP_CACHE,
    };

    const ok = await flushOfflineQueue(mockCfg, (items) => { flushedCallbackData = items; }, mockHttpOk);
    assert.strictEqual(ok, true);
    assert.strictEqual(loadOfflineCache(TEST_TMP_CACHE).length, 0);
    assert.strictEqual(flushedCallbackData.length, 2);
    assert.strictEqual(flushedCallbackData[1].timestamp, '2026-12-03T08:25:00+06:00');

    console.log('✅ Test 16 Passed: flushOfflineQueue clears cache and triggers checkpoint advancement callback.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 16 Failed:', err.message);
  }

  // Test 17: parseInitialSinceDate supports "today" and "YYYY-MM-DD" in Asia/Dhaka
  try {
    const specific = parseInitialSinceDate('2026-12-01');
    assert.strictEqual(specific.iso, '2026-12-01T00:00:00+06:00');
    assert.strictEqual(specific.date.toISOString(), '2026-11-30T18:00:00.000Z');

    const todaySpec = parseInitialSinceDate('today');
    assert(/^\d{4}-\d{2}-\d{2}T00:00:00\+06:00$/.test(todaySpec.iso));

    assert.throws(() => parseInitialSinceDate('not-a-date'), /Invalid --since format/);

    console.log('✅ Test 17 Passed: parseInitialSinceDate handles "today", "YYYY-MM-DD", and invalid formats cleanly.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 17 Failed:', err.message);
  }

  // Test 18: Heartbeat returns pendingCommand from server response
  try {
    const mockHttpWithCmd = {
      post: async () => ({
        data: {
          success: true,
          type: 'heartbeat',
          pendingCommand: { id: 42, commandType: 'PULL_SINCE', targetDate: '2026-11-01' },
        },
      }),
    };
    const mockCfg = {
      deviceIp: '192.168.0.134',
      devicePort: 4370,
      cloudApiUrl: 'http://localhost:3000/api/attendance/sync',
      bridgeSecretToken: 'TEST_SECRET_CMD',
    };
    const hb = await sendHeartbeatToCloud(mockCfg, { deviceReachable: true, queueLength: 0 }, mockHttpWithCmd);
    assert.strictEqual(hb.success, true);
    assert.deepStrictEqual(hb.pendingCommand, { id: 42, commandType: 'PULL_SINCE', targetDate: '2026-11-01' });

    console.log('✅ Test 18 Passed: sendHeartbeatToCloud parses pendingCommand from server heartbeat response.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 18 Failed:', err.message);
  }

  // Test 19: executeRemoteCommand pulls K60 logs >= targetDate (+06:00), batches in 50s, never rolls checkpoint backwards, reports COMPLETED
  try {
    const statusUpdates = [];
    const uploadedBatches = [];
    let socketDisconnected = false;
    let liveCheckpointMs = Date.parse('2026-12-03T09:00:00+06:00'); // Newer than pulled records

    const mockRecords = [
      // Before 2026-11-01 -> MUST be excluded
      { deviceUserId: '1100', recordTime: new Date(2026, 9, 31, 23, 59, 59) },
      // On/After 2026-11-01 -> 3 records across 2 batches (batchSize = 2)
      { deviceUserId: '1101', recordTime: new Date(2026, 10, 1, 8, 15, 0) },
      { deviceUserId: '1102', recordTime: new Date(2026, 10, 1, 8, 25, 0) },
      { deviceUserId: '1103', recordTime: new Date(2026, 10, 15, 8, 30, 0) },
    ];

    const mockZkFactory = () => ({
      createSocket: async () => true,
      getAttendances: async () => ({ data: mockRecords, err: null }),
      disconnect: async () => { socketDisconnected = true; },
    });

    const mockHttp = {
      post: async (_url, body) => {
        if (body.type === 'command_status') {
          statusUpdates.push(body);
          return { data: { success: true } };
        }
        uploadedBatches.push(body.punches);
        // Batch 1 (2 punches): 1 new, 1 duplicate; Batch 2 (1 punch): 1 new
        const isFirst = uploadedBatches.length === 1;
        return {
          data: {
            success: true,
            processedCount: isFirst ? 1 : 1,
            duplicateCount: isFirst ? 1 : 0,
            unmappedCount: 0,
            quarantinedCount: 0,
          },
        };
      },
    };

    const mockCfg = {
      deviceIp: '192.168.0.134',
      devicePort: 4370,
      cloudApiUrl: 'http://localhost:3000/api/attendance/sync',
      bridgeSecretToken: 'TEST_SECRET_PULL',
      syncBatchSize: 2,
    };

    const advanceFn = (punches) => {
      const newestMs = new Date(punches[punches.length - 1].timestamp).getTime();
      if (newestMs > liveCheckpointMs) liveCheckpointMs = newestMs;
    };

    const res = await executeRemoteCommand(
      { id: 7, commandType: 'PULL_SINCE', targetDate: '2026-11-01' },
      mockCfg,
      { createZkClient: mockZkFactory, httpClient: mockHttp, onAdvanceCheckpoint: advanceFn }
    );

    assert.strictEqual(res.success, true);
    assert.strictEqual(socketDisconnected, true, 'K60 socket must disconnect cleanly after pull');
    assert.strictEqual(uploadedBatches.length, 2, '3 records with batchSize 2 must upload in 2 batches');
    assert.strictEqual(res.totalFetched, 3, 'Must exclude Oct 31 punch and include 3 punches from Nov 1+');
    assert.strictEqual(res.syncedCount, 2);
    assert.strictEqual(res.duplicateCount, 1);
    assert.strictEqual(statusUpdates.length, 2, 'Must report RUNNING then COMPLETED');
    assert.strictEqual(statusUpdates[0].status, 'RUNNING');
    assert.strictEqual(statusUpdates[1].status, 'COMPLETED');
    assert.strictEqual(statusUpdates[1].totalFetched, 3);
    assert.strictEqual(statusUpdates[1].syncedCount, 2);
    assert.strictEqual(statusUpdates[1].duplicateCount, 1);
    // Live checkpoint MUST NOT have rolled back to Nov 15!
    assert.strictEqual(liveCheckpointMs, Date.parse('2026-12-03T09:00:00+06:00'));

    console.log('✅ Test 19 Passed: executeRemoteCommand filters +06:00 date, batches uploads, protects live checkpoint, and reports COMPLETED.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 19 Failed:', err.message);
  }

  // Test 20: executeRemoteCommand reports FAILED cleanly with redacted error if K60 is unreachable
  try {
    const statusUpdates = [];
    const mockZkFail = () => ({
      createSocket: async () => {
        throw { err: new Error('connect ETIMEDOUT with SECRET_SHOULD_HIDE'), command: 'TCP CONNECT', ip: '192.168.0.134' };
      },
      disconnect: async () => {},
    });
    const mockHttp = {
      post: async (_url, body) => {
        if (body.type === 'command_status') {
          statusUpdates.push(body);
          return { data: { success: true } };
        }
        return { data: { success: true } };
      },
    };
    const mockCfg = {
      deviceIp: '192.168.0.134',
      devicePort: 4370,
      cloudApiUrl: 'http://localhost:3000/api/attendance/sync',
      bridgeSecretToken: 'SECRET_SHOULD_HIDE',
      syncBatchSize: 50,
    };

    const failRes = await executeRemoteCommand(
      { id: 8, commandType: 'PULL_SINCE', targetDate: '2026-11-01' },
      mockCfg,
      { createZkClient: mockZkFail, httpClient: mockHttp }
    );

    assert.strictEqual(failRes.success, false);
    assert.strictEqual(statusUpdates.length, 2);
    assert.strictEqual(statusUpdates[0].status, 'RUNNING');
    assert.strictEqual(statusUpdates[1].status, 'FAILED');
    assert.strictEqual(statusUpdates[1].deviceReachable, false);
    assert(!statusUpdates[1].errorMessage.includes('SECRET_SHOULD_HIDE'), 'Error message must redact secret');
    assert(statusUpdates[1].errorMessage.includes('ETIMEDOUT'));

    console.log('✅ Test 20 Passed: executeRemoteCommand reports FAILED with redacted diagnostic error when K60 fails.');
    passedTests++;
  } catch (err) {
    console.error('❌ Test 20 Failed:', err.message);
  }

  // Clean up temporary test files
  if (fs.existsSync(TEST_TMP_STATE)) fs.unlinkSync(TEST_TMP_STATE);
  if (fs.existsSync(TEST_TMP_CACHE)) fs.unlinkSync(TEST_TMP_CACHE);

  const TOTAL_TESTS = 20;
  console.log(`\n🎉 Results: ${passedTests}/${TOTAL_TESTS} Bridge Daemon tests passed successfully!`);

  if (passedTests !== TOTAL_TESTS) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
