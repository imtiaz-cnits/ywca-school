'use client';

import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Fingerprint,
  RefreshCw,
  Send,
  ShieldAlert,
  Wifi,
  WifiOff,
} from 'lucide-react';
import Link from 'next/link';
import React, { useEffect, useState } from 'react';
import { toast } from 'sonner';

interface LivePunchItem {
  id: number;
  biometricUserId: string;
  punchTime: string;
  processed: boolean;
  personName: string;
  personType: 'EMPLOYEE' | 'STUDENT' | 'QUARANTINED' | 'UNMAPPED';
  personCode: string | null;
  designation: string | null;
  formattedDate: string;
  formattedTime12h: string;
  formattedDateTime: string;
}

interface BiometricDeviceHealth {
  name: string;
  ipAddress: string;
  port: number;
  health: 'ONLINE' | 'DEVICE_OFFLINE' | 'OFFLINE';
  healthLabel: string;
  lastSyncDhaka: string | null;
  minutesSinceLastSync: number | null;
}

export default function LivePunchMonitorPage() {
  const [punches, setPunches] = useState<LivePunchItem[]>([]);
  const [device, setDevice] = useState<BiometricDeviceHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);

  // Punch Simulator state for testing (routes securely through admin session API)
  const [simUserId, setSimUserId] = useState('');
  const [simLoading, setSimLoading] = useState(false);

  const fetchPunches = async () => {
    try {
      const res = await fetch('/api/dashboard/summary', { cache: 'no-store' });
      const data = await res.json();
      if (data.success) {
        setPunches(data.recentPunches || []);
        setDevice(data.biometricDevice || data.stats?.biometricDevice || null);
      }
    } catch {
      // ignore transient network glitches during polling
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchPunches();
    if (!autoRefresh) return;
    const interval = setInterval(fetchPunches, 5000); // 5s poll
    return () => clearInterval(interval);
  }, [autoRefresh]);

  const handleSimulatePunch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!simUserId.trim()) {
      toast.error('Please enter a Biometric User ID');
      return;
    }

    setSimLoading(true);
    try {
      const res = await fetch('/api/settings/biometric', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'simulate_punch',
          userId: simUserId.trim(),
          timestamp: new Date().toISOString(),
        }),
      });

      const data = await res.json();
      if (data.success) {
        toast.success(data.message || `Punch recorded for User ID: ${simUserId}`);
        setSimUserId('');
        fetchPunches();
      } else {
        toast.error(data.message || 'Sync failed');
      }
    } catch (error: any) {
      toast.error(error.message || 'Network error');
    } finally {
      setSimLoading(false);
    }
  };

  const health = device?.health || 'OFFLINE';

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Fingerprint className="w-5 h-5 text-indigo-600" />
            Live ZKTeco K60 Biometric Punch Monitor
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Real-time feed of punches synced from the school gate ZKTeco K60 device (Asia/Dhaka).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Live Bridge Health Pill */}
          <Link
            href="/settings/biometric"
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-colors ${
              health === 'ONLINE'
                ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                : health === 'DEVICE_OFFLINE'
                  ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-300'
                  : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300'
            }`}
          >
            {health === 'ONLINE' ? (
              <Wifi className="w-3.5 h-3.5" />
            ) : health === 'DEVICE_OFFLINE' ? (
              <AlertTriangle className="w-3.5 h-3.5" />
            ) : (
              <WifiOff className="w-3.5 h-3.5" />
            )}
            {device?.healthLabel || 'Bridge Offline'}
          </Link>

          <div className="flex items-center gap-2 bg-white dark:bg-slate-900 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 text-xs">
            <input
              type="checkbox"
              id="autoRefresh"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              className="rounded text-indigo-600"
            />
            <label htmlFor="autoRefresh" className="text-slate-600 dark:text-slate-400 font-medium">
              Auto-Refresh (5s)
            </label>
          </div>
          <button
            onClick={fetchPunches}
            className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 hover:text-indigo-600 shadow-sm"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Live Punches Stream */}
        <div className="lg:col-span-2 bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-6 shadow-sm">
          <div className="flex items-center justify-between mb-4 pb-3 border-b border-slate-100 dark:border-slate-800">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <span
                className={`w-2.5 h-2.5 rounded-full ${
                  health === 'ONLINE' ? 'bg-emerald-500 animate-ping' : 'bg-slate-400'
                }`}
              />
              Latest Device Punches
            </h2>
            <span className="text-xs text-slate-400">
              Showing latest {punches.length} • Last Heartbeat: {device?.lastSyncDhaka || 'Never'}
            </span>
          </div>

          <div className="space-y-3">
            {punches.length === 0 ? (
              <div className="text-center py-16 text-slate-400 text-xs">
                No biometric punches received yet. Start the bridge agent on the school PC or run a test punch.
              </div>
            ) : (
              punches.map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800 text-xs hover:border-indigo-200 dark:hover:border-indigo-800 transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-9 h-9 rounded-xl flex items-center justify-center font-bold shrink-0 ${
                        p.personType === 'EMPLOYEE' || p.personType === 'STUDENT'
                          ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600'
                          : p.personType === 'QUARANTINED'
                            ? 'bg-slate-200 dark:bg-slate-800 text-slate-500'
                            : 'bg-amber-50 dark:bg-amber-950/50 text-amber-600'
                      }`}
                    >
                      <Fingerprint className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <p className="font-bold text-slate-900 dark:text-slate-100 truncate">
                        {p.personName}
                        <span className="ml-2 font-mono text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">
                          ID: {p.biometricUserId}
                        </span>
                      </p>
                      <p className="text-[11px] text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
                        <span className="inline-flex items-center gap-1 font-mono">
                          <Clock className="w-3 h-3" />
                          {p.formattedDateTime}
                        </span>
                        {p.designation && <span>• {p.designation}</span>}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {p.personType === 'QUARANTINED' ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-semibold bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                        <ShieldAlert className="w-3 h-3" /> Quarantined
                      </span>
                    ) : p.processed ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-400">
                        <CheckCircle2 className="w-3 h-3" /> Synced
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-400">
                        <AlertTriangle className="w-3 h-3" /> Unmapped
                      </span>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Live Simulator & Hardware Info */}
        <div className="space-y-6">
          {/* Punch Simulator Card */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-6 shadow-sm">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white mb-2 flex items-center gap-2">
              <Send className="w-4 h-4 text-indigo-600" />
              Admin Test Punch Simulator
            </h2>
            <p className="text-xs text-slate-500 mb-4">
              Test end-to-end attendance sync for a Biometric User ID using server-side admin credentials.
            </p>

            <form onSubmit={handleSimulatePunch} className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Biometric User ID / Staff Code
                </label>
                <input
                  type="text"
                  value={simUserId}
                  onChange={(e) => setSimUserId(e.target.value)}
                  placeholder="e.g. 1200, 1112, STF-001"
                  required
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl font-mono text-slate-800 dark:text-slate-200 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                />
              </div>

              <button
                type="submit"
                disabled={simLoading}
                className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-xl shadow-md transition-all disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {simLoading ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Fingerprint className="w-3.5 h-3.5" />}
                Trigger Test Punch
              </button>
            </form>
          </div>

          {/* Device Setup Status */}
          <div className="bg-indigo-50/60 dark:bg-indigo-950/30 border border-indigo-100 dark:border-indigo-900/50 rounded-2xl p-5 text-xs space-y-3">
            <div className="flex items-center gap-2 text-indigo-700 dark:text-indigo-300 font-bold">
              <AlertCircle className="w-4 h-4" />
              School PC Bridge Checklist
            </div>
            <p className="text-slate-600 dark:text-slate-400 text-[11px] leading-relaxed">
              Target K60 Device:{' '}
              <code className="bg-white dark:bg-slate-900 px-1.5 py-0.5 rounded font-mono text-indigo-600">
                {device?.ipAddress || '192.168.0.134'}:{device?.port || 4370}
              </code>
            </p>
            <ol className="list-decimal list-inside space-y-1.5 text-[11px] text-slate-600 dark:text-slate-400">
              <li>Confirm school PC and K60 are on the same LAN subnet.</li>
              <li>Copy the live <code className="font-mono">.env</code> from Biometric Settings.</li>
              <li>Run <code className="font-mono">check_connection.bat</code> to verify K60 + Cloud.</li>
              <li>Run <code className="font-mono">install_autostart.bat</code> for silent 24/7 sync.</li>
            </ol>
            <Link
              href="/settings/biometric"
              className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-600 hover:text-indigo-700"
            >
              Open Biometric Configuration ➔
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
