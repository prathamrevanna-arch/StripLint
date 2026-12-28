"""Fixture loader and lightweight deterministic helpers for the mock FastAPI backend.

NOTE: These helpers live strictly inside backend/api/ so backend/engine/ stays untouched.
They return canonical Technical Report v3 numbers for 2x5 fixtures and perform exact
graph BFS replay evaluation for interactive traces.
"""

from __future__ import annotations

from collections import deque
from functools import lru_cache
from pathlib import Path
from typing import Literal

from shared.schemas.api import ReplayTraceSpec
from shared.schemas.digest import compute_canonical_digest
from shared.schemas.enums import (
    ComponentRole,
    ComponentStatus,
    EvidenceLevel,
    ExecutionMode,
    FieldOutcomeState,
    FieldType,
    LayerType,
    MissingReason,
    ObservationState,
    PopulationProfile,
    ReviewState,
    SolverProofStatus,
    VisualRecognitionOutcome,
)
from shared.schemas.geometry import StripGeometry
from shared.schemas.models import (
    AuditPlan,
    ComponentOutcome,
    DesignDelta,
    DesignSnapshot,
    EventOutcome,
    ExportRestrictions,
    FieldOutcome,
    InputDigests,
    Instance,
    PopulationSummary,
    ReplayStep,
    ReplayTraceResult,
    ResultBundle,
    RobustnessMetrics,
    ScarcityBound,
    SourceRevision,
    TriageItem,
    VisualTrialResult,
)

FIXTURES_DIR = Path(__file__).resolve().parents[2] / "shared" / "schemas" / "fixtures"

FixtureName = Literal["cg", "cgj", "beg", "cg-photo-triage"]

# Canonical delta event witness lists (exact lengths matching Report p. 26:
# CG -> BEG: 10 outgoing lost, 13 outgoing gained; 4 joint lost, 70 joint gained).
CG_TO_BEG_OUTGOING_LOST = [
    "evt-CD",
    "evt-CE",
    "evt-CF",
    "evt-CI",
    "evt-CJ",
    "evt-CDH",
    "evt-CDE",
    "evt-CHI",
    "evt-CDJ",
    "evt-CHJ",
]
CG_TO_BEG_OUTGOING_GAINED = [
    "evt-B",
    "evt-E",
    "evt-AB",
    "evt-BF",
    "evt-EJ",
    "evt-AE",
    "evt-BE",
    "evt-ABF",
    "evt-BDE",
    "evt-BEJ",
    "evt-EFJ",
    "evt-ABDE",
    "evt-BEIJ",
]
CG_TO_BEG_JOINT_LOST = ["evt-CF", "evt-CG", "evt-CDG", "evt-CFG"]
CG_TO_BEG_JOINT_GAINED = [f"evt-beg-joint-gain-{i:02d}" for i in range(1, 71)]

CG_TO_CGJ_OUTGOING_LOST: list[str] = []
CG_TO_CGJ_OUTGOING_GAINED = [f"evt-cgj-out-gain-{i:02d}" for i in range(1, 12)]
CG_TO_CGJ_JOINT_LOST: list[str] = []
CG_TO_CGJ_JOINT_GAINED = [f"evt-cgj-joint-gain-{i:02d}" for i in range(1, 59)]

CG_TO_CH_OUTGOING_LOST = ["evt-AC", "evt-BC"]
CG_TO_CH_OUTGOING_GAINED = ["evt-AH", "evt-BH", "evt-FH"]
CG_TO_CH_JOINT_LOST = ["evt-CG"]
CG_TO_CH_JOINT_GAINED = ["evt-CH", "evt-CHG", "evt-BCH"]

CG_TO_DG_OUTGOING_LOST = [f"evt-dg-out-loss-{i:02d}" for i in range(1, 10)]
CG_TO_DG_OUTGOING_GAINED: list[str] = []
CG_TO_DG_JOINT_LOST = ["evt-CD", "evt-CG"]
CG_TO_DG_JOINT_GAINED = ["evt-DG", "evt-DI", "evt-DH", "evt-DE"]


