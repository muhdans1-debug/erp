import { Lock, ArrowUpRight } from 'lucide-react';

export function TierUpgradeGate({
  featureName,
  description,
  requiredTier,
  currentTierLabel,
  onBack
}: {
  featureName: string;
  description: string;
  requiredTier: string;
  currentTierLabel: string;
  onBack?: () => void;
}) {
  return (
    <div className="min-h-[60vh] flex items-center justify-center p-6">
      <div className="max-w-lg w-full rounded-3xl border border-[#E5D3B3]/25 bg-[#12100E] p-7 text-center shadow-2xl space-y-5">
        <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center text-amber-300">
          <Lock size={26} />
        </div>
        <div className="space-y-1.5">
          <span className="inline-block px-3 py-1 rounded-full bg-black/50 border border-white/10 text-[11px] font-mono text-[#C6BDB0]">
            Current Plan: {currentTierLabel}
          </span>
          <h2 className="text-xl font-black text-[#F5EFE6]">{featureName}</h2>
          <p className="text-xs text-[#A89F91] leading-relaxed">{description}</p>
        </div>

        <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-left space-y-1">
          <div className="text-[10px] font-mono uppercase tracking-wider text-emerald-300">
            Upgrade Available
          </div>
          <div className="text-sm font-bold text-[#F5EFE6] flex items-center justify-between">
            <span>{requiredTier}</span>
            <ArrowUpRight size={16} className="text-emerald-400" />
          </div>
          <p className="text-[11px] text-[#C6BDB0]">
            Upgrade in Askar Control Plane (Lifecycle → Switch Store Plan) to unlock immediately.
          </p>
        </div>

        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="w-full py-2.5 rounded-full bg-[#F5EFE6] text-[#090807] font-bold text-xs cursor-pointer"
          >
            Back to Overview
          </button>
        )}
      </div>
    </div>
  );
}
