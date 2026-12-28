import { RotateCcw } from 'lucide-react'
import { useMemo } from 'react'
import { computeCellFailureHeatmap, type LiveSplitEvaluation } from '../../lib/stripGraph'
import type {
  Instance,
  ReplayTraceResult,
  StageMode,
  StripGeometry,
} from '../../types/contract'
import { BlisterStripScene } from '../three/BlisterStripScene'
import { StripSvgOverlay } from './StripSvgOverlay'

interface BlisterAuditStageProps {
  geometry: StripGeometry
  instances: Instance[]
  split: LiveSplitEvaluation
  stageMode: StageMode
  onStageModeChange: (mode: StageMode) => void
  overlayOpacity: number
  onOpacityChange: (value: number) => void
  showHeatmap: boolean
  onToggleHeatmap: () => void
  dosesConsumed: number
  onDosesConsumedChange: (count: number) => void
  selectedInstanceId: string | null
  onSelectInstance: (instanceId: string) => void
  onToggleCell: (cellId: string) => void
  onApplyPreset: (cells: string[]) => void
  onResetTear: () => void
  replayTrace: ReplayTraceResult | null
  activeReplayStep: number | null
  onSelectReplayStep: (stepIndex: number | null) => void
}

export function BlisterAuditStage({
  geometry,
  instances,
  split,
  stageMode,
  onStageModeChange,
  overlayOpacity,
  onOpacityChange,
  showHeatmap,
  onToggleHeatmap,
  dosesConsumed,
  onDosesConsumedChange,
  selectedInstanceId,
  onSelectInstance,
  onToggleCell,
  onApplyPreset,
  onResetTear,
  replayTrace,
  activeReplayStep,
  onSelectReplayStep,
}: BlisterAuditStageProps) {
  const heatmap = useMemo(
    () => computeCellFailureHeatmap(geometry, instances),
    [geometry, instances],
  )
  const cellIds = useMemo(() => geometry.cells.map((c) => c.cell_id), [geometry.cells])

  return (
    <section
      aria-label="Interactive blister strip stage"
      className="flex min-h-[640px] flex-col rounded-2xl border border-hairline bg-surface/60"
    >
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline px-4 py-3">
        <div className="flex items-center rounded-full border border-hairline bg-obsidian p-0.5" role="group" aria-label="Stage render mode">
          {(
            [
              { id: 'svg', label: '2D SVG Overlay' },
              { id: 'split', label: 'Side-by-Side Source' },
              { id: '3d', label: '3D Fragment' },
            ] as const
          ).map((mode) => (
            <button
              key={mode.id}
              type="button"
              onClick={() => onStageModeChange(mode.id)}
              className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                stageMode === mode.id
                  ? 'bg-ceramic text-obsidian'
                  : 'text-muted hover:text-ceramic'
              }`}
            >
              {mode.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onApplyPreset(['C', 'H'])}
            className="cursor-pointer rounded-full border border-hairline px-2.5 py-1 font-mono text-[11px] text-ceramic transition-colors hover:border-crimson-bright hover:text-crimson-bright"
          >
            CH split witness
          </button>
          <button
            type="button"
            onClick={onToggleHeatmap}
            aria-pressed={showHeatmap}
            className={`cursor-pointer rounded-full border px-2.5 py-1 font-mono text-[11px] transition-colors ${
              showHeatmap
                ? 'border-crimson-bright bg-crimson/20 text-crimson-bright'
                : 'border-hairline text-muted hover:text-ceramic'
            }`}
          >
            Heatmap
          </button>
          <button
            type="button"
            onClick={onResetTear}
            className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-hairline px-2.5 py-1 font-mono text-[11px] text-muted transition-colors hover:border-hairline-strong hover:text-ceramic"
            aria-label="Reset tear selection"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span>Reset</span>
          </button>
        </div>
      </div>

      {/* Main Obsidian Canvas Area */}
      <div className="relative flex-1 overflow-hidden bg-obsidian p-4 sm:p-6">
        {stageMode === '3d' ? (
          <div className="h-[440px] w-full">
            <BlisterStripScene
              mode="workspace"
              cellIds={cellIds}
              outgoingCells={split.outgoingCells}
              consumedCells={split.consumedCells}
              packetCells={split.packetCells}
              failedStockCells={split.failedStockCells}
              unknownCells={split.unknownCells}
              onToggleCell={onToggleCell}
            />
          </div>
        ) : stageMode === 'split' ? (
          <div className="grid h-full min-h-[380px] gap-4 md:grid-cols-2">
            <div className="flex flex-col rounded-xl border border-hairline bg-[#0f1315] p-3">
              <p className="mb-2 font-mono text-[10px] tracking-wider text-muted uppercase">
                Rectified Source (no overlay)
              </p>
              <div className="flex-1">
                <StripSvgOverlay
                  geometry={geometry}
                  instances={[]}
                  split={{
                    ...split,
                    outgoingCells: [],
                    failedStockCells: [],
                    exposedSeamIds: [],
                  }}
                  heatmap={heatmap}
                  showHeatmap={false}
                  overlayOpacity={1}
                  showSourceBackdrop
                  selectedInstanceId={null}
                  onSelectInstance={() => {}}
                  onToggleCell={onToggleCell}
                />
              </div>
            </div>
            <div className="flex flex-col rounded-xl border border-hairline bg-[#0f1315] p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="font-mono text-[10px] tracking-wider text-teal-bright uppercase">
                  SVG Audit Overlay
                </p>
                <label className="flex items-center gap-2 font-mono text-[10px] text-muted">
                  <span>Opacity</span>
                  <input
                    type="range"
                    min={0.2}
                    max={1}
                    step={0.05}
                    value={overlayOpacity}
                    onChange={(e) => onOpacityChange(Number(e.target.value))}
                    className="clinical-range w-20"
                  />
                </label>
              </div>
              <div className="flex-1">
                <StripSvgOverlay
                  geometry={geometry}
                  instances={instances}
                  split={split}
                  heatmap={heatmap}
                  showHeatmap={showHeatmap}
                  overlayOpacity={overlayOpacity}
                  showSourceBackdrop
                  selectedInstanceId={selectedInstanceId}
                  onSelectInstance={onSelectInstance}
                  onToggleCell={onToggleCell}
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="flex h-full min-h-[380px] flex-col justify-center">
            <StripSvgOverlay
              geometry={geometry}
              instances={instances}
              split={split}
              heatmap={heatmap}
              showHeatmap={showHeatmap}
              overlayOpacity={1}
              showSourceBackdrop={false}
              selectedInstanceId={selectedInstanceId}
              onSelectInstance={onSelectInstance}
              onToggleCell={onToggleCell}
            />
          </div>
        )}

        {/* Legend pill inside bottom-right of canvas */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 font-mono text-[10px] text-muted">
          <div className="flex flex-wrap items-center gap-4">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm border border-teal-bright bg-petrol/60" aria-hidden="true" />
              <span>PRESERVED</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm border border-crimson-bright bg-crimson/40" aria-hidden="true" />
              <span>MISSING / Severed seam</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm border border-amber bg-amber/30" aria-hidden="true" />
              <span>UNKNOWN (0 credit)</span>
            </span>
          </div>
          <span>Click any pocket to tear or restore.</span>
        </div>
      </div>

      {/* Bottom Controls: Doses Consumed Slider + Sequential Replay Stepper */}
      <div className="border-t border-hairline bg-obsidian/70 px-4 py-4">
        <div className="grid gap-4 md:grid-cols-[1fr_1.35fr] md:items-center">
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label
                htmlFor="doses-consumed-slider"
                className="font-mono text-[11px] tracking-wider text-ceramic uppercase"
              >
                Doses Consumed
              </label>
              <span className="font-mono text-xs text-teal-bright tabular-nums">
                {dosesConsumed} / {geometry.cells.length}
              </span>
            </div>
            <input
              id="doses-consumed-slider"
              type="range"
              min={0}
              max={geometry.cells.length}
              step={1}
              value={dosesConsumed}
              onChange={(e) => onDosesConsumedChange(Number(e.target.value))}
              className="clinical-range w-full"
            />
          </div>

          {replayTrace ? (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="font-mono text-[10px] tracking-wider text-muted uppercase">
                  Sequential replay ({replayTrace.trace_id})
                </span>
                <span className="font-mono text-[10px] text-crimson-bright tabular-nums">
                  First fail: step {replayTrace.first_stock_failure_step ?? 'none'} | Peak incomplete:{' '}
                  {replayTrace.peak_incomplete_stock_units}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {replayTrace.steps.map((step) => {
                  const active = activeReplayStep === step.step_index
                  const failed = !step.outgoing_complete || step.stock_complete === false
                  return (
                    <button
                      key={step.step_index}
                      type="button"
                      onClick={() => onSelectReplayStep(active ? null : step.step_index)}
                      className={`cursor-pointer rounded-full border px-2.5 py-1 font-mono text-[10px] transition-colors tabular-nums ${
                        active
                          ? 'border-ceramic bg-ceramic text-obsidian'
                          : failed
                            ? 'border-crimson-bright/40 bg-crimson/15 text-crimson-bright hover:border-crimson-bright'
                            : 'border-teal/50 bg-petrol/30 text-teal-bright hover:border-teal-bright'
                      }`}
                    >
                      S{step.step_index}: {step.outgoing_cells.join('')}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  )
}