@lru_cache(maxsize=1)
def load_mock_cg_bundle() -> ResultBundle:
    raw = (FIXTURES_DIR / "mock_audit_cg_bundle.json").read_text(encoding="utf-8")
    return ResultBundle.model_validate_json(raw)


@lru_cache(maxsize=4)
def load_design_fixture(name: str) -> DesignSnapshot:
    key = name.lower()
    if key in ("cg", "cgj", "beg"):
        path = FIXTURES_DIR / f"strip_2x5_{key}.json"
        return DesignSnapshot.model_validate_json(path.read_text(encoding="utf-8"))
    if key == "cg-photo-triage":
        return _build_photo_triage_snapshot()
    raise KeyError(f"Unknown fixture: {name}")


def _build_photo_triage_snapshot() -> DesignSnapshot:
    base = load_design_fixture("cg")
    photo_rev = base.revision.derive(
        revision_id="rev-2x5-cg-photo-v1",
        design_id="design-2x5-cg-photo",
        source_permission="authorized_synthetic_capture",
        side="foil_back",
        scale_evidence="uncalibrated_photo_normalized",
        evidence_level=EvidenceLevel.PHOTO_AUDIT,
        reviewer="unreviewed_import",
        model_provenance="gemini-helium",
        notes="Synthetic glare capture requiring manual confirmation on C-expiry and G-batch.",
    )
    updated_instances: list[Instance] = []
    for inst in base.instances:
        if inst.cell_hint == "C" and inst.type == FieldType.EXPIRY:
            updated_instances.append(
                inst.model_copy(
                    update={
                        "raw": None,
                        "original_raw": "EXP 12/2?28",
                        "observation_state": ObservationState.UNREADABLE,
                        "review_state": ReviewState.UNREVIEWED,
                        "issue": "specular_glare_expiry",
                        "reason": "Glare obscures final year digit on cell C foil.",
                        "crop_ref": "crops/cell-c-expiry.png",
                    }
                )
            )
        elif inst.cell_hint == "G" and inst.type == FieldType.BATCH:
            updated_instances.append(
                inst.model_copy(
                    update={
                        "raw": "LOT SL2?01",
                        "original_raw": "LOT SL2?01",
                        "observation_state": ObservationState.PARTIAL,
                        "review_state": ReviewState.UNREVIEWED,
                        "issue": "partial_print_batch",
                        "reason": "Low-contrast ink transfer on cell G variable coder layer.",
                        "crop_ref": "crops/cell-g-batch.png",
                    }
                )
            )
        else:
            updated_instances.append(
                inst.model_copy(update={"review_state": ReviewState.CONFIRMED})
            )
    return DesignSnapshot(
        design_label="CG-PHOTO",
        revision=photo_rev,
        geometry=base.geometry,
        instances=updated_instances,
        process_profile=None,
    )


def build_triage_queue(instances: list[Instance]) -> list[TriageItem]:
    """Rank unreviewed, unreadable, or partial instances by joint uncertainty impact."""
    items: list[tuple[tuple[bool, bool, int, str], TriageItem]] = []
    for inst in instances:
        needs_review = inst.review_state in (
            ReviewState.UNREVIEWED,
            ReviewState.BLOCKED_CONFLICT,
        ) or inst.observation_state in (
            ObservationState.UNREADABLE,
            ObservationState.PARTIAL,
        )
        if not needs_review:
            continue
        is_blocker = (
            inst.review_state == ReviewState.BLOCKED_CONFLICT
            or inst.observation_state == ObservationState.UNREADABLE
            or inst.type == FieldType.EXPIRY
        )
        affects_protected = inst.cell_hint in ("C", "G", "B", "E", "J")
        changed_joint = 48 if inst.cell_hint == "C" else 34 if inst.cell_hint == "G" else 18
        changed_field = 142 if inst.cell_hint == "C" else 118 if inst.cell_hint == "G" else 56
        reason = (
            inst.reason
            or inst.issue
            or f"Unverified {inst.type.value} observation on cell {inst.cell_hint or 'unknown'}."
        )
        sort_key = (not is_blocker, not affects_protected, -changed_joint, inst.instance_id)
        items.append(
            (
                sort_key,
                TriageItem(
                    instance_id=inst.instance_id,
                    priority_rank=1,
                    is_blocker=is_blocker,
                    affects_protected_cases=affects_protected,
                    changed_field_events=changed_field,
                    changed_joint_events=changed_joint,
                    linked_instance_ids=[
                        other.instance_id
                        for other in instances
                        if other.instance_id != inst.instance_id and other.type == inst.type
                    ],
                    reason=reason,
                ),
            )
        )
    items.sort(key=lambda pair: pair[0])
    return [
        item.model_copy(update={"priority_rank": idx})
        for idx, (_, item) in enumerate(items, start=1)
    ]


