/**
 * Builds a clean, standalone deployment folder for John Da's School PC
 * at: scripts/zkteco-bridge/dist/ywca-k60-bridge/
 *
 * Includes ONLY the production runtime files needed on the school PC
 * (zero Next.js source code, zero database dumps, zero dev secrets).
 */

const fs = require('fs');
const path = require('path');

const SRC_DIR = __dirname;
const DIST_DIR = path.join(__dirname, 'dist', 'ywca-k60-bridge');

const FILES_TO_BUNDLE = [
  'bridge.js',
  'backup_k60.js',
  'check_setup.js',
  'package.json',
  'package-lock.json',
  '.env.example',
  'README.md',
  'check_connection.bat',
  'start_bridge.bat',
  'install_autostart.bat',
  'uninstall_autostart.bat',
  'view_logs.bat',
];

function buildPackage() {
  if (fs.existsSync(DIST_DIR)) {
    fs.rmSync(DIST_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(DIST_DIR, { recursive: true });

  let copied = 0;
  for (const file of FILES_TO_BUNDLE) {
    const srcPath = path.join(SRC_DIR, file);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Missing required file for PC package: ${file}`);
    }
    fs.copyFileSync(srcPath, path.join(DIST_DIR, file));
    copied++;
  }

  console.log('================================================================');
  console.log('  ✅ Standalone School PC Bridge Package Built Successfully!');
  console.log(`  📁 Folder : ${DIST_DIR}`);
  console.log(`  📄 Files  : ${copied} production files bundled (no secrets included)`);
  console.log('================================================================');
  console.log('  Deployment Steps for John Da\'s PC:');
  console.log('    1. Copy "ywca-k60-bridge" folder to C:\\ywca-k60-bridge');
  console.log('    2. Copy .env.example -> .env and fill live CLOUD_API_URL + BIOMETRIC_SYNC_SECRET');
  console.log('    3. Double-click check_connection.bat (installs deps + checks K60 & Cloud)');
  console.log('    4. Double-click install_autostart.bat (enables silent 24/7 Windows Task Scheduler)');
}

buildPackage();
