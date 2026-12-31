import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { API_BASE, ApiError, parseErrorResponse } from "@/lib/api";
import { foilCornersDigest, type D4Transform, type PointTuple, type QuadCorners } from "@/lib/photoGeom";
import {
  createPhotoSession,
  createPhotoSessionFromDemo,
  extractPhotoSession,
  fetchPhotoDemos,
  fetchPhotoRuler,
  fetchPhotoSession,
  postKnownDimensionRuler,
  postPhotoAudit,
  postPhotoAutoAnalyze,
  postPhotoCompareFragment,
  postPhotoExport,
  postPhotoOptimize,
  postTwoPointRuler,
  projectPhotoGeometry,
  replacePhotoSessionMedia,
  savePhotoReview,
  type DemoItem,
  type FragmentComparisonResult,
  type PhotoAuditResponse,
  type PhotoAutoAnalyzePayload,
  type PhotoDemosResponse,
  type PhotoMediaKind,
  type PhotoOptimizationEnvelope,
  type PhotoOptimizePayload,
  type PhotoPocket,
  type PhotoSessionState,
  type RulerSummary,
} from "@/lib/photoApi";
import type { FriendlyErrorValue } from "@/components/photo/PhotoPrimitives";

export type PhotoStageTab = "detect" | "review" | "audit" | "optimize";
export type PhotoViewMode = "overview" | "inspector";

export interface ReviewFlags {
  foil: boolean;
  orient: boolean;
  mirror: boolean;
  pockets: boolean;
  cells: boolean;
  top: boolean;
}

export interface InstanceEdit {
  raw?: string | null;
  observation_state?: string;
  review_state?: string;
  approved_value_ref?: string | null;
  confirmed?: boolean;
}

export interface SyntheticPlaceholders {
  NAME?: string;
  STRENGTH?: string;
  BATCH?: string;
  EXPIRY?: string;
}

export interface OptControlsState {
  mode: "fixed_budget" | "additional_budget" | "min_budget_target";
  granularity: "grouped_packets" | "independent_fields";
  extraCopies: number;
  targetJointPct: number;
  allowRelocation: boolean;
  fixedSitesOnly: boolean;
  protectFloors: boolean;
  allowPrintingOverCavities: boolean;
  stripWidthMm: number;
  stripHeightMm: number;
  pocketMarginMm: number;
  placeholderBatch: string;
  syntheticPlaceholders: SyntheticPlaceholders;
  assumptionsAccepted: boolean;
  showPhotoOverlay: boolean;
}

const LAST_SESSION_STORAGE_KEY = "striplint:last_session_id";

const DEFAULT_REVIEW_FLAGS: ReviewFlags = {
  foil: false,
  orient: false,
  mirror: false,
  pockets: false,
  cells: false,
  top: false,
};

const DEFAULT_SYNTHETIC_PLACEHOLDERS: SyntheticPlaceholders = {
  NAME: "",
  STRENGTH: "",
  BATCH: "SIM-PLACEHOLDER-BATCH",
  EXPIRY: "",
};

const DEFAULT_OPT_CONTROLS: OptControlsState = {
  mode: "additional_budget",
  granularity: "independent_fields",
  extraCopies: 1,
  targetJointPct: 35,
  allowRelocation: true,
  fixedSitesOnly: false,
  protectFloors: true,
  allowPrintingOverCavities: true,
  stripWidthMm: 0,
  stripHeightMm: 0,
  pocketMarginMm: 0.5,
  placeholderBatch: DEFAULT_SYNTHETIC_PLACEHOLDERS.BATCH ?? "SIM-PLACEHOLDER-BATCH",
  syntheticPlaceholders: { ...DEFAULT_SYNTHETIC_PLACEHOLDERS },
  assumptionsAccepted: false,
  showPhotoOverlay: false,
};

function readPersistedSessionId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const fromUrl = new URLSearchParams(window.location.search).get("session")?.trim();
    if (fromUrl) return fromUrl;
  } catch {
    // Ignore malformed URL
  }
  try {
    const fromStorage = window.sessionStorage.getItem(LAST_SESSION_STORAGE_KEY)?.trim();
    if (fromStorage) return fromStorage;
  } catch {
    // Storage unavailable
  }
  return null;
}