def _make_metrics(num: int, den: int) -> RobustnessMetrics:
    val = num / den if den > 0 else 0.0
    return RobustnessMetrics(mean=val, worst=val, stable=val, nominal=val)


def canonical_deltas() -> list[DesignDelta]:
    return [
        DesignDelta(
            candidate_id="CH",
            baseline_id="CG",
            outgoing_lost_ids=CG_TO_CH_OUTGOING_LOST,
            outgoing_gained_ids=CG_TO_CH_OUTGOING_GAINED,
            joint_lost_ids=CG_TO_CH_JOINT_LOST,
            joint_gained_ids=CG_TO_CH_JOINT_GAINED,
            accepted_under_floors=False,
            rejection_reasons=["Pair coverage regresses from 6/13 to 5/13"],
        ),
        DesignDelta(
            candidate_id="DG",
            baseline_id="CG",
            outgoing_lost_ids=CG_TO_DG_OUTGOING_LOST,
            outgoing_gained_ids=CG_TO_DG_OUTGOING_GAINED,
            joint_lost_ids=CG_TO_DG_JOINT_LOST,
            joint_gained_ids=CG_TO_DG_JOINT_GAINED,
            accepted_under_floors=False,
            rejection_reasons=["Outgoing coverage regresses from 247/274 to 238/274"],
        ),
        DesignDelta(
            candidate_id="CGJ",
            baseline_id="CG",
            outgoing_lost_ids=CG_TO_CGJ_OUTGOING_LOST,
            outgoing_gained_ids=CG_TO_CGJ_OUTGOING_GAINED,
            joint_lost_ids=CG_TO_CGJ_JOINT_LOST,
            joint_gained_ids=CG_TO_CGJ_JOINT_GAINED,
            extra_copies_by_field={f.value: 1 for f in FieldType},
            extra_area_by_layer_mm2={LayerType.REGISTERED_ARTWORK.value: 240.0},
            accepted_under_floors=True,
        ),
        DesignDelta(
            candidate_id="BEG",
            baseline_id="CG",
            outgoing_lost_ids=CG_TO_BEG_OUTGOING_LOST,
            outgoing_gained_ids=CG_TO_BEG_OUTGOING_GAINED,
            joint_lost_ids=CG_TO_BEG_JOINT_LOST,
            joint_gained_ids=CG_TO_BEG_JOINT_GAINED,
            extra_copies_by_field={f.value: 1 for f in FieldType},
            extra_area_by_layer_mm2={LayerType.REGISTERED_ARTWORK.value: 240.0},
            accepted_under_floors=True,
        ),
    ]


