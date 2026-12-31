import { useEffect, useId, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Grid2x2,
  Loader2,
  ShieldAlert,
} from "lucide-react";
import { cn, formatPct } from "@/lib/utils";
import type { QuadCorners } from "@/lib/photoGeom";
import { sanitizeTranscribedText } from "../engine/engineHelpers";
import {
  photoRectifiedFoilUrl,
  type FragmentComparisonResult,
  type PhotoAuditResponse,
  type PhotoOptimizationEnvelope,
  type PhotoPocket,
  type PhotoSessionState,
} from "@/lib/photoApi";
import type {
  InstanceEdit,
  OptControlsState,
  PhotoStageTab,
} from "@/components/photo/usePhotoWorkflow";
import {
  ErrorChecklist,
  FieldStateBadge,
  type FriendlyErrorValue,
} from "@/components/photo/PhotoPrimitives";
import {
  computeCellRowColMap,
  FIELD_COLORS,
  formatFieldPlainLabel,
  formatSignedArea,
  isSyntheticPlaceholder,
  matchDiffInstances,
  resolveInstanceCellKey,
  SolverLayoutSvg,
} from "@/components/photo/PhotoOptimizeCompareView";

interface PhotoOverviewReportProps {
  session: PhotoSessionState;
  foilCorners: QuadCorners | null;
  pockets: PhotoPocket[];
  isSyntheticSession: boolean;
  isPiiHold: boolean;
  geminiConfigured: boolean;
  cloudExtractionEnabled?: boolean;
  geminiReady?: boolean;
  uploadPhase?: string | null;
  instEdits: Record<string, InstanceEdit>;
  optControls: OptControlsState;
  optEnvelope: PhotoOptimizationEnvelope | null;
  optError: FriendlyErrorValue | null;
  fragmentComparison: FragmentComparisonResult | null;
  fragmentError: FriendlyErrorValue | null;
  auditResult?: PhotoAuditResponse | null;
  busy: {
    extracting: boolean;
    projecting: boolean;
    analyzing: boolean;
    comparing: boolean;
  };
  onRunExtract: (opts: { sourceAuthorized: boolean; allowFallbackNeon: boolean }) => void;
  onApplyQuickGrid: (rows: number, cols: number) => void;
  onUpdateOptControls: (patch: Partial<OptControlsState>) => void;
  onRunAutoAnalyze: () => void;
  onCompareFragment: (eventId: string) => void;
  onOpenInspectorTab: (tab: PhotoStageTab) => void;
}

const REQUIRED_FIELDS = ["NAME", "STRENGTH", "BATCH", "EXPIRY"] as const;
const QUICK_GRIDS: readonly [number, number][] = [
  [2, 5],
  [3, 5],
  [2, 4],
  [2, 6],
];
const EXTRA_COPY_OPTIONS = [0, 1, 2, 3] as const;
const INITIAL_CHIP_CAP = 8;
const PROGRESS_STEPS = [
  "Detecting strip & tablets",
  "Reading printed text",
  "Finding best spots to print",
] as const;

