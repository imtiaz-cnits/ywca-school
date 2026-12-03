/**
 * YWCA Nursery School - School PC Pre-Flight Diagnostic Tool
 *
 * Strictly READ-ONLY verification before turning on live sync:
 *   1. Checks Windows OS & Node.js runtime compatibility
 *   2. Validates .env configuration (never prints secret token)
 *   3. Tests LAN TCP 4370 + ZKTeco K60 getInfo() hardware counters
 *   4. Tests Cloud HTTPS endpoint & x-bridge-token via GET /api/attendance/sync
 *
 * Usage:
 *   node check_setup.js
 *   node check_setup.js --skip-device   (test config + cloud only, e.g. off-site)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const axios = require('axios');
const ZKLib = require('node-zklib');
const { getBridgeConfig, formatDiagnosticError } = require('./bridge');

async function runDiagnostics() {
  const args = process.argv.slice(2);
  const skipDevice = args.includes('--skip-device');

  console.log('================================================================');
  console.log('   YWCA School - K60 Live Bridge Pre-Flight Diagnostic Check    ');
  console.log('================================================================\n');

  let allPassed = true;

  // 1. OS & Node.js Check
  console.log('[1/4] Checking PC Operating System & Node.js Runtime...');
  const nodeVersion = process.version;
  const majorNode = parseInt(nodeVersion.replace(/^v/, '').split('.')[0], 10);
  const platform = os.platform();
  const release = os.release();

  console.log(`      • OS / Host : ${os.hostname()} (${platform} ${release})`);
  console.log(`      • Node.js   : ${nodeVersion}`);

  if (platform === 'win32' && release.startsWith('6.1')) {
    console.error('      ❌ FAIL: Windows 7 detected! Official Node.js v18+ is unsupported on Windows 7.');
    console.error('         Action: Use a Windows 10 or Windows 11 (64-bit) PC.');
    allPassed = false;
  } else if (majorNode < 18) {
    console.warn(`      ⚠️ WARN: Node.js ${nodeVersion} detected. Recommended: Node.js v18 LTS or v20 LTS.`);
  } else {
    console.log('      ✅ PASS: OS and Node.js runtime are fully compatible.\n');
  }

  // 2. Configuration & .env Validation
  console.log('[2/4] Checking .env Configuration & Safety Guards...');
  const localEnvPath = path.join(__dirname, '.env');
  const rootEnvPath = path.join(__dirname, '../../.env');
  if (fs.existsSync(localEnvPath)) {
    console.log(`      • Active .env: ${localEnvPath}`);
  } else if (fs.existsSync(rootEnvPath)) {
    console.log(`      • Active .env: ${rootEnvPath} (repo root fallback)`);
  } else {
    console.warn('      ⚠️ Notice: No local .env file found. Copy .env.example to .env first.');
  }

  let config;
  try {
    config = getBridgeConfig();
    const maskedSecret =
      config.bridgeSecretToken.length > 8
        ? `${config.bridgeSecretToken.slice(0, 4)}****${config.bridgeSecretToken.slice(-4)}`
        : '********';
    console.log(`      • K60 Target     : ${config.deviceIp}:${config.devicePort}`);
    console.log(`      • Cloud Sync URL : ${config.cloudApiUrl}`);
    console.log(`      • External API   : ${config.allowExternalApi ? 'ALLOWED' : 'LOCAL ONLY'}`);
    console.log(`      • Bridge Secret  : ${maskedSecret} (loaded safely)`);
    console.log(`      • Poll / HB      : ${config.pollIntervalSec}s / ${config.heartbeatIntervalSec}s`);
    console.log('      ✅ PASS: Configuration is valid.\n');
  } catch (err) {
    console.error(`      ❌ FAIL: ${err.message}\n`);
    allPassed = false;
    printSummary(false);
    process.exit(1);
  }

  // 3. Physical K60 LAN Test (Read-Only getInfo)
  console.log('[3/4] Testing Physical ZKTeco K60 LAN Connection (Read-Only)...');
  if (skipDevice) {
    console.log('      ⏭️ SKIPPED (--skip-device flag set).\n');
  } else {
    let zk = null;
    try {
      zk = new ZKLib(config.deviceIp, config.devicePort, 10000, 4000);
      await zk.createSocket();
      const info = await zk.getInfo();
      console.log(`      • Users on K60   : ${info.userCounts ?? 'Unknown'}`);
      console.log(`      • Punch Logs     : ${info.logCounts ?? 'Unknown'} / ${info.logCapacity ?? 'Unknown'}`);
      console.log('      ✅ PASS: ZKTeco K60 is reachable on LAN port 4370.\n');
    } catch (err) {
      const diag = formatDiagnosticError(err, config.bridgeSecretToken);
      console.error(`      ❌ FAIL: Could not reach K60 at ${config.deviceIp}:${config.devicePort}`);
      console.error(`         Detail: ${diag}`);
      console.error('         Fix Checklist:');
      console.error(`         1) Run: ping ${config.deviceIp}`);
      console.error('         2) Ensure PC and K60 are connected to the same school router/subnet.');
      console.error('         3) Verify K60 Menu -> Comm. -> Ethernet IP matches DEVICE_IP in .env.\n');
      allPassed = false;
    } finally {
      if (zk) {
        try { await zk.disconnect(); } catch {}
        try {
          if (zk.zklibTcp && zk.zklibTcp.socket) zk.zklibTcp.socket.destroy();
          if (zk.zklibUdp && zk.zklibUdp.socket) zk.zklibUdp.socket.close();
        } catch {}
      }
    }
  }

  // 4. Cloud HTTPS & Authentication Test (Read-Only GET)
  console.log('[4/4] Testing Live Cloud Endpoint & Bridge Token Auth (Read-Only GET)...');
  try {
    const res = await axios.get(config.cloudApiUrl, {
      headers: {
        'x-bridge-token': config.bridgeSecretToken,
      },
      timeout: 15000,
    });
    if (res.data && res.data.success) {
      console.log(`      • Cloud Status   : HTTP ${res.status} OK`);
      console.log(`      • Server Time    : ${res.data.serverTimeDhaka || res.data.serverTimeUtc || 'OK'}`);
      console.log('      ✅ PASS: Cloud endpoint and secret token authenticated successfully!\n');
    } else {
      console.error(`      ❌ FAIL: Unexpected cloud response: ${JSON.stringify(res.data)}\n`);
      allPassed = false;
    }
  } catch (err) {
    const status = err.response?.status;
    const msg = err.response?.data?.message || formatDiagnosticError(err, config.bridgeSecretToken);
    console.error(`      ❌ FAIL: Cloud auth/connection failed${status ? ` (HTTP ${status})` : ''}`);
    console.error(`         Detail: ${msg}`);
    if (status === 401) {
      console.error('         Fix: BIOMETRIC_SYNC_SECRET in this PC .env does NOT match the live server .env!');
    } else if (status === 405) {
      console.error('         Fix: Live server needs latest code deploy (GET /api/attendance/sync health route).');
    } else {
      console.error('         Fix: Verify internet access, HTTPS SSL certificate, and CLOUD_API_URL in .env.');
    }
    console.log('');
    allPassed = false;
  }

  printSummary(allPassed);
  process.exit(allPassed ? 0 : 1);
}

function printSummary(ok) {
  console.log('================================================================');
  if (ok) {
    console.log('  🎉 ALL CHECKS PASSED! Ready for live sync.');
    console.log('  Next Steps:');
    console.log('    • Test foreground sync : double-click start_bridge.bat');
    console.log('    • Catch up today logs  : node bridge.js --since today');
    console.log('    • Enable 24/7 startup  : double-click install_autostart.bat');
  } else {
    console.log('  ⚠️ SOME CHECKS FAILED. Please resolve the items above and re-run.');
  }
  console.log('================================================================');
}

runDiagnostics().catch((err) => {
  console.error('Diagnostic fatal error:', err.message);
  process.exit(1);
});