def _population_summaries_for(label: str, unknown_rate: float = 0.0) -> dict[PopulationProfile, PopulationSummary]:
    if label == "BEG":
        return {
            PopulationProfile.RECTANGULAR: PopulationSummary(
                profile=PopulationProfile.RECTANGULAR,
                total_events=44,
                outgoing_successes=30,
                joint_successes=26,
                pair_successes=7,
                pair_total=13,
                singleton_successes=3,
                singleton_total=10,
                outgoing_metrics=_make_metrics(30, 44),
                joint_metrics=_make_metrics(26, 44),
                unknown_field_rate=unknown_rate,
            ),
            PopulationProfile.ALL_CONNECTED: PopulationSummary(
                profile=PopulationProfile.ALL_CONNECTED,
                total_events=274,
                outgoing_successes=250,
                joint_successes=114,
                pair_successes=7,
                pair_total=13,
                singleton_successes=3,
                singleton_total=10,
                outgoing_metrics=_make_metrics(250, 274),
                joint_metrics=_make_metrics(114, 274),
                unknown_field_rate=unknown_rate,
            ),
            PopulationProfile.CONNECTED_STOCK: PopulationSummary(
                profile=PopulationProfile.CONNECTED_STOCK,
                total_events=90,
                outgoing_successes=72,
                joint_successes=61,
                pair_successes=7,
                pair_total=13,
                singleton_successes=3,
                singleton_total=10,
                outgoing_metrics=_make_metrics(72, 90),
                joint_metrics=_make_metrics(61, 90),
                unknown_field_rate=unknown_rate,
            ),
        }
    if label == "CGJ":
        return {
            PopulationProfile.RECTANGULAR: PopulationSummary(
                profile=PopulationProfile.RECTANGULAR,
                total_events=44,
                outgoing_successes=31,
                joint_successes=25,
                pair_successes=8,
                pair_total=13,
                singleton_successes=3,
                singleton_total=10,
                outgoing_metrics=_make_metrics(31, 44),
                joint_metrics=_make_metrics(25, 44),
                unknown_field_rate=unknown_rate,
            ),
            PopulationProfile.ALL_CONNECTED: PopulationSummary(
                profile=PopulationProfile.ALL_CONNECTED,
                total_events=274,
                outgoing_successes=258,
                joint_successes=106,
                pair_successes=8,
                pair_total=13,
                singleton_successes=3,
                singleton_total=10,
                outgoing_metrics=_make_metrics(258, 274),
                joint_metrics=_make_metrics(106, 274),
                unknown_field_rate=unknown_rate,
            ),
            PopulationProfile.CONNECTED_STOCK: PopulationSummary(
                profile=PopulationProfile.CONNECTED_STOCK,
                total_events=90,
                outgoing_successes=74,
                joint_successes=58,
                pair_successes=8,
                pair_total=13,
                singleton_successes=3,
                singleton_total=10,
                outgoing_metrics=_make_metrics(74, 90),
                joint_metrics=_make_metrics(58, 90),
                unknown_field_rate=unknown_rate,
            ),
        }
    # Default CG canonical bundle values
    base = load_mock_cg_bundle()
    if unknown_rate == 0.0:
        return base.population_summary
    return {
        prof: summary.model_copy(update={"unknown_field_rate": unknown_rate})
        for prof, summary in base.population_summary.items()
    }


def _evaluate_component_fields(
    component_id: str,
    role: ComponentRole,
    cell_ids: list[str],
    instances: list[Instance],
) -> ComponentOutcome:
    cell_set = set(cell_ids)
    outcomes: list[FieldOutcome] = []
    for ftype in FieldType:
        matching = [
            inst
            for inst in instances
            if inst.type == ftype and (inst.cell_hint in cell_set)
        ]
        # Strictly three-state: only confirmed/visible with non-empty raw counts as PRESERVED.
        preserved = next(
            (
                inst
                for inst in matching
                if inst.observation_state == ObservationState.VISIBLE
                and inst.review_state not in (ReviewState.REJECTED, ReviewState.BLOCKED_CONFLICT)
                and inst.raw is not None
                and inst.raw.strip() != ""
            ),
            None,
        )
        if preserved is not None:
            outcomes.append(
                FieldOutcome(
                    field=ftype,
                    state=FieldOutcomeState.PRESERVED,
                    retained_instance_id=preserved.instance_id,
                )
            )
            continue
        unknown = next(
            (
                inst
                for inst in matching
                if inst.observation_state in (ObservationState.UNREADABLE, ObservationState.PARTIAL)
                or inst.review_state == ReviewState.BLOCKED_CONFLICT
            ),
            None,
        )
        if unknown is not None:
            outcomes.append(
                FieldOutcome(
                    field=ftype,
                    state=FieldOutcomeState.UNKNOWN,
                    note=unknown.issue or "Unverified or unreadable occurrence earns zero credit.",
                )
            )
            continue
        outcomes.append(
            FieldOutcome(
                field=ftype,
                state=FieldOutcomeState.MISSING,
                missing_reason=MissingReason.OUTSIDE,
            )
        )

    states = {fo.state for fo in outcomes}
    if FieldOutcomeState.MISSING in states:
        status = ComponentStatus.FAILED_MISSING
    elif FieldOutcomeState.UNKNOWN in states:
        status = ComponentStatus.UNRESOLVED_UNKNOWN
    else:
        status = ComponentStatus.COMPLETE
    return ComponentOutcome(
        component_id=component_id,
        role=role,
        cell_ids=cell_ids,
        field_outcomes=outcomes,
        status=status,
    )


