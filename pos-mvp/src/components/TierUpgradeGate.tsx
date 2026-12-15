import React from 'react';
import { Lock, ArrowUpRight, ArrowLeft } from 'lucide-react';

interface TierUpgradeGateProps {
  featureName: string;
  description: string;
  requiredTier: string;
  currentTierLabel: string;
  onBack?: () => void;
}

/**
 * Clean SaaS tier upgrade prompt rendered when a store attempts to access
 * a module belonging to a higher subscription tier.
 */
export const TierUpgradeGate: React.FC<TierUpgradeGateProps> = ({
  featureName,
  description,
  requiredTier,
  currentTierLabel,
  onBack
}) => {
  return (
    <div className="min-h-[70vh] flex items-center justify-center p-6 bg-slate-950 text-white">
      <div className="max-w-lg w-full rounded-3xl border border-amber-500/30 bg-slate-900/80 p-7 shadow-2xl space-y-5 text-center">
        <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center text-amber-300">
          <Lock className="w-7 h-7" />
        </div>
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-800 border border-slate-700 text-[11px] font-mono text-slate-300">
            <span>Current Plan: {currentTierLabel}</span>
          </div>
          <h2 className="text-xl font-black tracking-tight text-white">{featureName}</h2>
          <p className="text-xs text-slate-300 leading-relaxed">{description}</p>
        </div>

        <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-left space-y-1">
          <div className="text-[11px] font-mono uppercase tracking-wider text-emerald-300">
            Unlock With Upgrade
          </div>
          <div className="text-sm font-bold text-white flex items-center justify-between">
            <span>{requiredTier}</span>
            <ArrowUpRight className="w-4 h-4 text-emerald-400" />
          </div>
          <p className="text-[11px] text-slate-300">
            Activate in Askar Control Plane (Lifecycle → Switch Store Plan) — unlocks automatically via signed remote command.
          </p>
        </div>

        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="w-full py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to Active Workspace</span>
          </button>
        )}
      </div>
    </div>
  );
};
