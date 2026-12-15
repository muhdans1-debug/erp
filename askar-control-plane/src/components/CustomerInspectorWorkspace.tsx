import { useState, useEffect, useCallback } from 'react';
import {
  Users,
  Search,
  RefreshCw,
  CreditCard,
  Smartphone,
  ShieldAlert,
  CheckCircle2,
  ExternalLink,
  Copy,
  Check,
  Snowflake,
  Layers
} from 'lucide-react';
import { controlFetch } from '../api';

const KHATA_PWA_BASE = 'https://askar-khata-pwa.vercel.app';

export function CustomerInspectorWorkspace({ scope }: { scope: string }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'mess' | 'indebted' | 'frozen'>('all');
  const [loadingList, setLoadingList] = useState(false);
  const [customers, setCustomers] = useState<any[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalReceivablesBhd, setTotalReceivablesBhd] = useState(0);
  const [listError, setListError] = useState('');

  const [selectedId, setSelectedId] = useState<string>('');
  const [detailLoading, setDetailLoading] = useState(false);
  const [detail, setDetail] = useState<any>(null);
  const [detailError, setDetailError] = useState('');
  const [copiedKey, setCopiedKey] = useState('');

  const fetchCustomers = useCallback(
    async (searchText = query, activeFilter = filter) => {
      setLoadingList(true);
      setListError('');
      try {
        const res = await controlFetch(
          `/control/customers?scope=${encodeURIComponent(scope)}&q=${encodeURIComponent(searchText)}&filter=${encodeURIComponent(activeFilter)}&limit=250`
        );
        setCustomers(res.customers || []);
        setTotalCount(Number(res.totalCount || 0));
        setTotalReceivablesBhd(Number(res.totalReceivablesBhd || 0));
      } catch (err: any) {
        setListError(err?.message || 'Failed to load customers');
      } finally {
        setLoadingList(false);
      }
    },
    [scope, query, filter]
  );

  const inspectCustomer = useCallback(
    async (customerId: string) => {
      if (!customerId) return;
      setSelectedId(customerId);
      setDetailLoading(true);
      setDetailError('');
      try {
        const res = await controlFetch(
          `/control/customers/${encodeURIComponent(customerId)}?scope=${encodeURIComponent(scope)}`
        );
        setDetail(res);
      } catch (err: any) {
        setDetailError(err?.message || 'Failed to load customer ledger');
      } finally {
        setDetailLoading(false);
      }
    },
    [scope]
  );

  useEffect(() => {
    fetchCustomers(query, filter);
  }, [scope, filter]);

  const copyText = (key: string, val: string) => {
    navigator.clipboard?.writeText(val).catch(() => {});
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(''), 1500);
  };

  return (
    <div className="space-y-6">
      {/* Top Search & Summary Bar */}
      <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <Users className="w-4 h-4 text-emerald-400" />
              Zero-Trust Customer, Mess &amp; Ledger Inspector
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Authenticated Read-Only Turso Cloud inspection ({totalCount} matching accounts · BD{' '}
              {totalReceivablesBhd.toFixed(3)} receivables)
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'indebted', label: 'With Balance' },
                { id: 'mess', label: 'Mess Members' },
                { id: 'frozen', label: 'Frozen' }
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                onClick={() => setFilter(f.id)}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-medium border transition cursor-pointer ${
                  filter === f.id
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            fetchCustomers(query, filter);
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <div className="relative flex-1 min-w-[240px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search name (e.g. Murtaza), phone, NFC card UID, CPR, Mess group, or ID..."
              className="w-full rounded-xl border border-slate-800 bg-slate-900 pl-9 pr-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={loadingList}
            className="flex items-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 px-4 py-2 text-xs font-semibold text-white transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} />
            Search
          </button>
        </form>

        {listError && (
          <div className="mt-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {listError}
          </div>
        )}
      </section>

      <div className="grid lg:grid-cols-12 gap-5">
        {/* Left List */}
        <section className="lg:col-span-5 rounded-2xl border border-slate-800/80 bg-slate-950/70 p-4">
          <div className="text-[11px] font-mono uppercase tracking-wider text-slate-400 mb-3 flex items-center justify-between">
            <span>Accounts ({customers.length})</span>
            <span>Click to inspect ledger</span>
          </div>
          <div className="max-h-[640px] overflow-y-auto space-y-2 pr-1">
            {customers.length === 0 && !loadingList && (
              <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-500">
                No customers match "{query}".
              </div>
            )}
            {customers.map((c) => {
              const active = selectedId === c.id;
              return (
                <button
                  key={c.id}
                  onClick={() => inspectCustomer(c.id)}
                  className={`w-full text-left rounded-xl border p-3 transition cursor-pointer ${
                    active
                      ? 'border-emerald-500/50 bg-emerald-500/10'
                      : 'border-slate-800 bg-slate-900/50 hover:bg-slate-900'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-semibold text-xs text-white truncate flex items-center gap-1.5">
                        <span>{c.name}</span>
                        {c.isFrozen && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-mono text-rose-300">
                            <Snowflake className="w-2.5 h-2.5" /> FROZEN
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                        {c.phone || 'No phone'} · {c.cardUid || 'No NFC'}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div
                        className={`font-mono font-bold text-xs ${
                          c.balance > 0 ? 'text-amber-300' : 'text-emerald-300'
                        }`}
                      >
                        BD {Number(c.balance || 0).toFixed(3)}
                      </div>
                      <div className="text-[10px] font-mono text-slate-500">
                        {c.activeDevices} phone{c.activeDevices === 1 ? '' : 's'}
                      </div>
                    </div>
                  </div>
                  {(c.messes?.length > 0 || c.personalBalance !== 0 || c.messShare !== 0) && (
                    <div className="mt-2 pt-2 border-t border-slate-800/70 flex flex-wrap items-center justify-between gap-1 text-[10px] font-mono text-slate-400">
                      <span>
                        Personal: <b className="text-slate-200">{Number(c.personalBalance || 0).toFixed(3)}</b> · Mess:{' '}
                        <b className="text-sky-300">{Number(c.messShare || 0).toFixed(3)}</b>
                      </span>
                      {c.messes?.[0] && (
                        <span className="rounded bg-sky-500/15 border border-sky-500/30 px-1.5 py-0.5 text-sky-300 truncate max-w-[160px]">
                          {c.messes[0].groupName}
                        </span>
                      )}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </section>

        {/* Right Detail Inspector */}
        <section className="lg:col-span-7 rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
          {!selectedId ? (
            <div className="h-full min-h-[320px] flex flex-col items-center justify-center text-center text-xs text-slate-500">
              <Users className="w-8 h-8 text-slate-700 mb-2" />
              Select any customer on the left (e.g., search "Murtaza") to inspect full itemized Khata ledger, Mess split, and paired phones.
            </div>
          ) : detailLoading ? (
            <div className="h-full min-h-[320px] flex items-center justify-center text-xs text-emerald-300 font-mono">
              Loading Cloud Ledger &amp; Mess Audit...
            </div>
          ) : detailError ? (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-300">
              {detailError}
            </div>
          ) : detail?.customer ? (
            <div className="space-y-5">
              {/* Customer Header & PWA Links */}
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-4">
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-base font-bold text-white">{detail.customer.name}</h3>
                    {detail.customer.isFrozen ? (
                      <span className="rounded-full bg-rose-500/20 border border-rose-500/40 px-2 py-0.5 text-[10px] font-mono text-rose-300">
                        FROZEN
                      </span>
                    ) : (
                      <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-mono text-emerald-300">
                        ACTIVE
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-slate-400 mt-1 space-x-2">
                    <span>ID: {detail.customer.id}</span>
                    <span>·</span>
                    <span>Phone: {detail.customer.phone || '-'}</span>
                    <span>·</span>
                    <span>CPR: {detail.customer.cpr || '-'}</span>
                  </div>
                  <div className="text-[11px] font-mono text-slate-400 mt-0.5 flex items-center gap-2">
                    <CreditCard className="w-3.5 h-3.5 text-sky-400" />
                    <span>NFC Card: {detail.customer.cardUid || 'None'}</span>
                    <span>·</span>
                    <span>Deposit: BD {Number(detail.customer.depositAmount || 0).toFixed(3)} ({detail.customer.depositStatus})</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    onClick={() => copyText('pwa', `${KHATA_PWA_BASE}/tab/${encodeURIComponent(detail.customer.id)}`)}
                    className="flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-2.5 py-1.5 text-[11px] text-slate-200 cursor-pointer"
                  >
                    {copiedKey === 'pwa' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    Copy PWA Link
                  </button>
                  <a
                    href={`${KHATA_PWA_BASE}/tab/${encodeURIComponent(detail.customer.id)}`}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 px-2.5 py-1.5 text-[11px] text-emerald-300"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    Open PWA
                  </a>
                </div>
              </div>

              {/* Balance & Parity Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
                  <div className="text-[10px] uppercase text-slate-400">Stored Balance</div>
                  <div className="font-mono font-bold text-sm text-amber-300 mt-0.5">
                    BD {Number(detail.customer.balance || 0).toFixed(3)}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
                  <div className="text-[10px] uppercase text-slate-400">Personal Ledger</div>
                  <div className="font-mono font-bold text-sm text-white mt-0.5">
                    BD {Number(detail.customer.personalBalance || 0).toFixed(3)}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
                  <div className="text-[10px] uppercase text-slate-400">Mess Share</div>
                  <div className="font-mono font-bold text-sm text-sky-300 mt-0.5">
                    BD {Number(detail.customer.messShare || 0).toFixed(3)}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
                  <div className="text-[10px] uppercase text-slate-400">Ledger Parity</div>
                  <div className="font-mono font-bold text-xs mt-1 flex items-center gap-1">
                    {Math.abs(detail.customer.balance - detail.customer.computedLedgerBalance) < 0.002 ? (
                      <span className="text-emerald-300 flex items-center gap-1">
                        <CheckCircle2 className="w-3.5 h-3.5" /> EXACT MATCH
                      </span>
                    ) : (
                      <span className="text-rose-300 flex items-center gap-1">
                        <ShieldAlert className="w-3.5 h-3.5" /> DRIFT ({detail.customer.computedLedgerBalance.toFixed(3)})
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Mess Groups */}
              {detail.messGroups?.length > 0 && (
                <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3.5 space-y-2.5">
                  <div className="text-xs font-semibold text-sky-300 flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5" />
                    Mess Group Memberships ({detail.messGroups.length})
                  </div>
                  {detail.messGroups.map((mg: any) => (
                    <div key={mg.id} className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-white">{mg.groupName}</span>
                        <span className="font-mono text-sky-300">
                          Group Total: BD {Number(mg.groupBalance || 0).toFixed(3)} ({mg.members?.length || 0} members)
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {(mg.members || []).map((m: any) => (
                          <button
                            key={m.id}
                            onClick={() => inspectCustomer(m.id)}
                            className={`rounded-md border px-2 py-0.5 text-[10px] font-mono cursor-pointer transition ${
                              m.id === detail.customer.id
                                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                : 'border-slate-800 bg-slate-900 text-slate-300 hover:border-slate-600'
                            }`}
                          >
                            {m.name} (BD {Number(m.balance || 0).toFixed(3)})
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Bound Devices & Pair Requests */}
              <div className="grid sm:grid-cols-2 gap-3">
                <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
                  <div className="text-[11px] font-semibold text-slate-300 mb-2 flex items-center gap-1.5">
                    <Smartphone className="w-3.5 h-3.5 text-emerald-400" />
                    Bound Phones ({detail.devices?.length || 0})
                  </div>
                  {(!detail.devices || detail.devices.length === 0) ? (
                    <div className="text-[11px] text-slate-500">No phones currently paired.</div>
                  ) : (
                    <div className="space-y-1.5 text-[11px] font-mono">
                      {detail.devices.map((d: any) => (
                        <div key={d.id} className="flex items-center justify-between rounded bg-slate-950/80 px-2 py-1">
                          <span className="truncate text-slate-200">{d.deviceLabel || d.id}</span>
                          <span className={d.isRevoked ? 'text-rose-400' : 'text-emerald-400'}>
                            {d.isRevoked ? 'REVOKED' : d.boundVia || 'ACTIVE'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
                  <div className="text-[11px] font-semibold text-slate-300 mb-2">Recent Pairing Requests</div>
                  {(!detail.bindRequests || detail.bindRequests.length === 0) ? (
                    <div className="text-[11px] text-slate-500">No recent pairing codes.</div>
                  ) : (
                    <div className="space-y-1.5 text-[11px] font-mono">
                      {detail.bindRequests.slice(0, 5).map((br: any) => (
                        <div key={br.id} className="flex items-center justify-between rounded bg-slate-950/80 px-2 py-1">
                          <span className="text-slate-300">#{br.shortCode} · {br.requestedMode}</span>
                          <span
                            className={
                              br.status === 'APPROVED'
                                ? 'text-emerald-400'
                                : br.status === 'DENIED'
                                ? 'text-rose-400'
                                : 'text-amber-300'
                            }
                          >
                            {br.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Itemized Khata Ledger */}
              <div>
                <div className="text-xs font-semibold text-white mb-2 flex items-center justify-between">
                  <span>Itemized Cloud Ledger ({detail.ledgerEntries?.length || 0} entries)</span>
                  <span className="text-[10px] font-mono text-slate-400">Newest first</span>
                </div>
                <div className="overflow-x-auto max-h-96 overflow-y-auto rounded-xl border border-slate-800">
                  <table className="w-full text-left text-[11px]">
                    <thead className="sticky top-0 bg-slate-900 border-b border-slate-800 text-[10px] uppercase text-slate-400">
                      <tr>
                        <th className="py-2 px-3">Date / Time</th>
                        <th className="py-2 px-3">Type / Subledger</th>
                        <th className="py-2 px-3">Reference</th>
                        <th className="py-2 px-3 text-right">Amount</th>
                        <th className="py-2 px-3 text-right">Running Bal</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 font-mono">
                      {(detail.ledgerEntries || []).map((entry: any) => {
                        const isPayment = entry.amount < 0;
                        const isVoid = entry.type === 'VOIDED' || entry.reference?.startsWith('VOIDED-');
                        return (
                          <tr key={entry.id} className={isVoid ? 'opacity-45 bg-slate-950' : 'hover:bg-slate-900/40'}>
                            <td className="py-2 px-3 text-slate-400 whitespace-nowrap">{entry.createdAt}</td>
                            <td className="py-2 px-3">
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                                  isVoid
                                    ? 'bg-slate-800 text-slate-400'
                                    : isPayment
                                    ? 'bg-emerald-500/20 text-emerald-300'
                                    : 'bg-amber-500/15 text-amber-300'
                                }`}
                              >
                                {entry.type}
                              </span>
                              <span className="ml-1.5 text-[10px] text-sky-300">
                                {entry.subledger}
                                {entry.messName ? ` (${entry.messName})` : ''}
                              </span>
                            </td>
                            <td className="py-2 px-3 text-slate-200">{entry.reference || entry.id}</td>
                            <td className={`py-2 px-3 text-right font-bold ${isPayment ? 'text-emerald-300' : 'text-amber-300'}`}>
                              {entry.amount > 0 ? `+${entry.amount.toFixed(3)}` : entry.amount.toFixed(3)}
                            </td>
                            <td className="py-2 px-3 text-right text-slate-200">
                              {Number(entry.runningBalance || 0).toFixed(3)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