def _connected_components(geometry: StripGeometry, active_cells: set[str]) -> list[list[str]]:
    order = {cell.cell_id: idx for idx, cell in enumerate(geometry.cells)}
    adj: dict[str, set[str]] = {cid: set() for cid in active_cells}
    for a, b in geometry.neighbor_pairs:
        if a in active_cells and b in active_cells:
            adj[a].add(b)
            adj[b].add(a)

    visited: set[str] = set()
    components: list[list[str]] = []
    for cid in sorted(active_cells, key=lambda c: order.get(c, 0)):
        if cid in visited:
            continue
        comp: list[str] = []
        queue: deque[str] = deque([cid])
        visited.add(cid)
        while queue:
            cur = queue.popleft()
            comp.append(cur)
            for nxt in sorted(adj[cur], key=lambda c: order.get(c, 0)):
                if nxt not in visited:
                    visited.add(nxt)
                    queue.append(nxt)
        comp.sort(key=lambda c: order.get(c, 0))
        components.append(comp)
    return components


def evaluate_replay_trace(
    geometry: StripGeometry,
    instances: list[Instance],
    trace_spec: ReplayTraceSpec,
) -> ReplayTraceResult:
    """Evaluate a sequential dispensing trace using BFS connected components on cell topology."""
    steps: list[ReplayStep] = []
    complete_issues = 0
    joint_proper_splits = 0
    total_proper_splits = 0
    first_stock_failure_step: int | None = None
    peak_incomplete = 0

    for idx, spec in enumerate(trace_spec.steps, start=1):
        parent_set = set(spec.parent_component_cells)
        out_set = set(spec.outgoing_cells)
        stock_set = parent_set - out_set

        out_comp = _evaluate_component_fields(
            component_id=f"out-{idx}",
            role=ComponentRole.OUTGOING,
            cell_ids=list(spec.outgoing_cells),
            instances=instances,
        )
        outgoing_ok = out_comp.is_complete
        if outgoing_ok:
            complete_issues += 1

        if not stock_set:
            steps.append(
                ReplayStep(
                    step_index=idx,
                    parent_component_cells=list(spec.parent_component_cells),
                    outgoing_cells=list(spec.outgoing_cells),
                    outgoing_complete=outgoing_ok,
                    remaining_stock_groups=[],
                    stock_complete=None,
                    incomplete_stock_units=0,
                    total_stock_units=0,
                )
            )
            continue

        total_proper_splits += 1
        stock_groups = _connected_components(geometry, stock_set)
        stock_ok = True
        incomplete_units = 0
        for g_idx, group in enumerate(stock_groups):
            comp = _evaluate_component_fields(
                component_id=f"stock-{idx}-{g_idx}",
                role=ComponentRole.STOCK,
                cell_ids=group,
                instances=instances,
            )
            if not comp.is_complete:
                stock_ok = False
                incomplete_units += len(group)

        if stock_ok and outgoing_ok:
            joint_proper_splits += 1
        if not stock_ok and first_stock_failure_step is None:
            first_stock_failure_step = idx
        peak_incomplete = max(peak_incomplete, incomplete_units)

        steps.append(
            ReplayStep(
                step_index=idx,
                parent_component_cells=list(spec.parent_component_cells),
                outgoing_cells=list(spec.outgoing_cells),
                outgoing_complete=outgoing_ok,
                remaining_stock_groups=stock_groups,
                stock_complete=stock_ok,
                incomplete_stock_units=incomplete_units,
                total_stock_units=len(stock_set),
            )
        )

    return ReplayTraceResult(
        trace_id=trace_spec.trace_id,
        scenario_id="nominal",
        steps=steps,
        complete_issues=complete_issues,
        total_issues=len(steps),
        joint_proper_splits=joint_proper_splits,
        total_proper_splits=total_proper_splits,
        first_stock_failure_step=first_stock_failure_step,
        peak_incomplete_stock_units=peak_incomplete,
    )


