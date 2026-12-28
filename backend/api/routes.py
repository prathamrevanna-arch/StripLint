"""FastAPI routes implementing StripLint's 8 API contracts plus UI fixture/revision helpers."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, HTTPException, Path, status
from pydantic import BaseModel, ConfigDict, Field

from backend.api.fixtures import (
    build_audit_bundle,
    build_mock_visual_trials,
    build_scarcity_bound_for,
    canonical_deltas,
    evaluate_replay_trace,
    load_design_fixture,
)
from shared.schemas.api import (
    AuditRequest,
    AuditResponse,
    BudgetFrontierPoint,
    BudgetRequest,
    BudgetResponse,
    ExtractRequest,
    ExtractResponse,
    HealthResponse,
    OptimizeRequest,
    OptimizeResponse,
    ReplayRequest,
    ReplayResponse,
    ValidateRequest,
    ValidateResponse,
    VisualTestRequest,
    VisualTestResponse,
)
from shared.schemas.digest import compute_canonical_digest
from shared.schemas.enums import (
    EvidenceLevel,
    FieldType,
    ObservationState,
    ReviewState,
    SolverProofStatus,
    allowed_operations,
)
from shared.schemas.models import (
    DesignSnapshot,
    ExportRestrictions,
    Instance,
    ResultBundle,
    SourceRevision,
)

MAX_IMAGE_BASE64_BYTES = 10 * 1024 * 1024  # 10 MB cap

router = APIRouter()


class RevisionEditPayload(BaseModel):
    """Payload for deriving a new immutable SourceRevision after a reviewer edit."""

    model_config = ConfigDict(frozen=True)

    revision: SourceRevision
    instances: list[Instance] = Field(default_factory=list)
    instance_id: str = Field(min_length=1)
    new_raw: str | None = None
    observation_state: ObservationState | None = None
    review_state: ReviewState = ReviewState.EDITED
    reviewer: str = "reviewer_ui"
    note: str = "Reviewer edit from StripLint Review Workspace"


class RevisionDeriveResponse(BaseModel):
    """Immutable child revision and updated instances; downstream scores are invalidated."""

    model_config = ConfigDict(frozen=True)

    revision: SourceRevision
    instances: list[Instance]
    revision_digest: str
    invalidated: bool = True


@router.get("/health", response_model=HealthResponse, tags=["system"])
def health() -> HealthResponse:
    return HealthResponse(status="ok", version="0.1.0", ready=True)


@router.get("/fixtures/{name}", response_model=DesignSnapshot, tags=["fixtures"])
def get_fixture(
    name: Annotated[
        str,
        Path(description="Canonical fixture name: cg, cgj, beg, or cg-photo-triage"),
    ],
) -> DesignSnapshot:
    try:
        return load_design_fixture(name)
    except KeyError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Unknown fixture '{name}'. Expected one of: cg, cgj, beg, cg-photo-triage.",
        ) from exc


@router.post("/extract", response_model=ExtractResponse, tags=["perception"])
def extract(request: ExtractRequest) -> ExtractResponse:
    if not request.source_authorized:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Source image is not authorized for extraction. Confirm authorization before upload.",
        )
    if request.image_base64 and len(request.image_base64.encode("utf-8")) > MAX_IMAGE_BASE64_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="Encoded image payload exceeds 10 MB limit.",
        )

    photo_snap = load_design_fixture("cg-photo-triage")
    fallback_triggered = request.allow_fallback_neon
    model_used = "gemini-4-neon" if fallback_triggered else "gemini-helium"
    artifact_digest = compute_canonical_digest(
        {
            "design_id": request.design_id,
            "product_id": request.product_id,
            "image_len": len(request.image_base64 or ""),
            "mime_type": request.mime_type,
        }
    )
    revision = photo_snap.revision.derive(
        design_id=request.design_id,
        product_id=request.product_id,
        source_permission=request.source_permission,
        artifact_digest=artifact_digest,
        forward_transform=request.view_transform,
        evidence_level=EvidenceLevel.PHOTO_AUDIT,
        model_provenance=model_used,
        notes=(
            "Mock extraction ran gemini-helium first pass, then gemini-4-neon fallback "
            "on unreadable glare crop."
            if fallback_triggered
            else "Mock extraction ran gemini-helium first pass."
        ),
    )
    unresolved = [
        f"{inst.instance_id}: {inst.reason or inst.issue}"
        for inst in photo_snap.instances
        if inst.observation_state in (ObservationState.UNREADABLE, ObservationState.PARTIAL)
    ]
    return ExtractResponse(
        revision=revision,
        instances=photo_snap.instances,
        model_used=model_used,
        fallback_triggered=fallback_triggered,
        unresolved_issues=unresolved,
        manual_review_required=bool(unresolved),
    )


@router.post("/validate", response_model=ValidateResponse, tags=["audit"])
def validate(request: ValidateRequest) -> ValidateResponse:
    blockers: list[str] = []
    geometry_errors: list[str] = []

    if not request.geometry.cells:
        geometry_errors.append("StripGeometry must contain at least one cell.")

    # Detect conflicting approved values per FieldType
    values_by_field: dict[FieldType, set[str]] = {}
    for inst in request.instances:
        if inst.approved_value_ref and inst.review_state != ReviewState.REJECTED:
            values_by_field.setdefault(inst.type, set()).add(inst.approved_value_ref.strip())
    for ftype, vals in values_by_field.items():
        if len(vals) > 1:
            blockers.append(f"Conflicting {ftype.value} master values detected: {sorted(vals)}")

    unreviewed = [
        inst.instance_id
        for inst in request.instances
        if inst.observation_state == ObservationState.UNREADABLE
        and inst.review_state == ReviewState.UNREVIEWED
    ]
    if unreviewed:
        blockers.append(
            f"Unresolved unreadable observations require manual review: {', '.join(unreviewed)}"
        )

    level = request.revision.evidence_level
    permitted = sorted(allowed_operations(level))
    withheld: dict[str, str] = {}
    if level == EvidenceLevel.PHOTO_AUDIT:
        reason = (
            "Photo audit uses uncalibrated normalized coordinates. Select a calibrated "
            "design_simulation or engineering_evaluation profile to unlock relocation and budget search."
        )
        withheld["optimize"] = reason
        withheld["budget"] = reason
    elif request.process_profile is None:
        withheld["optimize"] = "ProcessProfile is required before running placement optimization."
        withheld["budget"] = "ProcessProfile is required before running budget frontier search."

    scale_calibrated = request.revision.unit in ("mm", "um") and (
        "uncalibrated" not in request.revision.scale_evidence.lower()
    )
    return ValidateResponse(
        valid=(len(blockers) == 0 and len(geometry_errors) == 0),
        blockers=blockers,
        geometry_errors=geometry_errors,
        scale_calibrated=scale_calibrated,
        allowed_evidence_level=level,
        permitted_operations=permitted,
        withheld_reasons=withheld,
        revision_digest=request.revision.revision_digest,
    )


@router.post("/audit", response_model=AuditResponse, tags=["audit"])
def audit(request: AuditRequest) -> AuditResponse:
    profile_digest = (
        compute_canonical_digest(request.process_profile)
        if request.process_profile is not None
        else None
    )
    bundle = build_audit_bundle(
        revision=request.revision,
        geometry=request.geometry,
        instances=request.instances,
        plan=request.plan,
        profile_digest=profile_digest,
    )
    manifest_digest = compute_canonical_digest(
        {
            "geometry_id": request.geometry.geometry_id,
            "cells": [c.cell_id for c in request.geometry.cells],
            "plan_digest": request.plan.plan_digest,
        }
    )
    return AuditResponse(
        bundle=bundle,
        event_manifest_digest=manifest_digest,
        preliminary_draft=request.preliminary_draft,
    )


@router.post("/replay", response_model=ReplayResponse, tags=["audit"])
def replay(request: ReplayRequest) -> ReplayResponse:
    results = [
        evaluate_replay_trace(request.geometry, request.instances, trace)
        for trace in request.traces
    ]
    return ReplayResponse(revision_digest=request.revision.revision_digest, results=results)


@router.post("/optimize", response_model=OptimizeResponse, tags=["optimize"])
def optimize(request: OptimizeRequest) -> OptimizeResponse:
    if request.revision.evidence_level == EvidenceLevel.PHOTO_AUDIT:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=(
                "Optimization is withheld for photo_audit revisions. Switch to "
                "design_simulation or engineering_evaluation with a calibrated ProcessProfile."
            ),
        )
    target = request.plan.target_joint_fraction or 0.35
    scarcity = build_scarcity_bound_for(request.instances, target_fraction=target)

    selected_label = "BEG" if request.allow_relocation else "CGJ"
    snap = load_design_fixture(selected_label.lower())
    delta = next(d for d in canonical_deltas() if d.candidate_id == selected_label)
    bundle = build_audit_bundle(
        revision=snap.revision,
        geometry=snap.geometry,
        instances=snap.instances,
        plan=request.plan,
        profile_digest=compute_canonical_digest(request.process_profile),
    )
    return OptimizeResponse(
        solver_status=SolverProofStatus.OPTIMAL,
        elapsed_s=0.041 if request.allow_relocation else 0.018,
        independent_check_passed=True,
        scarcity_bound=scarcity,
        selected_instances=snap.instances,
        delta=delta,
        bundle=bundle,
    )


@router.post("/budget", response_model=BudgetResponse, tags=["optimize"])
def budget(request: BudgetRequest) -> BudgetResponse:
    if request.revision.evidence_level == EvidenceLevel.PHOTO_AUDIT:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=(
                "Budget frontier search is withheld for photo_audit revisions. Provide a "
                "calibrated design_simulation or engineering_evaluation revision."
            ),
        )
    scarcity = build_scarcity_bound_for(request.instances, target_fraction=request.target_joint_fraction)
    deltas_by_id = {d.candidate_id: d for d in canonical_deltas()}
    frontier = [
        BudgetFrontierPoint(
            extra_copies=0,
            extra_area_mm2=0.0,
            achieved_joint_fraction=50 / 274,
            achieved_outgoing_fraction=238 / 274,
            solver_status=SolverProofStatus.OPTIMAL,
            selected_cells=["D", "G"],
            delta=deltas_by_id["DG"],
        ),
        BudgetFrontierPoint(
            extra_copies=1,
            extra_area_mm2=240.0,
            achieved_joint_fraction=114 / 274,
            achieved_outgoing_fraction=250 / 274,
            solver_status=SolverProofStatus.OPTIMAL,
            selected_cells=["B", "E", "G"],
            delta=deltas_by_id["BEG"],
        ),
        BudgetFrontierPoint(
            extra_copies=2,
            extra_area_mm2=480.0,
            achieved_joint_fraction=166 / 274,
            achieved_outgoing_fraction=265 / 274,
            solver_status=SolverProofStatus.OPTIMAL,
            selected_cells=["B", "E", "F", "I"],
        ),
        BudgetFrontierPoint(
            extra_copies=6,
            extra_area_mm2=1440.0,
            achieved_joint_fraction=251 / 274,
            achieved_outgoing_fraction=274 / 274,
            solver_status=SolverProofStatus.OPTIMAL,
            selected_cells=["A", "B", "D", "E", "F", "G", "I", "J"],
        ),
    ]
    frontier = [pt for pt in frontier if pt.extra_copies <= request.max_extra_copies]
    return BudgetResponse(
        scarcity_bound=scarcity,
        frontier=frontier,
        assumptions=[
            "Each added packet uses the approved 240.0 mm2 4-field template on registered_artwork.",
            "Baseline floors protect outgoing overall, singletons, pairs, batch/expiry, and joint counts.",
            f"Layer unit: {request.process_profile.unit}, clearance: {request.process_profile.clearance_um} um.",
        ],
        diagnostic_message=(
            "Target requires at least 1 additional 4-field packet (BEG reaches 114/274 = 41.61% joint)."
            if scarcity.rules_out_target
            else "Target is achievable within the declared copy ceiling."
        ),
    )


@router.post("/visual-test", response_model=VisualTestResponse, tags=["verify"])
def visual_test(request: VisualTestRequest) -> VisualTestResponse:
    trials, matrix = build_mock_visual_trials(
        event_ids=request.event_ids,
        conditions=list(request.conditions),
        model_id=request.model_id,
        seed=request.seed,
        render_dpi=request.render_dpi,
    )
    return VisualTestResponse(
        revision_digest=request.revision.revision_digest,
        trials=trials,
        matrix_counts=matrix,
        total_model_calls=len(trials),
    )


@router.post("/revisions/derive", response_model=RevisionDeriveResponse, tags=["revisions"])
def derive_revision(payload: RevisionEditPayload) -> RevisionDeriveResponse:
    found = False
    updated: list[Instance] = []
    for inst in payload.instances:
        if inst.instance_id != payload.instance_id:
            updated.append(inst)
            continue
        found = True
        updates: dict[str, Any] = {
            "raw": payload.new_raw if payload.new_raw is not None else inst.raw,
            "original_raw": inst.original_raw if inst.original_raw is not None else inst.raw,
            "review_state": payload.review_state,
            "reason": payload.note,
        }
        if payload.observation_state is not None:
            updates["observation_state"] = payload.observation_state
        if payload.review_state == ReviewState.CONFIRMED and updates["raw"]:
            updates["observation_state"] = ObservationState.VISIBLE
            updates["issue"] = None
        updated.append(inst.model_copy(update=updates))

    if not found:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Instance '{payload.instance_id}' not found in revision '{payload.revision.revision_id}'.",
        )

    child = payload.revision.derive(
        reviewer=payload.reviewer,
        notes=f"Edited {payload.instance_id}: {payload.note}",
    )
    return RevisionDeriveResponse(
        revision=child,
        instances=updated,
        revision_digest=child.revision_digest,
        invalidated=True,
    )


@router.post("/export", response_model=ResultBundle, tags=["verify"])
def export_bundle(bundle: ResultBundle) -> ResultBundle:
    enforced_restrictions = ExportRestrictions(
        withheld_operations=bundle.export_restrictions.withheld_operations,
    )
    return bundle.model_copy(update={"export_restrictions": enforced_restrictions})
