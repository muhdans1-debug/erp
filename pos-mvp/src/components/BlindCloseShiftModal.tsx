import { useState, useEffect } from 'react';
import { Coins, CheckCircle, Calculator, Lock, Unlock } from 'lucide-react';
import { printShiftCloseout } from '../utils/printer';
import { kickCashDrawer } from '../services/cashDrawerService';
import { db } from '../db';
import { getApiBaseUrl, DEFAULT_EDGE_API_URL } from '../utils/apiConfig';

interface BlindCloseShiftModalProps {
  shiftId: string;
  cashierName: string;
  apiBase?: string;
  onSuccess: (reconciliation: any) => void;
  onCancel: () => void;
}

export default function BlindCloseShiftModal({
  shiftId,
  cashierName,
  apiBase: propApiBase,
  onSuccess,
  onCancel
}: BlindCloseShiftModalProps) {
  const getCandidateApiBases = (): string[] => {
    return [
      propApiBase,
      getApiBaseUrl(),
      DEFAULT_EDGE_API_URL
    ].filter((v, i, a): v is string => Boolean(v) && a.indexOf(v) === i);
  };

  const [resolvedShiftId, setResolvedShiftId] = useState<string>(shiftId || '');
  const broadcastShiftClosed = (shiftData?: any) => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('shift-closed', { detail: shiftData }));
    }
  };

  useEffect(() => {
    // Resolve true active shift from server across candidates
    const checkCurrentShift = async () => {
      const candidates = getCandidateApiBases();
      for (const base of candidates) {
        try {
          const res = await fetch(`${base}/api/shifts/current`);
          if (res.ok) {
            const data = await res.json();
            if (data.hasActiveShift && data.shift?.id) {
              setResolvedShiftId(data.shift.id);
              localStorage.setItem('active_shift_id', data.shift.id);
              localStorage.setItem('askar_shift_id', data.shift.id);
              return;
            }
          }
        } catch {}
      }
    };
    checkCurrentShift();
  }, []);

  // ⚡ Auto-pop hardware cash drawer so cashier can physically count notes and coins
  useEffect(() => {
    kickCashDrawer().catch(() => {});
  }, []);

  const [denominations, setDenominations] = useState<{ [key: string]: number }>({
    '20': 0,
    '10': 0,
    '5': 0,
    '1': 0,
    '0.500': 0,
    '0.100': 0,
    '0.050': 0,
    '0.025': 0,
  });

  const [manualCash, setManualCash] = useState<string>('');
  const [useDenominationPad, setUseDenominationPad] = useState(true);
  const [notes, setNotes] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Compute calculated cash from denominations
  const totalCountedFromDenominations = Object.entries(denominations).reduce((acc, [denom, count]) => {
    return acc + (parseFloat(denom) * (count || 0));
  }, 0);

  const parsedManual = parseFloat(manualCash);
  const actualCashTotal = useDenominationPad 
    ? totalCountedFromDenominations 
    : (isNaN(parsedManual) ? 0 : parsedManual);

  const updateCount = (denom: string, delta: number) => {
    setDenominations(prev => {
      const current = prev[denom] || 0;
      const next = Math.max(0, current + delta);
      return { ...prev, [denom]: next };
    });
  };

  const handleSubmitBlindClose = async () => {
    if (actualCashTotal < 0 || (actualCashTotal === 0 && !window.confirm('Are you sure there is 0.000 BHD in the drawer?'))) {
      return;
    }

    setIsSubmitting(true);
    setError(null);

    const activeEmpId = (typeof localStorage !== 'undefined' && localStorage.getItem('active_employee_id')) || 'emp_cashier_1';
    const payload = {
      actualCash: actualCashTotal,
      closingCash: actualCashTotal,
      shiftId: resolvedShiftId || shiftId || undefined,
      employeeId: activeEmpId,
      denominations: useDenominationPad ? denominations : null,
      notes: notes ? notes.trim() : null
    };

    try {
      const targetId = resolvedShiftId || shiftId;
      const candidates = getCandidateApiBases();
      let res: Response | null = null;
      let usedBase = candidates[0] || 'http://localhost:3000';

      for (const base of candidates) {
        try {
          const url = targetId && targetId !== 'shift_current' && targetId !== 'current'
            ? `${base}/api/shifts/${targetId}/close`
            : `${base}/api/shifts/close`;

          let attempt = await fetch(url, {
            method: 'POST',
            headers: { 
              'Content-Type': 'application/json',
              'x-pos-client': 'store-pos',
              'x-employee-id': activeEmpId
            },
            body: JSON.stringify(payload)
          });

          if (attempt.status === 404 && url !== `${base}/api/shifts/close`) {
            attempt = await fetch(`${base}/api/shifts/close`, {
              method: 'POST',
              headers: { 
                'Content-Type': 'application/json',
                'x-pos-client': 'store-pos',
                'x-employee-id': activeEmpId
              },
              body: JSON.stringify(payload)
            });
          }

          if (attempt.ok) {
            res = attempt;
            usedBase = base;
            break;
          }
        } catch {}
      }

      // Also ensure offline local SQLite records the shift close
      try {
        const localShiftId = targetId || `shift_${Date.now().toString(36)}`;
        await db.execute({
          sql: `INSERT INTO Shift (
                  id, tenantId, employeeId, openedAt, closedAt,
                  openingCash, closingCash, status
                ) VALUES (?, 'tenant_askar_01', 'emp_cashier_1', datetime('now'), CURRENT_TIMESTAMP, 50, ?, 'CLOSED')
                ON CONFLICT(id) DO UPDATE SET
                  closedAt = CURRENT_TIMESTAMP,
                  closingCash = excluded.closingCash,
                  status = 'CLOSED'`,
          args: [localShiftId, actualCashTotal]
        });
        await db.sync(usedBase);
      } catch (localErr) {
        console.warn('Local db shift save notice:', localErr);
      }

      // Clear local session state immediately so cashier is never trapped
      localStorage.removeItem('active_shift_id');
      localStorage.removeItem('askar_shift_id');
      localStorage.removeItem('active_shift_cashier');
      localStorage.removeItem('active_shift_opening_cash');

      if (!res) {
        // Offline closeout fallback
        console.warn('POS server unreachable during shift close; shift closed locally.');
        const fallbackRecon = {
          shiftId: targetId,
          actualCash: actualCashTotal,
          variance: 0,
          status: 'BALANCED',
          offline: true
        };
        broadcastShiftClosed({ shiftId: targetId, actualCash: actualCashTotal, reconciliation: fallbackRecon, offline: true });
        onSuccess(fallbackRecon);
        return;
      }

      const data = await res.json();
      if (res.ok && data.success) {
        localStorage.removeItem('active_shift_id');
        localStorage.removeItem('askar_shift_id');
        localStorage.removeItem('active_shift_cashier');
        localStorage.removeItem('active_shift_opening_cash');

        // 1. Force an immediate sync to the Turso cloud (Do not wait for 10-second loop)
        try {
          await db.sync(usedBase);
        } catch (syncErr) {
          console.warn('⚡ [Shift Close] Turso cloud sync notice:', syncErr);
        }

        // 2. Ping the Laptop across the RJ45 cable to refresh its screen instantly
        try {
          const shiftClosedPayload = {
            shiftId: data.shiftId || resolvedShiftId || shiftId,
            actualCash: actualCashTotal,
            reconciliation: data.reconciliation,
            timestamp: new Date().toISOString()
          };
          broadcastShiftClosed(shiftClosedPayload);

          // Broadcast shift closed event locally
        } catch (wsErr) {
          console.warn('⚡ [Shift Close] RJ45 WebSocket ping notice:', wsErr);
        }

        console.log("Shift closed and synced successfully.");

        // Physical 58mm thermal receipt print on Sunmi terminal (with channel breakdown if available)
        try {
          const recon = data.reconciliation || {};
          let channelStats: any = null;
          try {
            const repRes = await fetch(`${usedBase}/api/reports/unified?range=TODAY`, {
              signal: AbortSignal.timeout(1000)
            });
            if (repRes.ok) channelStats = await repRes.json();
          } catch { }
          const kpis = channelStats?.kpis || channelStats || {};
          await printShiftCloseout({
            shiftId: data.shiftId || resolvedShiftId || shiftId || 'SHIFT-CLOSE',
            cashierName: cashierName || 'Cashier 1',
            startingFloat: Number(recon.openingFloat ?? recon.startingFloat ?? 0),
            cashSales: Number(recon.cashSales ?? 0),
            benefitSales: kpis.benefitSales !== undefined ? Number(kpis.benefitSales) : undefined,
            cardSales: kpis.cardSales !== undefined ? Number(kpis.cardSales) : undefined,
            creditSales: kpis.creditSales !== undefined ? Number(kpis.creditSales) : undefined,
            khataCollected: Number(recon.khataCashIn ?? kpis.khataCollectedCash ?? 0),
            orderCount: kpis.orderCount !== undefined ? Number(kpis.orderCount) : undefined,
            netSales: kpis.totalSales !== undefined ? Number(kpis.totalSales) : undefined,
            refunds: Number(recon.cashRefunds ?? recon.refunds ?? 0),
            supplierPayouts: Number(recon.cashPayouts ?? recon.paidOuts ?? 0),
            expectedCash: Number(recon.expectedDrawer ?? recon.expectedCash ?? actualCashTotal),
            actualCash: Number(recon.actualCash ?? actualCashTotal),
            variance: Number(recon.variance ?? 0),
            verdict: recon.verdict || recon.status || (Number(recon.variance || 0) === 0 ? 'PERFECT' : (Number(recon.variance || 0) < 0 ? 'SHORT' : 'OVER')),
            denominations: useDenominationPad ? denominations : null,
            notes: notes ? notes.trim() : null
          });
        } catch (printErr) {
          console.warn('Physical print error:', printErr);
        }

        onSuccess(data.reconciliation || { actualCash: actualCashTotal });
      } else {
        setError(data.error || 'Failed to submit blind closeout.');
      }
    } catch (e: any) {
      setError(e?.message || 'Network error while submitting blind closeout.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4">
      <div className="bg-[#0b090a] rounded-2xl shadow-2xl w-full max-w-[650px] overflow-hidden flex flex-col border border-[#2b272a] text-[#f8f9fa] max-h-[95vh]">
        {/* Header */}
        <div className="px-5 py-4 bg-[#161416] border-b border-[#2b272a] flex justify-between items-center shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-[#221f21] border border-[#383336] flex items-center justify-center text-[#f8f9fa]">
              <Lock size={17} />
            </div>
            <div>
              <h2 className="text-lg font-black tracking-tight text-[#f8f9fa]">Blind Shift Closeout</h2>
              <p className="text-xs text-[#adb5bd] mt-0.5">
                Cashier: <strong className="text-[#f8f9fa]">{cashierName}</strong> · Session: {shiftId}
              </p>
            </div>
          </div>
          <div className="px-3 py-1.5 rounded-lg bg-[#221f21] border border-[#383336] text-[11px] font-black font-mono text-[#f8f9fa]">
            BLIND AUDIT
          </div>
        </div>

        {/* Security Alert & Manual Drawer Trigger */}
        <div className="bg-[#161416] border-b border-[#2b272a] py-2.5 px-5 flex items-center justify-between gap-3 shrink-0">
          <p className="text-xs text-[#ced4da] leading-snug">
            <strong className="text-[#f8f9fa]">System Security Rule:</strong> Expected till balance is kept blind. Count all coins and notes in the drawer and declare below.
          </p>
          <button
            type="button"
            onClick={() => kickCashDrawer()}
            className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 bg-[#221f21] hover:bg-[#2d292c] active:scale-95 text-[#f8f9fa] border border-[#383336] rounded-lg text-xs font-extrabold transition cursor-pointer whitespace-nowrap"
            title="Re-open cash drawer"
          >
            <Unlock size={13} />
            <span>Pop Drawer</span>
          </button>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-5 overflow-y-auto space-y-3.5 flex-1">
          {/* Mode Switcher */}
          <div className="grid grid-cols-2 gap-1.5 p-1 bg-[#161416] border border-[#2b272a] rounded-xl">
            <button
              type="button"
              onClick={() => setUseDenominationPad(true)}
              className={`py-2 text-xs font-extrabold rounded-lg transition flex items-center justify-center gap-1.5 cursor-pointer ${
                useDenominationPad ? 'bg-[#f8f9fa] text-[#0b090a]' : 'text-[#adb5bd] hover:text-white'
              }`}
            >
              <Calculator size={15} />
              <span>Bahrain Denominations Pad</span>
            </button>
            <button
              type="button"
              onClick={() => setUseDenominationPad(false)}
              className={`py-2 text-xs font-extrabold rounded-lg transition flex items-center justify-center gap-1.5 cursor-pointer ${
                !useDenominationPad ? 'bg-[#f8f9fa] text-[#0b090a]' : 'text-[#adb5bd] hover:text-white'
              }`}
            >
              <Coins size={15} />
              <span>Direct Amount Entry</span>
            </button>
          </div>

          {useDenominationPad ? (
            /* Bahrain Currency Denomination Grid */
            <div className="grid grid-cols-2 gap-2.5">
              {[
                { denom: '20', label: '20 BHD Note' },
                { denom: '10', label: '10 BHD Note' },
                { denom: '5', label: '5 BHD Note' },
                { denom: '1', label: '1 BHD Note' },
                { denom: '0.500', label: '500 Fils Note' },
                { denom: '0.100', label: '100 Fils Coin' },
                { denom: '0.050', label: '50 Fils Coin' },
                { denom: '0.025', label: '25 Fils Coin' },
              ].map(({ denom, label }) => {
                const count = denominations[denom] || 0;
                const sub = (parseFloat(denom) * count).toFixed(3);
                return (
                  <div key={denom} className="p-2.5 bg-[#161416] rounded-xl border border-[#2b272a] flex items-center justify-between">
                    <div>
                      <div className="text-xs font-extrabold text-[#f8f9fa]">{label}</div>
                      <div className="text-[11px] font-mono text-[#adb5bd]">= {sub} BHD</div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => updateCount(denom, -1)}
                        className="w-8 h-8 rounded-lg bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#f8f9fa] font-black text-sm flex items-center justify-center cursor-pointer"
                      >
                        -
                      </button>
                      <span className="w-8 text-center font-black font-mono text-sm text-[#f8f9fa]">
                        {count}
                      </span>
                      <button
                        type="button"
                        onClick={() => updateCount(denom, 1)}
                        className="w-8 h-8 rounded-lg bg-[#f8f9fa] hover:bg-white text-[#0b090a] font-black text-sm flex items-center justify-center cursor-pointer"
                      >
                        +
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            /* Manual Amount Entry */
            <div className="p-4 bg-[#161416] rounded-2xl border border-[#2b272a] space-y-2">
              <label className="block text-xs font-bold text-[#adb5bd] uppercase tracking-wider">
                Total Counted Cash in Drawer (BHD)
              </label>
              <input
                type="number"
                step="0.005"
                placeholder="0.000"
                value={manualCash}
                onChange={(e) => setManualCash(e.target.value)}
                className="w-full text-2xl font-black font-mono p-3 bg-[#0b090a] border border-[#383336] text-[#f8f9fa] rounded-xl outline-none focus:border-[#10b981]"
              />
            </div>
          )}

          {/* Grand Declared Total Box */}
          <div className="p-3.5 bg-emerald-500/10 border border-emerald-500/40 rounded-xl flex items-center justify-between">
            <span className="text-sm font-extrabold text-emerald-200 flex items-center gap-2">
              <Coins size={18} className="text-emerald-400" />
              Declared Actual Cash in Drawer:
            </span>
            <span className="text-2xl font-black font-mono text-emerald-400">
              BHD {actualCashTotal.toFixed(3)}
            </span>
          </div>

          {/* Handover Notes */}
          <div>
            <label className="block text-[11px] font-black text-[#adb5bd] uppercase tracking-wider mb-1">
              Handover Notes / Discrepancy Comments (Optional)
            </label>
            <input
              type="text"
              placeholder="e.g., Almarai delivery rep paid BHD 10 from till"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="w-full p-2.5 text-xs bg-[#161416] border border-[#383336] text-[#f8f9fa] placeholder-[#6c757d] rounded-xl outline-none focus:border-[#f8f9fa]"
            />
          </div>

          {error && (
            <div className="p-3 bg-rose-500/15 text-rose-300 text-xs font-bold rounded-xl border border-rose-500/40">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-[#2b272a] bg-[#161416] flex items-center justify-end gap-3 shrink-0">
          <button
            type="button"
            onClick={onCancel}
            disabled={isSubmitting}
            className="px-5 py-2.5 rounded-xl text-xs font-extrabold bg-[#221f21] hover:bg-[#2d292c] border border-[#383336] text-[#f8f9fa] transition cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSubmitBlindClose}
            disabled={isSubmitting}
            className="px-6 py-2.5 rounded-xl text-xs font-black bg-[#10b981] hover:bg-emerald-500 text-[#052e16] shadow-md flex items-center gap-2 cursor-pointer transition"
          >
            {isSubmitting ? (
              <span>Submitting Blind Count...</span>
            ) : (
              <>
                <CheckCircle size={16} />
                <span>Confirm Blind Close &amp; Print</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
