'use client';

import {
  Activity,
  AlertTriangle,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  DownloadCloud,
  FileCode2,
  Fingerprint,
  History,
  Key,
  Loader2,
  Lock,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Terminal,
  Wifi,
  WifiOff,
  XCircle,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

interface DeviceHealth {
  id: number;
  name: string;
  ipAddress: string;
  port: number;
  status: string;
  lastSyncAt: string | null;
  lastSyncDhaka: string | null;
  minutesSinceLastSync: number | null;
  health: 'ONLINE' | 'DEVICE_OFFLINE' | 'OFFLINE';
  healthLabel: string;
}

interface BiometricApiData {
  canManage: boolean;
  device: DeviceHealth;
  config: {
    syncEndpointUrl: string;
    secretConfigured: boolean;
    secretPreview: string | null;
    timezone: string;
    staffCutoff: string;
    autoSmsEnabled: boolean;
    heartbeatIntervalSec: number;
  };
  stats: {
    todayDate: string;
    todayTotalLogs: number;
    todayProcessedLogs: number;
    todayUnmappedLogs: number;
    latestPunchUserId: string | null;
    latestPunchDhaka: string | null;
  };
}

interface BridgeCommandItem {
  id: number;
  commandType: string;
  targetDate: string;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | string;
  requestedBy: string | null;
  totalFetched: number;
  syncedCount: number;
  duplicateCount: number;
  unmappedCount: number;
  quarantinedCount: number;
  errorMessage: string | null;
  createdAtDhaka: string | null;
  startedAtDhaka: string | null;
  completedAtDhaka: string | null;
}

function shiftDateDays(yyyyMmDd: string, deltaDays: number): string {
  const [y, m, d] = yyyyMmDd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export default function BiometricSettingsPage() {
  const [data, setData] = useState<BiometricApiData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Editable device fields
  const [deviceName, setDeviceName] = useState('Main Gate K60 Device');
  const [ipAddress, setIpAddress] = useState('192.168.0.134');
  const [port, setPort] = useState('4370');
  const [formInitialized, setFormInitialized] = useState(false);

  // Remote Historical Pull state
  const [pullDate, setPullDate] = useState('');
  const [pullDateInit, setPullDateInit] = useState(false);
  const [pullSubmitting, setPullSubmitting] = useState(false);
  const [activeCommand, setActiveCommand] = useState<BridgeCommandItem | null>(null);
  const [commands, setCommands] = useState<BridgeCommandItem[]>([]);
  const prevActiveIdRef = useRef<number | null>(null);

  // Copy feedback
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const fetchCommands = useCallback(async (canManageFlag?: boolean) => {
    if (canManageFlag === false) return;
    try {
      const res = await fetch('/api/settings/biometric/command', { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json();
      if (json.success) {
        const nextActive: BridgeCommandItem | null = json.activeCommand || null;
        const nextList: BridgeCommandItem[] = json.commands || [];

        // Detect completion transition to notify admin and refresh today counters
        if (prevActiveIdRef.current !== null && !nextActive) {
          const finished = nextList.find((c) => c.id === prevActiveIdRef.current);
          if (finished?.status === 'COMPLETED') {
            toast.success(
              `Historical pull completed! New: ${finished.syncedCount}, Duplicates: ${finished.duplicateCount}`
            );
          } else if (finished?.status === 'FAILED') {
            toast.error(`Historical pull failed: ${finished.errorMessage || 'Check school PC bridge logs'}`);
          }
        }
        prevActiveIdRef.current = nextActive ? nextActive.id : null;
        setActiveCommand(nextActive);
        setCommands(nextList);
      }
    } catch {
      // ignore transient network errors
    }
  }, []);

  const fetchSettings = useCallback(
    async (silent = false) => {
      try {
        if (!silent) setLoading(true);
        const res = await fetch('/api/settings/biometric', { cache: 'no-store' });
        const json = await res.json();
        if (json.success) {
          setData(json);
          if (!formInitialized && json.device) {
            setDeviceName(json.device.name || 'Main Gate K60 Device');
            setIpAddress(json.device.ipAddress || '192.168.0.134');
            setPort(String(json.device.port || 4370));
            setFormInitialized(true);
          }
          if (!pullDateInit && json.stats?.todayDate) {
            setPullDate(`${json.stats.todayDate.slice(0, 8)}01`);
            setPullDateInit(true);
          }
          if (json.canManage) {
            fetchCommands(true);
          }
        } else if (!silent) {
          toast.error(json.message || 'Failed to load biometric settings');
        }
      } catch {
        if (!silent) toast.error('Network error loading biometric settings');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [fetchCommands, formInitialized, pullDateInit]
  );

  useEffect(() => {
    fetchSettings();
    const interval = setInterval(() => fetchSettings(true), 15000);
    return () => clearInterval(interval);
  }, [fetchSettings]);

  // Fast 5-second polling while a remote command is PENDING or RUNNING
  useEffect(() => {
    if (!data?.canManage || !activeCommand) return;
    const timer = setInterval(() => {
      fetchCommands(true);
    }, 5000);
    return () => clearInterval(timer);
  }, [data?.canManage, activeCommand, fetchCommands]);

  const handleCopy = (key: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    toast.success('Copied to clipboard');
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const handleSaveDevice = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch('/api/settings/biometric', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: deviceName.trim(),
          ipAddress: ipAddress.trim(),
          port: Number(port),
        }),
      });
      const json = await res.json();
      if (json.success) {
        toast.success('Device settings saved');
        await fetchSettings(true);
      } else {
        toast.error(json.message || 'Failed to save settings');
      }
    } catch {
      toast.error('Network error while saving device settings');
    } finally {
      setSaving(false);
    }
  };

  const handleQueueHistoricalPull = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pullDate) {
      toast.error('Please select a starting date');
      return;
    }

    setPullSubmitting(true);
    try {
      const res = await fetch('/api/settings/biometric/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          commandType: 'PULL_SINCE',
          targetDate: pullDate,
        }),
      });
      const json = await res.json();
      if (json.success) {
        toast.success(json.message || `Historical pull queued from ${pullDate}`);
        await fetchCommands(true);
      } else {
        toast.error(json.message || 'Failed to queue historical pull');
      }
    } catch {
      toast.error('Network error while queuing historical pull');
    } finally {
      setPullSubmitting(false);
    }
  };

  const apiEndpoint = data?.config?.syncEndpointUrl || '';
  const secretConfigured = data?.config?.secretConfigured ?? false;
  const secretPreview = data?.config?.secretPreview || null;
  const health = data?.device?.health || 'OFFLINE';
  const todayDate = data?.stats?.todayDate || '';

  const generatedEnvBlock = `# ZKTeco K60 Biometric Bridge Configuration (School PC)
DEVICE_IP=${ipAddress.trim() || '192.168.0.134'}
DEVICE_PORT=${port.trim() || '4370'}
POLL_INTERVAL_SEC=10
HEARTBEAT_INTERVAL_SEC=30
SYNC_BATCH_SIZE=50

# Live Cloud Sync Endpoint
CLOUD_API_URL=${apiEndpoint || 'https://your-domain.com/api/attendance/sync'}
# Copy BIOMETRIC_SYNC_SECRET directly from your VPS / aaPanel .env file:
BIOMETRIC_SYNC_SECRET=PASTE_YOUR_VPS_SECRET_HERE
ALLOW_EXTERNAL_API=true`;

  const healthStyles =
    health === 'ONLINE'
      ? {
          wrap: 'bg-emerald-50/80 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800',
          badge: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-300',
          dot: 'bg-emerald-500 animate-pulse',
          icon: <Wifi className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />,
        }
      : health === 'DEVICE_OFFLINE'
        ? {
            wrap: 'bg-amber-50/80 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800',
            badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/60 dark:text-amber-300',
            dot: 'bg-amber-500 animate-pulse',
            icon: <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400" />,
          }
        : {
            wrap: 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800',
            badge: 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300',
            dot: 'bg-rose-500',
            icon: <WifiOff className="w-5 h-5 text-rose-500" />,
          };

  const renderCommandStatusBadge = (status: string) => {
    switch (status) {
      case 'PENDING':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
            <Clock className="w-3 h-3 animate-pulse" /> PENDING
          </span>
        );
      case 'RUNNING':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-100 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
            <Loader2 className="w-3 h-3 animate-spin" /> RUNNING
          </span>
        );
      case 'COMPLETED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
            <CheckCircle2 className="w-3 h-3" /> COMPLETED
          </span>
        );
      case 'FAILED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300">
            <XCircle className="w-3 h-3" /> FAILED
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-600">
            {status}
          </span>
        );
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Fingerprint className="w-5 h-5 text-indigo-600" />
            ZKTeco K60 Biometric Device &amp; Live Sync Configuration
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Live heartbeat monitoring, remote historical log pull, and Windows PC bridge setup.
          </p>
        </div>

        <button
          onClick={() => fetchSettings()}
          className="self-start sm:self-auto flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:text-indigo-600 shadow-sm"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Status
        </button>
      </div>

      {/* Live Health Banner */}
      <div className={`rounded-2xl border p-5 shadow-sm transition-colors ${healthStyles.wrap}`}>
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 flex items-center justify-center shrink-0">
              {healthStyles.icon}
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                  {data?.device?.name || 'Main Gate K60 Device'}
                </h2>
                <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${healthStyles.badge}`}>
                  <span className={`w-2 h-2 rounded-full ${healthStyles.dot}`} />
                  {data?.device?.healthLabel || 'Checking status...'}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1.5 text-xs text-slate-600 dark:text-slate-400">
                <span>
                  LAN Target:{' '}
                  <code className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                    {data?.device?.ipAddress || '192.168.0.134'}:{data?.device?.port || 4370}
                  </code>
                </span>
                <span>
                  Last Heartbeat / Sync:{' '}
                  <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                    {data?.device?.lastSyncDhaka || 'Never connected yet'}
                  </span>
                  {data?.device?.minutesSinceLastSync !== null && data?.device?.minutesSinceLastSync !== undefined && (
                    <span className="ml-1 text-slate-500">
                      ({data.device.minutesSinceLastSync === 0 ? 'just now' : `${data.device.minutesSinceLastSync}m ago`})
                    </span>
                  )}
                </span>
              </div>
            </div>
          </div>

          {/* Today Sync Counters */}
          <div className="grid grid-cols-3 gap-2.5 shrink-0">
            <div className="px-3.5 py-2 rounded-xl bg-white/90 dark:bg-slate-900/90 border border-slate-200/70 dark:border-slate-800 text-center">
              <p className="text-[10px] font-medium text-slate-500">Today Punches</p>
              <p className="text-lg font-bold font-mono text-slate-900 dark:text-white">
                {data?.stats?.todayTotalLogs ?? 0}
              </p>
            </div>
            <div className="px-3.5 py-2 rounded-xl bg-white/90 dark:bg-slate-900/90 border border-slate-200/70 dark:border-slate-800 text-center">
              <p className="text-[10px] font-medium text-slate-500">Mapped</p>
              <p className="text-lg font-bold font-mono text-emerald-600 dark:text-emerald-400">
                {data?.stats?.todayProcessedLogs ?? 0}
              </p>
            </div>
            <div className="px-3.5 py-2 rounded-xl bg-white/90 dark:bg-slate-900/90 border border-slate-200/70 dark:border-slate-800 text-center">
              <p className="text-[10px] font-medium text-slate-500">Unmapped</p>
              <p className="text-lg font-bold font-mono text-amber-600 dark:text-amber-400">
                {data?.stats?.todayUnmappedLogs ?? 0}
              </p>
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
        {/* Left Column: Remote Historical Pull, Credentials, Device Config & Setup Guide */}
        <div className="lg:col-span-2 space-y-6">
          {/* Remote Historical Pull (Admin Only) */}
          {data?.canManage && (
            <div className="bg-white dark:bg-slate-900 border border-indigo-200/80 dark:border-indigo-900/60 rounded-2xl p-6 shadow-sm space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <DownloadCloud className="w-4 h-4 text-indigo-600" />
                    Remote Historical Pull (K60 Backfill)
                  </h2>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    Queue a remote pull command directly to the school PC bridge — no AnyDesk or manual login needed. Duplicates are skipped safely.
                  </p>
                </div>
                {activeCommand && renderCommandStatusBadge(activeCommand.status)}
              </div>

              {/* Active Command Live Progress */}
              {activeCommand && (
                <div
                  className={`p-3.5 rounded-xl border text-xs flex items-start gap-2.5 ${
                    activeCommand.status === 'RUNNING'
                      ? 'bg-indigo-50/70 dark:bg-indigo-950/40 border-indigo-200 dark:border-indigo-800 text-indigo-900 dark:text-indigo-200'
                      : 'bg-amber-50/70 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
                  }`}
                >
                  {activeCommand.status === 'RUNNING' ? (
                    <Loader2 className="w-4 h-4 animate-spin shrink-0 mt-0.5 text-indigo-600" />
                  ) : (
                    <Clock className="w-4 h-4 animate-pulse shrink-0 mt-0.5 text-amber-600" />
                  )}
                  <div className="space-y-0.5">
                    <p className="font-semibold">
                      Command #{activeCommand.id}: Pulling K60 logs from{' '}
                      <code className="font-mono">{activeCommand.targetDate}</code> (Asia/Dhaka)
                    </p>
                    <p className="text-[11px] opacity-85">
                      {activeCommand.status === 'PENDING'
                        ? 'Waiting for school PC bridge heartbeat (checks every 30 seconds)...'
                        : 'Bridge is connected to K60 and uploading punches in 50-record batches...'}
                    </p>
                  </div>
                </div>
              )}

              {/* Pull Form */}
              <form onSubmit={handleQueueHistoricalPull} className="space-y-3">
                <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-3">
                  <div className="flex-1">
                    <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1 flex items-center gap-1.5">
                      <Calendar className="w-3.5 h-3.5 text-indigo-600" />
                      Pull Logs From Date (Asia/Dhaka)
                    </label>
                    <input
                      type="date"
                      value={pullDate}
                      max={todayDate || undefined}
                      onChange={(e) => setPullDate(e.target.value)}
                      required
                      disabled={!!activeCommand || pullSubmitting}
                      className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl font-mono text-slate-800 dark:text-slate-200 focus:ring-2 focus:ring-indigo-500 focus:outline-none disabled:opacity-60"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={!!activeCommand || pullSubmitting || !pullDate}
                    className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-semibold flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-50 shrink-0"
                  >
                    {pullSubmitting ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <DownloadCloud className="w-4 h-4" />
                    )}
                    {activeCommand ? 'Pull In Progress...' : 'Pull from K60'}
                  </button>
                </div>

                {/* Quick Presets */}
                {todayDate && (
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="text-slate-400">Quick Select:</span>
                    <button
                      type="button"
                      disabled={!!activeCommand}
                      onClick={() => setPullDate(todayDate)}
                      className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 text-slate-700 dark:text-slate-300 font-medium disabled:opacity-50"
                    >
                      Today
                    </button>
                    <button
                      type="button"
                      disabled={!!activeCommand}
                      onClick={() => setPullDate(shiftDateDays(todayDate, -7))}
                      className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 text-slate-700 dark:text-slate-300 font-medium disabled:opacity-50"
                    >
                      Last 7 Days
                    </button>
                    <button
                      type="button"
                      disabled={!!activeCommand}
                      onClick={() => setPullDate(`${todayDate.slice(0, 8)}01`)}
                      className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 text-slate-700 dark:text-slate-300 font-medium disabled:opacity-50"
                    >
                      1st of This Month
                    </button>
                  </div>
                )}

                {health !== 'ONLINE' && (
                  <p className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    Bridge currently shows <span className="font-semibold">{health}</span>. You can still queue a pull — it will run automatically as soon as the school PC connects.
                  </p>
                )}
              </form>

              {/* Recent Pull History */}
              {commands.length > 0 && (
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                      <History className="w-3.5 h-3.5 text-indigo-600" />
                      Recent Remote Pull History
                    </span>
                    <button
                      type="button"
                      onClick={() => fetchCommands(true)}
                      className="text-[11px] text-indigo-600 hover:text-indigo-700 font-medium"
                    >
                      Refresh
                    </button>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-[11px]">
                      <thead>
                        <tr className="border-b border-slate-100 dark:border-slate-800 text-slate-400">
                          <th className="py-1.5 pr-3 font-medium">From Date</th>
                          <th className="py-1.5 pr-3 font-medium">Status</th>
                          <th className="py-1.5 pr-3 font-medium">Result (Fetched / New / Dup)</th>
                          <th className="py-1.5 font-medium">Time (Dhaka)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                        {commands.slice(0, 6).map((cmd) => (
                          <tr key={cmd.id}>
                            <td className="py-2 pr-3 font-mono font-semibold text-slate-800 dark:text-slate-200">
                              {cmd.targetDate}
                            </td>
                            <td className="py-2 pr-3">{renderCommandStatusBadge(cmd.status)}</td>
                            <td className="py-2 pr-3 text-slate-600 dark:text-slate-400">
                              {cmd.status === 'FAILED' ? (
                                <span className="text-rose-600 dark:text-rose-400" title={cmd.errorMessage || ''}>
                                  {cmd.errorMessage ? cmd.errorMessage.slice(0, 75) : 'Failed'}
                                </span>
                              ) : cmd.status === 'COMPLETED' ? (
                                <span className="font-mono">
                                  {cmd.totalFetched} fetched •{' '}
                                  <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                                    +{cmd.syncedCount} new
                                  </span>{' '}
                                  • {cmd.duplicateCount} dup
                                  {cmd.unmappedCount > 0 ? ` • ${cmd.unmappedCount} unmapped` : ''}
                                </span>
                              ) : (
                                <span className="text-slate-400">Waiting...</span>
                              )}
                            </td>
                            <td className="py-2 font-mono text-slate-500 whitespace-nowrap">
                              {cmd.completedAtDhaka || cmd.createdAtDhaka || '-'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Cloud Sync Credentials Card */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-6 shadow-sm space-y-4">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Key className="w-4 h-4 text-indigo-600" />
              Live Cloud Sync Endpoint &amp; Token Status
            </h2>

            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                Cloud Webhook / Sync Endpoint URL
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  readOnly
                  value={apiEndpoint || 'Loading...'}
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-800 dark:text-slate-200 font-mono text-xs focus:outline-none"
                />
                <button
                  type="button"
                  disabled={!apiEndpoint}
                  onClick={() => handleCopy('endpoint', apiEndpoint)}
                  className="px-3 py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-xl font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1 shrink-0"
                >
                  {copiedKey === 'endpoint' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedKey === 'endpoint' ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>

            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                Biometric Bridge Secret (`BIOMETRIC_SYNC_SECRET`)
              </label>
              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <Lock className="w-4 h-4 text-indigo-600 shrink-0" />
                  <div>
                    <p className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                      {data?.canManage && secretPreview ? secretPreview : 'Restricted to Administrators'}
                    </p>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      For security, the plaintext secret is never sent to the browser. Copy it directly from your server <code className="font-mono">.env</code> (aaPanel).
                    </p>
                  </div>
                </div>
                <span
                  className={`inline-flex items-center px-2.5 py-1 rounded-full text-[10px] font-semibold shrink-0 self-start sm:self-center ${
                    secretConfigured
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                      : 'bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                  }`}
                >
                  {secretConfigured ? 'Configured in .env' : 'Not Set in .env'}
                </span>
              </div>
            </div>

            {/* Ready-to-Paste .env Template (with safe placeholder) */}
            {data?.canManage && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                    <FileCode2 className="w-3.5 h-3.5 text-indigo-600" />
                    School PC `.env` Template (Paste VPS Secret Manually)
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopy('env', generatedEnvBlock)}
                    className="px-2.5 py-1 bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-100 text-indigo-700 dark:text-indigo-300 rounded-lg font-semibold flex items-center gap-1"
                  >
                    {copiedKey === 'env' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedKey === 'env' ? 'Copied Template' : 'Copy Template'}
                  </button>
                </div>
                <pre className="p-3.5 rounded-xl bg-slate-900 text-emerald-400 font-mono text-[11px] overflow-x-auto leading-relaxed">
                  {generatedEnvBlock}
                </pre>
              </div>
            )}
          </div>

          {/* Device Hardware Settings Form */}
          <form
            onSubmit={handleSaveDevice}
            className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-6 shadow-sm space-y-4"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Server className="w-4 h-4 text-indigo-600" />
                Registered K60 Hardware Settings
              </h2>
              {data?.canManage && (
                <button
                  type="submit"
                  disabled={saving}
                  className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-semibold flex items-center gap-1.5 disabled:opacity-50 shadow-sm"
                >
                  <Save className="w-3.5 h-3.5" />
                  {saving ? 'Saving...' : 'Save Device'}
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Device Name
                </label>
                <input
                  type="text"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  disabled={!data?.canManage}
                  required
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-800 dark:text-slate-200 focus:ring-2 focus:ring-indigo-500 focus:outline-none disabled:opacity-60"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Static LAN IP Address
                </label>
                <input
                  type="text"
                  value={ipAddress}
                  onChange={(e) => setIpAddress(e.target.value)}
                  disabled={!data?.canManage}
                  required
                  placeholder="192.168.0.134"
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl font-mono text-slate-800 dark:text-slate-200 focus:ring-2 focus:ring-indigo-500 focus:outline-none disabled:opacity-60"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  TCP / UDP Port
                </label>
                <input
                  type="number"
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  disabled={!data?.canManage}
                  required
                  min={1}
                  max={65535}
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl font-mono text-slate-800 dark:text-slate-200 focus:ring-2 focus:ring-indigo-500 focus:outline-none disabled:opacity-60"
                />
              </div>
            </div>
          </form>

          {/* Setup Guide Card */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-6 shadow-sm space-y-4">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Terminal className="w-4 h-4 text-indigo-600" />
              School Local PC Setup Guide (Windows 10 / 11)
            </h2>

            <div className="space-y-3 text-slate-600 dark:text-slate-400 text-xs leading-relaxed">
              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800">
                <p className="font-bold text-slate-900 dark:text-white mb-1">
                  1. Verify System-Wide Node.js &amp; K60 LAN IP:
                </p>
                <p>
                  Ensure the school PC runs <span className="font-semibold text-slate-800 dark:text-slate-200">Windows 10 or Windows 11 (64-bit)</span> with Node.js v20 LTS installed system-wide (<code className="font-mono text-indigo-600">C:\Program Files\nodejs\node.exe</code>).
                  On K60, confirm Static IP <code className="bg-white dark:bg-slate-900 px-1.5 py-0.5 rounded font-mono text-indigo-600">{ipAddress}</code> and Port <code className="bg-white dark:bg-slate-900 px-1.5 py-0.5 rounded font-mono text-indigo-600">{port}</code>.
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800">
                <p className="font-bold text-slate-900 dark:text-white mb-1">
                  2. Configure `.env` &amp; Run Pre-Flight Check:
                </p>
                <p>
                  Paste the template above into <code className="font-mono text-indigo-600">.env</code> inside the bridge folder, replace <code className="font-mono text-indigo-600">PASTE_YOUR_VPS_SECRET_HERE</code> with your aaPanel <code className="font-mono">.env</code> secret, then double-click <code className="font-mono text-indigo-600">check_connection.bat</code>.
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800">
                <p className="font-bold text-slate-900 dark:text-white mb-1">
                  3. Enable 24/7 Direct `node.exe` Windows Task Scheduler Service:
                </p>
                <p>
                  Right-click <code className="font-mono text-indigo-600">install_autostart.bat</code> ➔ <span className="font-semibold text-slate-800 dark:text-slate-200">Run as administrator</span>.
                  It runs <code className="font-mono">node.exe bridge.js</code> directly under <code className="font-mono">NT AUTHORITY\SYSTEM</code> at PC boot (no VBScript, zero popup window, 1-minute auto-restart on failure).
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Right Column: Resilience & Policy Cards */}
        <div className="space-y-4">
          <div className="bg-indigo-50/60 dark:bg-indigo-950/30 border border-indigo-100 dark:border-indigo-900/50 rounded-2xl p-5 space-y-3">
            <h3 className="font-bold text-indigo-950 dark:text-indigo-200 flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-indigo-600" />
              Offline Queue &amp; Duplicate Safety
            </h3>
            <p className="text-slate-600 dark:text-slate-400 text-[11px] leading-relaxed">
              If the school internet goes down, the local bridge buffers every punch atomically in{' '}
              <code className="font-mono">offline_punches.json</code> and uploads them in exact chronological order once internet returns.
              Composite database keys ensure replays and remote backfills never create duplicates.
            </p>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-5 shadow-sm space-y-3">
            <h3 className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
              <Activity className="w-4 h-4 text-indigo-600" />
              K60 Sync Policy &amp; Parameters
            </h3>
            <div className="space-y-2.5 text-slate-600 dark:text-slate-400 text-[11px]">
              <div className="flex justify-between gap-2">
                <span>Default Port:</span>
                <span className="font-mono font-bold text-slate-800 dark:text-slate-200">4370 (TCP/UDP)</span>
              </div>
              <div className="flex justify-between gap-2">
                <span>Protocol:</span>
                <span className="font-semibold text-slate-800 dark:text-slate-200">ZKTeco Standalone</span>
              </div>
              <div className="flex justify-between gap-2">
                <span>Canonical Timezone:</span>
                <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                  {data?.config?.timezone || 'Asia/Dhaka (+06:00)'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span>Staff Late Cutoff:</span>
                <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                  {data?.config?.staffCutoff || '08:30 AM (+5m grace)'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span>Heartbeat / Command Poll:</span>
                <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                  Every {data?.config?.heartbeatIntervalSec || 30}s
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span>Biometric Auto-SMS:</span>
                <span className="font-semibold text-slate-500 dark:text-slate-400">
                  {data?.config?.autoSmsEnabled ? 'Enabled' : 'Disabled (Policy)'}
                </span>
              </div>
              <div className="flex justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <span>Latest Punch Seen:</span>
                <span className="font-mono text-slate-800 dark:text-slate-200 text-right">
                  {data?.stats?.latestPunchDhaka || 'None yet'}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
