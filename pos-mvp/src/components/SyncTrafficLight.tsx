import { useState } from 'react';
import { Cloud, CloudOff, AlertTriangle, RefreshCw, HardDrive, Download, CheckCircle2, ShieldCheck, X } from 'lucide-react';
import { SyncTrafficStatus, BackupResult } from '../hooks/useDisasterRecovery';

interface SyncTrafficLightProps {
  status: SyncTrafficStatus;
  lastSyncTime: Date | null;
  offlineHours: number;
  onSyncNow: () => Promise<any>;
  onBackupNow: () => Promise<BackupResult>;
  isExporting?: boolean;
  className?: string;
}

export default function SyncTrafficLight({
  status,
  lastSyncTime,
  offlineHours,
  onSyncNow,
  onBackupNow,
  isExporting = false,
  className = '',
}: SyncTrafficLightProps) {
  const [showModal, setShowModal] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [backupNotice, setBackupNotice] = useState<BackupResult | null>(null);

  const handleManualSync = async () => {
    setSyncing(true);
    try {
      await onSyncNow();
      console.log("Sync successful!");
    } catch (error) {
      console.error("TURSO SYNC FAILED:", error);
    } finally {
      setSyncing(false);
    }
  };

  const handleManualBackup = async () => {
    const res = await onBackupNow();
    setBackupNotice(res);
  };

  return (
    <>
      {/* ------------------------------------------------------------- */}
      {/* TRAFFIC LIGHT CLOUD ICON (TOP-RIGHT CORNER)                    */}
      {/* ------------------------------------------------------------- */}
      <button
        type="button"
        onClick={() => setShowModal(true)}
        className={`relative flex items-center gap-1.5 px-2 py-1 border-0 bg-transparent text-xs font-black tracking-wider uppercase transition-opacity hover:opacity-80 cursor-pointer select-none ${status === 'ONLINE'
            ? 'text-emerald-400'
            : status === 'OFFLINE_WARNING'
              ? 'text-amber-400'
              : status === 'SYNCING'
                ? 'text-sky-400'
                : (typeof navigator !== 'undefined' && navigator.onLine)
                  ? 'text-amber-400'
                  : 'text-rose-400'
          } ${className}`}
        title={
          status === 'ONLINE'
            ? '🟢 System Online: Local database is synced with Turso Cloud'
            : status === 'OFFLINE_WARNING'
              ? `⚠️ Warning: Offline for ${offlineHours || 24}+ hours! Tap to check router & backup.`
              : status === 'SYNCING'
                ? '🔄 Synchronizing with cloud edge...'
                : (typeof navigator !== 'undefined' && navigator.onLine)
                  ? '🟡 Local Chip Mode: Wi-Fi connected, cloud sync queued. Tap to inspect.'
                  : '🔴 Offline Mode: Operating on motherboard local.db. Tap to inspect.'
        }
      >
        {status === 'ONLINE' && (
          <>
            <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0"></span>
            <span className="font-mono text-[12px] whitespace-nowrap">ONLINE</span>
          </>
        )}

        {status === 'OFFLINE' && (
          (typeof navigator !== 'undefined' && navigator.onLine) ? (
            <>
              <span className="w-2 h-2 rounded-full bg-amber-400 shrink-0"></span>
              <span className="font-mono text-[12px] whitespace-nowrap">LOCAL CHIP</span>
            </>
          ) : (
            <>
              <span className="w-2 h-2 rounded-full bg-rose-400 shrink-0"></span>
              <span className="font-mono text-[12px] whitespace-nowrap">OFFLINE</span>
            </>
          )
        )}

        {status === 'OFFLINE_WARNING' && (
          <>
            <AlertTriangle size={14} className="text-amber-400 shrink-0" />
            <span className="font-mono text-[12px] whitespace-nowrap">OFFLINE &gt;24H</span>
          </>
        )}

        {status === 'SYNCING' && (
          <>
            <RefreshCw size={13} className="text-sky-400 animate-spin shrink-0" />
            <span className="font-mono text-[12px] whitespace-nowrap">SYNCING</span>
          </>
        )}
      </button>

      {/* ------------------------------------------------------------- */}
      {/* DISASTER RECOVERY & OFFLINE CONTROL MODAL                      */}
      {/* ------------------------------------------------------------- */}
      {showModal && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-[#0b090a] rounded-2xl max-w-md w-full shadow-2xl border border-[#2b272a] overflow-hidden text-[#f8f9fa]">
            {/* Modal Header */}
            <div className="p-4 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between text-[#f8f9fa]">
              <div className="flex items-center gap-2.5">
                <ShieldCheck size={20} className="text-emerald-400" />
                <div>
                  <h3 className="font-bold text-sm tracking-tight">Offline Disaster Recovery Protocol</h3>
                  <p className="text-[11px] text-[#adb5bd]">Local-First Motherboard Storage &amp; Sync</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="text-[#adb5bd] hover:text-white p-1.5 rounded-lg bg-[#221f21] border border-[#383336] cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            {/* Modal Content */}
            <div className="p-5 space-y-4 text-[#f8f9fa]">
              {/* Traffic Light State Banner */}
              <div className={`p-4 rounded-xl border flex items-start gap-3 ${status === 'ONLINE'
                  ? 'bg-[#161416] border-emerald-500/40'
                  : status === 'OFFLINE_WARNING'
                    ? 'bg-[#161416] border-amber-500/40'
                    : 'bg-[#161416] border-rose-500/40'
                }`}>
                {status === 'ONLINE' ? (
                  <Cloud size={24} className="text-emerald-400 shrink-0 mt-0.5" />
                ) : status === 'OFFLINE_WARNING' ? (
                  <AlertTriangle size={24} className="text-amber-400 shrink-0 mt-0.5" />
                ) : (
                  <CloudOff size={24} className="text-rose-400 shrink-0 mt-0.5" />
                )}

                <div>
                  <h4 className="font-extrabold text-sm text-[#f8f9fa]">
                    {status === 'ONLINE'
                      ? 'Cloud Sync Active (ONLINE)'
                      : status === 'OFFLINE_WARNING'
                        ? `Offline Warning (${offlineHours || 24}+ Hours)`
                        : (typeof navigator !== 'undefined' && navigator.onLine)
                          ? 'Local Chip Mode (Sync Queued)'
                          : 'Pure Motherboard Offline Mode'}
                  </h4>
                  <p className="text-xs mt-1 leading-relaxed text-[#adb5bd]">
                    {status === 'ONLINE'
                      ? 'All sales and Khata entries are saved locally to local.db on this device and synced to Turso Cloud (AWS ap-south-1).'
                      : status === 'OFFLINE_WARNING'
                        ? 'The terminal has been offline for over 24 hours. Sales are safely saved on the motherboard, but check your Wi-Fi router so customer Khata balances can sync!'
                        : (typeof navigator !== 'undefined' && navigator.onLine)
                          ? 'Wi-Fi network is connected. The central cloud server is currently busy or rate-limited. Sales continue with 0ms latency directly on local.db and will sync automatically.'
                          : 'Network connection is currently down. Sales continue with 0ms latency directly on local.db. Offline sales will sync automatically when network returns.'}
                  </p>
                  <p className="text-[11px] text-[#ced4da] font-mono mt-2">
                    Last Cloud Sync: {lastSyncTime ? lastSyncTime.toLocaleTimeString() : 'Never'}
                  </p>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={handleManualSync}
                  disabled={syncing}
                  className="w-full flex items-center justify-center gap-2 py-3 px-4 bg-[#f8f9fa] hover:bg-white text-[#0b090a] rounded-xl text-xs font-black transition cursor-pointer"
                >
                  <RefreshCw size={15} className={syncing ? 'animate-spin' : ''} />
                  <span>{syncing ? 'Checking Network & Syncing...' : 'Retry Cloud Sync Now'}</span>
                </button>

                {/* PHYSICAL LOCAL BACKUP BUTTON (SD CARD / USB EXPORT) */}
                <div className="p-4 bg-[#161416] border border-[#2b272a] rounded-xl space-y-2">
                  <div className="flex items-center gap-2 text-[#f8f9fa] font-bold text-xs">
                    <HardDrive size={16} className="text-sky-400" />
                    <span>Physical Hardware Disaster Protection</span>
                  </div>
                  <p className="text-[11px] text-[#adb5bd] leading-relaxed">
                    If the internet is down for days and you are worried the SUNMI terminal might break, tap below to export a physical copy of <code className="bg-[#221f21] px-1 rounded text-[#f8f9fa]">local.db</code> to an SD Card or USB flash drive.
                  </p>

                  <button
                    type="button"
                    onClick={handleManualBackup}
                    disabled={isExporting}
                    className="mt-2 w-full flex items-center justify-center gap-2 py-3 px-4 bg-[#10b981] hover:bg-emerald-500 text-[#052e16] rounded-xl text-xs font-black transition cursor-pointer"
                  >
                    <Download size={15} />
                    <span>{isExporting ? 'Exporting Physical Database...' : 'Backup Database to SD Card / USB'}</span>
                  </button>

                  {backupNotice && (
                    <div className="mt-2 p-2.5 bg-emerald-500/15 border border-emerald-500/40 rounded-lg text-emerald-300 text-xs flex items-center gap-2">
                      <CheckCircle2 size={16} className="text-emerald-400 shrink-0" />
                      <span>{backupNotice.message}</span>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="p-3 bg-[#161416] border-t border-[#2b272a] flex justify-end">
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="px-4 py-2 bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#f8f9fa] rounded-lg text-xs font-bold transition cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
