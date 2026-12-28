import { formatPct, type LiveSplitEvaluation } from '../../lib/stripGraph'
import type {
  BudgetResponse,
  ComponentOutcome,
  FieldOutcomeState,
  FixtureKey,
  Instance,
  ResultBundle,
  ValidateResponse,
  VisualTestResponse,
  WorkspaceStep,
} from '../../types/contract'
import { AcquirePanel } from './AcquirePanel'
import { ComparisonDiffPanel } from './ComparisonDiffPanel'
import { TriageQueuePanel } from './TriageQueuePanel'
import { VerifyExportPanel } from './VerifyExportPanel'

function stateBadgeClass(state: FieldOutcomeState): string {
  if (state === 'PRESERVED') return 'border-teal/50 bg-petrol/40 text-teal-bright'
  if (state === 'UNKNOWN') return 'border-amber/50 bg-amber/15 text-amber'
  return 'border-crimson-bright/40 bg-crimson/20 text-crimson-bright'
}

function ComponentCard({ comp }: { comp: ComponentOutcome }) {
  return (
    <div className="rounded-xl border border-hairline bg-obsidian/70 p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="font-mono text-xs font-medium text-ceramic">
          {comp.role.toUpperCase()}: {comp.cell_ids.join('')}
        </p>
        <span
          className={`rounded-full border px-2 py-0.5 font-mono text-[9px] uppercase ${
            comp.status === 'COMPLETE'
              ? 'border-teal/50 bg-petrol/40 text-teal-bright'
              : comp.status === 'UNRESOLVED_UNKNOWN'
                ? 'border-amber/50 bg-amber/15 text-amber'
                : 'border-crimson-bright/40 bg-crimson/20 text-crimson-bright'
          }`}
        >
          {comp.status}
        </span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-1.5">
        {comp.field_outcomes.map((fo) => (
          <div
            key={fo.field}
            className="flex items-center justify-between rounded-md bg-surface px-2 py-1 font-mono text-[10px]"
          >
            <span className="text-muted">{fo.field}</span>
            <span className={`rounded px-1.5 py-0.5 text-[9px] border ${stateBadgeClass(fo.state)}`}>
              {fo.state}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

interface TelemetryPanelProps {
  activeStep: WorkspaceStep
  activeFixture: FixtureKey
  bundle: ResultBundle | null
  instances: Instance[]
  split: LiveSplitEvaluation
  validation: ValidateResponse | null
  budgetResult: BudgetResponse | null
  visualTest: VisualTestResponse | null
  selectedInstanceId: string | null
  onSelectInstance: (id: string) => void
  onLoadFixture: (key: FixtureKey) => void
  onUploadExtract: (file: File, allowFallback: boolean) => Promise<void>
  onConfirmInstance: (inst: Instance, rawText: string) => Promise<void>
  onOpenHistory: () => void
  invalidatedByEdit: boolean
  onRerunAudit: () => Promise<void>
  optimizedLabel: 'BEG' | 'CGJ'
  onSelectOptimizedLabel: (label: 'BEG' | 'CGJ') => void
  onRunOptimize: (allowRelocation: boolean) => Promise<void>
  onRunBudget: () => Promise<void>
  onRunVisualTest: () => Promise<void>
  onExportBundle: () => Promise<void>
  isPhotoAudit: boolean
  busy: boolean
}

export function TelemetryPanel(props: TelemetryPanelProps) {
  const { bundle, split, activeStep } = props
  const allConn = bundle?.population_summary?.all_connected
  const connStock = bundle?.population_summary?.connected_stock
  const rect = bundle?.population_summary?.rectangular

  return (
    <aside
      aria-label="Editorial audit telemetry panel"
      className="flex min-h-[640px] flex-col gap-4 rounded-2xl border border-hairline bg-surface p-4 sm:p-5"
    >
      {/* Always-visible Population Transparency Strip */}
      <div>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="font-mono text-[10px] tracking-[0.14em] text-muted uppercase">
            Population transparency
          </h2>
          {bundle?.intact_control ? (
            <span className="font-mono text-[10px] text-teal-bright">
              Intact: {bundle.intact_control.status}
            </span>
          ) : null}
        </div>
        <div className="grid grid-cols-3 gap-2">
          {[
            { label: 'All conn.', data: allConn },
            { label: 'Conn. stock', data: connStock },
            { label: 'Rectangular', data: rect },
          ].map(({ label, data }) => (
            <div key={label} className="rounded-xl border border-hairline bg-obsidian/70 p-2.5">
              <p className="font-mono text-[9px] text-muted uppercase">{label}</p>
              <p className="mt-1 font-mono text-sm font-medium text-ceramic tabular-nums">
                {data ? `${data.joint_successes}/${data.total_events}` : 'N/A'}
              </p>
              <p className="font-mono text-[10px] text-teal-bright tabular-nums">
                {data ? formatPct(data.joint_metrics.stable) : 'N/A'}
              </p>
              <p className="mt-0.5 font-mono text-[9px] text-muted tabular-nums">
                out: {data ? `${data.outgoing_successes}/${data.total_events}` : 'N/A'}
              </p>
            </div>
          ))}
        </div>
      </div>

      {/* Stage-specific Content */}
      <div className="flex-1 overflow-y-auto pr-0.5">
        {activeStep === 'acquire' ? (
          <AcquirePanel
            activeFixture={props.activeFixture}
            onLoadFixture={props.onLoadFixture}
            onUploadExtract={props.onUploadExtract}
            validation={props.validation}
            busy={props.busy}
          />
        ) : activeStep === 'confirm' ? (
          <TriageQueuePanel
            instances={props.instances}
            triageQueue={bundle?.triage_queue ?? []}
            selectedInstanceId={props.selectedInstanceId}
            onSelectInstance={props.onSelectInstance}
            onConfirmInstance={props.onConfirmInstance}
            onOpenHistory={props.onOpenHistory}
            invalidatedByEdit={props.invalidatedByEdit}
            onRerunAudit={props.onRerunAudit}
            busy={props.busy}
          />
        ) : activeStep === 'compare' ? (
          <ComparisonDiffPanel
            deltas={bundle?.deltas ?? []}
            scarcityBound={bundle?.scarcity_bound ?? null}
            budgetResult={props.budgetResult}
            optimizedLabel={props.optimizedLabel}
            onSelectOptimizedLabel={props.onSelectOptimizedLabel}
            onRunOptimize={props.onRunOptimize}
            onRunBudget={props.onRunBudget}
            isPhotoAudit={props.isPhotoAudit}
            busy={props.busy}
          />
        ) : activeStep === 'verify' ? (
          <VerifyExportPanel
            bundle={bundle}
            visualTest={props.visualTest}
            onRunVisualTest={props.onRunVisualTest}
            onExportBundle={props.onExportBundle}
            busy={props.busy}
          />
        ) : (
          /* Default: Audit live split breakdown */
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="font-mono text-[10px] tracking-wider text-muted uppercase">
                Live split outcome
              </h3>
              <span className="font-mono text-[10px] text-muted tabular-nums">
                Incomplete stock: {split.incompleteStockUnits}
              </span>
            </div>

            {split.outgoingOutcome ? (
              <ComponentCard comp={split.outgoingOutcome} />
            ) : (
              <div className="rounded-xl border border-dashed border-hairline bg-obsidian/40 p-3 text-xs text-muted">
                No outgoing tear selected. Click any cell on the stage or select the CH split
                witness preset.
              </div>
            )}

            {split.stockOutcomes.map((comp) => (
              <ComponentCard key={comp.component_id} comp={comp} />
            ))}
          </div>
        )}
      </div>
    </aside>
  )
}
