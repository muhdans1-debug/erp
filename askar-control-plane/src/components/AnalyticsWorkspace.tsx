import { BarChart3, Globe2, Layers, ShieldCheck, Smartphone } from 'lucide-react';

export function AnalyticsWorkspace({ data }: { data: any }) {
  const eco = data?.saasUnitEconomics || {};
  const tierBreakdown = data?.tierBreakdown || [];
  const cert = data?.proofCertificationStats || {};
  const clientVersions = data?.clientVersionAdoption || [];
  const terminalVersions = data?.terminalVersions || [];
  const probes = data?.probeLatencyStats24h || [];
  const stores = data?.stores || [];

  return (
    <div className="space-y-6">
      <section className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="rounded-2xl border border-emerald-500/30 bg-slate-950/70 p-4">
          <div className="text-[11px] uppercase text-slate-400">Active SaaS MRR</div>
          <div className="mt-1 text-2xl font-bold font-mono text-emerald-300">
            BD {Number(eco.activeMrrBhd ?? 0).toFixed(3)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            ARR: BD {Number(eco.projectedArrBhd ?? 0).toFixed(0)}/yr
          </div>
        </div>
        <div className="rounded-2xl border border-emerald-500/25 bg-slate-950/70 p-4">
          <div className="text-[11px] uppercase text-slate-400">SaaS Tenants</div>
          <div className="mt-1 text-2xl font-bold font-mono text-emerald-300">{eco.totalTenants ?? 0}</div>
          <div className="mt-1 text-[11px] text-slate-500">Isolated Turso orgs/DBs</div>
        </div>
        <div className="rounded-2xl border border-sky-500/25 bg-slate-950/70 p-4">
          <div className="text-[11px] uppercase text-slate-400">Licensed / Healthy</div>
          <div className="mt-1 text-2xl font-bold font-mono text-sky-300">
            {eco.licensedStores ?? 0} / {eco.healthyStores ?? 0}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Out of {eco.totalStores ?? 0} provisioned</div>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-950/70 p-4">
          <div className="text-[11px] uppercase text-slate-400">Topology Split</div>
          <div className="mt-1 text-xl font-bold font-mono text-white">
            {eco.serverlessStores ?? 0}S · {eco.hybridEdgeStores ?? 0}E
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Serverless vs Hybrid Edge</div>
        </div>
        <div className="rounded-2xl border border-amber-500/25 bg-slate-950/70 p-4">
          <div className="text-[11px] uppercase text-slate-400">Accountant Pod</div>
          <div className="mt-1 text-2xl font-bold font-mono text-amber-300">
            {eco.managedAccountantStores ?? 0} / {eco.accountantPodCapacity ?? 30}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {eco.accountantPodUtilizationPct ?? 0}% pod load (Plan 3+)
          </div>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-950/70 p-4">
          <div className="text-[11px] uppercase text-slate-400">Certified Proofs</div>
          <div className="mt-1 text-2xl font-bold font-mono text-white">
            {cert.certifiedCheckpoints ?? 0} / {cert.totalCheckpoints ?? 0}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {clientVersions.length + terminalVersions.length} active build(s)
          </div>
        </div>
      </section>

      {tierBreakdown.length > 0 && (
        <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-3">
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <Layers className="w-4 h-4 text-emerald-400" />
            4-Tier Adoption Funnel & Monthly Recurring Revenue
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            {tierBreakdown.map((t: any) => (
              <div
                key={t.id}
                className="rounded-xl border border-slate-800 bg-slate-900/50 p-3.5 space-y-1.5"
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-white">{t.shortName}</span>
                  <span className="font-mono text-emerald-300">BD {t.monthlyPriceBhd}/mo</span>
                </div>
                <div className="flex items-center justify-between text-[11px] font-mono text-slate-400">
                  <span>{t.deploymentMode}</span>
                  <span>{t.activeStores} store(s)</span>
                </div>
                <div className="pt-1 border-t border-slate-800/80 flex items-center justify-between text-[11px] font-mono">
                  <span className="text-slate-400">Tier MRR</span>
                  <span className="text-sky-300 font-semibold">BD {Number(t.mrrBhd ?? 0).toFixed(3)}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="grid md:grid-cols-2 gap-6">
        <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-3">
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-emerald-400" />
            Client & Terminal Version Adoption Funnel
          </h2>
          {clientVersions.length === 0 && terminalVersions.length === 0 ? (
            <p className="text-xs text-slate-400">No version beacons recorded yet.</p>
          ) : (
            <div className="space-y-2 text-xs">
              {terminalVersions.map((tv: any) => (
                <div
                  key={`term-${tv.version}`}
                  className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900/50 px-3 py-2"
                >
                  <span className="font-mono text-sky-300">POS Node v{tv.version}</span>
                  <span className="font-mono text-white">{tv.nodes} node(s)</span>
                </div>
              ))}
              {clientVersions.map((cv: any, idx: number) => (
                <div
                  key={`${cv.app}-${cv.version}-${idx}`}
                  className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900/50 px-3 py-2"
                >
                  <span className="font-mono text-slate-200">
                    {cv.app} ({cv.version})
                  </span>
                  <span className="font-mono text-slate-400">{cv.events} RUM beacons</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5 space-y-3">
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-sky-400" />
            24h Infrastructure Latency & Pass Breakdown
          </h2>
          <div className="space-y-2 text-xs">
            {probes.map((p: any) => {
              const rate = p.runs > 0 ? ((Number(p.okRuns) / Number(p.runs)) * 100).toFixed(1) : '100.0';
              return (
                <div
                  key={p.target}
                  className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900/50 px-3 py-2"
                >
                  <div>
                    <div className="font-mono text-white">{p.target}</div>
                    <div className="text-[11px] text-slate-400">
                      {p.okRuns}/{p.runs} passed ({rate}%)
                    </div>
                  </div>
                  <span className="font-mono text-emerald-300">{p.avgMs} ms avg</span>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      <section className="rounded-2xl border border-slate-800/80 bg-slate-950/70 p-5">
        <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2">
          <Globe2 className="w-4 h-4 text-amber-400" />
          Provisioned Store Directory ({stores.length})
        </h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
              <tr>
                <th className="py-2 pr-4">Store</th>
                <th className="py-2 pr-4">Plan Tier</th>
                <th className="py-2 pr-4">MRR</th>
                <th className="py-2 pr-4">Mode</th>
                <th className="py-2 pr-4">Quotas</th>
                <th className="py-2 pr-4">Rollout Ring</th>
                <th className="py-2 pr-4">License</th>
                <th className="py-2">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {stores.map((s: any) => (
                <tr key={s.id}>
                  <td className="py-2.5 pr-4">
                    <div className="font-medium text-white">{s.storeName}</div>
                    <div className="font-mono text-[11px] text-slate-400">
                      {s.id} · {s.region}
                    </div>
                  </td>
                  <td className="py-2.5 pr-4 font-mono text-amber-300">
                    {s.planShortName || s.planTier || 'Starter'}
                  </td>
                  <td className="py-2.5 pr-4 font-mono text-emerald-300">
                    BD {Number(s.monthlyPriceBhd ?? 15).toFixed(3)}
                  </td>
                  <td className="py-2.5 pr-4 font-mono text-slate-300">
                    {s.deploymentMode || 'SERVERLESS'}
                  </td>
                  <td className="py-2.5 pr-4 font-mono text-slate-400">
                    {Number(s.maxCounters ?? 1) >= 99 ? '∞' : s.maxCounters ?? 1} ctr ·{' '}
                    {Number(s.supplierBillLimit ?? 0) < 0 ? '∞' : s.supplierBillLimit ?? 0} bills
                  </td>
                  <td className="py-2.5 pr-4 font-mono text-sky-300">{s.rolloutRing}</td>
                  <td className="py-2.5 pr-4 font-mono">
                    {Number(s.licensed) === 1 ? (
                      <span className="text-emerald-300">ACTIVE</span>
                    ) : (
                      <span className="text-rose-400">SUSPENDED</span>
                    )}
                  </td>
                  <td className="py-2.5 font-mono text-slate-300">{s.healthStatus}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
