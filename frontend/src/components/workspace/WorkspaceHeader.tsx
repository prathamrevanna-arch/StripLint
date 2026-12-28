import { ArrowLeft, History, Lock } from 'lucide-react'
import type { EvidenceLevel, SourceRevision, WorkspaceStep } from '../../types/contract'

const STEPS: { id: WorkspaceStep; label: string }[] = [
  { id: 'acquire', label: 'Acquire' },
  { id: 'confirm', label: 'Confirm' },
  { id: 'audit', label: 'Audit' },
  { id: 'compare', label: 'Compare' },
  { id: 'verify', label: 'Verify' },
]

function evidenceLabel(level: EvidenceLevel): string {
  if (level === 'photo_audit') return 'Photo Audit'
  if (level === 'engineering_evaluation') return 'Engineering Evaluation'
  return 'Design Simulation'
}

interface WorkspaceHeaderProps {
  activeStep: WorkspaceStep
  onSelectStep: (step: WorkspaceStep) => void
  onBackLanding: () => void
  revision: SourceRevision
  revisionCount: number
  onOpenHistory: () => void
  stripView: 'current' | 'optimized'
  optimizedLabel: 'BEG' | 'CGJ'
  onToggleStripView: (mode: 'current' | 'optimized') => void
  isPhotoAudit: boolean
}

export function WorkspaceHeader({
  activeStep,
  onSelectStep,
  onBackLanding,
  revision,
  revisionCount,
  onOpenHistory,
  stripView,
  optimizedLabel,
  onToggleStripView,
  isPhotoAudit,
}: WorkspaceHeaderProps) {
  const provenance = revision.model_provenance ?? 'Manual'

  return (
    <header className="sticky top-0 z-30 border-b border-hairline bg-obsidian/92 px-4 py-3 backdrop-blur-md sm:px-6">
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3">
        {/* Left: Back + Brand + Evidence Badges */}
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={onBackLanding}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-hairline px-3 py-1.5 text-xs text-muted transition-colors hover:border-hairline-strong hover:text-ceramic"
            aria-label="Back to landing page"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="font-semibold tracking-wider text-ceramic uppercase" translate="no">
              StripLint
            </span>
          </button>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] tracking-wider uppercase ${
              isPhotoAudit
                ? 'border-amber/50 bg-amber/15 text-amber'
                : 'border-teal/50 bg-petrol/40 text-teal-bright'
            }`}
          >
            {evidenceLabel(revision.evidence_level ?? 'design_simulation')}
          </span>

          <span className="inline-flex items-center rounded-full border border-hairline bg-surface px-2.5 py-1 font-mono text-[10px] text-ceramic/80">
            Model: {provenance}
          </span>

          <button
            type="button"
            onClick={onOpenHistory}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-surface px-2.5 py-1 font-mono text-[10px] text-muted transition-colors hover:border-hairline-strong hover:text-ceramic"
            aria-label="Open immutable revision history"
          >
            <History className="h-3 w-3" aria-hidden="true" />
            <span>
              {revision.revision_id} ({revisionCount})
            </span>
          </button>
        </div>

        {/* Center: 5-step Reviewer Flow */}
        <nav aria-label="Reviewer workflow steps" className="flex items-center rounded-full border border-hairline bg-surface p-0.5">
          {STEPS.map((step, idx) => {
            const active = step.id === activeStep
            return (
              <button
                key={step.id}
                type="button"
                onClick={() => onSelectStep(step.id)}
                className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  active
                    ? 'bg-ceramic text-obsidian'
                    : 'text-muted hover:text-ceramic'
                }`}
              >
                <span className="mr-1 hidden font-mono text-[10px] opacity-65 sm:inline tabular-nums">
                  {idx + 1}
                </span>
                {step.label}
              </button>
            )
          })}
        </nav>

        {/* Right: Current Strip vs Optimized Strip Toggle */}
        <div
          className="flex items-center rounded-full border border-hairline bg-surface p-0.5"
          role="group"
          aria-label="Strip comparison mode"
        >
          <button
            type="button"
            onClick={() => onToggleStripView('current')}
            className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors ${
              stripView === 'current'
                ? 'bg-surface-raised text-ceramic ring-1 ring-hairline-strong'
                : 'text-muted hover:text-ceramic'
            }`}
          >
            Current Strip
          </button>
          <button
            type="button"
            disabled={isPhotoAudit}
            title={
              isPhotoAudit
                ? 'Relocation recommendations are withheld under photo_audit evidence level.'
                : `Switch to optimized ${optimizedLabel} strip layout`
            }
            onClick={() => onToggleStripView('optimized')}
            className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
              isPhotoAudit
                ? 'cursor-not-allowed text-muted/50'
                : stripView === 'optimized'
                  ? 'cursor-pointer bg-petrol text-teal-bright ring-1 ring-teal'
                  : 'cursor-pointer text-muted hover:text-ceramic'
            }`}
          >
            {isPhotoAudit ? <Lock className="h-3 w-3" aria-hidden="true" /> : null}
            <span>Optimized Strip ({optimizedLabel})</span>
          </button>
        </div>
      </div>
    </header>
  )
}