def _infer_design_label(revision: SourceRevision, instances: list[Instance]) -> str:
    did = revision.design_id.lower()
    if "beg" in did:
        return "BEG"
    if "cgj" in did:
        return "CGJ"
    cells = sorted({inst.cell_hint for inst in instances if inst.cell_hint})
    joined = "".join(cells)
    if joined in ("BEG", "CGJ", "CG"):
        return joined
    return "CG"


def build_audit_bundle(
    revision: SourceRevision,
    geometry: StripGeometry,
    instances: list[Instance],
    plan: AuditPlan,
    profile_digest: str | None = None,
) -> ResultBundle:
    label = _infer_design_label(revision, instances)
    base = load_mock_cg_bundle()
    triage = build_triage_queue(instances)
    unknown_count = sum(
        1
        for inst in instances
        if inst.observation_state in (ObservationState.UNREADABLE, ObservationState.PARTIAL)
    )
    unknown_rate = unknown_count / len(instances) if instances else 0.0
    intact = _evaluate_component_fields(
        component_id="intact-strip",
        role=ComponentRole.INTACT,
        cell_ids=[c.cell_id for c in geometry.cells],
        instances=instances,
    )
    ch_out = _evaluate_component_fields("out-CH", ComponentRole.OUTGOING, ["C", "H"], instances)
    ch_abfg = _evaluate_component_fields(
        "stock-ABFG", ComponentRole.STOCK, ["A", "B", "F", "G"], instances
    )
    ch_deij = _evaluate_component_fields(
        "stock-DEIJ", ComponentRole.STOCK, ["D", "E", "I", "J"], instances
    )
    ch_incomplete = (len(ch_abfg.cell_ids) if not ch_abfg.is_complete else 0) + (
        len(ch_deij.cell_ids) if not ch_deij.is_complete else 0
    )
    ch_event = EventOutcome(
        event_id="evt-CH",
        scenario_id="nominal",
        outgoing_cells=["C", "H"],
        outgoing=ch_out,
        stock_components=[ch_abfg, ch_deij],
        outgoing_passes=ch_out.is_complete,
        stock_passes=ch_abfg.is_complete and ch_deij.is_complete,
        joint_passes=ch_out.is_complete and ch_abfg.is_complete and ch_deij.is_complete,
        incomplete_stock_units=ch_incomplete,
    )

    withheld = (
        ["illustrative_optimize", "illustrative_budget", "optimize_process", "physical_budget"]
        if revision.evidence_level == EvidenceLevel.PHOTO_AUDIT
        else []
    )
    default_trace = ReplayTraceSpec(
        trace_id="trace-report-p12-CG",
        steps=[
            {"parent_component_cells": list("ABCDEFGHIJ"), "outgoing_cells": ["A", "B", "C"]},
            {"parent_component_cells": list("DEFGHIJ"), "outgoing_cells": ["F", "G"]},
            {"parent_component_cells": list("DEHIJ"), "outgoing_cells": ["D", "E", "I", "J"]},
            {"parent_component_cells": ["H"], "outgoing_cells": ["H"]},
        ],
    )
    replay_result = evaluate_replay_trace(geometry, instances, default_trace)

    return ResultBundle(
        bundle_id=f"bundle-2x5-{label.lower()}-{revision.revision_digest[:8]}",
        input_digests=InputDigests(
            revision_digest=revision.revision_digest,
            geometry_digest=compute_canonical_digest(geometry),
            profile_digest=profile_digest,
            plan_digest=plan.plan_digest,
        ),
        evidence_level=revision.evidence_level,
        execution_mode_used=ExecutionMode.EXHAUSTIVE,
        population_summary=_population_summaries_for(label, unknown_rate=unknown_rate),
        intact_control=intact,
        sample_events=[ch_event],
        triage_queue=triage,
        scarcity_bound=base.scarcity_bound,
        solver_proof_status=SolverProofStatus.OPTIMAL,
        solver_elapsed_s=0.012,
        independent_check_passed=(
            revision.evidence_level != EvidenceLevel.PHOTO_AUDIT and unknown_count == 0
        ),
        deltas=canonical_deltas(),
        replay_results=[replay_result],
        export_restrictions=ExportRestrictions(withheld_operations=withheld),
    )


