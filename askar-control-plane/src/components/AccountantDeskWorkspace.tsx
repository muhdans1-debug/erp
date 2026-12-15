import React, { useEffect, useState, useCallback } from 'react';
import {
  Briefcase,
  CheckCircle2,
  FileText,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2
} from 'lucide-react';
import { controlFetch } from '../api';

const TASK_TYPE_LABELS: Record<string, string> = {
  SUPPLIER_BILL_OCR: 'Supplier Bill OCR',
  BANK_RECON: 'Weekly Cash / Bank / BenefitPay Recon',
  RTV_CREDIT: 'Expiry / RTV Credit Claim',
  NBR_VAT_FILING: 'Quarterly NBR 10% VAT Filing',
  CR_RENEWAL: 'CR / Municipality Compliance Renewal'
};

export function AccountantDeskWorkspace({
  scope,
  setStatusBanner
}: {
  scope: string;
  setStatusBanner: (msg: string) => void;
}) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  // Queue filters
  const [periodFilter, setPeriodFilter] = useState(() => new Date().toISOString().slice(0, 7));
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [typeFilter, setTypeFilter] = useState('ALL');

  // Task creation form
  const [storeId, setStoreId] = useState('store_askar_01');
  const [taskType, setTaskType] = useState('SUPPLIER_BILL_OCR');
  const [title, setTitle] = useState('');
  const [amountBhd, setAmountBhd] = useState('');
  const [vatBhd, setVatBhd] = useState('');
  const [supplierName, setSupplierName] = useState('');
  const [invoiceRef, setInvoiceRef] = useState('');
  const [billImageRef, setBillImageRef] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [notes, setNotes] = useState('');

  // Inline edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editAmountBhd, setEditAmountBhd] = useState('');
  const [editVatBhd, setEditVatBhd] = useState('');
  const [editNotes, setEditNotes] = useState('');

  const loadDesk = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        scope,
        period: periodFilter,
        status: statusFilter,
        taskType: typeFilter
      });
      const res = await controlFetch(`/control/accountant-desk?${qs.toString()}`);
      setData(res);
      if (res?.stores?.length && !res.stores.some((s: any) => s.id === storeId)) {
        setStoreId(res.stores[0].id);
      }
    } catch (err: any) {
      setStatusBanner(`Accountant Desk load error: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }, [scope, periodFilter, statusFilter, typeFilter, storeId, setStatusBanner]);

  useEffect(() => {
    loadDesk();
  }, [loadDesk]);

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await controlFetch('/control/accountant-desk/tasks', {
        method: 'POST',
        body: JSON.stringify({
          storeId,
          taskType,
          title,
          periodMonth: periodFilter,
          amountBhd: Number(amountBhd || 0),
          vatBhd: Number(vatBhd || 0),
          supplierName: supplierName.trim() || undefined,
          invoiceRef: invoiceRef.trim() || undefined,
          billImageRef: billImageRef.trim() || undefined,
          dueDate,
          notes
        })
      });
      setStatusBanner(`Logged ${TASK_TYPE_LABELS[taskType] || taskType} task for ${storeId}`);
      setTitle('');
      setAmountBhd('');
      setVatBhd('');
      setSupplierName('');
      setInvoiceRef('');
      setBillImageRef('');
      setNotes('');
      await loadDesk();
    } catch (err: any) {
      setStatusBanner(`Accountant task error: ${err.message}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateTaskStatus = async (taskId: string, status: string) => {
    try {
      await controlFetch(`/control/accountant-desk/tasks/${encodeURIComponent(taskId)}/status`, {
        method: 'POST',
        body: JSON.stringify({ status })
      });
      setStatusBanner(`Updated task ${taskId.slice(0, 12)} -> ${status}`);
      await loadDesk();
    } catch (err: any) {
      setStatusBanner(`Status update error: ${err.message}`);
    }
  };

  const handleApproveTask = async (task: any, pushExpenseToStore: boolean) => {
    try {
      const res = await controlFetch(
        `/control/accountant-desk/tasks/${encodeURIComponent(task.id)}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({
            status: 'FILED',
            pushExpenseToStore
          })
        }
      );
      setStatusBanner(
        `Approved ${task.title} -> FILED${
          res.storeSynced
            ? ' (Expense VAT pushed to store Turso DB)'
            : res.storeSyncNote
            ? ` (${res.storeSyncNote})`
            : ''
        }`
      );
      await loadDesk();
    } catch (err: any) {
      setStatusBanner(`Approve error: ${err.message}`);
    }
  };

  const startEditTask = (task: any) => {
    setEditingId(task.id);
    setEditTitle(String(task.title || ''));
    setEditAmountBhd(String(task.amountBhd ?? ''));
    setEditVatBhd(String(task.vatBhd ?? ''));
    setEditNotes(String(task.notes || ''));
  };

  const handleSaveEdit = async (taskId: string) => {
    try {
      await controlFetch(`/control/accountant-desk/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          title: editTitle,
          amountBhd: Number(editAmountBhd || 0),
          vatBhd: Number(editVatBhd || 0),
          notes: editNotes
        })
      });
      setEditingId(null);
      setStatusBanner(`Updated task ${taskId.slice(0, 12)}`);
      await loadDesk();
    } catch (err: any) {
      setStatusBanner(`Edit error: ${err.message}`);
    }
  };

  const handleDeleteTask = async (task: any) => {
    if (!window.confirm(`Delete accountant task "${task.title}"?`)) return;
    try {
      await controlFetch(`/control/accountant-desk/tasks/${encodeURIComponent(task.id)}`, {
        method: 'DELETE'
      });
      setStatusBanner(`Deleted task ${task.id.slice(0, 12)}`);
      await loadDesk();
    } catch (err: any) {
      setStatusBanner(`Delete error: ${err.message}`);
    }
  };

  const pod = data?.podSummary || {};
  const stores = data?.stores || [];
  const tasks = data?.tasks || [];

  return (
    <div className="space-y-6">
      {/* Top Pod Economics & Workload KPIs */}
      <section className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="rounded-2xl border border-emerald-500/25 bg-slate-950/70 p-4">
          <div className="text-[11px] uppercase text-slate-400">Managed Pod Stores</div>
          <div className="mt-1 text-2xl font-bold font-mono text-emerald-300">
            {pod.managedStoresCount ?? 0} / {pod.podCapacity ?? 30}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {pod.utilizationPct ?? 0}% Junior Accountant Pod capacity (Plan 3+)
          </div>
        </div>

        <div className="rounded-2xl border border-sky-500/25 bg-slate-950/70 p-4">
          <div className="text-[11px] uppercase text-slate-400">Bills Processed ({data?.periodMonth || periodFilter})</div>
          <div className="mt-1 text-2xl font-bold font-mono text-sky-300">
            {pod.totalBillsProcessedMonth ?? 0}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Plan 3 cap: 50/mo · Enterprise: ∞</div>
        </div>

        <div className="rounded-2xl border border-amber-500/25 bg-slate-950/70 p-4">
          <div className="text-[11px] uppercase text-slate-400">Open Pod Exceptions</div>
          <div className="mt-1 text-2xl font-bold font-mono text-amber-300">
            {pod.openTasksCount ?? 0}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Recon, RTV credits, VAT & CR renewals</div>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-slate-950/70 p-4 flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] uppercase text-slate-400">Period</span>
            <input
              type="month"
              value={periodFilter}
              onChange={(e) => setPeriodFilter(e.target.value)}
              className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] font-mono text-sky-300"
            />
          </div>
          <button
            onClick={loadDesk}
            disabled={loading}
            className="flex items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 hover:bg-slate-800 py-2 text-xs text-slate-200 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {loading ? 'Syncing...' : 'Refresh Workbench'}
          </button>
        </div>
      </section>

      {/* Store Ledger Health & Supplier Bill Quota Tracker */}
      <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
        <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
          <Briefcase className="w-4 h-4 text-emerald-400" />
          Store Bookkeeping Roster, Bill Quotas & Ledger Proof Parity
        </h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
              <tr>
                <th className="py-2 pr-4">Store</th>
                <th className="py-2 pr-4">Plan Tier</th>
                <th className="py-2 pr-4">Managed Desk</th>
                <th className="py-2 pr-4">Supplier Bill Quota ({data?.periodMonth || periodFilter})</th>
                <th className="py-2">Latest 6-Invariant Proof</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {stores.map((s: any) => {
                const limit = Number(s.supplierBillLimit ?? 0);
                const used = Number(s.billsUsedThisMonth ?? 0);
                const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
                const quotaText =
                  limit < 0
                    ? `${used} / Unlimited`
                    : limit === 0
                    ? 'Self-Serve Only'
                    : `${used} / ${limit} bills`;
                return (
                  <tr key={s.id}>
                    <td className="py-2.5 pr-4">
                      <div className="font-medium text-white">{s.storeName}</div>
                      <div className="font-mono text-[11px] text-slate-400">{s.id}</div>
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-amber-300">{s.planShortName}</td>
                    <td className="py-2.5 pr-4 font-mono">
                      {s.includesManagedAccountant ? (
                        <span className="text-emerald-300">COVERED (POD_01)</span>
                      ) : (
                        <span className="text-slate-500">UPSELL TO PLAN 3</span>
                      )}
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-sky-300">
                      <div>{quotaText}</div>
                      {limit > 0 && (
                        <div className="mt-1 h-1 w-28 rounded-full bg-slate-800 overflow-hidden">
                          <div
                            className={`h-full ${
                              pct >= 90 ? 'bg-rose-500' : pct >= 70 ? 'bg-amber-500' : 'bg-emerald-500'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 font-mono">
                      {s.latestProofPass === null ? (
                        <span className="text-slate-500">No checkpoint</span>
                      ) : s.latestProofPass ? (
                        <span className="text-emerald-300 inline-flex items-center gap-1">
                          <ShieldCheck className="w-3.5 h-3.5" /> PASS
                        </span>
                      ) : (
                        <span className="text-rose-400">DRIFT ALERT</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Log New Accountant Pod Deliverable / Compliance Deadline */}
      <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-4">
        <h2 className="text-sm font-semibold text-white flex items-center gap-2">
          <Plus className="w-4 h-4 text-amber-400" />
          Log Supplier Bill OCR, Weekly Bank Recon, RTV Credit or Compliance Filing
        </h2>
        <form onSubmit={handleCreateTask} className="grid md:grid-cols-6 gap-2.5 text-xs">
          <select
            value={storeId}
            onChange={(e) => setStoreId(e.target.value)}
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-white"
          >
            {stores.map((s: any) => (
              <option key={s.id} value={s.id}>
                {s.storeName}
              </option>
            ))}
          </select>
          <select
            value={taskType}
            onChange={(e) => setTaskType(e.target.value)}
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-amber-300"
          >
            {Object.entries(TASK_TYPE_LABELS).map(([k, lbl]) => (
              <option key={k} value={k}>
                {lbl}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Task summary (e.g. Almarai Inv #8841)"
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-white md:col-span-2"
            required
          />
          <input
            type="number"
            step="0.001"
            value={amountBhd}
            onChange={(e) => setAmountBhd(e.target.value)}
            placeholder="Amount (BHD)"
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-white"
          />
          <input
            type="number"
            step="0.001"
            value={vatBhd}
            onChange={(e) => setVatBhd(e.target.value)}
            placeholder="Input VAT (BHD)"
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-emerald-300"
          />
          <input
            type="text"
            value={supplierName}
            onChange={(e) => setSupplierName(e.target.value)}
            placeholder="Supplier (optional)"
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-slate-200"
          />
          <input
            type="text"
            value={invoiceRef}
            onChange={(e) => setInvoiceRef(e.target.value)}
            placeholder="Invoice Ref #"
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-slate-200"
          />
          <input
            type="text"
            value={billImageRef}
            onChange={(e) => setBillImageRef(e.target.value)}
            placeholder="Bill photo URL / media ID"
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-slate-300 md:col-span-2"
          />
          <input
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 font-mono text-slate-300"
          />
          <button
            type="submit"
            disabled={submitting}
            className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-2 font-semibold text-white cursor-pointer disabled:opacity-50"
          >
            {submitting ? 'Logging...' : '+ Add Pod Task'}
          </button>
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Accountant notes / WhatsApp OCR reference..."
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-slate-300 md:col-span-6"
          />
        </form>
      </section>

      {/* Active Accountant Queue */}
      <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <FileText className="w-4 h-4 text-sky-400" />
            Accountant Pod Deliverables Queue ({tasks.length})
          </h2>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 font-mono text-slate-200"
            >
              <option value="ALL">All Statuses</option>
              <option value="OPEN">OPEN</option>
              <option value="IN_REVIEW">IN_REVIEW</option>
              <option value="FILED">FILED</option>
              <option value="RESOLVED">RESOLVED</option>
            </select>
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 font-mono text-slate-200"
            >
              <option value="ALL">All Task Types</option>
              {Object.entries(TASK_TYPE_LABELS).map(([k, lbl]) => (
                <option key={k} value={k}>
                  {lbl}
                </option>
              ))}
            </select>
          </div>
        </div>
        {tasks.length === 0 ? (
          <p className="text-xs text-slate-400">
            No matching deliverables queued. Log supplier bills, weekly BenefitPay/Bank reconciliations, or NBR VAT deadlines above.
          </p>
        ) : (
          <div className="space-y-2">
            {tasks.map((task: any) => (
              <div
                key={task.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/50 p-3 text-xs"
              >
                {editingId === task.id ? (
                  <div className="w-full grid md:grid-cols-6 gap-2 items-center">
                    <input
                      type="text"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      className="md:col-span-2 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-white"
                    />
                    <input
                      type="number"
                      step="0.001"
                      value={editAmountBhd}
                      onChange={(e) => setEditAmountBhd(e.target.value)}
                      placeholder="Amount"
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-white"
                    />
                    <input
                      type="number"
                      step="0.001"
                      value={editVatBhd}
                      onChange={(e) => setEditVatBhd(e.target.value)}
                      placeholder="VAT"
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-emerald-300"
                    />
                    <input
                      type="text"
                      value={editNotes}
                      onChange={(e) => setEditNotes(e.target.value)}
                      placeholder="Notes"
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-300"
                    />
                    <div className="flex gap-1.5">
                      <button
                        onClick={() => handleSaveEdit(task.id)}
                        className="rounded bg-emerald-600 px-2.5 py-1 text-white cursor-pointer"
                      >
                        Save
                      </button>
                      <button
                        onClick={() => setEditingId(null)}
                        className="rounded border border-slate-700 px-2 py-1 text-slate-300 cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[11px] rounded bg-sky-500/15 text-sky-300 border border-sky-500/30 px-2 py-0.5">
                          {TASK_TYPE_LABELS[task.taskType] || task.taskType}
                        </span>
                        <span className="font-semibold text-white">{task.title}</span>
                        {Number(task.amountBhd || 0) > 0 && (
                          <span className="font-mono text-emerald-300">
                            BD {Number(task.amountBhd).toFixed(3)}
                          </span>
                        )}
                        {Number(task.vatBhd || 0) > 0 && (
                          <span className="font-mono text-sky-300">
                            (VAT BD {Number(task.vatBhd).toFixed(3)})
                          </span>
                        )}
                        {task.syncedToStoreAt && (
                          <span className="rounded bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.5 text-[10px] font-mono text-emerald-300">
                            SYNCED TO STORE
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] font-mono text-slate-400">
                        Store: {task.storeId} · Period: {task.periodMonth}
                        {task.supplierName ? ` · Supplier: ${task.supplierName}` : ''}
                        {task.invoiceRef ? ` · Ref: ${task.invoiceRef}` : ''}
                        {task.dueDate ? ` · Due: ${task.dueDate}` : ''}
                        {task.notes ? ` · ${task.notes}` : ''}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {task.status !== 'FILED' && task.status !== 'RESOLVED' && (
                        <button
                          onClick={() => handleApproveTask(task, task.storeId !== 'store_askar_01')}
                          className="flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-300 cursor-pointer"
                          title="Approve & mark FILED (and push verified VAT expense to isolated store Turso)"
                        >
                          <CheckCircle2 className="w-3 h-3" />
                          Approve & File
                        </button>
                      )}
                      <select
                        value={task.status}
                        onChange={(e) => handleUpdateTaskStatus(task.id, e.target.value)}
                        className={`rounded-lg border px-2.5 py-1 text-[11px] font-mono ${
                          task.status === 'RESOLVED' || task.status === 'FILED'
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : task.status === 'IN_REVIEW'
                            ? 'border-sky-500/30 bg-sky-500/10 text-sky-300'
                            : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                        }`}
                      >
                        <option value="OPEN">OPEN</option>
                        <option value="IN_REVIEW">IN_REVIEW</option>
                        <option value="FILED">FILED</option>
                        <option value="RESOLVED">RESOLVED</option>
                      </select>
                      <button
                        onClick={() => startEditTask(task)}
                        className="rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 p-1.5 text-slate-300 cursor-pointer"
                        title="Edit Task"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => handleDeleteTask(task)}
                        className="rounded-lg border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 p-1.5 text-rose-300 cursor-pointer"
                        title="Delete Task"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
