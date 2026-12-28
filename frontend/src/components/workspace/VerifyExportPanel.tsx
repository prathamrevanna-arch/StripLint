import { Download, ShieldCheck } from 'lucide-react'
import type { ResultBundle, VisualTestResponse } from '../../types/contract'

interface VerifyExportPanelProps {
  bundle: ResultBundle | null
  visualTest: VisualTestResponse | null
  onRunVisualTest: () => Promise<void>
  onExportBundle: () => Promise<void>
  busy: boolean
}

export function VerifyExportPanel({
  bundle,
  visualTest,
  onRunVisualTest,
  onExportBundle,
  busy,
}: VerifyExportPanelProps) {
  const allConn = bundle?.population_summary?.all_connected
  const rect = bundle?.population_summary?.rectangular
  const stock = bundle?.population_summary?.connected_stock

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-hairline bg-obsidian/70 p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-teal-bright uppercase">
            <ShieldCheck className="h-4 w-4" aria-hidden="true" />
            <span>Independent check</span>
          </span>
          <span
            className={`rounded-full px-2.5 py-0.5 font-mono text-[10px] uppercase ${
              bundle?.independent_check_passed
                ? 'border border-teal/50 bg-petrol/40 text-teal-bright'
                : 'border border-amber/50 bg-amber/15 text-amber'
            }`}
          >
            {bundle?.independent_check_passed ? 'Passed' : 'Pending review'}
          </span>
        </div>

        <dl className="mt-3 grid grid-cols-2 gap-2 font-mono text-[11px]">
          <div className="rounded-lg bg-surface p-2">
            <dt className="text-[10px] text-muted uppercase">Solver status</dt>
            <dd className="mt-0.5 text-ceramic">{bundle?.solver_proof_status ?? 'N/A'}</dd>
          </div>
          <div className="rounded-lg bg-surface p-2">
            <dt className="text-[10px] text-muted uppercase">Elapsed</dt>
            <dd className="mt-0.5 text-ceramic tabular-nums">
              {bundle?.solver_elapsed_s != null ? `${(bundle.solver_elapsed_s * 1000).toFixed(1)} ms` : 'N/A'}
            </dd>
          </div>
        </dl>
      </div>

      {/* Blind Visual Fragment Evaluation */}
      <div className="rounded-xl border border-hairline bg-obsidian/70 p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-mono text-[10px] tracking-wider text-ceramic uppercase">
            Blind visual test (POST /visual-test)
          </h3>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onRunVisualTest()}
            className="cursor-pointer rounded-full border border-hairline-strong px-3 py-1 text-[11px] text-ceramic hover:border-teal-bright hover:text-teal-bright disabled:opacity-50"
          >
            {busy ? 'Running…' : 'Run blind test'}
          </button>
        </div>
        <p className="mt-1.5 text-[11px] text-muted">
          Model recognition runs on isolated rendered fragments and stays strictly separate from
          geometric scores.
        </p>

        {visualTest ? (
          <div className="mt-3 grid grid-cols-2 gap-2 font-mono text-[10px] tabular-nums">
            <div className="rounded-lg border border-teal/35 bg-petrol/20 p-2">
              <p className="text-muted">Geom complete / Exact</p>
              <p className="mt-1 text-base text-teal-bright">
                {visualTest.matrix_counts?.geom_complete_model_exact ?? 0}
              </p>
            </div>
            <div className="rounded-lg border border-amber/35 bg-amber/10 p-2">
              <p className="text-muted">Geom complete / Abstained</p>
              <p className="mt-1 text-base text-amber">
                {visualTest.matrix_counts?.geom_complete_model_abstained_or_wrong ?? 0}
              </p>
            </div>
            <div className="rounded-lg border border-hairline bg-surface p-2">
              <p className="text-muted">Geom incomplete / Missing</p>
              <p className="mt-1 text-base text-ceramic">
                {visualTest.matrix_counts?.geom_incomplete_model_abstained_or_missing ?? 0}
              </p>
            </div>
            <div className="rounded-lg border border-crimson-bright/35 bg-crimson/15 p-2">
              <p className="text-muted">Geom incomplete / Halluc.</p>
              <p className="mt-1 text-base text-crimson-bright">
                {visualTest.matrix_counts?.geom_incomplete_model_hallucinated ?? 0}
              </p>
            </div>
          </div>
        ) : null}
      </div>

      {/* Read-only gemini-helium summary of deterministic JSON */}
      <div className="rounded-xl border border-hairline bg-obsidian/70 p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-mono text-[10px] tracking-wider text-muted uppercase">
            Read-only explanation
          </h3>
          <span className="rounded-full border border-hairline px-2 py-0.5 font-mono text-[9px] text-muted">
            gemini-helium summary
          </span>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-ceramic/85">
          {allConn
            ? `Deterministic evaluation of ${allConn.total_events} connected splits records ${allConn.outgoing_successes}/${allConn.total_events} outgoing passes and ${allConn.joint_successes}/${allConn.total_events} joint passes. Rectangular cuts report ${rect?.joint_successes ?? 0}/${rect?.total_events ?? 0} joint passes, while connected-stock cuts report ${stock?.joint_successes ?? 0}/${stock?.total_events ?? 0}. This summary reads computed JSON only and cannot alter scores.`
            : 'Run an audit to generate a read-only summary from deterministic JSON.'}
        </p>
      </div>

      <button
        type="button"
        disabled={!bundle || busy}
        onClick={() => void onExportBundle()}
        className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-crimson px-4 py-2.5 text-xs font-semibold text-ceramic transition-colors hover:bg-crimson-bright disabled:opacity-50"
      >
        <Download className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Export verified JSON bundle</span>
      </button>

      <p className="text-[11px] leading-relaxed text-muted">
        {bundle?.export_restrictions?.disclaimer ??
          'Engineering audit and decision-support output only. Does not establish regulatory approval, clinical advice, manufacturing readiness, or pack release authorization.'}
      </p>
    </div>
  )
}