def build_scarcity_bound_for(instances: list[Instance], target_fraction: float) -> ScarcityBound:
    expiry_count = sum(1 for inst in instances if inst.type == FieldType.EXPIRY)
    if expiry_count <= 1:
        return ScarcityBound(
            max_joint_events_by_count=0,
            total_events=274,
            count_ceiling_fraction=0.0,
            bipartite_upper_bound=0,
            rules_out_target=True,
            explanation=(
                "A single expiry copy forces 0/274 joint successes on proper splits "
                "because expiry cannot exist on both outgoing and remaining stock."
            ),
        )
    max_events = 90 if expiry_count == 2 else 160 if expiry_count == 3 else 274
    ceiling = max_events / 274
    return ScarcityBound(
        max_joint_events_by_count=max_events,
        total_events=274,
        count_ceiling_fraction=ceiling,
        rules_out_target=ceiling < target_fraction,
        explanation=(
            f"{expiry_count} packets allow at most {max_events}/274 ({ceiling * 100:.2f}%) "
            f"joint successes by piece-count ceiling against a {target_fraction * 100:.0f}% target."
        ),
    )


def build_mock_visual_trials(event_ids: list[str], conditions: list[str], model_id: str, seed: int, render_dpi: int) -> tuple[list[VisualTrialResult], dict[str, int]]:
    trials: list[VisualTrialResult] = []
    matrix = {
        "geom_complete_model_exact": 0,
        "geom_complete_model_abstained_or_wrong": 0,
        "geom_incomplete_model_abstained_or_missing": 0,
        "geom_incomplete_model_hallucinated": 0,
    }
    for e_idx, evt in enumerate(event_ids):
        for cond in conditions:
            geom_complete = e_idx % 2 == 0
            if geom_complete and cond in ("clean", "perspective"):
                outcome = VisualRecognitionOutcome.EXACT_LOCALIZED
                matrix["geom_complete_model_exact"] += 1
                interp = "Geometry preserves all 4 fields and blind recognizer reads every field accurately."
            elif geom_complete:
                outcome = VisualRecognitionOutcome.ABSTAINED
                matrix["geom_complete_model_abstained_or_wrong"] += 1
                interp = f"Geometry preserves all 4 fields, but {cond} degradation triggered conservative abstention."
            else:
                outcome = VisualRecognitionOutcome.MISSING
                matrix["geom_incomplete_model_abstained_or_missing"] += 1
                interp = "Fragment lacks required fields geometrically and blind recognizer confirmed missing text."
            trials.append(
                VisualTrialResult(
                    trial_id=f"trial-{evt}-{cond}-{seed}",
                    event_id=evt,
                    piece_role=ComponentRole.OUTGOING if geom_complete else ComponentRole.STOCK,
                    condition=cond,
                    model_id=model_id,
                    geometry_complete=geom_complete,
                    recognition_outcome=outcome,
                    transcribed_fields=(
                        {
                            "NAME": "SYNTHAMOL",
                            "STRENGTH": "500 mg",
                            "BATCH": "LOT SL2601",
                            "EXPIRY": "EXP 12/2028",
                        }
                        if outcome == VisualRecognitionOutcome.EXACT_LOCALIZED
                        else {"NAME": None, "STRENGTH": None, "BATCH": None, "EXPIRY": None}
                    ),
                    render_dpi=render_dpi,
                    seed=seed,
                    interpretation=interp,
                )
            )
    return trials, matrix