function formatEnglishList(items: readonly string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function formatAmpersandList(items: readonly string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} & ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} & ${items[items.length - 1]}`;
}

function formatEventChip(
  eventId: string,
  eventCells?: Record<string, string[]>,
): string {
  const mapped = eventCells?.[eventId];
  if (mapped && mapped.length > 0) {
    const noun = mapped.length === 1 ? "pill" : "pills";
    return `${mapped.length} ${noun} (${mapped.join(", ")})`;
  }
  const cleaned = eventId.replace(/^evt-/i, "").trim();
  if (!cleaned) return eventId;
  let cells: string[];
  if (cleaned.includes("_")) {
    cells = cleaned.split("_").filter(Boolean);
  } else if (/^[A-Za-z]+$/.test(cleaned) && cleaned.length >= 2) {
    cells = cleaned.split("");
  } else {
    cells = [cleaned];
  }
  const noun = cells.length === 1 ? "pill" : "pills";
  return `${cells.length} ${noun} (${cells.join(", ")})`;
}

function detectScriptHint(text: string): string | null {
  if (/[\u0900-\u097F]/.test(text)) return "Devanagari";
  if (/[\u4E00-\u9FFF]/.test(text)) return "CJK";
  if (/[\u0600-\u06FF]/.test(text)) return "Arabic";
  if (/[\u0400-\u04FF]/.test(text)) return "Cyrillic";
  return null;
}

interface FieldGlanceRow {
  field: (typeof REQUIRED_FIELDS)[number];
  label: string;
  color: string;
  primaryText: string | null;
  count: number;
  note: string | null;
  state: "PRESERVED" | "MISSING" | "UNKNOWN";
}

export function PhotoOverviewReport({
  session,
  foilCorners,
  pockets,
  isSyntheticSession,
  isPiiHold,
  geminiConfigured,
  cloudExtractionEnabled,
  geminiReady,
  uploadPhase = null,
  instEdits,
  optControls,
  optEnvelope,
  optError,
  fragmentComparison,
  fragmentError,
  auditResult,
  busy,
  onRunExtract,
  onApplyQuickGrid,
  onUpdateOptControls,
  onRunAutoAnalyze,
  onCompareFragment,
  onOpenInspectorTab,
}: PhotoOverviewReportProps) {
  const [customRows, setCustomRows] = useState("2");
  const [customCols, setCustomCols] = useState("5");
  const [visualMode, setVisualMode] = useState<"side" | "diff">("side");
  const [showPhotoUnderlay, setShowPhotoUnderlay] = useState(false);
  const [showExistingLabels, setShowExistingLabels] = useState(false);
  const [hoveredCalloutCellId, setHoveredCalloutCellId] = useState<string | null>(null);
  const [pinnedCalloutCellId, setPinnedCalloutCellId] = useState<string | null>(null);
  const [showAllRecovered, setShowAllRecovered] = useState(false);
  const [showAllPassing, setShowAllPassing] = useState(false);
  const [showAllRegressed, setShowAllRegressed] = useState(false);
  const [showAllFailing, setShowAllFailing] = useState(false);
  const [showCutTester, setShowCutTester] = useState(false);
  const [showGridPicker, setShowGridPicker] = useState(false);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [lastCalcSnapshot, setLastCalcSnapshot] = useState<{
    allowRelocation: boolean;
    extraCopies: number;
  } | null>(null);

  const rowsInputId = useId();
  const colsInputId = useId();
  const toolbarRowsInputId = useId();
  const toolbarColsInputId = useId();

  const effectiveCloudEnabled = cloudExtractionEnabled ?? geminiConfigured;
  const effectiveGeminiReady =
    geminiReady ?? Boolean(geminiConfigured && effectiveCloudEnabled);

  useEffect(() => {
    setSelectedEventId(null);
    setHoveredCalloutCellId(null);
    setPinnedCalloutCellId(null);
    setShowAllRecovered(false);
    setShowAllPassing(false);
    setShowAllRegressed(false);
    setShowAllFailing(false);
    if (optEnvelope?.opt_run_id) {
      setLastCalcSnapshot({
        allowRelocation: optControls.allowRelocation,
        extraCopies: optControls.extraCopies,
      });
    } else {
      setLastCalcSnapshot(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optEnvelope?.opt_run_id]);

  const settingsDirty = Boolean(
    lastCalcSnapshot &&
      (lastCalcSnapshot.allowRelocation !== optControls.allowRelocation ||
        lastCalcSnapshot.extraCopies !== optControls.extraCopies),
  );

  const missingOcr = !session.extraction?.instances?.length && !isSyntheticSession && !isPiiHold;
  const missingPockets = pockets.length === 0 && !isSyntheticSession;

  const underlayUrl = useMemo(() => {
    if (!showPhotoUnderlay || isSyntheticSession || !foilCorners) return null;
    return photoRectifiedFoilUrl(session.session_id, foilCorners);
  }, [foilCorners, isSyntheticSession, session.session_id, showPhotoUnderlay]);

  const fieldRows: FieldGlanceRow[] = useMemo(() => {
    const hasExtraction = Boolean(session.extraction?.instances?.length);
    const evidence = session.ocr_evidence ?? [];
    const instances = isSyntheticSession
      ? (session.snapshot?.instances ?? session.extraction?.instances ?? [])
      : (session.extraction?.instances ?? []);
    const useEvidence = !isSyntheticSession && evidence.length > 0;

    return REQUIRED_FIELDS.map((field) => {
      const label = formatFieldPlainLabel(field);
      const color = FIELD_COLORS[field] ?? "#8F939D";
      if (!hasExtraction && !isSyntheticSession) {
        return {
          field,
          label,
          color,
          primaryText: null,
          count: 0,
          note: "Not read yet",
          state: "UNKNOWN",
        };
      }
      const matchingInstances = instances.filter(
        (inst) => inst.type.toUpperCase() === field && inst.review_state !== "rejected",
      );

      if (useEvidence) {
        const items = evidence.filter((ev) => ev.field_type.toUpperCase() === field);
        const count = items.length;
        if (count === 0) {
          return {
            field,
            label,
            color,
            primaryText: null,
            count: 0,
            note: null,
            state: "MISSING",
          };
        }

        const displayTexts = items
          .map((ev) => (ev.raw ?? ev.display_candidate ?? "").trim())
          .filter((t) => t.length > 0);
        const textFreq = new Map<string, number>();
        for (const t of displayTexts) {
          textFreq.set(t, (textFreq.get(t) ?? 0) + 1);
        }
        const sortedTexts = Array.from(textFreq.entries()).sort((a, b) => b[1] - a[1]);
        const primaryText = sortedTexts[0]?.[0] ?? null;

        const notes: string[] = [];
        const hasFragment = items.some((ev) => Boolean(ev.is_incomplete_fragment));
        if (hasFragment) notes.push("Includes incomplete fragment");
        const distinctVariants = new Set(displayTexts.map((t) => t.toLowerCase()));
        if (distinctVariants.size > 1) {
          notes.push(`${distinctVariants.size} text variants`);
        }
        const scripts = new Set<string>();
        for (const t of displayTexts) {
          const hint = detectScriptHint(t);
          if (hint) scripts.add(hint);
        }
        if (scripts.size > 0) {
          notes.push(`${Array.from(scripts).join(", ")} script`);
        }

        const confirmedVisible = matchingInstances.some((inst) => {
          const edit = instEdits[inst.instance_id];
          const ev = items.find((e) => e.instance_id === inst.instance_id);
          const obs = (edit?.observation_state ?? inst.observation_state).toLowerCase();
          const rev = (edit?.review_state ?? inst.review_state).toLowerCase();
          const effectiveRaw = edit?.raw !== undefined ? edit.raw : inst.raw;
          const explicitlyEditedComplete =
            rev === "edited" &&
            edit?.raw !== undefined &&
            Boolean(edit.raw && edit.raw.trim().length > 0);
          const isFragmentUnresolved =
            Boolean(ev?.is_incomplete_fragment) && !explicitlyEditedComplete;
          const isReviewedPreserved =
            rev !== "blocked_conflict" &&
            rev !== "rejected" &&
            (rev === "confirmed" || rev === "edited");
          return (
            isReviewedPreserved &&
            obs === "visible" &&
            Boolean(effectiveRaw && effectiveRaw.trim().length > 0) &&
            !ev?.display_is_placeholder &&
            !isFragmentUnresolved
          );
        });
        const allExplicitlyMissing =
          matchingInstances.length > 0 &&
          matchingInstances.every((inst) => {
            const edit = instEdits[inst.instance_id];
            const obs = (edit?.observation_state ?? inst.observation_state).toLowerCase();
            const rev = (edit?.review_state ?? inst.review_state).toLowerCase();
            return obs === "absent" || rev === "rejected";
          });

        const state: FieldGlanceRow["state"] = confirmedVisible
          ? "PRESERVED"
          : allExplicitlyMissing
            ? "MISSING"
            : "UNKNOWN";

        return {
          field,
          label,
          color,
          primaryText,
          count,
          note: notes.length > 0 ? notes.join(" · ") : null,
          state,
        };
      }

      // Synthetic fixture or extraction without ocr_evidence
      const count = matchingInstances.length;
      if (count === 0) {
        return {
          field,
          label,
          color,
          primaryText: null,
          count: 0,
          note: null,
          state: "MISSING",
        };
      }

      const displayTexts = matchingInstances
        .map((inst) => {
          const edit = instEdits[inst.instance_id];
          const val = edit?.raw !== undefined ? edit.raw : inst.raw;
          return (val ?? "").trim();
        })
        .filter((t) => t.length > 0);
      const primaryText = displayTexts[0] ?? null;
      const distinctVariants = new Set(displayTexts.map((t) => t.toLowerCase()));
      const notes: string[] = [];
      if (distinctVariants.size > 1) {
        notes.push(`${distinctVariants.size} variants`);
      }

      const confirmedVisible = matchingInstances.some((inst) => {
        const edit = instEdits[inst.instance_id];
        const obs = (edit?.observation_state ?? inst.observation_state).toLowerCase();
        const rev = (edit?.review_state ?? inst.review_state).toLowerCase();
        const effectiveRaw = edit?.raw !== undefined ? edit.raw : inst.raw;
        const isReviewedPreserved =
          rev !== "blocked_conflict" &&
          rev !== "rejected" &&
          (rev === "confirmed" || rev === "edited");
        return (
          isReviewedPreserved &&
          obs === "visible" &&
          Boolean(effectiveRaw && effectiveRaw.trim().length > 0)
        );
      });
      const allExplicitlyMissing = matchingInstances.every((inst) => {
        const edit = instEdits[inst.instance_id];
        const obs = (edit?.observation_state ?? inst.observation_state).toLowerCase();
        const rev = (edit?.review_state ?? inst.review_state).toLowerCase();
        return obs === "absent" || rev === "rejected";
      });

      const state: FieldGlanceRow["state"] = confirmedVisible
        ? "PRESERVED"
        : allExplicitlyMissing
          ? "MISSING"
          : "UNKNOWN";

      return {
        field,
        label,
        color,
        primaryText,
        count,
        note: notes.length > 0 ? notes.join(" · ") : null,
        state,
      };
    });
  }, [
    instEdits,
    isSyntheticSession,
    session.extraction,
    session.ocr_evidence,
    session.snapshot?.instances,
  ]);

  const parsedRows = Number(customRows);
  const parsedCols = Number(customCols);
  const customGridValid =
    Number.isInteger(parsedRows) &&
    Number.isInteger(parsedCols) &&
    parsedRows >= 1 &&
    parsedRows <= 12 &&
    parsedCols >= 1 &&
    parsedCols <= 12 &&
    parsedRows * parsedCols <= 60;

  const core = optEnvelope?.result ?? null;
  type OptResultWithPlan = NonNullable<typeof core> & {
    plan?: { execution_mode?: string | null } | null;
  };
  const executionMode =
    (core as OptResultWithPlan | null)?.plan?.execution_mode ?? null;
  const isSampledMode = String(executionMode ?? "").toLowerCase() === "sampled";

  const baseKpi = core?.baseline_kpi ?? null;
  const optKpi = core?.optimized_kpi ?? core?.baseline_kpi ?? null;
  const totalEvents = baseKpi?.total_events ?? 0;
  const baseJointPct = baseKpi ? formatPct(baseKpi.joint_successes, baseKpi.total_events, 1) : "-";
  const optJointPct = optKpi ? formatPct(optKpi.joint_successes, optKpi.total_events, 1) : "-";
  const cutScopeLabel = isSampledMode
    ? `Across ${totalEvents} sampled cuts`
    : `Across all ${totalEvents} cuts`;
  const areaDelta =
    core && Number.isFinite(core.optimized_area_mm2) && Number.isFinite(core.original_area_mm2)
      ? core.optimized_area_mm2 - core.original_area_mm2
      : NaN;

  const isLoadingPipeline = uploadPhase != null || busy.extracting || busy.analyzing;
  const activeLoadingStep =
    busy.analyzing || uploadPhase === "analyzing"
      ? 2
      : busy.extracting || uploadPhase === "extracting"
        ? 1
        : 0;

  const realBaselineInstances = useMemo(
    () =>
      (core?.baseline_snapshot?.instances ?? []).filter(
        (inst) => !isSyntheticPlaceholder(inst),
      ),
    [core?.baseline_snapshot?.instances],
  );

  const simulatedPlaceholderFields = useMemo(() => {
    const types = new Set<string>();
    for (const inst of core?.baseline_snapshot?.instances ?? []) {
      if (isSyntheticPlaceholder(inst)) {
        types.add(inst.type.toUpperCase());
      }
    }
    return REQUIRED_FIELDS.filter((f) => types.has(f));
  }, [core?.baseline_snapshot?.instances]);

  const hasSimulatedPlaceholders = simulatedPlaceholderFields.length > 0;

  const missingRealFields = useMemo(() => {
    if (!core) return [] as (typeof REQUIRED_FIELDS)[number][];
    const present = new Set(
      realBaselineInstances
        .filter((inst) => inst.review_state !== "rejected")
        .map((inst) => inst.type.toUpperCase()),
    );
    return REQUIRED_FIELDS.filter((f) => !present.has(f));
  }, [core, realBaselineInstances]);

  const activeCalloutCellId = hoveredCalloutCellId ?? pinnedCalloutCellId;

  const whereToPrint = useMemo(() => {
    if (!core?.optimized_snapshot) {
      return {
        steps: [] as Array<{
          number: number;
          cellId: string;
          displayCellId: string;
          locationLabel: string;
          row: number;
          col: number;
          fieldLabels: string[];
          actionLabel: string;
          isSimulated: boolean;
        }>,
        keptFieldLabels: [] as string[],
        calloutBadges: [] as Array<{ cellId: string; number: number; active?: boolean }>,
      };
    }

    const geom =
      core.optimized_snapshot.geometry ?? core.baseline_snapshot.geometry;
    const cellRowColMap = computeCellRowColMap(geom?.cells);
    const cellRcLookup = new Map<string, { cellId: string; row: number; col: number; label: string }>();
    for (const c of geom?.cells ?? []) {
      const rc = cellRowColMap[c.cell_id];
      if (rc) {
        cellRcLookup.set(c.cell_id.trim().toUpperCase(), {
          cellId: c.cell_id,
          row: rc.row,
          col: rc.col,
          label: rc.label,
        });
      }
    }

    const optInstances = core.optimized_snapshot.instances.filter(
      (inst) => inst.review_state !== "rejected",
    );
    const { matchedBaseIdx, matchedOptIdx } = matchDiffInstances(
      realBaselineInstances,
      optInstances,
      geom,
    );

    const removedFieldTypes = new Set<string>();
    realBaselineInstances.forEach((inst, idx) => {
      if (!matchedBaseIdx.has(idx)) {
        removedFieldTypes.add(inst.type.toUpperCase());
      }
    });

    const keptFieldTypes = new Set<string>();
    optInstances.forEach((inst, idx) => {
      if (matchedOptIdx.has(idx)) {
        keptFieldTypes.add(inst.type.toUpperCase());
      }
    });
    const keptFieldLabels = REQUIRED_FIELDS.filter((f) =>
      keptFieldTypes.has(f),
    ).map(formatFieldPlainLabel);

    const simTypeSet = new Set<string>(simulatedPlaceholderFields);

    const grouped = new Map<
      string,
      {
        cellId: string;
        displayCellId: string;
        fieldTypes: Set<string>;
        hasNew: boolean;
        hasMoved: boolean;
        isSimulated: boolean;
      }
    >();

    optInstances.forEach((inst, idx) => {
      if (matchedOptIdx.has(idx)) return;
      const cellKey =
        resolveInstanceCellKey(inst, geom) ??
        inst.cell_hint?.trim().toUpperCase() ??
        "UNASSIGNED";
      const rcEntry = cellRcLookup.get(cellKey);
      const displayCellId = rcEntry?.cellId ?? inst.cell_hint?.trim() ?? cellKey;
      const fType = inst.type.toUpperCase();
      const existing = grouped.get(cellKey) ?? {
        cellId: cellKey,
        displayCellId,
        fieldTypes: new Set<string>(),
        hasNew: false,
        hasMoved: false,
        isSimulated: false,
      };
      existing.fieldTypes.add(fType);
      if (removedFieldTypes.has(fType)) {
        existing.hasMoved = true;
      } else {
        existing.hasNew = true;
      }
      if (simTypeSet.has(fType) || isSyntheticPlaceholder(inst)) {
        existing.isSimulated = true;
      }
      grouped.set(cellKey, existing);
    });

    const ordered = Array.from(grouped.values()).map((entry) => {
      const rc = cellRcLookup.get(entry.cellId);
      const row = rc?.row ?? Number.MAX_SAFE_INTEGER;
      const col = rc?.col ?? Number.MAX_SAFE_INTEGER;
      const locationLabel = rc
        ? `${rc.label} (Pocket ${rc.cellId})`
        : entry.cellId !== "UNASSIGNED"
          ? `Pocket ${entry.displayCellId}`
          : "Strip area";
      const fieldLabels = [
        ...REQUIRED_FIELDS.filter((f) => entry.fieldTypes.has(f)),
        ...Array.from(entry.fieldTypes).filter(
          (f) => !(REQUIRED_FIELDS as readonly string[]).includes(f),
        ),
      ].map(formatFieldPlainLabel);
      const actionLabel =
        entry.hasMoved && entry.hasNew
          ? "New & moved"
          : entry.hasMoved
            ? "Moved print spot"
            : "New print spot";
      return {
        ...entry,
        row,
        col,
        locationLabel,
        fieldLabels,
        actionLabel,
      };
    });

    ordered.sort(
      (a, b) =>
        a.row - b.row ||
        a.col - b.col ||
        a.displayCellId.localeCompare(b.displayCellId),
    );

    const steps = ordered.map((item, idx) => ({
      number: idx + 1,
      cellId: item.cellId,
      displayCellId: item.displayCellId,
      locationLabel: item.locationLabel,
      row: item.row,
      col: item.col,
      fieldLabels: item.fieldLabels,
      actionLabel: item.actionLabel,
      isSimulated: item.isSimulated,
    }));

    const calloutBadges = steps
      .filter((s) => s.cellId !== "UNASSIGNED")
      .map((s) => ({
        cellId: s.displayCellId,
        number: s.number,
        active:
          activeCalloutCellId !== null &&
          s.cellId === activeCalloutCellId.trim().toUpperCase(),
      }));

    return { steps, keptFieldLabels, calloutBadges };
  }, [
    activeCalloutCellId,
    core?.baseline_snapshot?.geometry,
    core?.optimized_snapshot,
    realBaselineInstances,
    simulatedPlaceholderFields,
  ]);

  const recoveredIds = core?.newly_recovered_event_ids ?? [];
  const passingIds = core?.passing_event_ids ?? [];
  const regressionIds = core?.regression_event_ids ?? [];
  const failingIds = core?.unchanged_failure_event_ids ?? [];
  const visibleRecovered = showAllRecovered
    ? recoveredIds
    : recoveredIds.slice(0, INITIAL_CHIP_CAP);
  const visiblePassing = showAllPassing
    ? passingIds
    : passingIds.slice(0, INITIAL_CHIP_CAP);
  const visibleRegressed = showAllRegressed
    ? regressionIds
    : regressionIds.slice(0, INITIAL_CHIP_CAP);
  const visibleFailing = showAllFailing ? failingIds : failingIds.slice(0, INITIAL_CHIP_CAP);
  const hasAnyCutIds =
    recoveredIds.length > 0 ||
    passingIds.length > 0 ||
    regressionIds.length > 0 ||
    failingIds.length > 0;

  const popSummary = auditResult?.audit?.bundle?.population_summary;
  const auditPopulations = popSummary
    ? [
        { key: "all_connected", label: "Any cut", pop: popSummary.all_connected },
        ...(popSummary.connected_stock
          ? [{ key: "connected_stock", label: "Single leftover piece", pop: popSummary.connected_stock }]
          : []),
        ...(popSummary.rectangular
          ? [{ key: "rectangular", label: "Straight-line cuts", pop: popSummary.rectangular }]
          : []),
      ]
    : [];

  const handleSelectCut = (eventId: string) => {
    setSelectedEventId(eventId);
    onCompareFragment(eventId);
  };

  return (
    <div className="space-y-5">
      {/* 3-Step Loading Progress Bar */}
      {isLoadingPipeline && (
        <section
          aria-label="Analysis progress"
          role="status"
          aria-live="polite"
          className="rounded-2xl border border-white/[0.08] bg-[#0F1014] px-5 py-3.5"
        >
          <ol className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            {PROGRESS_STEPS.map((label, idx) => {
              const isDone = idx < activeLoadingStep;
              const isActive = idx === activeLoadingStep;
              return (
                <li
                  key={label}
                  className={cn(
                    "flex items-center gap-2.5 text-xs font-medium",
                    isDone
                      ? "text-[#34D399]"
                      : isActive
                        ? "text-[#F5F6F7]"
                        : "text-[#8F939D]",
                  )}
                >
                  {isDone ? (
                    <CheckCircle2
                      className="h-4 w-4 shrink-0 text-[#34D399]"
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                  ) : isActive ? (
                    <Loader2
                      className="h-4 w-4 shrink-0 animate-spin text-[#F5F6F7]"
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                  ) : (
                    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-white/[0.16] font-mono-tech text-[10px] tabular-nums text-[#8F939D]">
                      {idx + 1}
                    </span>
                  )}
                  <span>
                    {idx + 1}. {label}
                  </span>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {/* Guided inline blockers (only shown when inputs are missing) */}
      {(isPiiHold || missingOcr || missingPockets) && (
        <section
          aria-label="Required setup steps"
          className="divide-y divide-white/[0.06] rounded-2xl border border-white/[0.08] bg-[#0F1014] px-5"
        >
          {isPiiHold && (
            <div className="flex flex-wrap items-center justify-between gap-4 py-5">
              <div className="flex min-w-0 items-start gap-3">
                <ShieldAlert
                  className="mt-0.5 h-4 w-4 shrink-0 text-[#F5A524]"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <div className="space-y-0.5">
                  <h2 className="font-sans text-sm font-semibold tracking-[-0.025em] text-[#F5F6F7]">
                    Cloud extraction paused for privacy
                  </h2>
                  <p className="text-xs text-[#8F939D]">
                    This strip is on a privacy hold (0 cloud calls). Geometry and ruler tools still
                    work locally.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onOpenInspectorTab("detect")}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-white/[0.1] bg-[#14151B] px-3.5 py-2 text-xs font-medium text-[#E4E6EB] transition-[background-color,color,border-color,opacity,transform] duration-150 hover:bg-[#1C1E26] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
              >
                <span>Open Geometry &amp; Scale</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
          )}

          {missingOcr && (
            <div className="flex flex-col gap-4 py-5 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-2">
                <div className="space-y-0.5">
                  <h2 className="font-sans text-sm font-semibold tracking-[-0.025em] text-[#F5F6F7]">
                    {session.cloud_status === "extraction_failed" ? "Label extraction failed" : "Read the printed labels first"}
                  </h2>
                  <p className="text-xs text-[#8F939D]">
                    Extract drug name, strength, batch, and expiry from the foil photo to run the
                    cut simulation.
                  </p>
                </div>

                {effectiveGeminiReady ? (
                  <p className="text-xs text-[#C8CCD4]">
                    By clicking Read labels with Gemini, you confirm this photo is synthetic or
                    authorized artwork with no patient PII.
                  </p>
                ) : geminiConfigured && !effectiveCloudEnabled ? (
                  <p className="text-xs text-[#F5A524]">
                    Gemini key found, but{" "}
                    <code className="rounded border border-white/[0.08] bg-[#090A0D] px-1 py-0.5 font-mono-tech text-[#E4E6EB]">
                      STRIPLINT_ALLOW_CLOUD_EXTRACTION=false
                    </code>{" "}
                    in{" "}
                    <code className="rounded border border-white/[0.08] bg-[#090A0D] px-1 py-0.5 font-mono-tech text-[#C8CCD4]">
                      .env
                    </code>
                    .
                  </p>
                ) : (
                  <p className="text-xs text-[#8F939D]">
                    Add{" "}
                    <code className="rounded border border-white/[0.08] bg-[#090A0D] px-1 py-0.5 font-mono-tech text-[#C8CCD4]">
                      GEMINI_API_KEY
                    </code>{" "}
                    (or{" "}
                    <code className="rounded border border-white/[0.08] bg-[#090A0D] px-1 py-0.5 font-mono-tech text-[#C8CCD4]">
                      GOOGLE_API_KEY
                    </code>
                    ) to{" "}
                    <code className="rounded border border-white/[0.08] bg-[#090A0D] px-1 py-0.5 font-mono-tech text-[#C8CCD4]">
                      .env
                    </code>{" "}
                    for automatic label reading.
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() =>
                  onRunExtract({ sourceAuthorized: true, allowFallbackNeon: true })
                }
                disabled={!effectiveGeminiReady || busy.extracting}
                className="inline-flex h-10 min-w-[196px] shrink-0 items-center justify-center gap-2 rounded-full bg-[#F5F6F7] px-5 text-xs font-medium text-[#070709] transition-[background-color,color,border-color,opacity,transform] duration-150 hover:bg-white active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busy.extracting && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                )}
                <span>
                  {busy.extracting ? "Reading labels…" : "Read labels with Gemini"}
                </span>
              </button>
            </div>
          )}

          {missingPockets && (
            <div className="space-y-4 py-5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="space-y-0.5">
                  <h2 className="font-sans text-sm font-semibold tracking-[-0.025em] text-[#F5F6F7]">
                    How is this strip arranged?
                  </h2>
                  <p className="text-xs text-[#8F939D]">
                    Pick the pocket grid so StripLint knows where the strip can be cut, or upload
                    the front photo to detect pockets automatically.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenInspectorTab("detect")}
                  className="rounded-lg text-xs font-medium text-[#E4E6EB] underline decoration-white/30 underline-offset-4 transition-[background-color,color,border-color,opacity,transform] duration-150 hover:text-white hover:decoration-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
                >
                  Upload front photo
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {QUICK_GRIDS.map(([r, c]) => (
                  <button
                    key={`${r}x${c}`}
                    type="button"
                    onClick={() => onApplyQuickGrid(r, c)}
                    disabled={busy.projecting || busy.analyzing}
                    className="rounded-xl border border-white/[0.1] bg-[#14151B] px-3.5 py-1.5 font-mono-tech text-xs font-medium tabular-nums text-[#F5F6F7] transition-[background-color,color,border-color,opacity,transform] duration-150 hover:bg-[#1C1E26] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709] disabled:opacity-45"
                  >
                    {r} × {c}
                  </button>
                ))}

                <div className="mx-1 hidden h-4 w-px bg-white/[0.08] sm:block" aria-hidden="true" />

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (customGridValid) onApplyQuickGrid(parsedRows, parsedCols);
                  }}
                  className="flex items-center gap-1.5 text-xs"
                >
                  <label htmlFor={rowsInputId} className="sr-only">
                    Rows
                  </label>
                  <input
                    id={rowsInputId}
                    type="number"
                    min={1}
                    max={12}
                    value={customRows}
                    onChange={(e) => setCustomRows(e.target.value)}
                    disabled={busy.projecting || busy.analyzing}
                    className="h-8 w-14 rounded-xl border border-white/[0.08] bg-[#090A0D] px-2 text-center font-mono-tech text-xs tabular-nums text-[#F5F6F7] focus:border-white/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
                  />
                  <span className="text-[#8F939D]">×</span>
                  <label htmlFor={colsInputId} className="sr-only">
                    Columns
                  </label>
                  <input
                    id={colsInputId}
                    type="number"
                    min={1}
                    max={12}
                    value={customCols}
                    onChange={(e) => setCustomCols(e.target.value)}
                    disabled={busy.projecting || busy.analyzing}
                    className="h-8 w-14 rounded-xl border border-white/[0.08] bg-[#090A0D] px-2 text-center font-mono-tech text-xs tabular-nums text-[#F5F6F7] focus:border-white/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
                  />
                  <button
                    type="submit"
                    disabled={!customGridValid || busy.projecting || busy.analyzing}
                    className="h-8 rounded-xl border border-white/[0.1] bg-[#14151B] px-3 text-xs font-medium text-[#E4E6EB] transition-[background-color,color,border-color,opacity,transform] duration-150 hover:bg-[#1C1E26] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Apply
                  </button>
                </form>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Analysis error or ready-to-run prompt when no optimization exists yet */}
      {!core && !missingOcr && !missingPockets && !isPiiHold && (
        <section className="space-y-4 rounded-2xl border border-white/[0.08] bg-[#0F1014] p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="font-sans text-sm font-semibold tracking-[-0.025em] text-[#F5F6F7]">
                {busy.analyzing ? "Calculating layout…" : "Layout comparison not generated yet"}
              </h2>
              <p className="text-xs text-[#8F939D]">
                Simulate every connected cut and search for a layout that keeps labels intact on
                both sides.
              </p>
            </div>
            <button
              type="button"
              onClick={onRunAutoAnalyze}
              disabled={busy.analyzing}
              className="inline-flex h-10 min-w-[164px] shrink-0 items-center justify-center gap-2 rounded-full bg-[#F5F6F7] px-5 text-xs font-medium text-[#070709] transition-[background-color,color,border-color,opacity,transform] duration-150 hover:bg-white active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709] disabled:opacity-40"
            >
              {busy.analyzing && (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
              )}
              <span>{busy.analyzing ? "Analyzing…" : "Run layout analysis"}</span>
            </button>
          </div>
          <ErrorChecklist
            error={optError}
            onJumpStage={(stage) => {
              if (
                stage === "detect" ||
                stage === "review" ||
                stage === "audit" ||
                stage === "optimize"
              ) {
                onOpenInspectorTab(stage);
              }
            }}
          />
        </section>
      )}

      {/* Hero Summary Bento Card + 3-column Metric Band */}
      {optEnvelope && core && baseKpi && optKpi && (
        <>
          <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0F1014]">
            <div className="space-y-2 p-5">
              {core.independent_check_passed && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 rounded-full border border-[#34D399]/25 bg-[#34D399]/10 px-2 py-0.5 text-[11px] font-medium leading-4 text-[#34D399]">
                    <CheckCircle2 className="h-3 w-3 shrink-0" strokeWidth={2} aria-hidden="true" />
                    <span>Independent check passed</span>
                  </span>
                </div>
              )}
              <p className="max-w-3xl text-sm text-[#C8CCD4]">
                {optEnvelope.is_provisional_simulation
                  ? "Preview based on unconfirmed labels. Confirm labels for a final report. Engineering audit tool only, not regulatory approval."
                  : "Evaluated with deterministic cut simulation and checked against an independent verifier. Engineering audit tool only, not regulatory approval."}
              </p>
            </div>

            <div className="grid grid-cols-1 divide-y divide-white/[0.06] border-t border-white/[0.06] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              <div className="p-5">
                <div className="text-xs font-medium text-[#8F939D]">
                  Both halves keep all 4 labels
                </div>
                <div className="mt-1.5 font-mono-tech text-2xl font-semibold tabular-nums text-[#F5F6F7]">
                  <span className="text-[#8F939D]">{baseJointPct}</span>
                  <span className="mx-2 text-[#8F939D]">→</span>
                  <span className="text-[#F5F6F7]">{optJointPct}</span>
                </div>
                <div className="mt-1 font-mono-tech text-xs tabular-nums text-[#C8CCD4]">
                  {baseKpi.joint_successes}/{totalEvents} → {optKpi.joint_successes}/{totalEvents}
                </div>
                <div className="mt-0.5 text-xs text-[#8F939D]">{cutScopeLabel}</div>
                <dl className="mt-3 space-y-1 border-t border-white/[0.06] pt-2.5 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-[#8F939D]">Any cut</dt>
                    <dd className="font-mono-tech tabular-nums text-[#C8CCD4]">
                      {baseKpi.joint_successes}/{totalEvents} → {optKpi.joint_successes}/{totalEvents}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-[#8F939D]">Single leftover piece</dt>
                    <dd className="font-mono-tech tabular-nums text-[#C8CCD4]">
                      {popSummary?.connected_stock
                        ? `${popSummary.connected_stock.joint_successes}/${popSummary.connected_stock.total_events} (audited)`
                        : "N/A"}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-[#8F939D]">Straight-line cuts</dt>
                    <dd className="font-mono-tech tabular-nums text-[#C8CCD4]">
                      {popSummary?.rectangular
                        ? `${popSummary.rectangular.joint_successes}/${popSummary.rectangular.total_events} (audited)`
                        : "N/A"}
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="min-w-0 p-5">
                <div className="text-xs font-medium text-[#8F939D]">
                  Piece you tear off stays labeled
                </div>
                <div className="mt-1.5 flex flex-wrap items-baseline gap-x-1.5 font-mono-tech text-xl font-semibold tabular-nums text-[#F5F6F7] xl:text-2xl">
                  <span className="whitespace-nowrap text-[#8F939D]">
                    {baseKpi.outgoing_successes}/{totalEvents}
                  </span>
                  <span className="text-[#8F939D]">→</span>
                  <span className="whitespace-nowrap">
                    {optKpi.outgoing_successes}/{totalEvents}
                  </span>
                </div>
                <div className="mt-1 font-mono-tech text-xs tabular-nums text-[#8F939D]">
                  {formatPct(optKpi.outgoing_successes, totalEvents, 1)} of torn-off pieces
                </div>
              </div>

              <div className="min-w-0 p-5">
                <div className="text-xs font-medium text-[#8F939D]">Printing area</div>
                <div className="mt-1.5 font-mono-tech text-xl font-semibold tabular-nums text-[#F5F6F7] xl:text-2xl">
                  {Number.isFinite(core.optimized_area_mm2)
                    ? `${core.optimized_area_mm2.toFixed(1)} mm²`
                    : "—"}
                </div>
                <div className="mt-1 font-mono-tech text-xs tabular-nums text-[#8F939D]">
                  {Number.isFinite(areaDelta)
                    ? `${formatSignedArea(areaDelta)} vs current`
                    : "—"}
                </div>
              </div>
            </div>
          </section>

          {/* 3-population Cut Audit summary when an audit has been run */}
          {auditPopulations.length > 0 && (
            <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0F1014]">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-5 py-3.5">
                <h2 className="font-sans text-sm font-semibold tracking-[-0.025em] text-[#F5F6F7]">
                  Breakdown by cut type
                </h2>
                <button
                  type="button"
                  onClick={() => onOpenInspectorTab("audit")}
                  className="inline-flex items-center gap-1 rounded-lg text-xs font-medium text-[#C8CCD4] transition-[background-color,color,border-color,opacity,transform] duration-150 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
                >
                  <span>Full audit details</span>
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
              <div className="grid grid-cols-1 divide-y divide-white/[0.06] md:grid-cols-3 md:divide-x md:divide-y-0">
                {auditPopulations.map(({ key, label, pop }) => (
                  <div key={key} className="space-y-3 p-5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#F5F6F7]">{label}</span>
                      <span className="font-mono-tech text-[11px] tabular-nums text-[#8F939D]">
                        n = {pop.total_events}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-3 text-xs">
                      <div>
                        <div className="text-[11px] text-[#8F939D]">Both halves</div>
                        <div className="font-mono-tech text-sm font-semibold tabular-nums text-[#F5F6F7]">
                          {pop.joint_successes} / {pop.total_events}
                        </div>
                        <div className="font-mono-tech text-[11px] tabular-nums text-[#C8CCD4]">
                          {formatPct(pop.joint_successes, pop.total_events)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-[#8F939D]">Torn-off piece</div>
                        <div className="font-mono-tech text-sm font-semibold tabular-nums text-[#F5F6F7]">
                          {pop.outgoing_successes} / {pop.total_events}
                        </div>
                        <div className="font-mono-tech text-[11px] tabular-nums text-[#C8CCD4]">
                          {formatPct(pop.outgoing_successes, pop.total_events)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-[#8F939D]">2-pill cuts</div>
                        <div className="font-mono-tech text-xs tabular-nums text-[#C8CCD4]">
                          {pop.pair_successes} / {pop.pair_total}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-[#8F939D]">Single pills</div>
                        <div className="font-mono-tech text-xs tabular-nums text-[#C8CCD4]">
                          {pop.singleton_successes} / {pop.singleton_total}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Plain-English "Where to print" Action Card */}
          {core.optimized_snapshot && (
            <section
              aria-label="Where to print"
              className="space-y-3 rounded-2xl border border-white/[0.08] bg-[#0F1014] p-5"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="font-sans text-base font-semibold tracking-[-0.025em] text-[#F5F6F7]">
                  Where to print
                </h2>
                <span className="font-mono-tech text-xs tabular-nums text-[#8F939D]">
                  {whereToPrint.steps.length}{" "}
                  {whereToPrint.steps.length === 1 ? "pocket updated" : "pockets updated"}
                </span>
              </div>

              {whereToPrint.steps.length > 0 ? (
                <ol className="divide-y divide-white/[0.06] overflow-hidden rounded-xl border border-white/[0.06] bg-[#090A0D]">
                  {whereToPrint.steps.map((step) => {
                    const isPinned =
                      pinnedCalloutCellId !== null &&
                      step.cellId === pinnedCalloutCellId.trim().toUpperCase();
                    const isActive =
                      activeCalloutCellId !== null &&
                      step.cellId === activeCalloutCellId.trim().toUpperCase();
                    return (
                      <li key={`${step.number}-${step.cellId}`}>
                        <button
                          type="button"
                          onMouseEnter={() => setHoveredCalloutCellId(step.cellId)}
                          onMouseLeave={() => setHoveredCalloutCellId(null)}
                          onFocus={() => setHoveredCalloutCellId(step.cellId)}
                          onBlur={() => setHoveredCalloutCellId(null)}
                          onClick={() =>
                            setPinnedCalloutCellId((prev) =>
                              prev === step.cellId ? null : step.cellId,
                            )
                          }
                          aria-pressed={isPinned}
                          className={cn(
                            "flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left text-xs transition-[background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/40",
                            isActive ? "bg-white/[0.06]" : "hover:bg-white/[0.03]",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-3">
                            <span
                              className={cn(
                                "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono-tech text-xs font-bold tabular-nums transition-colors duration-150",
                                isActive
                                  ? "bg-[#38BDF8] text-[#070709]"
                                  : "bg-[#F5F6F7] text-[#070709]",
                              )}
                            >
                              {step.number}
                            </span>
                            <span className="min-w-0">
                              <span className="font-semibold text-[#F5F6F7]">
                                Print {step.fieldLabels.join(" + ")}
                              </span>{" "}
                              <span className="text-[#8F939D]">at</span>{" "}
                              <span className="font-mono-tech font-medium tabular-nums text-[#E4E6EB]">
                                {step.locationLabel}
                              </span>
                            </span>
                          </span>
                          <span className="shrink-0 rounded-full border border-white/[0.1] bg-[#14151B] px-2.5 py-0.5 text-[11px] font-medium text-[#C8CCD4]">
                            {step.actionLabel}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ol>
              ) : (
                <p className="rounded-xl border border-white/[0.06] bg-[#090A0D] px-4 py-3 text-xs text-[#C8CCD4]">
                  No new print spots were added under the current settings.
                </p>
              )}

              {whereToPrint.keptFieldLabels.length > 0 && (
                <p className="text-xs text-[#8F939D]">
                  Keeping existing {formatAmpersandList(whereToPrint.keptFieldLabels)} prints
                  unchanged. No need to reprint every tablet.
                </p>
              )}

              {hasSimulatedPlaceholders && (
                <div className="flex items-start gap-2.5 rounded-xl border border-[#F5A524]/30 bg-[#F5A524]/[0.08] px-3.5 py-2.5 text-xs text-[#F5A524]">
                  <AlertCircle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    strokeWidth={2}
                    aria-hidden="true"
                  />
                  <span>
                    {formatEnglishList(
                      simulatedPlaceholderFields.map(formatFieldPlainLabel),
                    )}{" "}
                    {simulatedPlaceholderFields.length === 1 ? "was" : "were"} not detected on
                    your photo, so StripLint simulated placements to show the safest spots to
                    print {simulatedPlaceholderFields.length === 1 ? "it" : "them"}.
                  </span>
                </div>
              )}
            </section>
          )}

          {/* Hero Strip Artwork Viewport */}
          <section className="relative space-y-4 rounded-2xl border border-white/[0.08] bg-[#0F1014] p-5">
            {busy.analyzing && Boolean(optEnvelope) && (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center justify-center gap-2 rounded-xl border border-white/[0.12] bg-[#14151B]/90 px-4 py-2 text-xs font-medium text-[#F5F6F7] backdrop-blur-sm"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#F5F6F7]" strokeWidth={2} />
                <span>Recalculating best print spots…</span>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-2.5">
                <div
                  role="group"
                  aria-label="Layout comparison mode"
                  className="inline-flex rounded-xl border border-white/[0.08] bg-[#090A0D] p-0.5 text-xs"
                >
                  {(
                    [
                      { id: "side", label: "Side by side" },
                      { id: "diff", label: "Changes" },
                    ] as const
                  ).map((mode) => {
                    const active = visualMode === mode.id;
                    return (
                      <button
                        key={mode.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setVisualMode(mode.id)}
                        className={cn(
                          "rounded-lg px-3 py-1 font-medium transition-[background-color,color,border-color,opacity,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]",
                          active
                            ? "bg-[#191B22] text-[#F5F6F7]"
                            : "text-[#8F939D] hover:text-[#E4E6EB]",
                        )}
                      >
                        {mode.label}
                      </button>
                    );
                  })}
                </div>

                {visualMode === "side" && core.optimized_snapshot && (
                  <button
                    type="button"
                    aria-pressed={showExistingLabels}
                    onClick={() => setShowExistingLabels((v) => !v)}
                    className={cn(
                      "rounded-xl border px-3 py-1.5 text-xs font-medium transition-[background-color,color,border-color,opacity,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]",
                      showExistingLabels
                        ? "border-white/30 bg-[#1C1E26] text-[#F5F6F7]"
                        : "border-white/[0.1] bg-[#14151B] text-[#E4E6EB] hover:bg-[#1C1E26]",
                    )}
                  >
                    Show existing labels
                  </button>
                )}

                {!isSyntheticSession && foilCorners && (
                  <button
                    type="button"
                    aria-pressed={showPhotoUnderlay}
                    onClick={() => setShowPhotoUnderlay((v) => !v)}
                    className={cn(
                      "rounded-xl border px-3 py-1.5 text-xs font-medium transition-[background-color,color,border-color,opacity,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]",
                      showPhotoUnderlay
                        ? "border-white/30 bg-[#1C1E26] text-[#F5F6F7]"
                        : "border-white/[0.1] bg-[#14151B] text-[#E4E6EB] hover:bg-[#1C1E26]",
                    )}
                  >
                    Strip photo
                  </button>
                )}

                {!isSyntheticSession && (
                  <div className="relative">
                    <button
                      type="button"
                      aria-expanded={showGridPicker}
                      onClick={() => setShowGridPicker((v) => !v)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-[background-color,color,border-color,opacity,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]",
                        showGridPicker
                          ? "border-white/30 bg-[#1C1E26] text-[#F5F6F7]"
                          : "border-white/[0.1] bg-[#14151B] text-[#E4E6EB] hover:bg-[#1C1E26]",
                      )}
                    >
                      <Grid2x2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                      <span>Wrong tablet count? Pick grid</span>
                    </button>

                    {showGridPicker && (
                      <div
                        role="dialog"
                        aria-label="Pick tablet grid"
                        className="absolute left-0 top-full z-30 mt-2 w-72 space-y-3 rounded-xl border border-white/[0.12] bg-[#14151B] p-3.5 shadow-[0_16px_40px_rgba(0,0,0,0.55)]"
                      >
                        <div className="text-[11px] font-medium text-[#D1D5DB]">
                          Choose rows × columns for this strip
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {QUICK_GRIDS.map(([r, c]) => (
                            <button
                              key={`${r}x${c}`}
                              type="button"
                              onClick={() => {
                                onApplyQuickGrid(r, c);
                                setShowGridPicker(false);
                              }}
                              disabled={busy.projecting || busy.analyzing}
                              className="rounded-lg border border-white/[0.1] bg-[#090A0D] px-2.5 py-1 font-mono-tech text-xs font-medium tabular-nums text-[#F5F6F7] transition-[background-color,border-color] duration-150 hover:border-white/25 hover:bg-[#1C1E26] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#14151B] disabled:opacity-45"
                            >
                              {r} × {c}
                            </button>
                          ))}
                        </div>
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (customGridValid) {
                              onApplyQuickGrid(parsedRows, parsedCols);
                              setShowGridPicker(false);
                            }
                          }}
                          className="flex items-center gap-1.5 border-t border-white/[0.06] pt-2.5 text-xs"
                        >
                          <label htmlFor={toolbarRowsInputId} className="sr-only">
                            Rows
                          </label>
                          <input
                            id={toolbarRowsInputId}
                            type="number"
                            min={1}
                            max={12}
                            value={customRows}
                            onChange={(e) => setCustomRows(e.target.value)}
                            disabled={busy.projecting || busy.analyzing}
                            className="h-8 w-14 rounded-lg border border-white/[0.08] bg-[#090A0D] px-2 text-center font-mono-tech text-xs tabular-nums text-[#F5F6F7] focus:border-white/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                          />
                          <span className="text-[#8F939D]">×</span>
                          <label htmlFor={toolbarColsInputId} className="sr-only">
                            Columns
                          </label>
                          <input
                            id={toolbarColsInputId}
                            type="number"
                            min={1}
                            max={12}
                            value={customCols}
                            onChange={(e) => setCustomCols(e.target.value)}
                            disabled={busy.projecting || busy.analyzing}
                            className="h-8 w-14 rounded-lg border border-white/[0.08] bg-[#090A0D] px-2 text-center font-mono-tech text-xs tabular-nums text-[#F5F6F7] focus:border-white/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                          />
                          <button
                            type="submit"
                            disabled={!customGridValid || busy.projecting || busy.analyzing}
                            className="h-8 flex-1 rounded-lg bg-[#F5F6F7] px-3 text-xs font-medium text-[#070709] transition-[background-color,opacity] duration-150 hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            Apply
                          </button>
                        </form>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#C8CCD4]">
                {REQUIRED_FIELDS.map((field) => (
                  <span key={field} className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 rounded-sm"
                      style={{ backgroundColor: FIELD_COLORS[field] }}
                    />
                    <span>{formatFieldPlainLabel(field)}</span>
                  </span>
                ))}
                <span className="inline-flex items-center gap-1.5">
                  <svg width="20" height="12" viewBox="0 0 20 12" aria-hidden="true" className="shrink-0">
                    <line
                      x1="1"
                      y1="6"
                      x2="19"
                      y2="6"
                      stroke="#E5484D"
                      strokeWidth="2"
                      strokeDasharray="3.5,2.5"
                    />
                  </svg>
                  <span>Cut lines between tablets</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <svg width="20" height="12" viewBox="0 0 20 12" aria-hidden="true" className="shrink-0">
                    <rect
                      x="1"
                      y="1.5"
                      width="18"
                      height="9"
                      rx="1.5"
                      fill="#13151B"
                      stroke="#2A2E3A"
                      strokeWidth="1.25"
                    />
                    <rect
                      x="5"
                      y="3.5"
                      width="10"
                      height="5"
                      rx="1"
                      fill="#0B0C10"
                      stroke="#232733"
                      strokeWidth="1"
                      strokeDasharray="2,1.5"
                    />
                  </svg>
                  <span>Tablet pockets</span>
                </span>
              </div>
            </div>

            {visualMode === "side" ? (
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                <div className="relative">
                  {missingRealFields.length > 0 && (
                    <span className="absolute right-0 top-0 z-10 inline-flex max-w-[70%] items-center truncate rounded-full border border-white/[0.1] bg-[#14151B] px-2 py-0.5 text-[10px] font-medium text-[#C8CCD4]">
                      Missing on photo:{" "}
                      {missingRealFields.map(formatFieldPlainLabel).join(", ")}
                    </span>
                  )}
                  <SolverLayoutSvg
                    title="Current strip"
                    geom={core.baseline_snapshot.geometry}
                    instances={realBaselineInstances}
                    mode="plain"
                    underlayUrl={underlayUrl}
                    emptyMessage="No current layout available"
                    heightClass="h-[280px] sm:h-[360px] lg:h-[420px]"
                  />
                </div>
                <div>
                  <SolverLayoutSvg
                    title="Proposed layout"
                    geom={core.optimized_snapshot ? core.optimized_snapshot.geometry : null}
                    instances={core.optimized_snapshot?.instances ?? []}
                    compareInstances={realBaselineInstances}
                    mode="plain"
                    focusNewOnly={!showExistingLabels}
                    calloutBadges={whereToPrint.calloutBadges}
                    highlightCellId={activeCalloutCellId}
                    underlayUrl={underlayUrl}
                    emptyMessage={
                      core.diagnostic_message ??
                      core.failure_reason ??
                      "No feasible improvement found"
                    }
                    heightClass="h-[280px] sm:h-[360px] lg:h-[420px]"
                  />
                  <p className="mt-1.5 text-[11px] text-[#8F939D]">
                    {showExistingLabels
                      ? "Showing both existing prints and newly added print spots."
                      : "Highlighting newly added print spots. Existing prints are dimmed."}
                  </p>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <SolverLayoutSvg
                  title="Changes from current strip"
                  geom={core.optimized_snapshot ? core.optimized_snapshot.geometry : null}
                  instances={core.optimized_snapshot?.instances ?? []}
                  compareInstances={realBaselineInstances}
                  calloutBadges={whereToPrint.calloutBadges}
                  highlightCellId={activeCalloutCellId}
                  mode="diff"
                  underlayUrl={underlayUrl}
                  emptyMessage={
                    core.diagnostic_message ??
                    core.failure_reason ??
                    "No feasible improvement found"
                  }
                  heightClass="h-[280px] sm:h-[360px] lg:h-[420px]"
                />
                <div className="flex flex-wrap items-center gap-5 text-xs text-[#8F939D]">
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 rounded-sm border border-[#8F939D] bg-[#8F939D]/20"
                    />
                    <span>Kept</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 rounded-sm border border-[#34D399] bg-[#34D399]/15"
                    />
                    <span>Added or moved</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 rounded-sm border border-dashed border-[#FF6369] bg-[#E5484D]/15"
                    />
                    <span>Removed</span>
                  </span>
                </div>
              </div>
            )}

            {/* Bottom control bar */}
            <div className="space-y-2 border-t border-white/[0.06] pt-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={optControls.allowRelocation}
                    onClick={() => {
                      const nextAllowRelocation = !optControls.allowRelocation;
                      onUpdateOptControls({
                        allowRelocation: nextAllowRelocation,
                        fixedSitesOnly: !nextAllowRelocation,
                      });
                    }}
                    className="inline-flex items-center gap-2 rounded-lg font-medium text-[#E4E6EB] transition-[background-color,color,border-color,opacity,transform] duration-150 hover:text-white active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
                  >
                    <span
                      className={cn(
                        "inline-flex h-4 w-7 items-center justify-start rounded-full border p-0.5 transition-[background-color,border-color] duration-150",
                        optControls.allowRelocation
                          ? "border-[#F5F6F7] bg-[#F5F6F7]"
                          : "border-white/[0.14] bg-[#090A0D]",
                      )}
                    >
                      <span
                        className={cn(
                          "h-2.5 w-2.5 rounded-full transition-transform duration-150 ease-[var(--ease-out)]",
                          optControls.allowRelocation
                            ? "translate-x-3 bg-[#070709]"
                            : "translate-x-0 bg-[#8F939D]",
                        )}
                      />
                    </span>
                    <span>Allow moving labels</span>
                  </button>

                  <div className="flex items-center gap-1.5">
                    <span className="mr-1 text-[#8F939D]">Extra copies:</span>
                    {EXTRA_COPY_OPTIONS.map((count) => {
                      const active = optControls.extraCopies === count;
                      return (
                        <button
                          key={count}
                          type="button"
                          aria-pressed={active}
                          onClick={() => onUpdateOptControls({ extraCopies: count })}
                          className={cn(
                            "rounded-xl border px-2.5 py-1 font-mono-tech text-xs tabular-nums transition-[background-color,color,border-color,opacity,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]",
                            active
                              ? "border-white/30 bg-[#1C1E26] font-medium text-[#F5F6F7]"
                              : "border-white/[0.08] bg-[#14151B] text-[#C8CCD4] hover:bg-[#191B22] hover:text-[#F5F6F7]",
                          )}
                        >
                          +{count}
                        </button>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    onClick={onRunAutoAnalyze}
                    disabled={busy.analyzing}
                    className="inline-flex h-8 min-w-[132px] items-center justify-center gap-1.5 rounded-xl bg-[#F5F6F7] px-3.5 text-xs font-medium text-[#070709] transition-[background-color,color,border-color,opacity,transform] duration-150 hover:bg-white active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709] disabled:opacity-40"
                  >
                    {busy.analyzing && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                    )}
                    <span>{busy.analyzing ? "Recalculating…" : "Recalculate"}</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => onOpenInspectorTab("optimize")}
                  className="inline-flex items-center gap-1 rounded-lg font-medium text-[#C8CCD4] transition-[background-color,color,border-color,opacity,transform] duration-150 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
                >
                  <span>Advanced solver options</span>
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>

              <div className="flex h-6 items-center">
                {settingsDirty && !busy.analyzing && (
                  <span
                    role="status"
                    className="inline-flex items-center gap-1.5 rounded-full border border-[#F5A524]/30 bg-[#F5A524]/10 px-2.5 py-0.5 text-[11px] font-medium text-[#F5A524]"
                  >
                    <AlertCircle className="h-3 w-3 shrink-0" strokeWidth={2} aria-hidden="true" />
                    <span>Settings changed, click Recalculate</span>
                  </span>
                )}
              </div>
            </div>

            {optError && (
              <ErrorChecklist
                error={optError}
                onJumpStage={(stage) => {
                  if (
                    stage === "detect" ||
                    stage === "review" ||
                    stage === "audit" ||
                    stage === "optimize"
                  ) {
                    onOpenInspectorTab(stage);
                  }
                }}
              />
            )}
          </section>
        </>
      )}

      {/* Detected Labels */}
      <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0F1014]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-5 py-4">
          <h2 className="font-sans text-base font-semibold tracking-[-0.025em] text-[#F5F6F7]">
            Detected labels
          </h2>
          <button
            type="button"
            onClick={() => onOpenInspectorTab("review")}
            className="inline-flex items-center gap-1 rounded-lg text-xs font-medium text-[#E4E6EB] transition-[background-color,color,border-color,opacity,transform] duration-150 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
          >
            <span>Review &amp; confirm labels</span>
            <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>

        <div className="divide-y divide-white/[0.06]">
          {fieldRows.map((row) => (
            <div
              key={row.field}
              className="flex flex-col gap-2 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6"
            >
              <div className="flex min-w-0 items-center gap-3 sm:w-44 sm:shrink-0">
                <span
                  aria-hidden="true"
                  className="h-2.5 w-2.5 shrink-0 rounded-sm"
                  style={{ backgroundColor: row.color }}
                />
                <span className="text-sm font-medium text-[#F5F6F7]">{row.label}</span>
              </div>

              <div className="min-w-0 flex-1 space-y-0.5">
                {(() => {
                  const safePrimaryText = row.primaryText
                    ? sanitizeTranscribedText(row.primaryText, "")
                    : "";
                  return (
                    <div
                      title={safePrimaryText || undefined}
                      className="truncate text-sm text-[#F5F6F7]"
                    >
                      {safePrimaryText || (
                        <span className="text-[#8F939D]">
                          {!session.extraction?.instances?.length && !isSyntheticSession
                            ? "Not read yet"
                            : row.count > 0
                              ? "Unreadable or partial text (inspect crop)"
                              : "Not detected"}
                        </span>
                      )}
                    </div>
                  );
                })()}
                <div className="flex flex-wrap items-center gap-x-2 text-xs text-[#8F939D]">
                  <span className="font-mono-tech tabular-nums">
                    {!session.extraction?.instances?.length && !isSyntheticSession
                      ? "Run Gemini OCR to read"
                      : row.count === 0
                        ? "0 copies"
                        : row.count === 1
                          ? row.state === "UNKNOWN"
                            ? "1 copy (unverified)"
                            : "1 copy (fails both-sides cuts)"
                          : `${row.count} copies`}
                  </span>
                  {row.note && row.note !== "Not read yet" && <span>· {row.note}</span>}
                </div>
              </div>

              <div className="shrink-0">
                <FieldStateBadge state={row.state} />
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Test Individual Cuts */}
      {optEnvelope && core && hasAnyCutIds && (
        <section className="rounded-2xl border border-white/[0.08] bg-[#0F1014]">
          <button
            type="button"
            aria-expanded={showCutTester}
            onClick={() => setShowCutTester((v) => !v)}
            className="flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl px-5 py-4 text-left transition-[background-color,color] duration-150 hover:bg-white/[0.02] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
          >
            <span className="flex items-center gap-2 font-sans text-base font-semibold tracking-[-0.025em] text-[#F5F6F7]">
              {showCutTester ? (
                <ChevronUp className="h-4 w-4 text-[#8F939D]" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-4 w-4 text-[#8F939D]" aria-hidden="true" />
              )}
              <span>Test individual cuts (optional)</span>
            </span>
            <span className="rounded-full border border-white/[0.08] bg-[#14151B] px-2.5 py-1 font-mono-tech text-[11px] tabular-nums text-[#C8CCD4]">
              Both-halves cuts: {recoveredIds.length} fixed ·{" "}
              {passingIds.length > 0 ? `${passingIds.length} already pass · ` : ""}
              {regressionIds.length > 0 ? `${regressionIds.length} regressed · ` : ""}
              {failingIds.length} still fail
            </span>
          </button>

          {showCutTester && (
            <div className="space-y-5 border-t border-white/[0.06] p-5">
              <p className="text-xs text-[#8F939D]">
                Select a cut to compare which labels survive on the piece torn off and the leftover strip.
              </p>

              <div className="space-y-5">
                {recoveredIds.length > 0 && (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-[#34D399]">
                        Fixed cuts{" "}
                        <span className="font-mono-tech tabular-nums text-[#8F939D]">
                          ({recoveredIds.length})
                        </span>
                      </span>
                      {recoveredIds.length > INITIAL_CHIP_CAP && (
                        <button
                          type="button"
                          onClick={() => setShowAllRecovered((v) => !v)}
                          className="rounded-lg font-medium text-[#C8CCD4] underline decoration-white/25 underline-offset-4 transition-[background-color,color,border-color,opacity,transform] duration-150 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
                        >
                          {showAllRecovered ? "Show fewer" : `Show all ${recoveredIds.length}`}
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {visibleRecovered.map((eid) => {
                        const active = selectedEventId === eid;
                        return (
                          <button
                            key={eid}
                            type="button"
                            aria-pressed={active}
                            onClick={() => handleSelectCut(eid)}
                            className={cn(
                              "rounded-xl border px-2.5 py-1 font-mono-tech text-xs tabular-nums transition-[background-color,color,border-color,opacity,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]",
                              active
                                ? "border-[#34D399] bg-[#34D399] font-medium text-[#070709]"
                                : "border-[#34D399]/25 bg-[#34D399]/10 text-[#34D399] hover:border-[#34D399]/55",
                            )}
                          >
                            {formatEventChip(eid, optEnvelope.event_cells)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {passingIds.length > 0 && (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-[#C8CCD4]">
                        Already passing{" "}
                        <span className="font-mono-tech tabular-nums text-[#8F939D]">
                          ({passingIds.length})
                        </span>
                      </span>
                      {passingIds.length > INITIAL_CHIP_CAP && (
                        <button
                          type="button"
                          onClick={() => setShowAllPassing((v) => !v)}
                          className="rounded-lg font-medium text-[#C8CCD4] underline decoration-white/25 underline-offset-4 transition-[background-color,color,border-color,opacity,transform] duration-150 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
                        >
                          {showAllPassing ? "Show fewer" : `Show all ${passingIds.length}`}
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {visiblePassing.map((eid) => {
                        const active = selectedEventId === eid;
                        return (
                          <button
                            key={eid}
                            type="button"
                            aria-pressed={active}
                            onClick={() => handleSelectCut(eid)}
                            className={cn(
                              "rounded-xl border px-2.5 py-1 font-mono-tech text-xs tabular-nums transition-[background-color,color,border-color,opacity,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]",
                              active
                                ? "border-[#F5F6F7] bg-[#F5F6F7] font-medium text-[#070709]"
                                : "border-white/[0.1] bg-[#14151B] text-[#C8CCD4] hover:border-white/[0.25] hover:text-[#F5F6F7]",
                            )}
                          >
                            {formatEventChip(eid, optEnvelope.event_cells)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {regressionIds.length > 0 && (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-[#F5A524]">
                        Regressed cuts{" "}
                        <span className="font-mono-tech tabular-nums text-[#8F939D]">
                          ({regressionIds.length})
                        </span>
                      </span>
                      {regressionIds.length > INITIAL_CHIP_CAP && (
                        <button
                          type="button"
                          onClick={() => setShowAllRegressed((v) => !v)}
                          className="rounded-lg font-medium text-[#C8CCD4] underline decoration-white/25 underline-offset-4 transition-[background-color,color,border-color,opacity,transform] duration-150 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
                        >
                          {showAllRegressed ? "Show fewer" : `Show all ${regressionIds.length}`}
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {visibleRegressed.map((eid) => {
                        const active = selectedEventId === eid;
                        return (
                          <button
                            key={eid}
                            type="button"
                            aria-pressed={active}
                            onClick={() => handleSelectCut(eid)}
                            className={cn(
                              "rounded-xl border px-2.5 py-1 font-mono-tech text-xs tabular-nums transition-[background-color,color,border-color,opacity,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]",
                              active
                                ? "border-[#F5A524] bg-[#F5A524] font-medium text-[#070709]"
                                : "border-[#F5A524]/30 bg-[#F5A524]/10 text-[#F5A524] hover:border-[#F5A524]/60",
                            )}
                          >
                            {formatEventChip(eid, optEnvelope.event_cells)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {failingIds.length > 0 && (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-[#FF6369]">
                        Still failing{" "}
                        <span className="font-mono-tech tabular-nums text-[#8F939D]">
                          ({failingIds.length})
                        </span>
                      </span>
                      {failingIds.length > INITIAL_CHIP_CAP && (
                        <button
                          type="button"
                          onClick={() => setShowAllFailing((v) => !v)}
                          className="rounded-lg font-medium text-[#C8CCD4] underline decoration-white/25 underline-offset-4 transition-[background-color,color,border-color,opacity,transform] duration-150 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]"
                        >
                          {showAllFailing ? "Show fewer" : `Show all ${failingIds.length}`}
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {visibleFailing.map((eid) => {
                        const active = selectedEventId === eid;
                        return (
                          <button
                            key={eid}
                            type="button"
                            aria-pressed={active}
                            onClick={() => handleSelectCut(eid)}
                            className={cn(
                              "rounded-xl border px-2.5 py-1 font-mono-tech text-xs tabular-nums transition-[background-color,color,border-color,opacity,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070709]",
                              active
                                ? "border-[#E5484D] bg-[#E5484D] font-medium text-[#F5F6F7]"
                                : "border-[#FF6369]/30 bg-[#E5484D]/12 text-[#FF6369] hover:border-[#FF6369]/60",
                            )}
                          >
                            {formatEventChip(eid, optEnvelope.event_cells)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {fragmentError && <ErrorChecklist error={fragmentError} />}

              <div className="min-h-[120px] border-t border-white/[0.06] pt-4">
                {busy.comparing && (
                  <div className="flex items-center gap-2 text-xs text-[#8F939D]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#F5F6F7]" strokeWidth={2} />
                    <span>Comparing cut outcomes…</span>
                  </div>
                )}

                {!busy.comparing && fragmentComparison && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-sm font-semibold text-[#F5F6F7]">
                        Cut{" "}
                        <span className="font-mono-tech text-[#E4E6EB]">
                          {fragmentComparison.outgoing_cells.join(", ")}
                        </span>
                      </div>
                      <span
                        className={cn(
                          "inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium leading-4",
                          fragmentComparison.recovered_joint
                            ? "border-[#34D399]/25 bg-[#34D399]/10 text-[#34D399]"
                            : fragmentComparison.regressed_joint
                              ? "border-[#FF6369]/30 bg-[#E5484D]/12 text-[#FF6369]"
                              : "border-white/[0.1] bg-[#14151B] text-[#C8CCD4]",
                        )}
                      >
                        {fragmentComparison.recovered_joint
                          ? "Fixed"
                          : fragmentComparison.regressed_joint
                            ? "Regressed"
                            : "Unchanged"}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 divide-y divide-white/[0.06] sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                      <div className="space-y-3 pb-4 sm:pb-0 sm:pr-6">
                        <div className="text-xs font-medium text-[#C8CCD4]">
                          Piece torn off{" "}
                          <span className="font-mono-tech text-[#8F939D]">
                            ({fragmentComparison.outgoing_cells.join(", ")})
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {REQUIRED_FIELDS.map((field) => (
                            <FieldStateBadge
                              key={field}
                              fieldLabel={formatFieldPlainLabel(field)}
                              state={fragmentComparison.optimized_outgoing_fields[field] ?? "UNKNOWN"}
                            />
                          ))}
                        </div>
                      </div>

                      <div className="space-y-3 pt-4 sm:pl-6 sm:pt-0">
                        <div className="text-xs font-medium text-[#C8CCD4]">Leftover strip</div>
                        <div className="space-y-3">
                          {fragmentComparison.stock_components_cells.map((cells, idx) => {
                            const fields = fragmentComparison.optimized_stock_fields[idx] ?? {};
                            return (
                              <div key={`${idx}-${cells.join("-")}`} className="space-y-2">
                                {fragmentComparison.stock_components_cells.length > 1 && (
                                  <div className="font-mono-tech text-[11px] text-[#8F939D]">
                                    Piece {idx + 1} ({cells.join(", ")})
                                  </div>
                                )}
                                <div className="flex flex-wrap gap-2">
                                  {REQUIRED_FIELDS.map((field) => (
                                    <FieldStateBadge
                                      key={field}
                                      fieldLabel={formatFieldPlainLabel(field)}
                                      state={fields[field] ?? "UNKNOWN"}
                                    />
                                  ))}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {!busy.comparing && !fragmentComparison && !fragmentError && (
                  <p className="text-xs text-[#8F939D]">
                    Select any cut chip above to inspect field survival on both halves.
                  </p>
                )}
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
