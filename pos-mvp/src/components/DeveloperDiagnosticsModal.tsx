import React, { useState } from 'react';
import { getPendingTelemetryCount, flushTerminalTelemetry } from '../services/terminalTelemetry';

export interface DeveloperDiagnosticsModalProps {
  isOpen: boolean;
  onClose: () => void;
  apiBase: string;
  onOpenServerConfig: () => void;
  onOpenBenefitPayConfig?: () => void;
  onOpenPrinterStyleConfig?: () => void;
  hardwareSupported: boolean;
  isScanning: boolean;
  customerScreenReady: boolean;
  lastDetectedUid: string | null;
  simulateScan: (uid: string) => void;
  lastScannedBarcode: string | null;
  handleBarcodeScan: (barcode: string) => void;
  onOpenCashOut: () => void;
  onOpenPnl?: () => void;
  onOpenMaster?: () => void;
  onOpenZReport?: () => void;
}

export const DeveloperDiagnosticsModal: React.FC<DeveloperDiagnosticsModalProps> = ({
  isOpen,
  onClose,
  apiBase,
  onOpenServerConfig,
  onOpenBenefitPayConfig,
  onOpenPrinterStyleConfig,
  hardwareSupported,
  isScanning,
  customerScreenReady,
  lastDetectedUid,
  simulateScan,
  lastScannedBarcode,
  handleBarcodeScan,
  onOpenCashOut,
  onOpenPnl,
  onOpenMaster,
  onOpenZReport,
}) => {
  const [manualUidInput, setManualUidInput] = useState('');
  const [blackboxOpen, setBlackboxOpen] = useState(false);
  const [blackboxLogs, setBlackboxLogs] = useState<any[]>([]);
  const [blackboxQuery, setBlackboxQuery] = useState('');
  const [blackboxPin, setBlackboxPin] = useState(() => localStorage.getItem('manager_pin') || '1234');
  const [blackboxLoading, setBlackboxLoading] = useState(false);
  const [blackboxError, setBlackboxError] = useState<string | null>(null);

  const loadBlackboxLogs = async () => {
    setBlackboxLoading(true);
    setBlackboxError(null);
    try {
      await flushTerminalTelemetry(true).catch(() => {});
      const params = new URLSearchParams({ limit: '100' });
      if (blackboxQuery.trim()) params.set('q', blackboxQuery.trim());
      const res = await fetch(`${apiBase}/api/telemetry/actions?${params.toString()}`, {
        headers: { 'x-manager-pin': blackboxPin.trim() || '1234', 'x-pos-client': 'store-pos' },
        signal: AbortSignal.timeout(5000)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setBlackboxError(data.error || `HTTP ${res.status}`);
      } else {
        setBlackboxLogs(Array.isArray(data.actions) ? data.actions : []);
      }
    } catch (e: any) {
      setBlackboxError(e?.message || 'Failed to fetch logs');
    } finally {
      setBlackboxLoading(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/85 flex items-center justify-center z-50 p-4">
      <div className="bg-[#0b090a] text-[#f8f9fa] rounded-[22px] max-w-2xl w-full p-6 shadow-2xl border border-[#2b272a]">
        <div className="flex justify-between items-center pb-4 border-b border-[#2b272a]">
          <div className="flex items-center gap-2.5">
            <span className="text-xl">🛠️</span>
            <h3 className="font-black text-lg text-[#f8f9fa]">Hardware &amp; Diagnostic Wiring</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#adb5bd] hover:text-[#f8f9fa] font-bold flex items-center justify-center cursor-pointer"
          >
            ✕
          </button>
        </div>

        <div className="py-4 space-y-3.5 text-sm max-h-[70vh] overflow-y-auto">
          {/* Master Server IP */}
          <div className="bg-[#161416] p-3.5 rounded-xl border border-[#2b272a] flex items-center justify-between">
            <div>
              <p className="font-bold text-[#f8f9fa]">Master Server IP</p>
              <p className="text-xs text-[#adb5bd] font-mono">{apiBase}</p>
            </div>
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenServerConfig();
              }}
              className="px-3 py-1.5 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#f8f9fa] rounded-lg text-xs font-bold cursor-pointer"
            >
              Configure IP
            </button>
          </div>

          {/* BenefitPay Owner Account Setup */}
          <div className="bg-[#161416] p-3.5 rounded-xl border border-[#FD1D1D]/40 flex items-center justify-between">
            <div>
              <p className="font-bold text-[#f8f9fa] flex items-center gap-1.5">
                <span>🇧🇭</span>
                <span>BenefitPay Owner Account</span>
              </p>
              <p className="text-xs text-[#adb5bd]">
                Configure Merchant ID or Fawri+ Mobile to receive customer payments
              </p>
            </div>
            {onOpenBenefitPayConfig && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenBenefitPayConfig();
                }}
                className="px-3 py-1.5 bg-[#FD1D1D] hover:bg-red-600 text-white rounded-lg text-xs font-bold cursor-pointer transition-colors"
              >
                Configure Account
              </button>
            )}
          </div>

          {/* Sunmi Innerprinter & Bill Receipt Styling */}
          <div className="bg-[#161416] p-3.5 rounded-xl border border-[#2b272a] flex items-center justify-between">
            <div>
              <p className="font-bold text-[#f8f9fa] flex items-center gap-1.5">
                <span>🖨️</span>
                <span>Sunmi Innerprinter &amp; Receipt Styling</span>
              </p>
              <p className="text-xs text-[#adb5bd]">
                Configure 58mm/80mm roll width, print darkness, CR/VAT numbers &amp; bilingual header
              </p>
            </div>
            {onOpenPrinterStyleConfig && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenPrinterStyleConfig();
                }}
                className="px-3 py-1.5 bg-[#f8f9fa] hover:bg-white text-[#0b090a] rounded-lg text-xs font-black cursor-pointer transition-colors"
              >
                Style &amp; Settings
              </button>
            )}
          </div>

          {/* Executive & Financial Views */}
          <div className="bg-[#161416] p-3.5 rounded-xl border border-[#2b272a]">
            <p className="font-bold text-[#adb5bd] text-xs uppercase tracking-wider mb-2">Executive Reports &amp; Audits</p>
            <div className="flex flex-wrap gap-2">
              {onOpenPnl && (
                <button
                  type="button"
                  onClick={onOpenPnl}
                  className="px-3 py-1.5 bg-[#10b981] hover:bg-emerald-400 text-[#0b090a] rounded-lg text-xs font-black cursor-pointer transition-colors"
                >
                  📊 P&amp;L &amp; Financial Report
                </button>
              )}
              {onOpenMaster && (
                <button
                  type="button"
                  onClick={onOpenMaster}
                  className="px-3 py-1.5 bg-[#4f46e5] hover:bg-indigo-500 text-white rounded-lg text-xs font-bold cursor-pointer transition-colors"
                >
                  📑 Command Center (Unified)
                </button>
              )}
              {onOpenZReport && (
                <button
                  type="button"
                  onClick={onOpenZReport}
                  className="px-3 py-1.5 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#f8f9fa] rounded-lg text-xs font-bold cursor-pointer transition-colors"
                >
                  🧾 End of Day Z-Report
                </button>
              )}
            </div>
          </div>

          {/* NFC Simulator */}
          <div className="bg-[#161416] p-3.5 rounded-xl border border-[#2b272a]">
            <p className="font-bold text-[#f8f9fa] mb-1">NFC Status &amp; Simulator</p>
            <p className="text-xs text-[#adb5bd] mb-2">
              Status: <span className="font-bold text-[#f8f9fa]">{hardwareSupported ? '🟢 Antenna Active' : '🔴 Unavailable'}</span>{' '}
              {isScanning && <span className="text-emerald-400 font-bold">(Scanning)</span>} | Screen 2:{' '}
              <span className="font-bold text-[#f8f9fa]">{customerScreenReady ? '🟢 Connected' : '⚪ Standalone'}</span> | Last UID:{' '}
              <span className="font-mono text-[#f8f9fa]">{lastDetectedUid || 'None'}</span>
            </p>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => simulateScan('CARD123')}
                className="px-3 py-1 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#f8f9fa] rounded font-bold text-xs cursor-pointer"
              >
                ⚡ Tap Ali (CARD123)
              </button>
              <button
                type="button"
                onClick={() => {
                  const b1 = Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
                  const b2 = Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
                  const b3 = Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
                  simulateScan(`08:${b1}:${b2}:${b3}`.toUpperCase());
                }}
                className="px-3 py-1 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#ced4da] rounded font-bold text-xs cursor-pointer"
              >
                📱 Tap iPhone (Random UID)
              </button>
              <div className="flex items-center gap-1.5 ml-auto">
                <input
                  type="text"
                  placeholder="Custom UID..."
                  value={manualUidInput}
                  onChange={(e) => setManualUidInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && manualUidInput.trim()) {
                      simulateScan(manualUidInput.trim());
                      setManualUidInput('');
                    }
                  }}
                  className="px-2 py-1 bg-[#0b090a] border border-[#383336] rounded text-xs w-28 font-mono text-[#f8f9fa]"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (manualUidInput.trim()) {
                      simulateScan(manualUidInput.trim());
                      setManualUidInput('');
                    }
                  }}
                  className="px-2 py-1 bg-[#f8f9fa] hover:bg-white text-[#0b090a] rounded text-xs font-bold cursor-pointer"
                >
                  Simulate
                </button>
              </div>
            </div>
          </div>

          {/* Barcode Testing */}
          <div className="bg-[#161416] p-3.5 rounded-xl border border-[#2b272a]">
            <p className="font-bold text-[#f8f9fa] mb-1">Test Barcodes (Scanner Bypass)</p>
            <p className="text-xs text-[#adb5bd] mb-2">
              Last Scanned: <span className="font-mono font-bold text-emerald-400">{lastScannedBarcode || 'None'}</span>
            </p>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => handleBarcodeScan('1')}
                className="px-2.5 py-1 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#f8f9fa] rounded text-xs font-bold cursor-pointer"
              >
                Scan '1' (Perfume)
              </button>
              <button
                type="button"
                onClick={() => handleBarcodeScan('2')}
                className="px-2.5 py-1 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#f8f9fa] rounded text-xs font-bold cursor-pointer"
              >
                Scan '2' (Watch)
              </button>
              <button
                type="button"
                onClick={() => handleBarcodeScan('2200102048003')}
                className="px-2.5 py-1 bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 rounded text-xs font-bold cursor-pointer"
              >
                🥩 Scale Beef 1.5kg (BD 4.800)
              </button>
            </div>
          </div>

          {/* Terminal Blackbox Click & Checkout Action Audit */}
          <div className="bg-[#161416] p-3.5 rounded-xl border border-amber-500/40 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="font-bold text-[#f8f9fa]">Terminal Blackbox Logs (All Clicks &amp; Bills)</p>
                <p className="text-xs text-[#adb5bd]">
                  Pending local upload: <span className="font-mono text-amber-300">{getPendingTelemetryCount()}</span> events
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  const next = !blackboxOpen;
                  setBlackboxOpen(next);
                  if (next) void loadBlackboxLogs();
                }}
                className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-lg text-xs font-black cursor-pointer"
              >
                {blackboxOpen ? 'Hide Logs' : 'View All Clicks'}
              </button>
            </div>
            {blackboxOpen && (
              <div className="space-y-2 pt-2 border-t border-[#2b272a]">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    placeholder="Filter customer, mess, button, or T1/T2..."
                    value={blackboxQuery}
                    onChange={(e) => setBlackboxQuery(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') void loadBlackboxLogs(); }}
                    className="flex-1 px-2.5 py-1.5 bg-[#0b090a] border border-[#383336] rounded text-xs text-[#f8f9fa]"
                  />
                  <input
                    type="password"
                    placeholder="PIN"
                    value={blackboxPin}
                    onChange={(e) => setBlackboxPin(e.target.value)}
                    className="w-20 px-2 py-1.5 bg-[#0b090a] border border-[#383336] rounded text-xs text-[#f8f9fa] font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => void loadBlackboxLogs()}
                    className="px-3 py-1.5 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#f8f9fa] rounded text-xs font-bold cursor-pointer"
                  >
                    {blackboxLoading ? 'Loading...' : 'Refresh'}
                  </button>
                </div>
                {blackboxError && <p className="text-xs text-rose-400 font-bold">{blackboxError}</p>}
                <div className="max-h-56 overflow-y-auto divide-y divide-[#2b272a] bg-[#0b090a] rounded border border-[#2b272a] px-2">
                  {blackboxLogs.length === 0 ? (
                    <p className="text-xs text-[#adb5bd] py-4 text-center">No matching terminal actions recorded yet.</p>
                  ) : (
                    blackboxLogs.map((ev) => (
                      <div key={ev.id} className="py-1.5 text-[11px] flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-mono text-amber-300 mr-1.5">[{ev.terminalId}]</span>
                          <span className="font-bold text-[#f8f9fa]">{ev.eventType}</span>
                          {ev.actionLabel && <span className="text-[#adb5bd] ml-1.5">— {ev.actionLabel}</span>}
                          {(ev.customerName || ev.messName || ev.invoiceNo) && (
                            <div className="text-[10px] text-emerald-300 truncate">
                              {[ev.customerName, ev.messName, ev.invoiceNo].filter(Boolean).join(' • ')}
                            </div>
                          )}
                        </div>
                        <div className="text-right shrink-0 font-mono text-[10px]">
                          {ev.amount !== null && ev.amount !== undefined && (
                            <div className="text-[#f8f9fa]">BD {Number(ev.amount).toFixed(3)}</div>
                          )}
                          <div className={ev.status === 'ERROR' || ev.status === 'BLOCKED' ? 'text-rose-400' : 'text-[#adb5bd]'}>
                            {String(ev.clientTs || '').slice(11, 19)}
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Active Shift Float & Cash Out */}
          <div className="bg-[#161416] p-3.5 rounded-xl border border-[#2b272a] flex items-center justify-between">
            <div>
              <p className="font-bold text-[#f8f9fa]">Drawer Cash Float</p>
              <p className="text-xs text-[#adb5bd]">
                BD {Number(localStorage.getItem('active_shift_opening_cash') || 0).toFixed(3)}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenCashOut();
              }}
              className="px-3 py-1.5 bg-rose-600 hover:bg-rose-500 text-white rounded-lg text-xs font-bold cursor-pointer"
            >
              Record Cash Out
            </button>
          </div>
        </div>

        <div className="pt-4 border-t border-[#2b272a] flex justify-between items-center text-xs text-[#adb5bd]">
          <span>Shortcut: Double-click Layali or press Ctrl+Shift+D</span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-[#221f21] hover:bg-[#2b272a] border border-[#383336] text-[#f8f9fa] rounded-lg font-bold cursor-pointer"
          >
            Close Diagnostic Panel
          </button>
        </div>
      </div>
    </div>
  );
};

export default DeveloperDiagnosticsModal;

