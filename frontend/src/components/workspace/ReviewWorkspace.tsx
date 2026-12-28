import { X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { striplintApi } from '../../lib/api'
import { evaluateLiveSplit } from '../../lib/stripGraph'
import type {
  AuditPlan,
  BudgetResponse,
  DesignSnapshot,
  FixtureKey,
  ResultBundle,
  SourceRevision,
  StageMode,
  ValidateResponse,
  VisualTestResponse,
  WorkspaceStep,
} from '../../types/contract'
import { BlisterAuditStage } from './BlisterAuditStage'
import { TelemetryPanel } from './TelemetryPanel'
import { WorkspaceHeader } from './WorkspaceHeader'

interface ReviewWorkspaceProps {
  initialFixture: FixtureKey
  onBackLanding: () => void
  onFixtureChange: (fixture: FixtureKey) => void
}

const DEFAULT_PLAN: AuditPlan = {
  plan_id: 'plan-2x5-reference',
  target_joint_fraction: 0.35,
}

export function ReviewWorkspace({
  initialFixture,
  onBackLanding,
  onFixtureChange,
}: ReviewWorkspaceProps) {
  const [activeFixture, setActiveFixture] = useState<FixtureKey>(initialFixture)
  const [activeStep, setActiveStep] = useState<WorkspaceStep>('audit')
  const [stripView, setStripView] = useState<'current' | 'optimized'>('current')
  const [optimizedLabel, setOptimizedLabel] = useState<'BEG' | 'CGJ'>('BEG')

  const [snapshot, setSnapshot] = useState<DesignSnapshot | null>(null)
  const [optimizedSnap, setOptimizedSnap] = useState<DesignSnapshot | null>(null)
  const [revisionHistory, setRevisionHistory] = useState<SourceRevision[]>([])
  const [bundle, setBundle] = useState<ResultBundle | null>(null)
  const [validation, setValidation] = useState<ValidateResponse | null>(null)
  const [budgetResult, setBudgetResult] = useState<BudgetResponse | null>(null)
  const [visualTest, setVisualTest] = useState<VisualTestResponse | null>(null)

  const [stageMode, setStageMode] = useState<StageMode>('svg')
  const [overlayOpacity, setOverlayOpacity] = useState(0.92)
  const [showHeatmap, setShowHeatmap] = useState(false)
  const [outgoingCells, setOutgoingCells] = useState<string[]>(['C', 'H'])
  const [dosesConsumed, setDosesConsumed] = useState(0)
  const [activeReplayStep, setActiveReplayStep] = useState<number | null>(null)
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(null)

  const [historyOpen, setHistoryOpen] = useState(false)
  const [invalidatedByEdit, setInvalidatedByEdit] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const loadSnapshotAndAudit = useCallback(
    async (key: FixtureKey) => {
      setBusy(true)
      setErrorMsg(null)
      setInvalidatedByEdit(false)
      setBudgetResult(null)
      setVisualTest(null)
      try {
        const snap = await striplintApi.getFixture(key)
        setSnapshot(snap)
        setActiveFixture(key)
        setRevisionHistory([snap.revision])
        setStripView('current')
        setActiveReplayStep(null)
        setDosesConsumed(0)
        onFixtureChange(key)

        const [valRes, audRes] = await Promise.all([
          striplintApi.validate({
            revision: snap.revision,
            geometry: snap.geometry,
            instances: snap.instances ?? [],
            process_profile: snap.process_profile ?? null,
          }),
          striplintApi.audit({
            revision: snap.revision,
            geometry: snap.geometry,
            instances: snap.instances ?? [],
            process_profile: snap.process_profile ?? null,
            plan: DEFAULT_PLAN,
          }),
        ])
        setValidation(valRes)
        setBundle(audRes.bundle)
        if (key === 'cg-photo-triage') {
          setActiveStep('confirm')
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to load fixture.')
      } finally {
        setBusy(false)
      }
    },
    [onFixtureChange],
  )

  useEffect(() => {
    void loadSnapshotAndAudit(initialFixture)
  }, [initialFixture, loadSnapshotAndAudit])

  const activeSnap = stripView === 'optimized' && optimizedSnap ? optimizedSnap : snapshot
  const isPhotoAudit = snapshot?.revision.evidence_level === 'photo_audit'

  const consumedCells = useMemo(() => {
    if (!activeSnap || dosesConsumed <= 0) return []
    return activeSnap.geometry.cells.slice(0, dosesConsumed).map((c) => c.cell_id)
  }, [activeSnap, dosesConsumed])

  const split = useMemo(() => {
    if (!activeSnap) {
      return {
        consumedCells: [],
        outgoingCells: [],
        stockGroups: [],
        outgoingOutcome: null,
        stockOutcomes: [],
        exposedSeamIds: [],
        packetCells: [],
        failedStockCells: [],
        unknownCells: [],
        incompleteStockUnits: 0,
      }
    }
    return evaluateLiveSplit(
      activeSnap.geometry,
      activeSnap.instances ?? [],
      outgoingCells,
      consumedCells,
    )
  }, [activeSnap, outgoingCells, consumedCells])

  const handleToggleCell = useCallback((cellId: string) => {
    setActiveReplayStep(null)
    setOutgoingCells((prev) =>
      prev.includes(cellId) ? prev.filter((id) => id !== cellId) : [...prev, cellId],
    )
  }, [])

  const handleDosesConsumedChange = useCallback(
    (count: number) => {
      setActiveReplayStep(null)
      setDosesConsumed(count)
      if (!activeSnap) return
      const consumedSet = new Set(activeSnap.geometry.cells.slice(0, count).map((c) => c.cell_id))
      setOutgoingCells((prev) => prev.filter((id) => !consumedSet.has(id)))
    },
    [activeSnap],
  )

  const replayTrace = bundle?.replay_results?.[0] ?? null

  const handleSelectReplayStep = useCallback(
    (stepIndex: number | null) => {
      setActiveReplayStep(stepIndex)
      if (stepIndex === null || !replayTrace || !activeSnap) return
      const step = replayTrace.steps.find((s) => s.step_index === stepIndex)
      if (!step) return
      setDosesConsumed(0)
      setOutgoingCells(step.outgoing_cells)
    },
    [replayTrace, activeSnap],
  )

  const handleToggleStripView = useCallback(
    async (mode: 'current' | 'optimized') => {
      if (mode === 'current') {
        setStripView('current')
        return
      }
      if (isPhotoAudit) return
      setBusy(true)
      setErrorMsg(null)
      try {
        const key: FixtureKey = optimizedLabel === 'BEG' ? 'beg' : 'cgj'
        const opt = await striplintApi.getFixture(key)
        setOptimizedSnap(opt)
        setStripView('optimized')
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to load optimized strip.')
      } finally {
        setBusy(false)
      }
    },
    [isPhotoAudit, optimizedLabel],
  )

  const handleUploadExtract = useCallback(async (file: File, allowFallback: boolean) => {
    setBusy(true)
    setErrorMsg(null)
    try {
      const b64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const res = String(reader.result ?? '')
          resolve(res.includes(',') ? res.split(',')[1] : res)
        }
        reader.onerror = () => reject(new Error('Could not read selected file.'))
        reader.readAsDataURL(file)
      })
      const baseSnap = await striplintApi.getFixture('cg')
      const ext = await striplintApi.extract({
        design_id: `design-upload-${Date.now()}`,
        product_id: 'prod-synthamol-500mg',
        source_authorized: true,
        source_permission: 'reviewer_authorized_upload',
        image_base64: b64,
        mime_type: file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png',
        allow_fallback_neon: allowFallback,
      })
      const nextSnap: DesignSnapshot = {
        design_label: 'UPLOAD',
        revision: ext.revision,
        geometry: baseSnap.geometry,
        instances: ext.instances ?? [],
        process_profile: null,
      }
      setSnapshot(nextSnap)
      setRevisionHistory((prev) => [ext.revision, ...prev])
      setStripView('current')
      const [valRes, audRes] = await Promise.all([
        striplintApi.validate({
          revision: nextSnap.revision,
          geometry: nextSnap.geometry,
          instances: nextSnap.instances ?? [],
        }),
        striplintApi.audit({
          revision: nextSnap.revision,
          geometry: nextSnap.geometry,
          instances: nextSnap.instances ?? [],
          plan: DEFAULT_PLAN,
          preliminary_draft: true,
        }),
      ])
      setValidation(valRes)
      setBundle(audRes.bundle)
      setActiveStep('confirm')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Extraction failed.')
    } finally {
      setBusy(false)
    }
  }, [])

  const handleConfirmInstance = useCallback(
    async (inst: DesignSnapshot['instances'] extends (infer T)[] | undefined ? T : never, rawText: string) => {
      if (!snapshot) return
      setBusy(true)
      setErrorMsg(null)
      try {
        const res = await striplintApi.deriveRevision({
          revision: snapshot.revision,
          instances: snapshot.instances ?? [],
          instance_id: inst.instance_id,
          new_raw: rawText,
          observation_state: 'visible',
          review_state: 'confirmed',
          reviewer: 'reviewer_ui',
          note: `Confirmed ${inst.type} on cell ${inst.cell_hint ?? ''}`,
        })
        setSnapshot({
          ...snapshot,
          revision: res.revision,
          instances: res.instances,
        })
        setRevisionHistory((prev) => [res.revision, ...prev])
        setInvalidatedByEdit(res.invalidated)
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to derive revision.')
      } finally {
        setBusy(false)
      }
    },
    [snapshot],
  )

  const handleRerunAudit = useCallback(async () => {
    if (!snapshot) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const [valRes, audRes] = await Promise.all([
        striplintApi.validate({
          revision: snapshot.revision,
          geometry: snapshot.geometry,
          instances: snapshot.instances ?? [],
          process_profile: snapshot.process_profile ?? null,
        }),
        striplintApi.audit({
          revision: snapshot.revision,
          geometry: snapshot.geometry,
          instances: snapshot.instances ?? [],
          process_profile: snapshot.process_profile ?? null,
          plan: DEFAULT_PLAN,
        }),
      ])
      setValidation(valRes)
      setBundle(audRes.bundle)
      setInvalidatedByEdit(false)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Audit failed.')
    } finally {
      setBusy(false)
    }
  }, [snapshot])

  const handleRunOptimize = useCallback(
    async (allowRelocation: boolean) => {
      if (!snapshot || !bundle) return
      if (!snapshot.process_profile) {
        setErrorMsg('Load a calibrated design_simulation fixture (CG) with a ProcessProfile before optimizing.')
        return
      }
      setBusy(true)
      setErrorMsg(null)
      try {
        const res = await striplintApi.optimize({
          revision: snapshot.revision,
          geometry: snapshot.geometry,
          instances: snapshot.instances ?? [],
          process_profile: snapshot.process_profile,
          plan: DEFAULT_PLAN,
          audit_digest: bundle.input_digests.revision_digest,
          allow_relocation: allowRelocation,
        })
        if (res.bundle) setBundle(res.bundle)
        const optKey: FixtureKey = allowRelocation ? 'beg' : 'cgj'
        const optSnap = await striplintApi.getFixture(optKey)
        setOptimizedSnap(optSnap)
        setOptimizedLabel(allowRelocation ? 'BEG' : 'CGJ')
        setStripView('optimized')
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Optimization failed.')
      } finally {
        setBusy(false)
      }
    },
    [snapshot, bundle],
  )

  const handleRunBudget = useCallback(async () => {
    if (!snapshot || !bundle || !snapshot.process_profile) {
      setErrorMsg('Budget frontier search requires a calibrated ProcessProfile.')
      return
    }
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await striplintApi.budget({
        revision: snapshot.revision,
        geometry: snapshot.geometry,
        instances: snapshot.instances ?? [],
        process_profile: snapshot.process_profile,
        plan: DEFAULT_PLAN,
        audit_digest: bundle.input_digests.revision_digest,
        target_joint_fraction: 0.35,
        max_extra_copies: 6,
      })
      setBudgetResult(res)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Budget search failed.')
    } finally {
      setBusy(false)
    }
  }, [snapshot, bundle])

  const handleRunVisualTest = useCallback(async () => {
    if (!snapshot) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await striplintApi.visualTest({
        revision: snapshot.revision,
        geometry: snapshot.geometry,
        instances: snapshot.instances ?? [],
        event_ids: ['evt-CG', 'evt-CH', 'evt-BEG'],
        conditions: ['clean', 'glare'],
        model_id: 'gemini-helium',
      })
      setVisualTest(res)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Visual test failed.')
    } finally {
      setBusy(false)
    }
  }, [snapshot])

  const handleExportBundle = useCallback(async () => {
    if (!bundle) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const verified = await striplintApi.exportBundle(bundle)
      const blob = new Blob([JSON.stringify(verified, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `${verified.bundle_id}.json`
      anchor.click()
      URL.revokeObjectURL(url)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Export failed.')
    } finally {
      setBusy(false)
    }
  }, [bundle])

  return (
    <div className="min-h-screen bg-obsidian text-ceramic">
      {snapshot ? (
        <WorkspaceHeader
          activeStep={activeStep}
          onSelectStep={setActiveStep}
          onBackLanding={onBackLanding}
          revision={snapshot.revision}
          revisionCount={revisionHistory.length}
          onOpenHistory={() => setHistoryOpen(true)}
          stripView={stripView}
          optimizedLabel={optimizedLabel}
          onToggleStripView={(mode) => void handleToggleStripView(mode)}
          isPhotoAudit={isPhotoAudit}
        />
      ) : null}

      <main id="main-content" className="mx-auto max-w-[1600px] p-4 sm:p-6">
        {errorMsg ? (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-crimson-bright/40 bg-crimson/15 px-4 py-3 text-xs text-crimson-bright"
          >
            {errorMsg}
          </div>
        ) : null}

        {!activeSnap ? (
          <div className="flex min-h-[60vh] items-center justify-center rounded-2xl border border-hairline bg-surface">
            <p className="font-mono text-xs text-muted">
              {errorMsg ? 'Unable to connect to StripLint API.' : 'Loading blister strip audit…'}
            </p>
          </div>
        ) : (
          <div className="grid gap-4 lg:grid-cols-[65fr_35fr]">
            <BlisterAuditStage
              geometry={activeSnap.geometry}
              instances={activeSnap.instances ?? []}
              split={split}
              stageMode={stageMode}
              onStageModeChange={setStageMode}
              overlayOpacity={overlayOpacity}
              onOpacityChange={setOverlayOpacity}
              showHeatmap={showHeatmap}
              onToggleHeatmap={() => setShowHeatmap((v) => !v)}
              dosesConsumed={dosesConsumed}
              onDosesConsumedChange={handleDosesConsumedChange}
              selectedInstanceId={selectedInstanceId}
              onSelectInstance={(id) => {
                setSelectedInstanceId(id)
                setActiveStep('confirm')
              }}
              onToggleCell={handleToggleCell}
              onApplyPreset={(cells) => {
                setActiveReplayStep(null)
                setDosesConsumed(0)
                setOutgoingCells(cells)
              }}
              onResetTear={() => {
                setActiveReplayStep(null)
                setDosesConsumed(0)
                setOutgoingCells([])
              }}
              replayTrace={replayTrace}
              activeReplayStep={activeReplayStep}
              onSelectReplayStep={handleSelectReplayStep}
            />

            <TelemetryPanel
              activeStep={activeStep}
              activeFixture={activeFixture}
              bundle={bundle}
              instances={activeSnap.instances ?? []}
              split={split}
              validation={validation}
              budgetResult={budgetResult}
              visualTest={visualTest}
              selectedInstanceId={selectedInstanceId}
              onSelectInstance={setSelectedInstanceId}
              onLoadFixture={(key) => void loadSnapshotAndAudit(key)}
              onUploadExtract={handleUploadExtract}
              onConfirmInstance={handleConfirmInstance}
              onOpenHistory={() => setHistoryOpen(true)}
              invalidatedByEdit={invalidatedByEdit}
              onRerunAudit={handleRerunAudit}
              optimizedLabel={optimizedLabel}
              onSelectOptimizedLabel={setOptimizedLabel}
              onRunOptimize={handleRunOptimize}
              onRunBudget={handleRunBudget}
              onRunVisualTest={handleRunVisualTest}
              onExportBundle={handleExportBundle}
              isPhotoAudit={isPhotoAudit}
              busy={busy}
            />
          </div>
        )}
      </main>

      {/* Immutable Revision History Drawer */}
      {historyOpen ? (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-obsidian/70 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Immutable revision history"
        >
          <div className="h-full w-full max-w-md overflow-y-auto border-l border-hairline bg-surface p-6 overscroll-contain">
            <div className="flex items-center justify-between">
              <h2 className="font-serif text-2xl text-ceramic">Revision history</h2>
              <button
                type="button"
                onClick={() => setHistoryOpen(false)}
                aria-label="Close revision history"
                className="cursor-pointer rounded-full border border-hairline p-1.5 text-muted hover:text-ceramic"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <p className="mt-2 text-xs text-muted">
              Every reviewer edit creates a child SourceRevision linked by parent_revision_id.
              Restoring an older revision requires re-running the audit.
            </p>
            <div className="mt-5 space-y-3">
              {revisionHistory.map((rev, idx) => (
                <div
                  key={rev.revision_id}
                  className="rounded-xl border border-hairline bg-obsidian/70 p-3.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-medium text-ceramic">
                      {rev.revision_id}
                    </span>
                    <span className="font-mono text-[10px] text-teal-bright uppercase">
                      {idx === 0 ? 'Current' : `v-${idx}`}
                    </span>
                  </div>
                  <p className="mt-1 font-mono text-[10px] text-muted">
                    parent: {rev.parent_revision_id ?? 'root'}
                  </p>
                  <p className="mt-1 text-xs text-ceramic/80">
                    {rev.notes ?? `Reviewer: ${rev.reviewer}`}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
