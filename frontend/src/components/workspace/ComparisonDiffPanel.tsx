import { Lock } from 'lucide-react'
import { formatPct } from '../../lib/stripGraph'
import type { BudgetResponse, DesignDelta, ScarcityBound } from '../../types/contract'

interface ComparisonDiffPanelProps {
  deltas: DesignDelta[]
  scarcityBound: ScarcityBound | null
  budgetResult: BudgetResponse | null
  optimizedLabel: 'BEG' | 'CGJ'
  onSelectOptimizedLabel: (label: 'BEG' | 'CGJ') => void
  onRunOptimize: (allowRelocation: boolean) => Promise<void>
  onRunBudget: () => Promise<void>
  isPhotoAudit: boolean
  busy: boolean
}

export function ComparisonDiffPanel({
  deltas,
  scarcityBound,
  budgetResult,
  optimizedLabel,
  onSelectOptimizedLabel,
  onRunOptimize,
  onRunBudget,
  isPhotoAudit,
  busy,
}: ComparisonDiffPanelProps) {
  return (
    <div className="space-y-4">
      {isPhotoAudit ? (
        <div className="rounded-xl border border-amber/40 bg-amber/10 p-3.5 text-xs text-amber">
          <div className="flex items-center gap-1.5 font-mono text-[11px] uppercase">
            <Lock className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Locked under photo_audit</span>
          </div>
          <p className="mt-1 leading-relaxed text-ceramic/85">
            Process relocation and budget recommendations are withheld until a calibrated
            design_simulation or engineering_evaluation profile is selected.
          </p>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              onSelectOptimizedLabel('BEG')
              void onRunOptimize(true)
            }}
            className={`cursor-pointer rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
              optimizedLabel === 'BEG'
                ? 'border-teal-bright bg-petrol/40 text-teal-bright'
                : 'border-hairline text-muted hover:text-ceramic'
            }`}
          >
            Optimize (Relocate: BEG)
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              onSelectOptimizedLabel('CGJ')
              void onRunOptimize(false)
            }}
            className={`cursor-pointer rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
              optimizedLabel === 'CGJ'
                ? 'border-teal-bright bg-petrol/40 text-teal-bright'
                : 'border-hairline text-muted hover:text-ceramic'
            }`}
          >
            Optimize (Fixed: CGJ)
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onRunBudget()}
            className="cursor-pointer rounded-full border border-hairline-strong px-3 py-1.5 text-xs text-ceramic hover:border-teal-bright hover:text-teal-bright"
          >
            Run budget frontier
          </button>
        </div>
      )}

      {scarcityBound ? (
        <div className="rounded-xl border border-hairline bg-obsidian/70 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-mono text-[10px] tracking-wider text-muted uppercase">
              Scarcity ceiling
            </h3>
            <span className="font-mono text-xs text-crimson-bright tabular-nums">
              {scarcityBound.max_joint_events_by_count}/{scarcityBound.total_events} (
              {formatPct(scarcityBound.count_ceiling_fraction)})
            </span>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-muted">{scarcityBound.explanation}</p>
        </div>
      ) : null}

      <div className="space-y-2.5">
        <h3 className="font-mono text-[10px] tracking-wider text-muted uppercase">
          What the totals conceal (vs CG baseline)
        </h3>
        {deltas.map((delta) => {
          const accepted = delta.accepted_under_floors ?? true
          const extraCopies = Object.values(delta.extra_copies_by_field ?? {})[0] ?? 0
          const extraArea = Object.values(delta.extra_area_by_layer_mm2 ?? {})[0] ?? 0
          return (
            <div
              key={delta.candidate_id}
              className="rounded-xl border border-hairline bg-obsidian/70 p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <p className="font-mono text-xs font-semibold text-ceramic">
                  CG to {delta.candidate_id}
                </p>
                <span
                  className={`rounded-full px-2 py-0.5 font-mono text-[9px] uppercase ${
                    accepted
                      ? 'border border-teal/50 bg-petrol/40 text-teal-bright'
                      : 'border border-crimson-bright/40 bg-crimson/20 text-crimson-bright'
                  }`}
                >
                  {accepted ? 'Accepted' : 'Rejected'}
                </span>
              </div>

              <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums">
                <div className="rounded-lg bg-surface p-2">
                  <p className="text-[10px] text-muted uppercase">Outgoing lost / gained</p>
                  <p className="mt-0.5 text-ceramic">
                    <span className="text-crimson-bright">
                      -{(delta.outgoing_lost_ids ?? []).length}
                    </span>{' '}
                    /{' '}
                    <span className="text-teal-bright">
                      +{(delta.outgoing_gained_ids ?? []).length}
                    </span>
                  </p>
                </div>
                <div className="rounded-lg bg-surface p-2">
                  <p className="text-[10px] text-muted uppercase">Joint lost / gained</p>
                  <p className="mt-0.5 text-ceramic">
                    <span className="text-crimson-bright">
                      -{(delta.joint_lost_ids ?? []).length}
                    </span>{' '}
                    /{' '}
                    <span className="text-teal-bright">
                      +{(delta.joint_gained_ids ?? []).length}
                    </span>
                  </p>
                </div>
              </div>

              <p className="mt-2 font-mono text-[10px] text-muted tabular-nums">
                Extra copies: +{extraCopies} per field | Area delta: +{extraArea} mm2
              </p>

              {(delta.rejection_reasons ?? []).length > 0 ? (
                <p className="mt-1.5 text-[11px] text-crimson-bright">
                  {(delta.rejection_reasons ?? []).join(' ')}
                </p>
              ) : null}
            </div>
          )
        })}
      </div>

      {budgetResult ? (
        <div className="rounded-xl border border-hairline bg-obsidian/70 p-3.5">
          <h3 className="font-mono text-[10px] tracking-wider text-teal-bright uppercase">
            Budget frontier
          </h3>
          <p className="mt-1 text-xs text-muted">{budgetResult.diagnostic_message}</p>
          <div className="mt-2.5 space-y-1.5 font-mono text-[11px] tabular-nums">
            {(budgetResult.frontier ?? []).map((pt) => (
              <div
                key={pt.extra_copies}
                className="flex items-center justify-between rounded-lg bg-surface px-2.5 py-1.5"
              >
                <span className="text-ceramic">
                  +{pt.extra_copies} pkt ({(pt.selected_cells ?? []).join('')})
                </span>
                <span className="text-teal-bright">
                  {formatPct(pt.achieved_joint_fraction)} joint
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