function persistSessionId(sessionId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (sessionId) {
      window.sessionStorage.setItem(LAST_SESSION_STORAGE_KEY, sessionId);
    } else {
      window.sessionStorage.removeItem(LAST_SESSION_STORAGE_KEY);
    }
  } catch {
    // Storage unavailable
  }
  try {
    const url = new URL(window.location.href);
    if (sessionId) {
      url.searchParams.set("session", sessionId);
    } else {
      url.searchParams.delete("session");
    }
    const next = `${url.pathname}${url.search}${url.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next !== current) {
      window.history.replaceState(null, "", next);
    }
  } catch {
    // History API unavailable
  }
}

function toFriendlyError(err: unknown, fallback: string): FriendlyErrorValue {
  if (err instanceof ApiError) {
    return {
      summary: err.structuredDetail?.summary || err.detail || fallback,
      structured: err.structuredDetail,
    };
  }
  return {
    summary: err instanceof Error ? err.message : fallback,
  };
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function cloneCorners(quad: QuadCorners | undefined | null): QuadCorners | null {
  if (!quad || quad.length !== 4) return null;
  return [
    [quad[0][0], quad[0][1]],
    [quad[1][0], quad[1][1]],
    [quad[2][0], quad[2][1]],
    [quad[3][0], quad[3][1]],
  ];
}

export function usePhotoWorkflow() {
  const [viewMode, setViewMode] = useState<PhotoViewMode>("overview");
  const [activeTab, setActiveTab] = useState<PhotoStageTab>("detect");
  const [syntheticDemos, setSyntheticDemos] = useState<DemoItem[]>([]);
  const [localDemos, setLocalDemos] = useState<DemoItem[]>([]);
  const [geminiConfigured, setGeminiConfigured] = useState(false);
  const [cloudExtractionEnabled, setCloudExtractionEnabled] = useState(false);
  const [geminiReady, setGeminiReady] = useState(false);
  const [uploadPhase, setUploadPhase] = useState<
    "uploading" | "extracting" | "analyzing" | null
  >(null);

  const [session, setSession] = useState<PhotoSessionState | null>(null);
  const [mediaVersion, setMediaVersion] = useState(1);

  const [foilCorners, setFoilCorners] = useState<QuadCorners | null>(null);
  const [frontCorners, setFrontCorners] = useState<QuadCorners | null>(null);
  const [pockets, setPockets] = useState<PhotoPocket[]>([]);
  const [selectedTransform, setSelectedTransform] = useState<D4Transform>("0deg");
  const [partitionMode, setPartitionMode] = useState<string>("voronoi_from_front_pockets");
  const [selectedPocketIdx, setSelectedPocketIdx] = useState<number>(-1);
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(null);

  const [rulerSummary, setRulerSummary] = useState<RulerSummary | null>(null);
  const [reviewFlags, setReviewFlags] = useState<ReviewFlags>(DEFAULT_REVIEW_FLAGS);
  const [reviewerName, setReviewerName] = useState("");
  const [instEdits, setInstEdits] = useState<Record<string, InstanceEdit>>({});

  const [optControls, setOptControls] = useState<OptControlsState>(DEFAULT_OPT_CONTROLS);

  const [auditResult, setAuditResult] = useState<PhotoAuditResponse | null>(null);
  const [auditError, setAuditError] = useState<FriendlyErrorValue | null>(null);

  const [optEnvelope, setOptEnvelope] = useState<PhotoOptimizationEnvelope | null>(null);
  const [optError, setOptError] = useState<FriendlyErrorValue | null>(null);
  const [selectedFrontierIdx, setSelectedFrontierIdx] = useState(0);

  const [fragmentComparison, setFragmentComparison] =
    useState<FragmentComparisonResult | null>(null);
  const [fragmentError, setFragmentError] = useState<FriendlyErrorValue | null>(null);

  const [stageStatuses, setStageStatuses] = useState<Record<string, string>>({});
  const [globalNotice, setGlobalNotice] = useState<{
    tone: "emerald" | "crimson" | "muted" | "sky";
    text: string;
  } | null>(null);
  const [reviewSaveStatus, setReviewSaveStatus] = useState<string | null>(null);

  const [busy, setBusy] = useState({
    loadingDemos: false,
    creatingSession: false,
    deletingSession: false,
    uploadingMedia: false,
    extracting: false,
    analyzingRuler: false,
    projecting: false,
    savingReview: false,
    auditing: false,
    analyzing: false,
    optimizing: false,
    comparing: false,
    exporting: false,
  });

  const lastHydratedSessionIdRef = useRef<string | null>(null);

  const sessionSeqRef = useRef(0);
  const optSeqRef = useRef(0);
  const compareSeqRef = useRef(0);
  const auditSeqRef = useRef(0);
  const projectSeqRef = useRef(0);
  const rulerSeqRef = useRef(0);
  const saveReviewSeqRef = useRef(0);
  const exportSeqRef = useRef(0);

  const sessionAbortRef = useRef<AbortController | null>(null);
  const optAbortRef = useRef<AbortController | null>(null);
  const compareAbortRef = useRef<AbortController | null>(null);
  const auditAbortRef = useRef<AbortController | null>(null);
  const projectAbortRef = useRef<AbortController | null>(null);
  const rulerAbortRef = useRef<AbortController | null>(null);
  const saveReviewAbortRef = useRef<AbortController | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  const abortInFlightDerived = useCallback(() => {
    optSeqRef.current += 1;
    compareSeqRef.current += 1;
    auditSeqRef.current += 1;
    optAbortRef.current?.abort();
    compareAbortRef.current?.abort();
    auditAbortRef.current?.abort();
    optAbortRef.current = null;
    compareAbortRef.current = null;
    auditAbortRef.current = null;
    setBusy((prev) => ({ ...prev, auditing: false, analyzing: false, optimizing: false, comparing: false }));
  }, []);

  useEffect(() => {
    return () => {
      sessionAbortRef.current?.abort();
      optAbortRef.current?.abort();
      compareAbortRef.current?.abort();
      auditAbortRef.current?.abort();
      projectAbortRef.current?.abort();
      rulerAbortRef.current?.abort();
      saveReviewAbortRef.current?.abort();
      exportAbortRef.current?.abort();
    };
  }, []);

  // Auto-dismiss non-error notices after 5s (keep active progress visible)
  useEffect(() => {
    if (!globalNotice || globalNotice.tone === "crimson") return;
    if (busy.extracting || busy.analyzing) return;
    const timer = window.setTimeout(() => {
      setGlobalNotice((prev) => (prev === globalNotice ? null : prev));
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [globalNotice, busy.extracting, busy.analyzing]);

  const clearDerivedOutputs = useCallback(
    (
      reason?: string,
      opts?: { clearAudit?: boolean; keepOptError?: boolean; resetReviewFlags?: boolean },
    ) => {
      abortInFlightDerived();
      setOptEnvelope(null);
      setSelectedFrontierIdx(0);
      setFragmentComparison(null);
      setFragmentError(null);
      if (!opts?.keepOptError) setOptError(null);
      if (opts?.clearAudit) {
        setAuditResult(null);
        setAuditError(null);
      }
      if (opts?.resetReviewFlags) {
        setReviewFlags(DEFAULT_REVIEW_FLAGS);
      }
      if (reason) {
        setGlobalNotice({ tone: "muted", text: reason });
      }
    },
    [abortInFlightDerived],
  );

  const applyRulerDimensions = useCallback((rs: RulerSummary | null) => {
    if (!rs) return;
    const w = rs.foil_aligned_width_mm ?? rs.strip_width_mm ?? rs.estimated_width_mm ?? 0;
    const h = rs.foil_aligned_height_mm ?? rs.strip_height_mm ?? rs.estimated_height_mm ?? 0;
    if (w > 0 && h > 0) {
      setOptControls((prev) => ({
        ...prev,
        stripWidthMm: Number(w.toFixed(1)),
        stripHeightMm: Number(h.toFixed(1)),
      }));
    }
  }, []);

  const hydrateSession = useCallback(
    (next: PhotoSessionState, noticeText?: string) => {
      clearDerivedOutputs(undefined, { clearAudit: true, resetReviewFlags: true });
      setSession(next);
      persistSessionId(next.session_id);
      setMediaVersion((v) => v + 1);
      setFoilCorners(cloneCorners(next.foil_quad?.corners_tl_tr_br_bl_px));
      setFrontCorners(cloneCorners(next.front_quad?.corners_tl_tr_br_bl_px ?? null));
      setPockets(Array.isArray(next.pockets) ? next.pockets.map((p) => ({ ...p })) : []);
      setSelectedTransform(next.default_transform ?? "0deg");
      setPartitionMode("voronoi_from_front_pockets");
      setSelectedPocketIdx(-1);
      setSelectedInstanceId(next.ocr_evidence?.[0]?.instance_id ?? null);
      setReviewSaveStatus(null);
      setRulerSummary(next.ruler_summary ?? null);

      const rawNext = next as PhotoSessionState & {
        audit_bundle?: PhotoAuditResponse["audit"]["bundle"] | null;
        evidence_level?: string | null;
      };
      if (rawNext.audit_bundle?.population_summary?.all_connected) {
        setAuditResult({
          session_id: next.session_id,
          sample_id: next.sample_id,
          evidence_level:
            rawNext.evidence_level ??
            rawNext.audit_bundle.evidence_level ??
            "engineering_evaluation",
          audit: { bundle: rawNext.audit_bundle },
        });
      }

      const saved = next.saved_review as Record<string, unknown> | null | undefined;
      if (saved && typeof saved === "object") {
        if (typeof saved.selected_transform === "string") {
          setSelectedTransform(saved.selected_transform as D4Transform);
        }
        if (Array.isArray(saved.foil_corners) && saved.foil_corners.length === 4) {
          setFoilCorners(cloneCorners(saved.foil_corners as QuadCorners));
        }
        if (Array.isArray(saved.front_corners) && saved.front_corners.length === 4) {
          setFrontCorners(cloneCorners(saved.front_corners as QuadCorners));
        }
        if (saved.inst_edits && typeof saved.inst_edits === "object") {
          setInstEdits(saved.inst_edits as Record<string, InstanceEdit>);
        } else {
          setInstEdits({});
        }
        if (typeof saved.reviewer === "string") {
          setReviewerName(saved.reviewer);
        }
        setReviewSaveStatus("Loaded saved review (all confirmation checkboxes remain unchecked).");
      } else {
        setInstEdits({});
      }

      // Reset optimization controls on new session; always reset assumptions acceptance
      const rs = next.ruler_summary ?? null;
      const rw = rs?.foil_aligned_width_mm ?? rs?.strip_width_mm ?? rs?.estimated_width_mm ?? 0;
      const rh = rs?.foil_aligned_height_mm ?? rs?.strip_height_mm ?? rs?.estimated_height_mm ?? 0;
      const isNewSession = lastHydratedSessionIdRef.current !== next.session_id;
      lastHydratedSessionIdRef.current = next.session_id;
      setOptControls((prev) => {
        const base: OptControlsState = isNewSession
          ? {
              ...DEFAULT_OPT_CONTROLS,
              syntheticPlaceholders: { ...DEFAULT_SYNTHETIC_PLACEHOLDERS },
            }
          : prev;
        return {
          ...base,
          assumptionsAccepted: false,
          stripWidthMm: rw > 0 ? Number(rw.toFixed(1)) : 0,
          stripHeightMm: rh > 0 ? Number(rh.toFixed(1)) : 0,
        };
      });

      const isPiiHold = next.cloud_status === "EXCLUDED_PENDING_PII_CONFIRMATION";
      const hasOcr = Boolean(next.extraction && (next.extraction.instances?.length ?? 0) > 0);
      setStageStatuses({
        boundary: next.foil_quad ? "done" : "",
        pockets: (next.pockets?.length ?? 0) > 0 ? "done" : "",
        ruler:
          rs?.status === "calibrated_single_axis" ||
          rs?.status === "calibrated_two_point" ||
          rs?.status === "calibrated_known_dimension"
            ? "done"
            : rs
              ? "warn"
              : "",
        align: next.orientation_ranking ? "done" : "",
        ocr: isPiiHold ? "warn" : hasOcr ? "done" : "",
        review: hasOcr ? "pending" : "",
      });

      if (noticeText) {
        setGlobalNotice({ tone: isPiiHold ? "crimson" : "emerald", text: noticeText });
      } else if (isPiiHold) {
        setGlobalNotice({
          tone: "crimson",
          text: `${next.label} is on PII HOLD (0 cloud calls). Geometry & ruler work locally; OCR and optimization are paused.`,
        });
      } else {
        setGlobalNotice({
          tone: "sky",
          text: `Loaded ${next.label} (rev ${next.session_revision}, ${next.pockets?.length ?? 0} pockets).`,
        });
      }
    },
    [clearDerivedOutputs],
  );

  // Load demo list on mount
  useEffect(() => {
    const controller = new AbortController();
    setBusy((prev) => ({ ...prev, loadingDemos: true }));
    fetchPhotoDemos(controller.signal)
      .then((res) => {
        const rawRes = res as PhotoDemosResponse & {
          gemini_ready?: boolean;
          gemini_key_present?: boolean;
        };
        const keyPresent = Boolean(rawRes.gemini_key_present ?? rawRes.gemini_configured);
        const cloudEnabled = Boolean(rawRes.cloud_extraction_enabled);
        setSyntheticDemos(rawRes.synthetic_demos ?? []);
        setLocalDemos(rawRes.local_demos ?? []);
        setGeminiConfigured(keyPresent);
        setCloudExtractionEnabled(cloudEnabled);
        setGeminiReady(
          rawRes.gemini_ready ?? Boolean(rawRes.gemini_configured && cloudEnabled),
        );
      })
      .catch((err) => {
        if (!isAbortError(err)) {
          setGlobalNotice({
            tone: "muted",
            text: `Photo demos unavailable: ${err instanceof ApiError ? err.detail : String(err)}`,
          });
        }
      })
      .finally(() => {
        setBusy((prev) => ({ ...prev, loadingDemos: false }));
      });
    return () => controller.abort();
  }, []);

  // Rehydrate last session from ?session= or sessionStorage on mount
  useEffect(() => {
    const persistedId = readPersistedSessionId();
    if (!persistedId) return;
    const seq = ++sessionSeqRef.current;
    const controller = new AbortController();
    sessionAbortRef.current = controller;
    setBusy((prev) => ({ ...prev, creatingSession: true }));

    fetchPhotoSession(persistedId, controller.signal)
      .then((next) => {
        if (seq !== sessionSeqRef.current) return;
        hydrateSession(next);
      })
      .catch((err) => {
        if (seq !== sessionSeqRef.current || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 404) {
          persistSessionId(null);
        } else {
          persistSessionId(null);
        }
      })
      .finally(() => {
        if (seq === sessionSeqRef.current) {
          setBusy((prev) => ({ ...prev, creatingSession: false }));
        }
      });

    return () => {
      controller.abort();
    };
  }, [hydrateSession]);

  const hasFront = Boolean(
    session &&
      (session.has_front ??
        session.media_available?.front ??
        Boolean(session.front_quad && session.front_size_px)),
  );
  const hasRuler = Boolean(
    session && (session.has_ruler ?? session.media_available?.ruler ?? false),
  );
  const isPiiHold = session?.cloud_status === "EXCLUDED_PENDING_PII_CONFIRMATION";
  const isSyntheticSession = session?.source_kind === "synthetic";

  const openInspectorTab = useCallback((tab: PhotoStageTab) => {
    setViewMode("inspector");
    setActiveTab(tab);
  }, []);

  const resetSession = useCallback(() => {
    sessionSeqRef.current += 1;
    optSeqRef.current += 1;
    compareSeqRef.current += 1;
    auditSeqRef.current += 1;
    projectSeqRef.current += 1;
    rulerSeqRef.current += 1;
    saveReviewSeqRef.current += 1;
    exportSeqRef.current += 1;
    sessionAbortRef.current?.abort();
    optAbortRef.current?.abort();
    compareAbortRef.current?.abort();
    auditAbortRef.current?.abort();
    projectAbortRef.current?.abort();
    rulerAbortRef.current?.abort();
    saveReviewAbortRef.current?.abort();
    exportAbortRef.current?.abort();
    sessionAbortRef.current = null;
    optAbortRef.current = null;
    compareAbortRef.current = null;
    auditAbortRef.current = null;
    projectAbortRef.current = null;
    rulerAbortRef.current = null;
    saveReviewAbortRef.current = null;
    exportAbortRef.current = null;

    lastHydratedSessionIdRef.current = null;
    persistSessionId(null);
    setSession(null);
    setFoilCorners(null);
    setFrontCorners(null);
    setPockets([]);
    setSelectedTransform("0deg");
    setPartitionMode("voronoi_from_front_pockets");
    setSelectedPocketIdx(-1);
    setSelectedInstanceId(null);
    setOptEnvelope(null);
    setOptError(null);
    setSelectedFrontierIdx(0);
    setAuditResult(null);
    setAuditError(null);
    setFragmentComparison(null);
    setFragmentError(null);
    setRulerSummary(null);
    setReviewFlags(DEFAULT_REVIEW_FLAGS);
    setInstEdits({});
    setReviewSaveStatus(null);
    setStageStatuses({});
    setGlobalNotice(null);
    setViewMode("overview");
    setActiveTab("detect");
    setUploadPhase(null);
    setOptControls({
      ...DEFAULT_OPT_CONTROLS,
      syntheticPlaceholders: { ...DEFAULT_SYNTHETIC_PLACEHOLDERS },
    });
    setBusy((prev) => ({
      ...prev,
      creatingSession: false,
      deletingSession: false,
      uploadingMedia: false,
      extracting: false,
      analyzingRuler: false,
      projecting: false,
      savingReview: false,
      auditing: false,
      analyzing: false,
      optimizing: false,
      comparing: false,
      exporting: false,
    }));
  }, []);

  const deleteCurrentSession = useCallback(async () => {
    if (!session) return;
    const sid = session.session_id;
    const label = session.label;
    setBusy((prev) => ({ ...prev, deletingSession: true }));
    try {
      const resp = await fetch(`${API_BASE}/photo/sessions/${encodeURIComponent(sid)}`, {
        method: "DELETE",
        credentials: "include",
        headers: { Accept: "application/json" },
      });
      if (!resp.ok && resp.status !== 404) {
        throw await parseErrorResponse(resp, `/photo/sessions/${sid}`);
      }
      resetSession();
      setGlobalNotice({
        tone: "muted",
        text: `Deleted session "${label}".`,
      });
    } catch (err) {
      setGlobalNotice({
        tone: "crimson",
        text: toFriendlyError(err, "Failed to delete photo session.").summary,
      });
    } finally {
      setBusy((prev) => ({ ...prev, deletingSession: false }));
    }
  }, [resetSession, session]);

  const runAutoAnalyzeWithInputs = useCallback(
    async (opts: {
      sessionId: string;
      sessionLabel: string;
      selectedTransform: D4Transform;
      foilCorners: QuadCorners | null | undefined;
      pockets: PhotoPocket[];
      mode?: OptControlsState["mode"];
      granularity?: OptControlsState["granularity"];
      extraCopies?: number;
      targetJointPct?: number;
      allowRelocation?: boolean;
      fixedSitesOnly?: boolean;
      protectFloors?: boolean;
      allowPrintingOverCavities?: boolean;
      overrideWidthMm?: number | null;
      overrideHeightMm?: number | null;
      pocketMarginMm?: number;
      signal: AbortSignal;
      seq: number;
      isSessionSeq?: boolean;
    }) => {
      setBusy((prev) => ({ ...prev, analyzing: true }));
      try {
        const resp = await postPhotoAutoAnalyze(
          opts.sessionId,
          {
            mode: opts.mode ?? "additional_budget",
            granularity: opts.granularity ?? "independent_fields",
            extra_copies: opts.extraCopies ?? 1,
            target_joint_fraction: (opts.targetJointPct ?? 35) / 100,
            allow_relocation: opts.allowRelocation ?? true,
            fixed_sites_only: opts.fixedSitesOnly ?? false,
            protect_floors: opts.protectFloors ?? true,
            allow_printing_over_cavities: opts.allowPrintingOverCavities ?? true,
            selected_transform: opts.selectedTransform,
            foil_corners_tl_tr_br_bl_px: opts.foilCorners ?? undefined,
            pockets: opts.pockets,
            override_width_mm: opts.overrideWidthMm ?? null,
            override_height_mm: opts.overrideHeightMm ?? null,
            pocket_margin_mm: opts.pocketMarginMm ?? 0.5,
          },
          opts.signal,
        );
        if (opts.isSessionSeq) {
          if (opts.seq !== sessionSeqRef.current) return null;
        } else if (opts.seq !== optSeqRef.current) {
          return null;
        }

        if (resp.ruler_result) {
          setRulerSummary(resp.ruler_result);
          applyRulerDimensions(resp.ruler_result);
        }
        if (resp.orientation_ranking || resp.smart_review || resp.optimization?.session_revision) {
          setSession((prev) => {
            if (!prev || prev.session_id !== opts.sessionId) return prev;
            return {
              ...prev,
              session_revision: resp.optimization?.session_revision ?? prev.session_revision,
              orientation_ranking: resp.orientation_ranking ?? prev.orientation_ranking,
              smart_review: resp.smart_review ?? prev.smart_review,
            };
          });
        }
        if (resp.stage_statuses) {
          setStageStatuses(resp.stage_statuses);
        }

        if (resp.optimization && resp.optimization.result) {
          setOptEnvelope(resp.optimization);
          setSelectedFrontierIdx(0);
          setOptError(null);
          return resp;
        }

        const msg = resp.message ?? "Geometry analyzed; layout analysis paused.";
        if (resp.error_payload) {
          setOptError({ summary: resp.error_payload.summary || msg, structured: resp.error_payload });
        }
        return resp;
      } catch (err) {
        if (isAbortError(err)) return null;
        if (opts.isSessionSeq) {
          if (opts.seq !== sessionSeqRef.current) return null;
        } else if (opts.seq !== optSeqRef.current) {
          return null;
        }
        const friendly = toFriendlyError(err, "Layout analysis could not complete.");
        setOptError(friendly);
        setGlobalNotice({ tone: "crimson", text: friendly.summary });
        setStageStatuses((prev) => ({ ...prev, optimize: "error" }));
        return null;
      } finally {
        const stillCurrent = opts.isSessionSeq
          ? opts.seq === sessionSeqRef.current
          : opts.seq === optSeqRef.current;
        if (stillCurrent) {
          setBusy((prev) => ({ ...prev, analyzing: false }));
        }
      }
    },
    [applyRulerDimensions],
  );

  const uploadAndStartAudit = useCallback(
    async (opts: {
      foil: File;
      front?: File | null;
      ruler?: File | null;
      label?: string;
      runGeminiOcr: boolean;
      sourceAuthorized: boolean;
      allowFallbackNeon?: boolean;
    }) => {
      sessionAbortRef.current?.abort();
      const seq = ++sessionSeqRef.current;
      const controller = new AbortController();
      sessionAbortRef.current = controller;

      setUploadPhase("uploading");
      setViewMode("overview");
      setGlobalNotice(null);
      setBusy((prev) => ({ ...prev, creatingSession: true }));
      clearDerivedOutputs(undefined, { clearAudit: true, resetReviewFlags: true });

      try {
        const created = await createPhotoSession(
          {
            foil: opts.foil,
            front: opts.front,
            ruler: opts.ruler,
            label: opts.label,
          },
          controller.signal,
        );
        if (seq !== sessionSeqRef.current) return;

        const createdPiiHold = created.cloud_status === "EXCLUDED_PENDING_PII_CONFIRMATION";
        const shouldExtract = Boolean(
          opts.runGeminiOcr && opts.sourceAuthorized && geminiReady && !createdPiiHold,
        );

        hydrateSession(
          created,
          shouldExtract
            ? `Uploaded "${created.label}". Reading printed labels with Gemini…`
            : `Uploaded "${created.label}" (rev ${created.session_revision}). Read labels or choose a pocket grid to analyze.`,
        );
        setViewMode("overview");

        if (shouldExtract) {
          setUploadPhase("extracting");
          setBusy((prev) => ({ ...prev, creatingSession: false, extracting: true }));
          setStageStatuses((prev) => ({ ...prev, ocr: "running" }));

          try {
            const res = await extractPhotoSession(
              created.session_id,
              {
                source_authorized: true,
                source_permission: "authorized_user_upload",
                allow_fallback_neon: opts.allowFallbackNeon ?? true,
              },
              controller.signal,
            );
            if (seq !== sessionSeqRef.current) return;

            setSession((prev) => {
              if (!prev || prev.session_id !== created.session_id) return prev;
              return {
                ...prev,
                session_revision: res.session_revision,
                cloud_status: "extracted",
                extraction: res.extraction,
                ocr_evidence: res.ocr_evidence,
                out_of_quad_instances: res.out_of_quad_instances,
                smart_review: res.smart_review,
              };
            });
            setInstEdits({});
            const count = res.ocr_evidence?.length ?? res.extraction?.instances?.length ?? 0;
            setSelectedInstanceId(res.ocr_evidence?.[0]?.instance_id ?? null);
            setStageStatuses((prev) => ({ ...prev, ocr: "done", review: count > 0 ? "pending" : "" }));
            const model =
              res.extraction.model_used ?? res.extraction.revision.model_provenance ?? "gemini";
            const fb = res.extraction.fallback_triggered ? " (fallback triggered)" : "";

            if (count > 0 && (created.pockets?.length ?? 0) > 0 && !createdPiiHold) {
              setUploadPhase("analyzing");
              setBusy((prev) => ({ ...prev, extracting: false }));
              setGlobalNotice({
                tone: "sky",
                text: `Read ${count} label occurrence(s) via ${model}${fb}. Calculating safer layout…`,
              });

              const resp = await runAutoAnalyzeWithInputs({
                sessionId: created.session_id,
                sessionLabel: created.label,
                selectedTransform: created.default_transform ?? "0deg",
                foilCorners: created.foil_quad?.corners_tl_tr_br_bl_px,
                pockets: created.pockets,
                mode: "additional_budget",
                granularity: "independent_fields",
                extraCopies: 1,
                allowRelocation: true,
                fixedSitesOnly: false,
                protectFloors: true,
                allowPrintingOverCavities: true,
                pocketMarginMm: 0.5,
                signal: controller.signal,
                seq,
                isSessionSeq: true,
              });
              if (seq !== sessionSeqRef.current) return;

              if (resp?.optimization?.result) {
                setGlobalNotice({
                  tone: resp.optimization.is_provisional_simulation ? "sky" : "emerald",
                  text: resp.optimization.is_provisional_simulation
                    ? `Provisional preview ready via ${model}${fb}. Review labels in Inspector before formal audit.`
                    : `Analysis complete for ${created.label}.`,
                });
              } else {
                setGlobalNotice({
                  tone: resp?.pii_hold ? "crimson" : "muted",
                  text:
                    resp?.message ??
                    `Read ${count} label occurrence(s) via ${model}${fb}. Review details below to continue.`,
                });
              }
            } else if (count === 0) {
              setGlobalNotice({
                tone: "muted",
                text: `Gemini OCR (${model}) found no label occurrences. Check image clarity or inspect geometry.`,
              });
            } else {
              setGlobalNotice({
                tone: "emerald",
                text: `Read ${count} label occurrence(s) via ${model}${fb}. Choose a pocket grid below to run layout analysis.`,
              });
            }
            setViewMode("overview");
          } catch (extractErr) {
            if (seq !== sessionSeqRef.current || isAbortError(extractErr)) return;
            setStageStatuses((prev) => ({ ...prev, ocr: "error" }));
            setGlobalNotice({
              tone: "crimson",
              text: `Session saved, but Gemini OCR failed: ${toFriendlyError(extractErr, "Label extraction failed.").summary} Retry below or open Inspector.`,
            });
            setViewMode("overview");
          }
        } else {
          setViewMode("overview");
        }
      } catch (err) {
        if (seq !== sessionSeqRef.current || isAbortError(err)) return;
        setGlobalNotice({
          tone: "crimson",
          text: toFriendlyError(err, "Failed to upload strip photo.").summary,
        });
      } finally {
        if (seq === sessionSeqRef.current) {
          setUploadPhase(null);
          setBusy((prev) => ({
            ...prev,
            creatingSession: false,
            extracting: false,
            analyzing: false,
          }));
        }
      }
    },
    [clearDerivedOutputs, geminiReady, hydrateSession, runAutoAnalyzeWithInputs],
  );

  const createSessionFromFiles = useCallback(
    async (files: { foil: File; front?: File | null; ruler?: File | null; label?: string }) => {
      sessionAbortRef.current?.abort();
      const seq = ++sessionSeqRef.current;
      const controller = new AbortController();
      sessionAbortRef.current = controller;

      setBusy((prev) => ({ ...prev, creatingSession: true }));
      clearDerivedOutputs("Creating photo session…", { clearAudit: true, resetReviewFlags: true });
      try {
        const next = await createPhotoSession(files, controller.signal);
        if (seq !== sessionSeqRef.current) return;
        hydrateSession(
          next,
          `Created session "${next.label}" (rev ${next.session_revision}). Run Gemini OCR (when authorized) or calibrate dimensions.`,
        );
        setActiveTab("detect");
      } catch (err) {
        if (seq !== sessionSeqRef.current || isAbortError(err)) return;
        setGlobalNotice({ tone: "crimson", text: toFriendlyError(err, "Failed to create session.").summary });
      } finally {
        if (seq === sessionSeqRef.current) {
          setBusy((prev) => ({ ...prev, creatingSession: false }));
        }
      }
    },
    [clearDerivedOutputs, hydrateSession],
  );

  const loadDemoSession = useCallback(
    async (demoId: string) => {
      sessionAbortRef.current?.abort();
      const seq = ++sessionSeqRef.current;
      const controller = new AbortController();
      sessionAbortRef.current = controller;

      setBusy((prev) => ({ ...prev, creatingSession: true }));
      setViewMode("overview");
      clearDerivedOutputs(`Loading demo ${demoId}…`, { clearAudit: true, resetReviewFlags: true });
      try {
        const next = await createPhotoSessionFromDemo(demoId, controller.signal);
        if (seq !== sessionSeqRef.current) return;
        hydrateSession(next);
        setViewMode("overview");

        if (next.source_kind === "synthetic") {
          setGlobalNotice({
            tone: "sky",
            text: `Loaded ${next.label}. Calculating layout comparison…`,
          });
          const resp = await runAutoAnalyzeWithInputs({
            sessionId: next.session_id,
            sessionLabel: next.label,
            selectedTransform: next.default_transform ?? "0deg",
            foilCorners: next.foil_quad?.corners_tl_tr_br_bl_px,
            pockets: next.pockets ?? [],
            mode: "additional_budget",
            granularity: "independent_fields",
            extraCopies: 1,
            allowRelocation: true,
            fixedSitesOnly: false,
            protectFloors: true,
            allowPrintingOverCavities: true,
            pocketMarginMm: 0.5,
            signal: controller.signal,
            seq,
            isSessionSeq: true,
          });
          if (seq !== sessionSeqRef.current) return;
          if (resp?.optimization?.result) {
            setGlobalNotice({
              tone: "emerald",
              text: `Loaded ${next.label} with Before → After layout comparison.`,
            });
          } else if (resp?.message) {
            setGlobalNotice({
              tone: resp.pii_hold ? "crimson" : "muted",
              text: resp.message,
            });
          }
        }
      } catch (err) {
        if (seq !== sessionSeqRef.current || isAbortError(err)) return;
        setGlobalNotice({ tone: "crimson", text: toFriendlyError(err, "Failed to load demo.").summary });
      } finally {
        if (seq === sessionSeqRef.current) {
          setBusy((prev) => ({ ...prev, creatingSession: false, analyzing: false }));
        }
      }
    },
    [clearDerivedOutputs, hydrateSession, runAutoAnalyzeWithInputs],
  );

  const uploadMediaFile = useCallback(
    async (kind: PhotoMediaKind, file: File) => {
      if (!session) return;
      sessionAbortRef.current?.abort();
      const seq = ++sessionSeqRef.current;
      const controller = new AbortController();
      sessionAbortRef.current = controller;

      setBusy((prev) => ({ ...prev, uploadingMedia: true }));
      clearDerivedOutputs(`Uploading ${kind} photo — prior outputs cleared.`, {
        clearAudit: true,
        resetReviewFlags: true,
      });
      try {
        const next = await replacePhotoSessionMedia(session.session_id, kind, file, controller.signal);
        if (seq !== sessionSeqRef.current) return;
        hydrateSession(next, `Updated ${kind} photo (rev ${next.session_revision}). Re-verify geometry & review.`);
      } catch (err) {
        if (seq !== sessionSeqRef.current || isAbortError(err)) return;
        setGlobalNotice({ tone: "crimson", text: toFriendlyError(err, `Failed to upload ${kind}.`).summary });
      } finally {
        if (seq === sessionSeqRef.current) {
          setBusy((prev) => ({ ...prev, uploadingMedia: false }));
        }
      }
    },
    [clearDerivedOutputs, hydrateSession, session],
  );

  const runExtraction = useCallback(
    async (opts: { sourceAuthorized: boolean; allowFallbackNeon: boolean }) => {
      if (!session) return;
      if (!opts.sourceAuthorized) {
        setGlobalNotice({
          tone: "crimson",
          text: "Confirm source authorization before sending this photo to Gemini OCR.",
        });
        return;
      }
      const sid = session.session_id;
      const seq = ++sessionSeqRef.current;
      sessionAbortRef.current?.abort();
      const controller = new AbortController();
      sessionAbortRef.current = controller;

      setBusy((prev) => ({ ...prev, extracting: true }));
      clearDerivedOutputs("Running Gemini OCR — prior derived outputs cleared.", {
        clearAudit: true,
        resetReviewFlags: true,
      });
      setStageStatuses((prev) => ({ ...prev, ocr: "running" }));

      try {
        const res = await extractPhotoSession(
          sid,
          {
            source_authorized: true,
            source_permission: "authorized_user_upload",
            allow_fallback_neon: opts.allowFallbackNeon,
          },
          controller.signal,
        );
        if (seq !== sessionSeqRef.current) return;

        setSession((prev) => {
          if (!prev || prev.session_id !== sid) return prev;
          return {
            ...prev,
            session_revision: res.session_revision,
            cloud_status: "extracted",
            extraction: res.extraction,
            ocr_evidence: res.ocr_evidence,
            out_of_quad_instances: res.out_of_quad_instances,
            smart_review: res.smart_review,
          };
        });
        setInstEdits({});
        setSelectedInstanceId(res.ocr_evidence?.[0]?.instance_id ?? null);
        setStageStatuses((prev) => ({ ...prev, ocr: "done", review: "pending" }));
        const model = res.extraction.model_used ?? res.extraction.revision.model_provenance ?? "gemini";
        const fb = res.extraction.fallback_triggered ? " (fallback triggered)" : "";
        const count = res.ocr_evidence.length;

        if (viewMode === "overview" && count > 0 && (session.pockets?.length ?? 0) > 0 && !isPiiHold) {
          setBusy((prev) => ({ ...prev, extracting: false }));
          setGlobalNotice({
            tone: "sky",
            text: `Read ${count} label occurrence(s) via ${model}${fb}. Calculating safer layout…`,
          });
          const resp = await runAutoAnalyzeWithInputs({
            sessionId: sid,
            sessionLabel: session.label,
            selectedTransform,
            foilCorners,
            pockets,
            mode: optControls.mode,
            granularity: "independent_fields",
            extraCopies: optControls.extraCopies,
            targetJointPct: optControls.targetJointPct,
            allowRelocation: optControls.allowRelocation,
            fixedSitesOnly: optControls.fixedSitesOnly,
            protectFloors: optControls.protectFloors,
            allowPrintingOverCavities: optControls.allowPrintingOverCavities,
            overrideWidthMm: optControls.stripWidthMm > 0 ? optControls.stripWidthMm : null,
            overrideHeightMm: optControls.stripHeightMm > 0 ? optControls.stripHeightMm : null,
            pocketMarginMm: optControls.pocketMarginMm,
            signal: controller.signal,
            seq,
            isSessionSeq: true,
          });
          if (seq !== sessionSeqRef.current) return;
          if (resp?.optimization?.result) {
            setGlobalNotice({
              tone: resp.optimization.is_provisional_simulation ? "sky" : "emerald",
              text: resp.optimization.is_provisional_simulation
                ? `Provisional preview ready via ${model}${fb}. Review labels before formal audit.`
                : `Analysis complete for ${session.label}.`,
            });
          } else {
            setGlobalNotice({
              tone: "muted",
              text: resp?.message ?? `OCR completed via ${model}${fb}: ${count} occurrence(s).`,
            });
          }
        } else {
          setGlobalNotice({
            tone: "emerald",
            text: `OCR completed via ${model}${fb}: ${count} occurrence(s). Review required before formal audit.`,
          });
          if (viewMode === "inspector") {
            setActiveTab("review");
          }
        }
      } catch (err) {
        if (seq !== sessionSeqRef.current || isAbortError(err)) return;
        setStageStatuses((prev) => ({ ...prev, ocr: "error" }));
        setGlobalNotice({
          tone: "crimson",
          text: toFriendlyError(err, "Gemini OCR extraction failed.").summary,
        });
      } finally {
        if (seq === sessionSeqRef.current) {
          setBusy((prev) => ({ ...prev, extracting: false, analyzing: false }));
        }
      }
    },
    [
      clearDerivedOutputs,
      foilCorners,
      isPiiHold,
      optControls,
      pockets,
      runAutoAnalyzeWithInputs,
      selectedTransform,
      session,
      viewMode,
    ],
  );

  const runProjectGeometry = useCallback(
    async (
      adjustCavities = false,
      overrides?: {
        foilCorners?: QuadCorners;
        transform?: D4Transform;
        pockets?: PhotoPocket[];
      },
    ): Promise<boolean> => {
      if (!session) return false;
      const targetFoil = overrides?.foilCorners ?? foilCorners;
      const targetTransform = overrides?.transform ?? selectedTransform;
      const targetPockets = overrides?.pockets ?? pockets;
      if (!targetFoil) return false;

      projectAbortRef.current?.abort();
      const seq = ++projectSeqRef.current;
      const controller = new AbortController();
      projectAbortRef.current = controller;

      const sid = session.session_id;
      setBusy((prev) => ({ ...prev, projecting: true }));
      clearDerivedOutputs(
        adjustCavities
          ? "Adjusting seams away from cavities — prior outputs cleared."
          : "Reprojecting geometry — prior outputs cleared.",
        { clearAudit: true, resetReviewFlags: true },
      );

      try {
        const res = await projectPhotoGeometry(
          sid,
          {
            foil_corners_tl_tr_br_bl_px: targetFoil,
            transform: targetTransform,
            pockets: targetPockets,
            adjust_cavities: adjustCavities,
            front_size_px: session.front_size_px ?? null,
          },
          controller.signal,
        );
        if (seq !== projectSeqRef.current) return false;

        setPartitionMode(
          res.seam_adjustment?.adjusted
            ? "custom_foil_rectified"
            : "voronoi_from_front_pockets",
        );
        setSession((prev) => {
          if (!prev || prev.session_id !== sid) return prev;
          return {
            ...prev,
            session_revision: res.session_revision,
            rectified_size_px: res.rectified_size_px,
            pockets: targetPockets,
            foil_quad: prev.foil_quad
              ? {
                  ...prev.foil_quad,
                  corners_tl_tr_br_bl_px: targetFoil,
                  applied_foil_corners_digest: res.foil_corners_digest,
                }
              : {
                  corners_tl_tr_br_bl_px: targetFoil,
                  applied_foil_corners_digest: res.foil_corners_digest,
                },
            projected_cavities: res.projected_cavities,
            registration_validation: res.registration_validation,
            outline_polygon: res.outline_polygon,
            cells: res.cells,
            seam_polylines: res.seam_polylines,
            topology_validation: res.topology_validation,
            out_of_quad_instances: res.out_of_quad_instances,
          };
        });
        setStageStatuses((prev) => ({
          ...prev,
          boundary: res.registration_validation
            ? res.registration_validation.valid
              ? "done"
              : "warn"
            : "done",
          pockets: res.topology_validation?.valid ? "done" : "warn",
          align: "done",
        }));
        const regOk = res.registration_validation?.valid ?? true;
        const topoOk = res.topology_validation?.valid ?? true;
        setGlobalNotice({
          tone: topoOk && regOk ? "emerald" : "muted",
          text: adjustCavities
            ? res.seam_adjustment?.adjusted
              ? "Cut lines adjusted away from tablet pockets."
              : "Cut lines already clear tablet pockets."
            : `Geometry updated (rev ${res.session_revision}).`,
        });
        return true;
      } catch (err) {
        if (seq !== projectSeqRef.current || isAbortError(err)) return false;
        setGlobalNotice({
          tone: "crimson",
          text: toFriendlyError(err, "Geometry projection failed.").summary,
        });
        return false;
      } finally {
        if (seq === projectSeqRef.current) {
          setBusy((prev) => ({ ...prev, projecting: false }));
        }
      }
    },
    [clearDerivedOutputs, foilCorners, pockets, selectedTransform, session],
  );

  const analyzeRuler = useCallback(async () => {
    if (!session) return;
    rulerAbortRef.current?.abort();
    const seq = ++rulerSeqRef.current;
    const controller = new AbortController();
    rulerAbortRef.current = controller;

    setBusy((prev) => ({ ...prev, analyzingRuler: true }));
    setStageStatuses((prev) => ({ ...prev, ruler: "running" }));
    try {
      const res = await fetchPhotoRuler(session.session_id, controller.signal);
      if (seq !== rulerSeqRef.current) return;
      setRulerSummary(res);
      applyRulerDimensions(res);
      setStageStatuses((prev) => ({
        ...prev,
        ruler: res.status === "calibrated_single_axis" || res.reliable ? "done" : "warn",
      }));
      setGlobalNotice({
        tone: res.reliable ? "emerald" : "muted",
        text:
          res.status === "calibrated_single_axis"
            ? "Scale measured from ruler photo."
            : res.status === "calibrated_two_point"
              ? "Scale calibrated from two ruler points."
              : res.status === "calibrated_known_dimension"
                ? "Scale set from entered dimensions."
                : "Ruler checked — enter dimensions manually if needed.",
      });
    } catch (err) {
      if (seq !== rulerSeqRef.current || isAbortError(err)) return;
      setStageStatuses((prev) => ({ ...prev, ruler: "warn" }));
      setGlobalNotice({ tone: "crimson", text: toFriendlyError(err, "Ruler analysis failed.").summary });
    } finally {
      if (seq === rulerSeqRef.current) {
        setBusy((prev) => ({ ...prev, analyzingRuler: false }));
      }
    }
  }, [applyRulerDimensions, session]);

  const applyTwoPointCalibration = useCallback(
    async (p1: PointTuple, p2: PointTuple, knownDistanceMm: number) => {
      if (!session) return;
      rulerAbortRef.current?.abort();
      const seq = ++rulerSeqRef.current;
      const controller = new AbortController();
      rulerAbortRef.current = controller;

      setBusy((prev) => ({ ...prev, analyzingRuler: true }));
      clearDerivedOutputs("2-point ruler scale updated — prior outputs cleared.", {
        clearAudit: true,
        resetReviewFlags: true,
      });
      try {
        const res = await postTwoPointRuler(
          session.session_id,
          { p1_px: p1, p2_px: p2, known_distance_mm: knownDistanceMm },
          controller.signal,
        );
        if (seq !== rulerSeqRef.current) return;
        setRulerSummary(res);
        applyRulerDimensions(res);
        if (typeof res.session_revision === "number") {
          const rev = res.session_revision;
          setSession((prev) =>
            prev && prev.session_id === session.session_id
              ? { ...prev, session_revision: rev }
              : prev,
          );
        }
        setStageStatuses((prev) => ({ ...prev, ruler: "done" }));
        setGlobalNotice({
          tone: "emerald",
          text: `2-point calibration applied: ${Number(res.pixels_per_mm ?? 0).toFixed(2)} px/mm.`,
        });
      } catch (err) {
        if (seq !== rulerSeqRef.current || isAbortError(err)) return;
        setGlobalNotice({
          tone: "crimson",
          text: toFriendlyError(err, "2-point calibration failed.").summary,
        });
      } finally {
        if (seq === rulerSeqRef.current) {
          setBusy((prev) => ({ ...prev, analyzingRuler: false }));
        }
      }
    },
    [applyRulerDimensions, clearDerivedOutputs, session],
  );

  const applyKnownDimensions = useCallback(
    async (widthMm: number | null, heightMm: number | null) => {
      if (!session) return;
      if ((!widthMm || widthMm <= 0) && (!heightMm || heightMm <= 0)) {
        setGlobalNotice({ tone: "crimson", text: "Enter a positive strip width or height in mm." });
        return;
      }
      rulerAbortRef.current?.abort();
      const seq = ++rulerSeqRef.current;
      const controller = new AbortController();
      rulerAbortRef.current = controller;

      setBusy((prev) => ({ ...prev, analyzingRuler: true }));
      clearDerivedOutputs("Known dimensions applied — prior outputs cleared.", {
        clearAudit: true,
        resetReviewFlags: true,
      });
      try {
        const res = await postKnownDimensionRuler(
          session.session_id,
          { width_mm: widthMm, height_mm: heightMm },
          controller.signal,
        );
        if (seq !== rulerSeqRef.current) return;
        setRulerSummary(res);
        applyRulerDimensions(res);
        if (typeof res.session_revision === "number") {
          const rev = res.session_revision;
          setSession((prev) =>
            prev && prev.session_id === session.session_id
              ? { ...prev, session_revision: rev }
              : prev,
          );
        }
        setStageStatuses((prev) => ({ ...prev, ruler: "done" }));
        setGlobalNotice({
          tone: "emerald",
          text: `Known dimensions recorded (${res.foil_aligned_width_mm ?? res.strip_width_mm ?? "—"} × ${res.foil_aligned_height_mm ?? res.strip_height_mm ?? "—"} mm).`,
        });
      } catch (err) {
        if (seq !== rulerSeqRef.current || isAbortError(err)) return;
        setGlobalNotice({
          tone: "crimson",
          text: toFriendlyError(err, "Known dimension calibration failed.").summary,
        });
      } finally {
        if (seq === rulerSeqRef.current) {
          setBusy((prev) => ({ ...prev, analyzingRuler: false }));
        }
      }
    },
    [applyRulerDimensions, clearDerivedOutputs, session],
  );

  const updateFoilCorners = useCallback(
    (nextCorners: QuadCorners, commitProject = false) => {
      setFoilCorners(nextCorners);
      if (commitProject) {
        void runProjectGeometry(false, { foilCorners: nextCorners });
      }
    },
    [runProjectGeometry],
  );

  const updateFrontCorners = useCallback(
    (nextCorners: QuadCorners, commitProject = false) => {
      setFrontCorners(nextCorners);
      if (commitProject) {
        clearDerivedOutputs("Front boundary corner moved — prior outputs cleared.", {
          clearAudit: true,
          resetReviewFlags: true,
        });
        void runProjectGeometry(false);
      }
    },
    [clearDerivedOutputs, runProjectGeometry],
  );

  const updateTransform = useCallback(
    (next: D4Transform) => {
      setSelectedTransform(next);
      clearDerivedOutputs(`D4 orientation changed to ${next} — prior outputs cleared.`, {
        clearAudit: true,
        resetReviewFlags: true,
      });
      void runProjectGeometry(false, { transform: next });
    },
    [clearDerivedOutputs, runProjectGeometry],
  );

  const updatePockets = useCallback(
    (nextPockets: PhotoPocket[], commitProject = true) => {
      setPockets(nextPockets);
      clearDerivedOutputs("Pockets updated — prior outputs cleared.", {
        clearAudit: true,
        resetReviewFlags: true,
      });
      if (commitProject) {
        void runProjectGeometry(false, { pockets: nextPockets });
      }
    },
    [clearDerivedOutputs, runProjectGeometry],
  );

  const updateInstanceEdit = useCallback(
    (instanceId: string, edit: InstanceEdit, opts?: { clearReview?: boolean }) => {
      setInstEdits((prev) => ({
        ...prev,
        [instanceId]: { ...(prev[instanceId] ?? {}), ...edit },
      }));
      if (opts?.clearReview) {
        clearDerivedOutputs("OCR evidence edited — confirmations and prior results cleared.", {
          clearAudit: true,
          resetReviewFlags: true,
        });
      } else if (edit.confirmed === false) {
        setReviewFlags((prev) => ({ ...prev, top: false }));
      }
    },
    [clearDerivedOutputs],
  );

  const toggleReviewFlag = useCallback(
    (key: keyof ReviewFlags, checked: boolean) => {
      setReviewFlags((prev) => ({ ...prev, [key]: checked }));
      if (!checked && optEnvelope && !optEnvelope.is_provisional_simulation) {
        clearDerivedOutputs("Confirmation unchecked — re-run formal optimization.", {
          clearAudit: false,
        });
      }
    },
    [clearDerivedOutputs, optEnvelope],
  );

  const updateOptControls = useCallback(
    (patch: Partial<OptControlsState>) => {
      setOptControls((prev) => {
        let nextPlaceholders = prev.syntheticPlaceholders;
        let nextBatch = prev.placeholderBatch;
        if (patch.syntheticPlaceholders) {
          nextPlaceholders = {
            ...prev.syntheticPlaceholders,
            ...patch.syntheticPlaceholders,
          };
          if (patch.placeholderBatch !== undefined) {
            nextBatch = patch.placeholderBatch;
            nextPlaceholders.BATCH = patch.placeholderBatch;
          } else if (patch.syntheticPlaceholders.BATCH !== undefined) {
            nextBatch = patch.syntheticPlaceholders.BATCH;
          }
        } else if (patch.placeholderBatch !== undefined) {
          nextBatch = patch.placeholderBatch;
          nextPlaceholders = {
            ...prev.syntheticPlaceholders,
            BATCH: patch.placeholderBatch,
          };
        }
        return {
          ...prev,
          ...patch,
          placeholderBatch: nextBatch,
          syntheticPlaceholders: nextPlaceholders,
        };
      });
      const keys = Object.keys(patch);
      const nonInvalidating =
        keys.length > 0 &&
        keys.every((k) => k === "showPhotoOverlay" || k === "assumptionsAccepted");
      if (nonInvalidating || !optEnvelope) return;
      const simpleKnobKeys = new Set(["allowRelocation", "fixedSitesOnly", "extraCopies"]);
      const onlySimpleKnobs =
        viewMode === "overview" && keys.every((k) => simpleKnobKeys.has(k));
      if (onlySimpleKnobs) {
        setGlobalNotice({
          tone: "sky",
          text: "Settings changed, click Recalculate to update the proposed layout.",
        });
        return;
      }
      clearDerivedOutputs("Parameters or assumptions changed; re-run optimization to refresh.");
    },
    [clearDerivedOutputs, optEnvelope, viewMode],
  );

  const buildStage4bBundle = useCallback((): Record<string, unknown> | null => {
    if (!session || !session.extraction || !foilCorners) return null;
    const ext = session.extraction;
    const digest =
      session.foil_quad?.applied_foil_corners_digest ?? foilCornersDigest(foilCorners);
    return {
      schema_version: "stage4b.v1",
      status: reviewFlags.top ? "REVIEWER_CONFIRMED" : "CANDIDATE_PROPOSAL_UNCONFIRMED",
      strip_id: session.local_demo_id ?? session.sample_id ?? session.session_id,
      human_confirmation_required: true,
      confirmed: reviewFlags.top,
      reviewer: reviewerName.trim(),
      review_notes: "Reviewed in StripLint Photo Studio",
      source_extraction_path: `sessions/${session.session_id}/extraction.json`,
      cloud_status: session.cloud_status,
      source_revision_id: ext.revision.revision_id,
      source_revision_digest: ext.revision.revision_digest ?? null,
      source_artifact_digest: ext.revision.artifact_digest ?? null,
      foil_rectification_proposal: {
        confirmed: reviewFlags.foil,
        corners_tl_tr_br_bl_px: foilCorners,
        applied_foil_corners_digest: digest,
        unit: "px",
        scale_calibrated: false,
      },
      orientation_correspondence: {
        confirmed: reviewFlags.orient,
        selected_transform: selectedTransform,
        mirror_verified: reviewFlags.mirror,
      },
      pocket_proposals: {
        confirmed: reviewFlags.pockets,
        front_strip_quad_px: frontCorners ?? foilCorners,
        front_rectified_size_px: session.front_size_px ?? session.rectified_size_px ?? [1, 1],
        items: pockets.map((p) => ({ ...p, confirmed: reviewFlags.pockets })),
      },
      cell_partition_proposal: {
        confirmed: reviewFlags.cells,
        status: reviewFlags.cells ? "REVIEWER_CONFIRMED" : "PROPOSED_UNCONFIRMED",
        partition_mode: partitionMode || "voronoi_from_front_pockets",
        geometry_id: `geom-${session.session_id}-px`,
        unit: "px",
        path_policy: "unrestricted_shared_edge",
        applied_transform: selectedTransform,
        applied_foil_corners_digest: digest,
        outline_polygon: session.outline_polygon,
        cells: session.cells,
        seam_polylines: session.seam_polylines,
      },
      instance_confirmations: ext.instances.map((inst) => {
        const ed = instEdits[inst.instance_id] ?? {};
        const obs = ed.observation_state ?? inst.observation_state;
        return {
          confirmed: Boolean(ed.confirmed),
          coordinate_frame: "foil_image",
          instance_id: inst.instance_id,
          type: inst.type,
          original_raw: inst.original_raw ?? inst.raw,
          raw: ed.raw !== undefined ? ed.raw : inst.raw,
          approved_value_ref: ed.approved_value_ref ?? inst.approved_value_ref ?? null,
          semantic_group: inst.semantic_group ?? null,
          observation_state: obs,
          review_state: ed.review_state ?? inst.review_state,
          polygon: inst.polygon,
          issue: inst.issue ?? null,
        };
      }),
    };
  }, [
    foilCorners,
    frontCorners,
    instEdits,
    partitionMode,
    pockets,
    reviewFlags,
    reviewerName,
    selectedTransform,
    session,
  ]);

  const saveReview = useCallback(async () => {
    if (!session) return;
    saveReviewAbortRef.current?.abort();
    const controller = new AbortController();
    saveReviewAbortRef.current = controller;
    const reqSeq = ++saveReviewSeqRef.current;
    const seq = sessionSeqRef.current;
    setBusy((prev) => ({ ...prev, savingReview: true }));
    try {
      const res = await savePhotoReview(
        session.session_id,
        {
          reviewer: reviewerName.trim(),
          selected_transform: selectedTransform,
          foil_corners: foilCorners,
          front_corners: frontCorners,
          inst_edits: instEdits,
        },
        controller.signal,
      );
      if (seq !== sessionSeqRef.current || reqSeq !== saveReviewSeqRef.current) return;
      setSession((prev) =>
        prev && prev.session_id === res.session_id
          ? { ...prev, session_revision: res.session_revision }
          : prev,
      );
      setReviewSaveStatus(`Saved rev ${res.session_revision}.`);
      clearDerivedOutputs("Review saved; re-run optimization to match the updated revision.");
    } catch (err) {
      if (
        seq !== sessionSeqRef.current ||
        reqSeq !== saveReviewSeqRef.current ||
        isAbortError(err)
      ) {
        return;
      }
      setGlobalNotice({
        tone: "crimson",
        text: toFriendlyError(err, "Failed to save review.").summary,
      });
    } finally {
      if (seq === sessionSeqRef.current && reqSeq === saveReviewSeqRef.current) {
        setBusy((prev) => ({ ...prev, savingReview: false }));
      }
    }
  }, [
    clearDerivedOutputs,
    foilCorners,
    frontCorners,
    instEdits,
    reviewerName,
    selectedTransform,
    session,
  ]);

  const runFormalAudit = useCallback(async () => {
    if (!session) return;
    auditAbortRef.current?.abort();
    const seq = ++auditSeqRef.current;
    const controller = new AbortController();
    auditAbortRef.current = controller;

    setBusy((prev) => ({ ...prev, auditing: true }));
    setAuditResult(null);
    setAuditError(null);
    try {
      const bundle = buildStage4bBundle() ?? {};
      const res = await postPhotoAudit(session.session_id, bundle, controller.signal);
      if (seq !== auditSeqRef.current) return;
      setAuditResult(res);
      const levelText =
        res.evidence_level === "photo_audit"
          ? "Photo audit"
          : res.evidence_level === "engineering_evaluation"
            ? "Engineering evaluation"
            : "Design simulation";
      setGlobalNotice({ tone: "emerald", text: `Formal audit completed (${levelText}).` });
      setActiveTab("audit");
    } catch (err) {
      if (seq !== auditSeqRef.current || isAbortError(err)) return;
      setAuditError(toFriendlyError(err, "Formal audit requires review confirmation first."));
      setGlobalNotice({ tone: "crimson", text: "Formal audit refused — unresolved review items remain." });
    } finally {
      if (seq === auditSeqRef.current) {
        setBusy((prev) => ({ ...prev, auditing: false }));
      }
    }
  }, [buildStage4bBundle, session]);

  const buildOptimizePayload = useCallback(
    (isProvisional: boolean): PhotoOptimizePayload => {
      const effAllowReloc = optControls.fixedSitesOnly ? false : optControls.allowRelocation;
      const base: PhotoOptimizePayload = {
        mode: optControls.mode,
        granularity: optControls.granularity,
        extra_copies: optControls.extraCopies,
        target_joint_fraction: optControls.targetJointPct / 100,
        allow_relocation: optControls.allowRelocation,
        fixed_sites_only: optControls.fixedSitesOnly,
        protect_floors: optControls.protectFloors,
        allow_printing_over_cavities: optControls.allowPrintingOverCavities,
      };
      if (!isSyntheticSession && !isProvisional) {
        const bundle = buildStage4bBundle();
        if (bundle) base.bundle = bundle;
        const syntheticPlaceholdersPayload: Record<string, string> = {};
        const fields = ["NAME", "STRENGTH", "BATCH", "EXPIRY"] as const;
        for (const f of fields) {
          const val = (optControls.syntheticPlaceholders?.[f] ?? "").trim();
          if (val) syntheticPlaceholdersPayload[f] = val;
        }
        if (!syntheticPlaceholdersPayload.BATCH && optControls.placeholderBatch.trim()) {
          syntheticPlaceholdersPayload.BATCH = optControls.placeholderBatch.trim();
        }
        base.assumptions = {
          assumptions_accepted_by_reviewer: optControls.assumptionsAccepted,
          reviewer: reviewerName.trim(),
          strip_width_mm: optControls.stripWidthMm,
          strip_height_mm: optControls.stripHeightMm,
          pocket_margin_mm: optControls.pocketMarginMm,
          placement_granularity: optControls.granularity,
          allow_printing_over_cavities: optControls.allowPrintingOverCavities,
          allow_relocation_of_existing: effAllowReloc,
          synthetic_placeholders: syntheticPlaceholdersPayload,
        };
      }
      return base;
    },
    [buildStage4bBundle, isSyntheticSession, optControls, reviewerName],
  );

  const runAutoAnalyze = useCallback(async () => {
    if (!session) return;
    const sid = session.session_id;
    // Keep previous Overview rendered while recalculating to avoid a white/blank flash.
    abortInFlightDerived();
    const seq = optSeqRef.current;
    const controller = new AbortController();
    optAbortRef.current = controller;

    setOptError(null);
    setFragmentError(null);
    setGlobalNotice({ tone: "muted", text: `Running automatic pipeline for ${session.label}...` });
    setBusy((prev) => ({ ...prev, analyzing: true }));
    setStageStatuses({
      boundary: "running",
      pockets: "running",
      ruler: "running",
      align: "running",
      ocr: "running",
      review: "running",
      optimize: "running",
    });

    const payload: PhotoAutoAnalyzePayload = {
      ...buildOptimizePayload(true),
      selected_transform: selectedTransform,
      foil_corners_tl_tr_br_bl_px: foilCorners ?? undefined,
      pockets,
      override_width_mm: optControls.stripWidthMm > 0 ? optControls.stripWidthMm : null,
      override_height_mm: optControls.stripHeightMm > 0 ? optControls.stripHeightMm : null,
      pocket_margin_mm: optControls.pocketMarginMm,
    };

    try {
      const resp = await postPhotoAutoAnalyze(sid, payload, controller.signal);
      if (seq !== optSeqRef.current) return;

      if (resp.ruler_result) {
        setRulerSummary(resp.ruler_result);
        applyRulerDimensions(resp.ruler_result);
      }
      if (resp.orientation_ranking || resp.smart_review || resp.optimization?.session_revision) {
        setSession((prev) => {
          if (!prev || prev.session_id !== sid) return prev;
          return {
            ...prev,
            session_revision: resp.optimization?.session_revision ?? prev.session_revision,
            orientation_ranking: resp.orientation_ranking ?? prev.orientation_ranking,
            smart_review: resp.smart_review ?? prev.smart_review,
          };
        });
      }
      if (resp.stage_statuses) {
        setStageStatuses(resp.stage_statuses);
      }

      if (resp.optimization && resp.optimization.result) {
        setOptEnvelope(resp.optimization);
        setSelectedFrontierIdx(0);
        setFragmentComparison(null);
        setOptError(null);
        if (viewMode === "inspector") {
          setActiveTab("optimize");
        }
        setGlobalNotice({
          tone: resp.optimization.is_provisional_simulation ? "sky" : "emerald",
          text: resp.optimization.is_provisional_simulation
            ? `Provisional preview complete for ${session.label}. Formal audit still requires human confirmation.`
            : `Analysis and optimization complete for ${session.label}.`,
        });
      } else {
        const msg = resp.message ?? "Geometry analyzed; optimization paused.";
        if (resp.error_payload) {
          setOptError({ summary: resp.error_payload.summary || msg, structured: resp.error_payload });
        }
        setGlobalNotice({ tone: resp.pii_hold ? "crimson" : "muted", text: msg });
        if (viewMode === "inspector") {
          setActiveTab("optimize");
        }
      }
    } catch (err) {
      if (seq !== optSeqRef.current || isAbortError(err)) return;
      setOptError(toFriendlyError(err, "Auto-analysis could not complete."));
      setStageStatuses((prev) => ({ ...prev, optimize: "error" }));
      if (viewMode === "inspector") {
        setActiveTab("optimize");
      }
    } finally {
      if (seq === optSeqRef.current) {
        setBusy((prev) => ({ ...prev, analyzing: false }));
      }
    }
  }, [
    abortInFlightDerived,
    applyRulerDimensions,
    buildOptimizePayload,
    foilCorners,
    optControls.pocketMarginMm,
    optControls.stripHeightMm,
    optControls.stripWidthMm,
    pockets,
    selectedTransform,
    session,
    viewMode,
  ]);

  const runFormalOptimize = useCallback(async () => {
    if (!session) return;
    if (
      !isSyntheticSession &&
      (optControls.stripWidthMm <= 0 || optControls.stripHeightMm <= 0)
    ) {
      setOptError({
        summary:
          "Calibrate strip width and height in millimeters (> 0 mm) before running formal optimization.",
        structured: {
          summary:
            "Strip dimensions (W × H mm) are required for formal design simulation placement.",
          items: [
            {
              message:
                "Analyze a ruler photo, use 2-point calibration, or enter Known Dimension W × H mm.",
              action_stage: "detect",
            },
          ],
        },
      });
      setActiveTab("optimize");
      return;
    }
    const sid = session.session_id;
    clearDerivedOutputs(`Running OR-Tools CP-SAT solver for ${session.label}…`);
    const seq = optSeqRef.current;
    const controller = new AbortController();
    optAbortRef.current = controller;

    setBusy((prev) => ({ ...prev, optimizing: true }));
    setStageStatuses((prev) => ({ ...prev, optimize: "running" }));

    try {
      const env = await postPhotoOptimize(sid, buildOptimizePayload(false), controller.signal);
      if (seq !== optSeqRef.current) return;
      setOptEnvelope(env);
      setSelectedFrontierIdx(0);
      setOptError(null);
      const verified = Boolean(env.result?.independent_check_passed);
      setStageStatuses((prev) => ({
        ...prev,
        optimize: "done",
        verify: verified ? "done" : "warn",
      }));
      setGlobalNotice({
        tone: verified ? "emerald" : "muted",
        text: `CP-SAT completed for ${session.label}${verified ? " & independently verified." : "."}`,
      });
      setActiveTab("optimize");
    } catch (err) {
      if (seq !== optSeqRef.current || isAbortError(err)) return;
      setOptError(toFriendlyError(err, "Formal optimization requires review or valid assumptions."));
      setStageStatuses((prev) => ({ ...prev, optimize: "warn" }));
      setActiveTab("optimize");
    } finally {
      if (seq === optSeqRef.current) {
        setBusy((prev) => ({ ...prev, optimizing: false }));
      }
    }
  }, [
    buildOptimizePayload,
    clearDerivedOutputs,
    isSyntheticSession,
    optControls.stripHeightMm,
    optControls.stripWidthMm,
    session,
  ]);

  const compareFragment = useCallback(
    async (eventId: string) => {
      if (!session || !optEnvelope?.opt_run_id) {
        setFragmentError({ summary: "Run optimization first to compare fragments." });
        return;
      }
      const cells = optEnvelope.event_cells[eventId];
      if (!cells || cells.length === 0) {
        setFragmentError({ summary: `No cell list found for fragment ${eventId}.` });
        return;
      }
      compareAbortRef.current?.abort();
      const cmpSeq = ++compareSeqRef.current;
      const optSeq = optSeqRef.current;
      const controller = new AbortController();
      compareAbortRef.current = controller;

      setBusy((prev) => ({ ...prev, comparing: true }));
      setFragmentError(null);
      try {
        const res = await postPhotoCompareFragment(
          session.session_id,
          {
            outgoing_cells: cells,
            opt_run_id: optEnvelope.opt_run_id,
          },
          controller.signal,
        );
        if (cmpSeq !== compareSeqRef.current || optSeq !== optSeqRef.current) return;
        setFragmentComparison(res);
      } catch (err) {
        if (cmpSeq !== compareSeqRef.current || optSeq !== optSeqRef.current || isAbortError(err)) return;
        setFragmentError(toFriendlyError(err, "Fragment comparison failed (stale or missing run ID)."));
      } finally {
        if (cmpSeq === compareSeqRef.current && optSeq === optSeqRef.current) {
          setBusy((prev) => ({ ...prev, comparing: false }));
        }
      }
    },
    [optEnvelope, session],
  );

  const exportReport = useCallback(async () => {
    if (!session) return;
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    const reqSeq = ++exportSeqRef.current;
    const seq = sessionSeqRef.current;
    setBusy((prev) => ({ ...prev, exporting: true }));
    try {
      const res = await postPhotoExport(
        session.session_id,
        {
          session_id: session.session_id,
          session_revision: session.session_revision,
          opt_run_id: optEnvelope?.opt_run_id ?? null,
          review_flags: reviewFlags,
          reviewer: reviewerName.trim(),
          stage4b_bundle: buildStage4bBundle(),
          optimization: optEnvelope,
        },
        controller.signal,
      );
      if (seq !== sessionSeqRef.current || reqSeq !== exportSeqRef.current) return;
      const blob = new Blob([JSON.stringify(res.bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename || `striplint-photo-${session.session_id}.json`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setGlobalNotice({ tone: "emerald", text: `Exported ${res.filename}.` });
    } catch (err) {
      if (
        seq !== sessionSeqRef.current ||
        reqSeq !== exportSeqRef.current ||
        isAbortError(err)
      ) {
        return;
      }
      setGlobalNotice({ tone: "crimson", text: toFriendlyError(err, "Export failed.").summary });
    } finally {
      if (seq === sessionSeqRef.current && reqSeq === exportSeqRef.current) {
        setBusy((prev) => ({ ...prev, exporting: false }));
      }
    }
  }, [buildStage4bBundle, optEnvelope, reviewFlags, reviewerName, session]);

  const applyQuickGrid = useCallback(
    async (rows: number, cols: number, autoAnalyzeAfter = true) => {
      if (!session) return;
      const rInt = Math.trunc(rows);
      const cInt = Math.trunc(cols);
      if (
        !Number.isInteger(rows) ||
        !Number.isInteger(cols) ||
        rInt < 1 ||
        rInt > 12 ||
        cInt < 1 ||
        cInt > 12 ||
        rInt * cInt > 60
      ) {
        setGlobalNotice({
          tone: "crimson",
          text: "Grid dimensions must be integers between 1 and 12 with at most 60 total pockets.",
        });
        return;
      }

      const refW = session.foil_size_px?.[0] ?? session.rectified_size_px?.[0] ?? 1000;
      const refH = session.foil_size_px?.[1] ?? session.rectified_size_px?.[1] ?? 500;
      const rxNorm = Number((0.34 / cInt).toFixed(5));
      const ryNorm = Number((0.34 / rInt).toFixed(5));

      const gridPockets: PhotoPocket[] = [];
      let idx = 0;
      for (let r = 0; r < rInt; r++) {
        for (let c = 0; c < cInt; c++) {
          idx += 1;
          const uNorm = Number(((c + 0.5) / cInt).toFixed(5));
          const vNorm = Number(((r + 0.5) / rInt).toFixed(5));
          gridPockets.push({
            pocket_id: `P${String(idx).padStart(2, "0")}`,
            x_front_px: Math.round(uNorm * refW * 100) / 100,
            y_front_px: Math.round(vNorm * refH * 100) / 100,
            u_norm: uNorm,
            v_norm: vNorm,
            rx_norm: rxNorm,
            ry_norm: ryNorm,
            angle_deg: 0,
            confidence: 1.0,
            source: "lattice_gap_proposal",
            ambiguous: false,
            confirmed: false,
            shape_kind: "circle",
            contour_points_front_px: [],
            contour_points_norm: [],
            size_discrepancy_flagged: false,
          });
        }
      }

      setPockets(gridPockets);
      setSelectedPocketIdx(-1);
      const startSessionSeq = sessionSeqRef.current;
      clearDerivedOutputs(
        `Applied ${rInt}×${cInt} pocket grid (${gridPockets.length} pockets) — prior outputs cleared.`,
        { clearAudit: true, resetReviewFlags: true },
      );

      const projectedOk = await runProjectGeometry(false, { pockets: gridPockets });
      if (!projectedOk || startSessionSeq !== sessionSeqRef.current) return;

      const latestProjSeq = projectSeqRef.current;
      const targetFoil = foilCorners ?? session.foil_quad?.corners_tl_tr_br_bl_px ?? null;
      if (autoAnalyzeAfter && session.extraction && !isPiiHold && targetFoil) {
        optAbortRef.current?.abort();
        const seq = ++optSeqRef.current;
        const controller = new AbortController();
        optAbortRef.current = controller;
        setGlobalNotice({
          tone: "sky",
          text: `Applied ${rInt}×${cInt} pocket grid. Calculating safer layout…`,
        });
        const resp = await runAutoAnalyzeWithInputs({
          sessionId: session.session_id,
          sessionLabel: session.label,
          selectedTransform,
          foilCorners: targetFoil,
          pockets: gridPockets,
          mode: optControls.mode,
          granularity: "independent_fields",
          extraCopies: optControls.extraCopies,
          targetJointPct: optControls.targetJointPct,
          allowRelocation: optControls.allowRelocation,
          fixedSitesOnly: optControls.fixedSitesOnly,
          protectFloors: optControls.protectFloors,
          allowPrintingOverCavities: optControls.allowPrintingOverCavities,
          overrideWidthMm: optControls.stripWidthMm > 0 ? optControls.stripWidthMm : null,
          overrideHeightMm: optControls.stripHeightMm > 0 ? optControls.stripHeightMm : null,
          pocketMarginMm: optControls.pocketMarginMm,
          signal: controller.signal,
          seq,
        });
        if (latestProjSeq === projectSeqRef.current && seq === optSeqRef.current) {
          if (resp?.optimization?.result) {
            setGlobalNotice({
              tone: resp.optimization.is_provisional_simulation ? "sky" : "emerald",
              text: resp.optimization.is_provisional_simulation
                ? `Provisional preview ready for ${rInt}×${cInt} grid. Review labels before formal audit.`
                : `Analysis complete for ${rInt}×${cInt} grid.`,
            });
          } else if (resp?.message) {
            setGlobalNotice({
              tone: resp.pii_hold ? "crimson" : "muted",
              text: resp.message,
            });
          }
        }
      }
    },
    [
      clearDerivedOutputs,
      foilCorners,
      isPiiHold,
      optControls,
      runAutoAnalyzeWithInputs,
      runProjectGeometry,
      selectedTransform,
      session,
    ],
  );

  const evidenceSummary = useMemo(() => {
    if (!session) {
      return { hasSession: false, levelLabel: "No photo loaded", tone: "muted" as const, model: "—" };
    }
    const model =
      session.extraction?.model_used ??
      session.extraction?.revision?.model_provenance ??
      (isSyntheticSession ? "Manual fixture" : "Pending OCR");
    if (isPiiHold) {
      return { hasSession: true, levelLabel: "PII Hold (0 cloud)", tone: "crimson" as const, model: "Offline only" };
    }
    if (isSyntheticSession) {
      return { hasSession: true, levelLabel: "Engineering Evaluation", tone: "emerald" as const, model };
    }
    if (optEnvelope?.is_provisional_simulation) {
      return { hasSession: true, levelLabel: "Provisional preview", tone: "sky" as const, model };
    }
    if (auditResult?.evidence_level) {
      const formatted =
        auditResult.evidence_level === "photo_audit"
          ? "Photo audit"
          : auditResult.evidence_level === "engineering_evaluation"
            ? "Engineering evaluation"
            : auditResult.evidence_level === "design_simulation"
              ? "Design simulation"
              : auditResult.evidence_level;
      return { hasSession: true, levelLabel: formatted, tone: "emerald" as const, model };
    }
    return { hasSession: true, levelLabel: "Photo audit", tone: "muted" as const, model };
  }, [auditResult, isPiiHold, isSyntheticSession, optEnvelope, session]);

  return {
    viewMode,
    setViewMode,
    openInspectorTab,
    activeTab,
    setActiveTab,
    syntheticDemos,
    localDemos,
    geminiConfigured,
    cloudExtractionEnabled,
    geminiReady,
    uploadPhase,
    session,
    mediaVersion,
    hasFront,
    hasRuler,
    isPiiHold,
    isSyntheticSession,
    foilCorners,
    frontCorners,
    pockets,
    selectedTransform,
    partitionMode,
    selectedPocketIdx,
    setSelectedPocketIdx,
    selectedInstanceId,
    setSelectedInstanceId,
    rulerSummary,
    reviewFlags,
    reviewerName,
    setReviewerName,
    instEdits,
    optControls,
    auditResult,
    auditError,
    optEnvelope,
    optError,
    selectedFrontierIdx,
    setSelectedFrontierIdx,
    fragmentComparison,
    fragmentError,
    stageStatuses,
    globalNotice,
    reviewSaveStatus,
    busy,
    evidenceSummary,
    resetSession,
    deleteCurrentSession,
    uploadAndStartAudit,
    applyQuickGrid,
    createSessionFromFiles,
    loadDemoSession,
    uploadMediaFile,
    runExtraction,
    runProjectGeometry,
    analyzeRuler,
    applyTwoPointCalibration,
    applyKnownDimensions,
    updateFoilCorners,
    updateFrontCorners,
    updateTransform,
    updatePockets,
    updateInstanceEdit,
    toggleReviewFlag,
    updateOptControls,
    saveReview,
    runFormalAudit,
    runAutoAnalyze,
    runFormalOptimize,
    compareFragment,
    exportReport,
    clearDerivedOutputs,
    setGlobalNotice,
  };
}
