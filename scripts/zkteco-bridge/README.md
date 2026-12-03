# ZKTeco K60 Live Sync Bridge Agent (YWCA Nursery School)

Lightweight Windows PC agent that polls the physical **ZKTeco K60** device over the school LAN (`TCP 4370`) and syncs live attendance punches + health heartbeats securely to the cloud web app.

---

## 1. School PC Requirements
* **OS:** **Windows 10 or Windows 11 (64-bit)** *(Note: Windows 7 is NOT supported by Node.js v18/v20 LTS)*.
* **Runtime:** Official 64-bit **Node.js v20 LTS** (or v18 LTS) installed **system-wide** into `C:\Program Files\nodejs\node.exe` from https://nodejs.org *(do NOT use user-profile/nvm installs when running as a Windows SYSTEM service)*.
* **Network:** School PC and ZKTeco K60 connected to the same LAN/router subnet + active internet access to the live website.

---

## 2. Quick 4-Step Setup on School PC (John Da's PC)

### Step 1: Copy Bridge Folder
Extract `ywca-k60-bridge.zip` to a permanent system path such as:
`C:\ywca-k60-bridge`

### Step 2: Configure `.env`
1. Open the live school dashboard ➔ **Settings ➔ Biometric Device** and click **Copy Template**.
2. Create `C:\ywca-k60-bridge\.env` (or copy `.env.example` to `.env`) and paste the template.
3. Replace `PASTE_YOUR_VPS_SECRET_HERE` with the exact `BIOMETRIC_SYNC_SECRET` copied directly from your server `.env` in aaPanel:
   ```env
   DEVICE_IP=192.168.0.134
   DEVICE_PORT=4370
   POLL_INTERVAL_SEC=10
   HEARTBEAT_INTERVAL_SEC=30
   SYNC_BATCH_SIZE=50
   CLOUD_API_URL=https://ywca.codenextit.com/api/attendance/sync
   BIOMETRIC_SYNC_SECRET=PASTE_YOUR_VPS_SECRET_HERE
   ALLOW_EXTERNAL_API=true
   ```

### Step 3: Run Pre-Flight Connection Check (Read-Only)
Double-click **`check_connection.bat`** (or run `npm run check`):
* Automatically installs packages (`npm install --omit=dev`) on first run.
* Verifies OS + Node.js version.
* Tests ZKTeco K60 LAN connection (`192.168.0.134:4370`) and prints user/log counters without modifying the machine.
* Tests Cloud HTTPS connection and `BIOMETRIC_SYNC_SECRET` authentication via read-only `GET /api/attendance/sync`.

### Step 4: Test & Enable 24/7 Direct `node.exe` Auto-Start
1. **Optional First-Day Catch-Up:** To sync punches already taken earlier today, run in Command Prompt:
   ```bat
   node bridge.js --since today --once
   ```
   *(Or for missed days, e.g. `node bridge.js --since 2026-12-01 --once`.)*
2. **Test Foreground Live Sync:** Double-click **`start_bridge.bat`**, scan one finger on K60, confirm it appears live on the dashboard, then press `Ctrl+C`.
3. **Install 24/7 Background Service:** Right-click **`install_autostart.bat`** ➔ **Run as administrator**.
   * Registers Windows Task Scheduler task `YWCA_K60_Attendance_Bridge` running **`node.exe bridge.js` directly** under `NT AUTHORITY\SYSTEM` (`AtStartup`).
   * Zero VBScript files (no Windows Defender false positives) and zero console popups.
   * Starts automatically at PC boot (even before Windows login) and auto-restarts within 1 minute on failure.
   * Sends a cloud health heartbeat every 30 seconds so the Live Dashboard shows **K60 Bridge: Live Online** and automatically executes any **Remote Historical Pull** queued from the web dashboard (no AnyDesk needed!).

---

## 3. Useful Operations & Troubleshooting
* **View Live Logs:** Double-click **`view_logs.bat`** (daily logs are saved in `logs\bridge-YYYY-MM-DD.log`, auto-cleaned after 14 days).
* **Offline Resilience:** If school internet disconnects, punches are stored safely in `offline_punches.json` and automatically uploaded in exact chronological order when internet returns.
* **Read-Only Hardware Backup:** Run `npm run backup` to save a verified SHA-256 JSON backup in `backups/`.
* **Remove Auto-Start:** Right-click **`uninstall_autostart.bat`** ➔ **Run as administrator**.
