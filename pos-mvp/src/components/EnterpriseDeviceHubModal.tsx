import { useEffect, useState } from 'react';
import {
  X,
  Printer,
  Nfc,
  Monitor,
  Cloud,
  HardDriveDownload,
  RefreshCw,
  ShieldCheck,
  PackagePlus,
  LayoutDashboard,
  CheckCircle2,
  Loader2,
  Settings2,
  ScanBarcode
} from 'lucide-react';
import { classifyExplicitScanToken } from '../../shared/scanClassifier.js';

interface EnterpriseDeviceHubModalProps {
  isOpen: boolean;
  onClose: () => void;
  apiBase: string;
  hasAdminWorkspace: boolean;
  onOpenAdminWorkspace?: () => void;
  onOpenStoreSetup?: () => void;
  onBackupNow?: () => void | Promise<void>;
  onTestPrint?: () => void | Promise<void>;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

declare global {
  interface Window {
    askarDesktop?: {
      isDesktopApp?: boolean;
      openCustomerDisplay?: () => Promise<{ ok: boolean; monitorCount?: number }>;
      checkForUpdates?: () => Promise<{ ok: boolean; message?: string; status?: string }>;
      restartApp?: () => Promise<void>;
      getAppInfo?: () => Promise<{ version: string; dataDir: string; autoLaunch: boolean }>;
      setAutoLaunch?: (enabled: boolean) => Promise<{ ok: boolean; enabled: boolean }>;
    };
  }
}

export default function EnterpriseDeviceHubModal({
  isOpen,
  onClose,
  apiBase,
  hasAdminWorkspace,
  onOpenAdminWorkspace,
  onOpenStoreSetup,
  onBackupNow,
  onTestPrint,
  showToast
}: EnterpriseDeviceHubModalProps) {
  const base = (apiBase || '').replace(/\/$/, '');
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<any>(null);
  const [seeding, setSeeding] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [autoLaunch, setAutoLaunch] = useState(false);
  const [scannerProbe, setScannerProbe] = useState('');
  const scannerClassification = scannerProbe.trim() ? classifyExplicitScanToken(scannerProbe.trim()) : null;

  const loadStatus = async () => {
    setLoading(true);
    try {
      const res = await fetch(`${base}/api/setup/devices-status`);
      const data = await res.json().catch(() => null);
      if (data?.success) setStatus(data);
      if (window.askarDesktop?.getAppInfo) {
        const info = await window.askarDesktop.getAppInfo().catch(() => null);
        if (info) setAutoLaunch(Boolean(info.autoLaunch));
      }
    } catch {} finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) loadStatus();
  }, [isOpen]);

  if (!isOpen) return null;

  const isDesktop = Boolean(window.askarDesktop?.isDesktopApp || status?.isDesktopApp);

  const handleOpenCustomerScreen = async () => {
    if (window.askarDesktop?.openCustomerDisplay) {
      const res = await window.askarDesktop.openCustomerDisplay();
      if (res?.ok) {
        showToast(
          (res.monitorCount || 1) > 1
            ? 'Customer Display opened on 2nd HDMI Monitor'
            : 'Customer Display window opened',
          'success'
        );
        return;
      }
    }
    const url = `${window.location.origin}/?view=customer-display`;
    window.open(url, 'AskarCustomerDisplay', 'width=1024,height=640');
    showToast('Customer Display window launched', 'info');
  };

  const handleSeedGccPack = async () => {
    setSeeding(true);
    try {
      const res = await fetch(`${base}/api/setup/seed-catalog`, { method: 'POST' });
      const data = await res.json().catch(() => null);
      if (data?.success) {
        showToast(`GCC Starter Catalog: +${data.inserted} added (${data.skipped} existing)`, 'success');
      } else {
        showToast('Could not seed catalog', 'error');
      }
    } catch {
      showToast('Failed to reach server for catalog seed', 'error');
    } finally {
      setSeeding(false);
    }
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    try {
      if (window.askarDesktop?.checkForUpdates) {
        const res = await window.askarDesktop.checkForUpdates();
        showToast(res?.message || 'Checked desktop release channel', 'info');
      }
      await loadStatus();
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleToggleAutoLaunch = async () => {
    if (!window.askarDesktop?.setAutoLaunch) return;
    const next = !autoLaunch;
    const res = await window.askarDesktop.setAutoLaunch(next).catch(() => null);
    if (res?.ok) {
      setAutoLaunch(res.enabled);
      showToast(res.enabled ? 'Auto-Start on Windows boot enabled' : 'Auto-Start disabled', 'info');
    }
  };

  const backupAgeText = status?.latestBackup?.createdAt
    ? new Date(status.latestBackup.createdAt).toLocaleString()
    : 'No local snapshot yet';

  return (
    <div
      className="fixed inset-0 z-[99998] bg-black/80 flex items-center justify-center p-4 select-none"
      onClick={onClose}
    >
      <div
        className="w-[95vw] max-w-[920px] max-h-[88vh] bg-[#0b090a] text-[#f8f9fa] rounded-3xl border border-[#2b272a] shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 bg-[#161416] border-b border-[#2b272a] flex items-center justify-between gap-4 shrink-0">
          <div>
            <h2 className="text-lg font-black tracking-tight text-white flex items-center gap-2.5">
              <ShieldCheck size={18} className="text-emerald-400" />
              <span>{status?.storeName || 'Askar One'} — System &amp; Device Hub</span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-500/40 text-indigo-300">
                {status?.planTier || 'PLAN1_STARTER'}
              </span>
            </h2>
            <p className="text-xs text-[#adb5bd] mt-0.5 font-mono">
              Store: {status?.storeId || '...'} · Ring: {status?.rolloutRing || '...'} · v{status?.updateInfo?.currentVersion || '1.0.0'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadStatus}
              className="h-9 px-3 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-xs font-bold text-[#ced4da] flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="w-9 h-9 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#adb5bd] hover:text-white flex items-center justify-center cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Content */}
        <div className="p-6 overflow-y-auto space-y-5">
          {/* Quick Enterprise Actions Row */}
          <div className="grid sm:grid-cols-3 gap-3">
            {hasAdminWorkspace && onOpenAdminWorkspace && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenAdminWorkspace();
                }}
                className="p-4 rounded-2xl bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-left cursor-pointer transition"
              >
                <div className="flex items-center gap-2 text-xs font-black text-indigo-300">
                  <LayoutDashboard size={16} />
                  <span>Open Owner Dashboard</span>
                </div>
                <p className="text-[11px] text-[#ced4da] mt-1">
                  Switch inside this window to /admin/ (VAT, P&amp;L, POs, Live Eye).
                </p>
              </button>
            )}

            <button
              type="button"
              onClick={handleOpenCustomerScreen}
              className="p-4 rounded-2xl bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] text-left cursor-pointer transition"
            >
              <div className="flex items-center gap-2 text-xs font-black text-emerald-300">
                <Monitor size={16} />
                <span>Customer HDMI Display</span>
              </div>
              <p className="text-[11px] text-[#adb5bd] mt-1">
                Launch live cart &amp; BenefitPay QR screen on 2nd monitor.
              </p>
            </button>

            {onOpenStoreSetup && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenStoreSetup();
                }}
                className="p-4 rounded-2xl bg-[#161416] hover:bg-[#221f21] border border-[#2b272a] text-left cursor-pointer transition"
              >
                <div className="flex items-center gap-2 text-xs font-black text-amber-300">
                  <Settings2 size={16} />
                  <span>Store Activation / Pairing</span>
                </div>
                <p className="text-[11px] text-[#adb5bd] mt-1">
                  Switch store code, pair Counter 2 LAN, or re-run onboarding.
                </p>
              </button>
            )}
          </div>

          {/* Peripherals & Storage Grid */}
          <div className="grid sm:grid-cols-2 gap-4">
            {/* Printer & NFC Card */}
            <div className="p-4 rounded-2xl bg-[#161416] border border-[#2b272a] space-y-3">
              <div className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                Counter Peripherals
              </div>
              <div className="flex items-center justify-between p-3 rounded-xl bg-[#0b090a] border border-[#2b272a]">
                <div className="flex items-center gap-2.5">
                  <Printer size={16} className="text-sky-400" />
                  <div className="text-xs">
                    <div className="font-bold text-white">Receipt Printer ({status?.printer?.paperWidthMm || 80}mm)</div>
                    <div className="text-[11px] text-[#adb5bd] font-mono">
                      {status?.printer?.ip || 'System / Thermal Queue'}
                    </div>
                  </div>
                </div>
                {onTestPrint && (
                  <button
                    type="button"
                    onClick={() => onTestPrint()}
                    className="px-3 py-1.5 rounded-lg bg-[#221f21] hover:bg-[#2b272a] text-[11px] font-bold text-white cursor-pointer"
                  >
                    Test Print
                  </button>
                )}
              </div>

              <div className="flex items-center justify-between p-3 rounded-xl bg-[#0b090a] border border-[#2b272a]">
                <div className="flex items-center gap-2.5">
                  <Nfc size={16} className="text-emerald-400" />
                  <div className="text-xs">
                    <div className="font-bold text-white">NFC Card Reader</div>
                    <div className="text-[11px] text-[#adb5bd]">Zero-Touch USB/Sunmi &amp; Relay Active</div>
                  </div>
                </div>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  READY
                </span>
              </div>
            </div>

            {/* Cloud Sync & Backups */}
            <div className="p-4 rounded-2xl bg-[#161416] border border-[#2b272a] space-y-3">
              <div className="text-xs font-black uppercase tracking-wider text-[#adb5bd]">
                Storage, Sync &amp; Backups
              </div>
              <div className="p-3 rounded-xl bg-[#0b090a] border border-[#2b272a] text-xs space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-white flex items-center gap-1.5">
                    <Cloud size={14} className="text-indigo-400" />
                    Data Directory
                  </span>
                  <span className="font-mono text-[11px] text-[#adb5bd]">WAL {status?.walSizeMb ?? 0} MB</span>
                </div>
                <div className="font-mono text-[10px] text-[#adb5bd] break-all">
                  {status?.dataDir || 'local'}
                </div>
              </div>

              <div className="flex items-center justify-between p-3 rounded-xl bg-[#0b090a] border border-[#2b272a]">
                <div className="text-xs">
                  <div className="font-bold text-white flex items-center gap-1.5">
                    <HardDriveDownload size={14} className="text-emerald-400" />
                    Latest Local Snapshot
                  </div>
                  <div className="text-[11px] text-[#adb5bd]">{backupAgeText}</div>
                </div>
                {onBackupNow && (
                  <button
                    type="button"
                    onClick={() => onBackupNow()}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600/25 hover:bg-emerald-600/40 border border-emerald-500/40 text-[11px] font-bold text-emerald-200 cursor-pointer"
                  >
                    Backup Now
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Starter SKU Pack + Updates + Desktop Options */}
          <div className="grid sm:grid-cols-2 gap-4">
            <div className="p-4 rounded-2xl bg-[#161416] border border-[#2b272a] flex items-center justify-between gap-3">
              <div className="text-xs">
                <div className="font-bold text-white flex items-center gap-1.5">
                  <PackagePlus size={15} className="text-amber-400" />
                  Bahrain / GCC Starter SKU Pack
                </div>
                <div className="text-[11px] text-[#adb5bd] mt-0.5">
                  Add regional coldstore water, dairy, snacks &amp; produce without overwriting existing barcodes.
                </div>
              </div>
              <button
                type="button"
                disabled={seeding}
                onClick={handleSeedGccPack}
                className="px-3 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 text-xs font-bold shrink-0 cursor-pointer disabled:opacity-50"
              >
                {seeding ? 'Adding...' : 'Seed SKUs'}
              </button>
            </div>

            <div className="p-4 rounded-2xl bg-[#161416] border border-[#2b272a] flex items-center justify-between gap-3">
              <div className="text-xs">
                <div className="font-bold text-white flex items-center gap-1.5">
                  <CheckCircle2 size={15} className="text-emerald-400" />
                  Release Channel ({status?.rolloutRing || 'GA'})
                </div>
                <div className="text-[11px] text-[#adb5bd] mt-0.5">
                  {status?.rolloutRing === 'RING_3_PINNED_FLAGSHIP'
                    ? 'Store #1 Flagship Pinned — Manual off-hours updates only.'
                    : status?.updateInfo?.updateAvailable
                      ? `Update v${status.updateInfo.targetVersion} ready for this store`
                      : `Up to date (v${status?.updateInfo?.currentVersion || '1.0.0'})`}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {isDesktop && window.askarDesktop?.setAutoLaunch && (
                  <button
                    type="button"
                    onClick={handleToggleAutoLaunch}
                    className={`px-2.5 py-2 rounded-xl border text-[11px] font-bold cursor-pointer ${
                      autoLaunch
                        ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-200'
                        : 'bg-[#221f21] border-[#383336] text-[#adb5bd]'
                    }`}
                  >
                    {autoLaunch ? 'Boot: ON' : 'Boot: OFF'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={checkingUpdate || status?.rolloutRing === 'RING_3_PINNED_FLAGSHIP'}
                  onClick={handleCheckUpdate}
                  className="px-3 py-2 rounded-xl bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-xs font-bold text-white cursor-pointer disabled:opacity-40 flex items-center gap-1.5"
                >
                  {checkingUpdate && <Loader2 size={13} className="animate-spin" />}
                  <span>Check</span>
                </button>
              </div>
            </div>
          </div>
          {/* Live Scanner Namespace Diagnostic */}
          <div className="p-4 rounded-2xl bg-[#161416] border border-[#2b272a] space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-white flex items-center gap-1.5">
                <ScanBarcode size={15} className="text-indigo-400" />
                <span>Test Scanner Routing (Product vs. Customer PWA Badge)</span>
              </div>
              {scannerClassification && (
                <span
                  className={`text-[10px] font-mono font-black px-2.5 py-0.5 rounded-full border ${
                    scannerClassification.kind === 'CUSTOMER_BADGE'
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                      : scannerClassification.kind === 'RECEIPT_INVOICE'
                        ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                        : 'bg-sky-500/15 text-sky-300 border-sky-500/40'
                  }`}
                >
                  {scannerClassification.kind === 'CUSTOMER_BADGE'
                    ? `CUSTOMER BADGE → ${scannerClassification.normalizedToken}`
                    : scannerClassification.kind === 'RECEIPT_INVOICE'
                      ? `RECEIPT / REFUND → ${scannerClassification.normalizedToken}`
                      : scannerClassification.isScaleCandidate
                        ? 'SCALE PLU PRODUCT (20/21/22)'
                        : 'RETAIL PRODUCT CANDIDATE'}
                </span>
              )}
            </div>
            <input
              type="text"
              data-prevent-scanner="true"
              value={scannerProbe}
              onChange={(e) => setScannerProbe(e.target.value)}
              placeholder="Scan or paste any code (e.g. AKC-cust_1, .../tab/cust_1?akp=1, 40063813, 6281007010011)"
              className="w-full h-10 px-3.5 rounded-xl bg-[#0b090a] border border-[#383336] focus:border-indigo-500 text-xs font-mono text-white outline-none"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
