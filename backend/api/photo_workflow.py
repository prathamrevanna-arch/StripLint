"""Upload-first, persistent, thread-safe photo workflow router for StripLint.

Adapts the Stage 4B/5/5B local workbench pipeline into persistent SQLite (WAL)
+ disk-blob sessions backed by real ``backend.vision.*`` and ``backend.engine.*``
primitives. Uses per-session locking, bounded RGB decode caching, owner-token
binding (IDOR protection), and sanitized error responses.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import math
import os
import threading
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any, Literal

import cv2
import numpy as np
from fastapi import APIRouter, File, Form, HTTPException, Query, Request, Response, UploadFile
from PIL import Image, ImageOps
from pydantic import BaseModel, Field

from backend.api.errors import (
    MAX_EXTRACT_BASE64_CHARS,
    MAX_IMAGE_UPLOAD_BYTES,
    MAX_JSON_PAYLOAD_BYTES,
    friendly_error,
    map_engine_error,
    map_vision_error,
)
from backend.api.storage import (
    OWNER_COOKIE_NAME,
    OWNER_HEADER_NAME,
    PersistentBlobDB,
    generate_owner_token,
    generate_session_id,
    hash_owner_token,
    rgb_cache,
    sha256_bytes,
    tokens_match,
)
from backend.engine.audit import resolve_primary_events_and_weights, run_audit
from backend.engine.verifier import VerificationDiscrepancyError
from backend.vision.client import sanitize_error_message
from backend.vision.config import VisionConfig
from backend.vision.errors import (
    CoordinateMappingError,
    RectificationError,
    ReviewerWorkflowError,
    VisionError,
)
from backend.vision.geometry import _validate_quad_corners, apply_homography, invert_transform
from backend.vision.ingestion import ingest_image_bytes
from backend.vision.ocr_evidence import (
    extract_partial_ocr_evidence,
    generate_deterministic_crop_previews,
)
from backend.vision.pocket_geometry import (
    DIHEDRAL_TRANSFORMS,
    DihedralTransform,
    PocketProposal,
    adjust_seams_away_from_cavities,
    apply_dihedral_transform_point,
    attach_cavity_keep_outs,
    build_grid_or_voronoi_partition,
    detect_pocket_proposals,
    detect_strip_quad,
    project_pockets_to_foil,
    rank_front_to_foil_orientations,
    validate_partition_topology,
    warp_front_to_foil_overlay,
)
from backend.vision.redesign_simulation import (
    FieldTemplateAssumptions,
    HypotheticalRedesignAssumptions,
    build_canonical_synthetic_simulation,
    build_design_simulation_snapshot,
    build_provisional_real_photo_simulation,
    build_smart_review_summary,
    compare_fragment_before_after,
    derive_cell_proportional_templates,
    run_provisional_real_photo_redesign,
    run_redesign_optimization,
)
from backend.vision.reviewer_workflow import (
    ConfirmedDesignHandoff,
    ReviewerConfirmationBundle,
    compute_foil_corners_digest,
    run_confirmed_offline_audit,
    validate_and_apply_reviewer_confirmation,
)
from backend.vision.ruler_calibration import (
    RulerCalibrationResult,
    calibrate_from_known_dimension,
    calibrate_from_two_points,
    detect_ruler_and_measure_strip,
    render_ruler_calibration_overlay,
)
from backend.vision.service import extract
from backend.vision.synthetic import render_synthetic_strip
from shared.schemas.api import AuditRequest, ExtractRequest, ExtractResponse
from shared.schemas.geometry import Point2D, Polygon2D, Transform2D
from shared.schemas.models import AuditPlan, DesignSnapshot, Instance, SourceRevision

REPO_ROOT = Path(__file__).resolve().parents[2]
SAMPLES_DIR = REPO_ROOT / "tmp" / "real_samples"
STAGE4_LIVE_DIR = REPO_ROOT / "tmp" / "real_results_stage4" / "live_runs"

REAL_STRIP_FILES: dict[str, dict[str, str]] = {
    "strip01": {
        "label": "Strip 01 — Dolo-650 (15 pockets)",
        "foil": "strip01_foil.jpg",
        "front": "strip01_front.jpg",
        "ruler": "strip01_ruler.jpg",
    },
    "strip02": {
        "label": "Strip 02 — Azimax-500 (5 pockets, irregular)",
        "foil": "strip02_foil.jpg",
        "front": "strip02_front.jpg",
        "ruler": "strip02_ruler.jpg",
    },
    "strip03": {
        "label": "Strip 03 — Diamox-250 (15 pockets)",
        "foil": "strip03_foil.png",
        "front": "strip03_front.jpg",
        "ruler": "strip03_ruler.jpg",
    },
    "strip04": {
        "label": "Strip 04 — Vertiron (25 pockets, PII HOLD)",
        "foil": "strip04_foil.jpg",
        "front": "strip04_front.jpg",
        "ruler": "strip04_ruler.jpg",
    },
}

SYNTH_DEMOS: dict[str, dict[str, str]] = {
    "synth_cg": {"label": "Synthetic 2x5 Baseline (CG)", "preset": "CG"},
    "synth_ab": {"label": "Synthetic 2x5 Suboptimal (AB)", "preset": "AB"},
}

PREVIEW_VARIANTS: frozenset[str] = frozenset(
    {
        "original",
        "oriented_magnified",
        "oriented_magnified_alt",
        "clahe_contrast",
        "sharpened",
        "grayscale",
        "adaptive_threshold",
    }
)

_MAX_SESSIONS = 24
_MAX_OPT_RUNS = 64
_MAX_RECTIFIED_SIDE_PX = 6000
_MAX_RECTIFIED_PIXELS = 24_000_000
_SOLVE_SEMAPHORE = threading.BoundedSemaphore(
    max(1, int(os.getenv("STRIPLINT_MAX_CONCURRENT_SOLVES", "3")))
)
_SOLVE_WAIT_TIMEOUT_S = float(os.getenv("STRIPLINT_SOLVE_WAIT_TIMEOUT_S", "15.0"))
_SYNTH_RENDER_CACHE: dict[str, tuple[bytes, dict[str, Any]]] = {}
_SYNTH_RENDER_LOCK = threading.Lock()

photo_router = APIRouter(prefix="/photo", tags=["photo-workflow"])


@contextmanager
def _acquire_solve_slot() -> Iterator[None]:
    acquired = _SOLVE_SEMAPHORE.acquire(timeout=_SOLVE_WAIT_TIMEOUT_S)
    if not acquired:
        raise HTTPException(
            status_code=503,
            detail="Optimization workers are busy. Please retry shortly.",
            headers={"Retry-After": "5"},
        )
    try:
        yield
    finally:
        _SOLVE_SEMAPHORE.release()


def _extract_owner_token(request: Request | None) -> str | None:
    if request is None:
        return None
    header_tok = (request.headers.get(OWNER_HEADER_NAME) or "").strip()
    if header_tok:
        return header_tok
    cookie_tok = (request.cookies.get(OWNER_COOKIE_NAME) or "").strip()
    return cookie_tok or None


def _is_cookie_secure(request: Request) -> bool:
    explicit = (os.getenv("STRIPLINT_COOKIE_SECURE") or "").strip().lower()
    if explicit in ("1", "true", "yes", "on"):
        return True
    if explicit in ("0", "false", "no", "off"):
        return False
    if request.url.scheme == "https":
        return True
    proto = request.headers.get("x-forwarded-proto", "")
    return proto.split(",", 1)[0].strip().lower() == "https"


def _issue_or_reuse_owner_token(request: Request, response: Response) -> str:
    existing = _extract_owner_token(request)
    if existing and len(existing) >= 16:
        return hash_owner_token(existing)
    raw = generate_owner_token()
    response.set_cookie(
        key=OWNER_COOKIE_NAME,
        value=raw,
        httponly=True,
        samesite="lax",
        secure=_is_cookie_secure(request),
        max_age=86_400 * 30,
        path="/",
    )
    return hash_owner_token(raw)


def _get_synthetic_render(preset: Literal["CG", "AB"], snap: DesignSnapshot) -> tuple[bytes, dict[str, Any]]:
    with _SYNTH_RENDER_LOCK:
        cached = _SYNTH_RENDER_CACHE.get(preset)
        if cached is not None:
            return cached
        rendered = render_synthetic_strip(snap, condition="clean", seed=42, dpi=300)
        manifest_dict = rendered.manifest.model_dump(mode="json")
        pair = (rendered.image_bytes, manifest_dict)
        _SYNTH_RENDER_CACHE[preset] = pair
        return pair


# ---------------------------------------------------------------------------
# Persistent SQLite (WAL) + disk-blob session & optimization run stores
# ---------------------------------------------------------------------------
@dataclass
class PhotoSession:
    session_id: str
    label: str
    source_kind: Literal["upload", "local_demo", "synthetic"]
    owner_token_hash: str = ""
    pii_hold: bool = False
    local_demo_id: str | None = None
    preset: Literal["CG", "AB"] | None = None
    cloud_status: str = "uploaded_unextracted"

    _foil_bytes: bytes | None = field(default=None, repr=False)
    _foil_relpath: str | None = field(default=None, repr=False)
    _foil_sha256: str | None = field(default=None, repr=False)
    foil_mime_type: Literal["image/png", "image/jpeg"] = "image/png"
    foil_size_px: list[int] = field(default_factory=list)

    _front_bytes: bytes | None = field(default=None, repr=False)
    _front_relpath: str | None = field(default=None, repr=False)
    _front_sha256: str | None = field(default=None, repr=False)
    front_mime_type: Literal["image/png", "image/jpeg"] = "image/png"
    front_size_px: list[int] | None = None

    _ruler_bytes: bytes | None = field(default=None, repr=False)
    _ruler_relpath: str | None = field(default=None, repr=False)
    _ruler_sha256: str | None = field(default=None, repr=False)
    ruler_mime_type: Literal["image/png", "image/jpeg"] = "image/png"

    foil_quad: dict[str, Any] | None = None
    front_quad: dict[str, Any] | None = None
    pockets: list[PocketProposal] = field(default_factory=list)
    pocket_diagnostics: dict[str, Any] = field(default_factory=dict)
    orientation_ranking: dict[str, Any] | None = None
    default_transform: DihedralTransform = "0deg"
    projected_cavities: list[dict[str, Any]] = field(default_factory=list)
    registration_validation: dict[str, Any] | None = None
    outline_polygon: dict[str, Any] | None = None
    cells: list[dict[str, Any]] = field(default_factory=list)
    seam_polylines: list[dict[str, Any]] = field(default_factory=list)
    topology_validation: dict[str, Any] | None = None
    rectified_size_px: list[int] = field(default_factory=list)

    ruler_auto: RulerCalibrationResult | None = None
    ruler_custom: dict[str, Any] | None = None

    extraction: ExtractResponse | None = None
    pass1_extract: dict[str, Any] | None = None
    call_trace: dict[str, Any] | None = None
    ocr_evidence: list[dict[str, Any]] = field(default_factory=list)
    out_of_quad_instances: list[dict[str, Any]] = field(default_factory=list)

    saved_review: dict[str, Any] | None = None
    session_revision: int = 1
    _db_ref: PersistentBlobDB | None = field(default=None, repr=False)

    def _read_media_bytes(self, kind: Literal["foil", "front", "ruler"]) -> bytes | None:
        raw = getattr(self, f"_{kind}_bytes")
        if raw is not None:
            return raw
        rel = getattr(self, f"_{kind}_relpath")
        if rel and self._db_ref is not None:
            return self._db_ref.read_blob(rel)
        return None

    def _read_media_rgb(self, kind: Literal["foil", "front", "ruler"]) -> np.ndarray | None:
        data = self._read_media_bytes(kind)
        if not data:
            return None
        digest = getattr(self, f"_{kind}_sha256")
        return rgb_cache.get_or_decode(data, digest=digest)

    @property
    def foil_bytes(self) -> bytes:
        return self._read_media_bytes("foil") or b""

    @foil_bytes.setter
    def foil_bytes(self, value: bytes) -> None:
        self._foil_bytes = value
        self._foil_sha256 = sha256_bytes(value) if value else None

    @property
    def front_bytes(self) -> bytes | None:
        return self._read_media_bytes("front")

    @front_bytes.setter
    def front_bytes(self, value: bytes | None) -> None:
        self._front_bytes = value
        self._front_sha256 = sha256_bytes(value) if value else None

    @property
    def ruler_bytes(self) -> bytes | None:
        return self._read_media_bytes("ruler")

    @ruler_bytes.setter
    def ruler_bytes(self, value: bytes | None) -> None:
        self._ruler_bytes = value
        self._ruler_sha256 = sha256_bytes(value) if value else None

    @property
    def foil_rgb(self) -> np.ndarray | None:
        return self._read_media_rgb("foil")

    @property
    def front_rgb(self) -> np.ndarray | None:
        return self._read_media_rgb("front")

    @property
    def ruler_rgb(self) -> np.ndarray | None:
        return self._read_media_rgb("ruler")

    def has_front(self) -> bool:
        return bool(self._front_bytes is not None or self._front_relpath)

    def has_ruler(self) -> bool:
        return bool(self._ruler_bytes is not None or self._ruler_relpath)

    def to_state_dict(self) -> dict[str, Any]:
        return {
            "pii_hold": self.pii_hold,
            "local_demo_id": self.local_demo_id,
            "preset": self.preset,
            "cloud_status": self.cloud_status,
            "foil_mime_type": self.foil_mime_type,
            "foil_size_px": self.foil_size_px,
            "front_mime_type": self.front_mime_type,
            "front_size_px": self.front_size_px,
            "ruler_mime_type": self.ruler_mime_type,
            "foil_quad": self.foil_quad,
            "front_quad": self.front_quad,
            "pockets": [p.model_dump(mode="json") for p in self.pockets],
            "pocket_diagnostics": self.pocket_diagnostics,
            "orientation_ranking": self.orientation_ranking,
            "default_transform": self.default_transform,
            "projected_cavities": self.projected_cavities,
            "registration_validation": self.registration_validation,
            "outline_polygon": self.outline_polygon,
            "cells": self.cells,
            "seam_polylines": self.seam_polylines,
            "topology_validation": self.topology_validation,
            "rectified_size_px": self.rectified_size_px,
            "ruler_auto": self.ruler_auto.model_dump(mode="json") if self.ruler_auto else None,
            "ruler_custom": self.ruler_custom,
            "extraction": self.extraction.model_dump(mode="json") if self.extraction else None,
            "pass1_extract": self.pass1_extract,
            "call_trace": self.call_trace,
            "ocr_evidence": self.ocr_evidence,
            "out_of_quad_instances": self.out_of_quad_instances,
            "saved_review": self.saved_review,
        }

    @classmethod
    def from_db_row(cls, row: dict[str, Any], db: PersistentBlobDB) -> PhotoSession:
        st = row["state"]
        media = row["media"]
        foil_m = media.get("foil")
        front_m = media.get("front")
        ruler_m = media.get("ruler")
        return cls(
            session_id=row["session_id"],
            label=row["label"],
            source_kind=row["source_kind"],
            owner_token_hash=row["owner_token_hash"],
            pii_hold=bool(st.get("pii_hold", False)),
            local_demo_id=st.get("local_demo_id"),
            preset=st.get("preset"),
            cloud_status=str(st.get("cloud_status", "uploaded_unextracted")),
            _foil_relpath=foil_m["blob_relpath"] if foil_m else None,
            _foil_sha256=foil_m["sha256"] if foil_m else None,
            foil_mime_type=st.get("foil_mime_type", "image/png"),
            foil_size_px=list(st.get("foil_size_px") or []),
            _front_relpath=front_m["blob_relpath"] if front_m else None,
            _front_sha256=front_m["sha256"] if front_m else None,
            front_mime_type=st.get("front_mime_type", "image/png"),
            front_size_px=st.get("front_size_px"),
            _ruler_relpath=ruler_m["blob_relpath"] if ruler_m else None,
            _ruler_sha256=ruler_m["sha256"] if ruler_m else None,
            ruler_mime_type=st.get("ruler_mime_type", "image/png"),
            foil_quad=st.get("foil_quad"),
            front_quad=st.get("front_quad"),
            pockets=[PocketProposal.model_validate(p) for p in (st.get("pockets") or [])],
            pocket_diagnostics=dict(st.get("pocket_diagnostics") or {}),
            orientation_ranking=st.get("orientation_ranking"),
            default_transform=st.get("default_transform", "0deg"),
            projected_cavities=list(st.get("projected_cavities") or []),
            registration_validation=st.get("registration_validation"),
            outline_polygon=st.get("outline_polygon"),
            cells=list(st.get("cells") or []),
            seam_polylines=list(st.get("seam_polylines") or []),
            topology_validation=st.get("topology_validation"),
            rectified_size_px=list(st.get("rectified_size_px") or []),
            ruler_auto=(
                RulerCalibrationResult.model_validate(st["ruler_auto"])
                if st.get("ruler_auto")
                else None
            ),
            ruler_custom=st.get("ruler_custom"),
            extraction=(
                ExtractResponse.model_validate(st["extraction"])
                if st.get("extraction")
                else None
            ),
            pass1_extract=st.get("pass1_extract"),
            call_trace=st.get("call_trace"),
            ocr_evidence=list(st.get("ocr_evidence") or []),
            out_of_quad_instances=list(st.get("out_of_quad_instances") or []),
            saved_review=st.get("saved_review"),
            session_revision=int(row["session_revision"]),
            _db_ref=db,
        )


def _new_photo_session(
    *,
    session_id: str,
    label: str,
    source_kind: Literal["upload", "local_demo", "synthetic"],
    owner_token_hash: str = "",
    foil_bytes: bytes = b"",
    front_bytes: bytes | None = None,
    ruler_bytes: bytes | None = None,
    **kwargs: Any,
) -> PhotoSession:
    session = PhotoSession(
        session_id=session_id,
        label=label,
        source_kind=source_kind,
        owner_token_hash=owner_token_hash,
        **kwargs,
    )
    if foil_bytes:
        session.foil_bytes = foil_bytes
    if front_bytes is not None:
        session.front_bytes = front_bytes
    if ruler_bytes is not None:
        session.ruler_bytes = ruler_bytes
    return session


class PhotoSessionStore:
    """Thread-safe SQLite (WAL) + disk-blob session store with per-session locks."""

    def __init__(
        self,
        *,
        db: PersistentBlobDB | None = None,
        max_sessions: int = _MAX_SESSIONS,
        max_runs: int = _MAX_OPT_RUNS,
    ) -> None:
        self._meta_lock = threading.RLock()
        self._session_locks: dict[str, threading.RLock] = {}
        self._live_sessions: dict[str, PhotoSession] = {}
        self._db = db if db is not None else PersistentBlobDB()
        self._max_sessions = max_sessions
        self._max_runs = max_runs

    def session_lock(self, session_id: str) -> threading.RLock:
        with self._meta_lock:
            lk = self._session_locks.get(session_id)
            if lk is None:
                lk = threading.RLock()
                self._session_locks[session_id] = lk
            return lk

    def _collect_media_blobs(self, session: PhotoSession) -> dict[str, tuple[bytes, str]]:
        blobs: dict[str, tuple[bytes, str]] = {}
        if session._foil_bytes is not None and len(session._foil_bytes) > 0:
            blobs["foil"] = (session._foil_bytes, session.foil_mime_type)
        if session._front_bytes is not None and len(session._front_bytes) > 0:
            blobs["front"] = (session._front_bytes, session.front_mime_type)
        if session._ruler_bytes is not None and len(session._ruler_bytes) > 0:
            blobs["ruler"] = (session._ruler_bytes, session.ruler_mime_type)
        return blobs

    def _persist_unlocked(self, session: PhotoSession, *, flush_blobs: bool = True) -> None:
        session._db_ref = self._db
        blobs = self._collect_media_blobs(session) if flush_blobs else None
        self._db.upsert_session(
            session_id=session.session_id,
            owner_token_hash=session.owner_token_hash,
            source_kind=session.source_kind,
            label=session.label,
            session_revision=session.session_revision,
            state=session.to_state_dict(),
            media_blobs=blobs,
        )
        # Drop raw bytes from RAM once durably written to disk blobs.
        if blobs:
            row = self._db.load_session_row(session.session_id)
            if row is not None:
                media = row["media"]
                if "foil" in media:
                    session._foil_relpath = media["foil"]["blob_relpath"]
                    session._foil_sha256 = media["foil"]["sha256"]
                    session._foil_bytes = None
                if "front" in media:
                    session._front_relpath = media["front"]["blob_relpath"]
                    session._front_sha256 = media["front"]["sha256"]
                    session._front_bytes = None
                if "ruler" in media:
                    session._ruler_relpath = media["ruler"]["blob_relpath"]
                    session._ruler_sha256 = media["ruler"]["sha256"]
                    session._ruler_bytes = None

    def put_session(self, session: PhotoSession) -> PhotoSession:
        with self._meta_lock:
            self._persist_unlocked(session, flush_blobs=True)
            self._live_sessions[session.session_id] = session
            while len(self._live_sessions) > max(self._max_sessions * 2, 64):
                oldest_key = next(iter(self._live_sessions))
                self._live_sessions.pop(oldest_key, None)
            return session

    def persist_session(self, session: PhotoSession, *, flush_blobs: bool = False) -> None:
        with self._meta_lock:
            self._persist_unlocked(session, flush_blobs=flush_blobs)

    def get_session(self, session_id: str) -> PhotoSession:
        with self._meta_lock:
            live = self._live_sessions.get(session_id)
            if live is not None:
                return live
            row = self._db.load_session_row(session_id)
            if row is None:
                raise HTTPException(status_code=404, detail="Unknown photo session.")
            loaded = PhotoSession.from_db_row(row, self._db)
            self._live_sessions[session_id] = loaded
            return loaded

    def get_authorized_session(self, session_id: str, request: Request) -> PhotoSession:
        session = self.get_session(session_id)
        if session.owner_token_hash:
            raw_tok = _extract_owner_token(request)
            presented_hash = hash_owner_token(raw_tok) if raw_tok else None
            if not tokens_match(session.owner_token_hash, presented_hash):
                raise HTTPException(status_code=404, detail="Unknown photo session.")
        return session

    def delete_session(self, session_id: str) -> bool:
        with self._meta_lock:
            self._live_sessions.pop(session_id, None)
            self._session_locks.pop(session_id, None)
            return self._db.delete_session(session_id)

    def bump_revision_and_invalidate(self, session: PhotoSession) -> int:
        with self._meta_lock:
            session.session_revision += 1
            self._db.delete_opt_runs_for_session(session.session_id)
            self._persist_unlocked(session, flush_blobs=session._foil_bytes is not None or session._front_bytes is not None or session._ruler_bytes is not None)
            return session.session_revision

    def invalidate_session_opt_runs(self, session_id: str) -> None:
        self._db.delete_opt_runs_for_session(session_id)

    def store_opt_run(
        self,
        *,
        session: PhotoSession,
        input_fingerprint: str,
        baseline_snapshot: DesignSnapshot,
        optimized_snapshot: DesignSnapshot | None,
        plan: AuditPlan,
    ) -> str:
        opt_run_id = f"run-{uuid.uuid4().hex[:12]}"
        payload = {
            "input_fingerprint": input_fingerprint,
            "baseline_snapshot": baseline_snapshot.model_dump(mode="json"),
            "optimized_snapshot": (
                optimized_snapshot.model_dump(mode="json") if optimized_snapshot is not None else None
            ),
            "plan": plan.model_dump(mode="json"),
        }
        self._db.put_opt_run(
            opt_run_id=opt_run_id,
            session_id=session.session_id,
            owner_token_hash=session.owner_token_hash,
            session_revision=session.session_revision,
            payload=payload,
        )
        return opt_run_id

    def get_opt_run(self, opt_run_id: str) -> dict[str, Any] | None:
        row = self._db.get_opt_run(opt_run_id)
        if row is None:
            return None
        p = row["payload"]
        return {
            "session_id": row["session_id"],
            "owner_token_hash": row["owner_token_hash"],
            "session_revision": row["session_revision"],
            "input_fingerprint": p["input_fingerprint"],
            "baseline_snapshot": DesignSnapshot.model_validate(p["baseline_snapshot"]),
            "optimized_snapshot": (
                DesignSnapshot.model_validate(p["optimized_snapshot"])
                if p.get("optimized_snapshot") is not None
                else None
            ),
            "plan": AuditPlan.model_validate(p["plan"]),
        }

    def lock(self) -> threading.RLock:
        return self._meta_lock

    def evict_expired(self) -> None:
        self._db.evict_expired()

    def health_check(self) -> bool:
        return self._db.health_check()

    def close(self) -> None:
        self._db.close()

    def clear(self) -> None:
        with self._meta_lock:
            self._live_sessions.clear()
            self._session_locks.clear()
            self._db.clear()
        rgb_cache.clear()


session_store = PhotoSessionStore()


def invalidate_session_opt_runs(session_id: str) -> None:
    """Invalidate all cached optimization runs belonging to ``session_id``."""
    session_store.invalidate_session_opt_runs(session_id)


# ---------------------------------------------------------------------------
# Request DTOs
# ---------------------------------------------------------------------------
class SessionExtractRequest(BaseModel):
    source_authorized: bool = False
    source_permission: str = "authorized_user_upload"
    allow_fallback_neon: bool = True
    design_id: str | None = None
    product_id: str | None = None


class TwoPointRequest(BaseModel):
    p1_px: list[float]
    p2_px: list[float]
    known_distance_mm: float = Field(gt=0.0, le=500.0)


class KnownDimensionRequest(BaseModel):
    width_mm: float | None = Field(default=None, gt=0.0, le=500.0)
    height_mm: float | None = Field(default=None, gt=0.0, le=500.0)


class ProjectRequest(BaseModel):
    foil_corners_tl_tr_br_bl_px: list[list[float]]
    transform: DihedralTransform
    pockets: list[PocketProposal]
    adjust_cavities: bool = False
    front_size_px: list[int] | None = None


class SaveReviewRequest(BaseModel):
    review_state: dict[str, Any]


class AuditSessionRequest(BaseModel):
    bundle: dict[str, Any] | None = None


class AutoAnalyzeRequest(BaseModel):
    mode: Literal["fixed_budget", "additional_budget", "min_budget_target"] = "additional_budget"
    granularity: Literal["grouped_packets", "independent_fields"] = "independent_fields"
    extra_copies: int = Field(default=1, ge=0, le=10)
    extra_area_mm2: float | None = Field(default=None, gt=0.0)
    target_joint_fraction: float | None = Field(default=None, gt=0.0, le=1.0)
    allow_relocation: bool = True
    protect_floors: bool = True
    fixed_sites_only: bool = False
    allow_printing_over_cavities: bool = True
    selected_transform: DihedralTransform | None = None
    foil_corners_tl_tr_br_bl_px: list[list[float]] | None = None
    pockets: list[PocketProposal] | None = None
    override_width_mm: float | None = Field(default=None, gt=0.0, le=500.0)
    override_height_mm: float | None = Field(default=None, gt=0.0, le=500.0)
    pocket_margin_mm: float = Field(default=0.5, ge=0.0, le=10.0)


class OptimizeApiRequest(BaseModel):
    mode: Literal["fixed_budget", "additional_budget", "min_budget_target"] = "additional_budget"
    granularity: Literal["grouped_packets", "independent_fields"] = "grouped_packets"
    extra_copies: int = Field(default=1, ge=0, le=10)
    extra_area_mm2: float | None = Field(default=None, gt=0.0)
    target_joint_fraction: float | None = Field(default=None, gt=0.0, le=1.0)
    allow_relocation: bool = True
    protect_floors: bool = True
    fixed_sites_only: bool = False
    allow_printing_over_cavities: bool = True
    bundle: dict[str, Any] | None = None
    assumptions: dict[str, Any] | None = None


class FragmentCompareRequest(BaseModel):
    outgoing_cells: list[str]
    opt_run_id: str | None = None
    scenario_id: str | None = None


class ExportReportRequest(BaseModel):
    payload: dict[str, Any]


# ---------------------------------------------------------------------------
# Pure image, geometry, and serialization helpers
# ---------------------------------------------------------------------------
def _encode_png(arr: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, format="PNG")
    return buf.getvalue()


def _bytes_to_rgb(payload: bytes) -> np.ndarray:
    with Image.open(io.BytesIO(payload)) as img:
        return np.asarray(ImageOps.exif_transpose(img).convert("RGB"), dtype=np.uint8)


def _read_upload_capped(upload: UploadFile) -> bytes:
    data = upload.file.read(MAX_IMAGE_UPLOAD_BYTES + 1)
    if len(data) > MAX_IMAGE_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"Uploaded image exceeds maximum allowed size ({MAX_IMAGE_UPLOAD_BYTES} bytes).",
        )
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded image file is empty.")
    return data


def _ingest_upload_image(raw_bytes: bytes) -> tuple[bytes, Literal["image/png", "image/jpeg"], np.ndarray]:
    try:
        sanitized = ingest_image_bytes(raw_bytes)
    except VisionError as exc:
        raise map_vision_error(exc) from exc
    rgb = _bytes_to_rgb(sanitized.image_bytes)
    return sanitized.image_bytes, sanitized.mime_type, rgb


def _compute_input_fingerprint(session_id: str, session_revision: int, payload: dict[str, Any]) -> str:
    canonical = json.dumps(
        {"session_id": session_id, "session_revision": session_revision, "payload": payload},
        sort_keys=True,
        default=str,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


def _rectified_dims_from_corners(corners: list[list[float]]) -> tuple[int, int]:
    pts = [(float(p[0]), float(p[1])) for p in corners]
    top_w = float(np.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]))
    bot_w = float(np.hypot(pts[2][0] - pts[3][0], pts[2][1] - pts[3][1]))
    left_h = float(np.hypot(pts[3][0] - pts[0][0], pts[3][1] - pts[0][1]))
    right_h = float(np.hypot(pts[2][0] - pts[1][0], pts[2][1] - pts[1][1]))
    return max(2, round(max(top_w, bot_w))), max(2, round(max(left_h, right_h)))


def _validate_rectified_dims(
    corners: list[list[float]] | list[tuple[float, float]],
) -> tuple[list[tuple[float, float]], int, int]:
    """Validate 4-corner quad and enforce rectified side and pixel budgets."""
    valid_corners = _validate_quad_corners([(float(p[0]), float(p[1])) for p in corners])
    wr, hr = _rectified_dims_from_corners([[p[0], p[1]] for p in valid_corners])
    if wr > _MAX_RECTIFIED_SIDE_PX or hr > _MAX_RECTIFIED_SIDE_PX:
        raise ValueError(
            f"Rectified foil size {wr}x{hr} exceeds maximum allowed {_MAX_RECTIFIED_SIDE_PX} px."
        )
    if wr * hr > _MAX_RECTIFIED_PIXELS:
        raise ValueError(
            f"Rectified foil pixel count {wr * hr} exceeds maximum allowed "
            f"{_MAX_RECTIFIED_PIXELS}."
        )
    return valid_corners, wr, hr


def _make_rect_outline(wr: int, hr: int) -> Polygon2D:
    return Polygon2D(
        points=[
            Point2D(x=0.0, y=0.0),
            Point2D(x=float(wr), y=0.0),
            Point2D(x=float(wr), y=float(hr)),
            Point2D(x=0.0, y=float(hr)),
        ]
    )


def _serialize_quad(quad: Any, *, include_digest: bool = False) -> dict[str, Any]:
    corners = [[round(float(x), 2), round(float(y), 2)] for x, y in quad.corners_tl_tr_br_bl]
    out: dict[str, Any] = {
        "corners_tl_tr_br_bl_px": corners,
        "physical_outline_px": [
            [round(float(x), 1), round(float(y), 1)] for x, y in quad.physical_outline_px
        ],
        "touches_image_border": quad.touches_image_border,
        "border_contact_edges": quad.border_contact_edges,
        "cropped_review_required": quad.cropped_review_required,
        "boundary_source": quad.boundary_source,
        "quality_diagnostics": quad.quality_diagnostics,
    }
    if include_digest:
        out["applied_foil_corners_digest"] = compute_foil_corners_digest(corners)
    return out


def _serialize_extract_with_digest(ext: ExtractResponse | None) -> dict[str, Any] | None:
    if ext is None:
        return None
    d = ext.model_dump(mode="json")
    d["revision"]["revision_digest"] = ext.revision.revision_digest
    return d


def _find_out_of_quad_instances(
    ext: ExtractResponse | None, foil_corners: list[list[float]]
) -> list[dict[str, Any]]:
    if ext is None or not ext.instances or len(foil_corners) != 4:
        return []
    wr, hr = _rectified_dims_from_corners(foil_corners)
    src = np.asarray(foil_corners, dtype=np.float64)
    dst = np.asarray([[0.0, 0.0], [float(wr), 0.0], [float(wr), float(hr)], [0.0, float(hr)]])
    h_mat, _ = cv2.findHomography(src, dst, method=0)
    if h_mat is None:
        return []
    tol = 1.0
    out: list[dict[str, Any]] = []
    for inst in ext.instances:
        pts = np.asarray([[[p.x, p.y] for p in inst.polygon.points]], dtype=np.float64)
        warped = cv2.perspectiveTransform(pts, h_mat)[0]
        xs, ys = warped[:, 0], warped[:, 1]
        if xs.min() < -tol or ys.min() < -tol or xs.max() > wr + tol or ys.max() > hr + tol:
            out.append(
                {
                    "instance_id": inst.instance_id,
                    "type": inst.type.value,
                    "raw": inst.raw,
                    "rect_bbox": [
                        round(float(xs.min()), 1),
                        round(float(ys.min()), 1),
                        round(float(xs.max()), 1),
                        round(float(ys.max()), 1),
                    ],
                    "rect_size": [wr, hr],
                }
            )
    return out


def _align_ruler_dims_to_foil(
    w_mm: float, h_mm: float, rect_w_px: float, rect_h_px: float
) -> tuple[float, float, bool]:
    foil_ar = rect_w_px / max(1e-6, rect_h_px)
    ar_same = w_mm / max(1e-6, h_mm)
    ar_swap = h_mm / max(1e-6, w_mm)
    if abs(math.log(foil_ar / ar_swap)) < abs(math.log(foil_ar / ar_same)):
        return h_mm, w_mm, True
    return w_mm, h_mm, False


def _default_no_ruler_summary(session_id: str) -> dict[str, Any]:
    return {
        "session_id": session_id,
        "status": "no_ruler_photo",
        "reliable": False,
        "warnings": [
            (
                "No ruler photograph uploaded. Use Known Dimension (W x H mm) manual entry "
                "or upload a ruler photo."
            )
        ],
        "foil_aligned_width_mm": None,
        "foil_aligned_height_mm": None,
        "axes_swapped_for_foil": False,
        "measurement_summary": "no_ruler_photo",
    }


def _serialize_ruler_for_ui(session: PhotoSession) -> dict[str, Any]:
    rect_size = session.rectified_size_px if len(session.rectified_size_px) == 2 else None
    if session.ruler_custom is not None:
        return {**session.ruler_custom, "session_id": session.session_id}
    if session.ruler_auto is None:
        return _default_no_ruler_summary(session.session_id)
    res = session.ruler_auto
    d = res.model_dump(mode="json")
    d["session_id"] = session.session_id
    d["reliable"] = res.status == "calibrated_single_axis"
    w_mm = res.strip_width_mm
    h_mm = res.strip_height_mm
    swapped = False
    if rect_size and w_mm and h_mm:
        w_mm, h_mm, swapped = _align_ruler_dims_to_foil(
            w_mm, h_mm, float(rect_size[0]), float(rect_size[1])
        )
    d["foil_aligned_width_mm"] = round(w_mm, 2) if w_mm else None
    d["foil_aligned_height_mm"] = round(h_mm, 2) if h_mm else None
    d["axes_swapped_for_foil"] = swapped
    d["measurement_summary"] = (
        f"direct {res.parallel_measurement.axis} {res.parallel_measurement.mm:.1f}"
        f"±{res.parallel_measurement.uncertainty_mm:.1f} mm"
        if res.parallel_measurement
        else res.status
    )
    return d


def _build_confirmation_checklist(bundle_dict: dict[str, Any] | None) -> list[dict[str, str]]:
    items: list[dict[str, str]] = []
    if not bundle_dict:
        return [
            {
                "message": (
                    "Complete review confirmations first (or use ANALYZE & OPTIMIZE for a "
                    "provisional hypothetical simulation)."
                ),
                "action_stage": "review",
                "action_target": "smartReviewCard",
            }
        ]
    if not (bundle_dict.get("reviewer") or "").strip():
        items.append(
            {
                "message": "Enter a reviewer name before running a formal confirmed audit.",
                "action_stage": "review",
                "action_target": "revName",
            }
        )
    fq = bundle_dict.get("foil_rectification_proposal") or {}
    if not fq.get("confirmed"):
        items.append(
            {
                "message": "Confirm the foil boundary quadrilateral.",
                "action_stage": "review",
                "action_target": "chkFoil",
            }
        )
    oc = bundle_dict.get("orientation_correspondence") or {}
    if not oc.get("confirmed") or not oc.get("mirror_verified"):
        items.append(
            {
                "message": "Confirm the front-to-foil D4 orientation and mirror direction.",
                "action_stage": "detect",
                "action_target": "d4Buttons",
            }
        )
    pp = bundle_dict.get("pocket_proposals") or {}
    if not pp.get("confirmed"):
        items.append(
            {
                "message": "Confirm the detected cavity outlines.",
                "action_stage": "detect",
                "action_target": "frontCanvas",
            }
        )
    cp = bundle_dict.get("cell_partition_proposal") or {}
    if not cp.get("confirmed"):
        items.append(
            {
                "message": "Confirm the cell partition and cutting seams.",
                "action_stage": "detect",
                "action_target": "foilCanvas",
            }
        )
    insts = bundle_dict.get("instance_confirmations") or []
    unconfirmed = [i for i in insts if not i.get("confirmed")]
    if unconfirmed:
        items.append(
            {
                "message": (
                    f"Confirm or resolve {len(unconfirmed)} extracted text occurrence(s) "
                    "(keep ambiguous chars unresolved)."
                ),
                "action_stage": "review",
                "action_target": "ocrTableBody",
            }
        )
    if not bundle_dict.get("confirmed"):
        items.append(
            {
                "message": "Check TOP-LEVEL confirmed once all items above are verified.",
                "action_stage": "review",
                "action_target": "chkTop",
            }
        )
    return items


def _sample_ellipse_ring(
    u: float, v: float, rx: float, ry: float, angle_deg: float, n_pts: int = 24
) -> list[tuple[float, float]]:
    ang = math.radians(angle_deg)
    ca, sa = math.cos(ang), math.sin(ang)
    ring: list[tuple[float, float]] = []
    for k in range(n_pts):
        t = (2.0 * math.pi * k) / n_pts
        lx = rx * math.cos(t)
        ly = ry * math.sin(t)
        ring.append((u + lx * ca - ly * sa, v + lx * sa + ly * ca))
    return ring


def _project_pockets_foil_only(
    pockets: list[PocketProposal],
    foil_corners: list[list[float]],
    transform: DihedralTransform,
) -> tuple[list[dict[str, Any]], int, int]:
    """Project pockets directly in foil-rectified space when no front photo is present."""
    valid_corners, wr, hr = _validate_rectified_dims(foil_corners)
    src = np.asarray(valid_corners, dtype=np.float64)
    dst = np.asarray(
        [[0.0, 0.0], [float(wr), 0.0], [float(wr), float(hr)], [0.0, float(hr)]],
        dtype=np.float64,
    )
    h_mat, _ = cv2.findHomography(src, dst, method=0)
    if h_mat is None:
        raise RectificationError("Foil quad homography is singular.")
    h_fwd = Transform2D(matrix=[float(v) for row in h_mat.tolist() for v in row])
    h_inv = invert_transform(h_fwd)

    projected: list[dict[str, Any]] = []
    for prop in pockets:
        tu, tv = apply_dihedral_transform_point(prop.u_norm, prop.v_norm, transform)
        cx_r, cy_r = tu * wr, tv * hr
        cx_i, cy_i = apply_homography(h_inv, (cx_r, cy_r))
        norm_ring = (
            list(prop.contour_points_norm)
            if len(prop.contour_points_norm) >= 3
            else _sample_ellipse_ring(
                prop.u_norm, prop.v_norm, prop.rx_norm, prop.ry_norm, prop.angle_deg
            )
        )
        rect_ring: list[tuple[float, float]] = []
        img_ring: list[tuple[float, float]] = []
        for pu, pv in norm_ring:
            nu, nv = apply_dihedral_transform_point(pu, pv, transform)
            xr, yr = nu * wr, nv * hr
            xi, yi = apply_homography(h_inv, (xr, yr))
            rect_ring.append((round(xr, 3), round(yr, 3)))
            img_ring.append((round(xi, 2), round(yi, 2)))
        poly_rect = Polygon2D(points=[Point2D(x=x, y=y) for x, y in rect_ring])
        projected.append(
            {
                "pocket_id": prop.pocket_id,
                "shape_kind": prop.shape_kind,
                "confidence": prop.confidence,
                "source": prop.source,
                "ambiguous": prop.ambiguous,
                "confirmed": prop.confirmed,
                "size_discrepancy_flagged": prop.size_discrepancy_flagged,
                "center_foil_rectified_px": [round(cx_r, 3), round(cy_r, 3)],
                "center_foil_image_px": [round(cx_i, 2), round(cy_i, 2)],
                "polygon_foil_rectified_px": [[x, y] for x, y in rect_ring],
                "polygon_foil_image_px": [[x, y] for x, y in img_ring],
                "polygon_foil_rectified": poly_rect.model_dump(),
                "area_foil_rectified_px2": round(float(wr * hr) * math.pi * prop.rx_norm * prop.ry_norm, 2),
            }
        )
    return projected, wr, hr


def _run_partition_and_topology(
    session: PhotoSession,
    projected: list[dict[str, Any]],
    wr: int,
    hr: int,
    *,
    adjust_cavities: bool = False,
) -> dict[str, Any] | None:
    outline = _make_rect_outline(wr, hr)
    session.rectified_size_px = [wr, hr]
    session.outline_polygon = outline.model_dump(mode="json")
    if not projected:
        session.projected_cavities = []
        session.cells = []
        session.seam_polylines = []
        session.topology_validation = None
        return None
    centers_rect = [tuple(item["center_foil_rectified_px"]) for item in projected]
    cells, seams = build_grid_or_voronoi_partition(centers_rect, outline)
    cavity_polys = [Polygon2D.model_validate(item["polygon_foil_rectified"]) for item in projected]
    adjust_info: dict[str, Any] | None = None
    if adjust_cavities and cavity_polys:
        adjust_info = adjust_seams_away_from_cavities(cells, seams, cavity_polys, outline)
        if adjust_info.get("adjusted") and adjust_info.get("cells") is not None:
            cells = adjust_info["cells"]
            seams = adjust_info["seams"]
    cells = attach_cavity_keep_outs(cells, cavity_polys)
    dummy_rev = SourceRevision(
        revision_id=f"rev-preview-{session.session_id}-r{session.session_revision}",
        design_id=session.session_id,
        product_id=session.session_id,
        source_permission="authorized_user_upload"
        if session.source_kind == "upload"
        else "authorized_buildathon_real_photo_eval",
        artifact_digest="preview00000000",
        side="foil_back",
        width=float(wr),
        height=float(hr),
        unit="px",
        scale_evidence="uncalibrated_rectified_pixels",
        reviewer="workbench_preview",
    )
    topo = validate_partition_topology(
        cells,
        seams,
        outline,
        revision=dummy_rev,
        pocket_centers_xy=centers_rect,
        cavity_polygons=cavity_polys,
    )
    session.projected_cavities = projected
    session.cells = [c.model_dump(mode="json") for c in cells]
    session.seam_polylines = [s.model_dump(mode="json") for s in seams]
    session.topology_validation = topo.model_dump(mode="json")
    return adjust_info


def _detect_foil_state(session: PhotoSession) -> None:
    assert session.foil_rgb is not None
    foil_quad = detect_strip_quad(session.foil_rgb)
    foil_corners = [[round(float(x), 2), round(float(y), 2)] for x, y in foil_quad.corners_tl_tr_br_bl]
    wr, hr = _rectified_dims_from_corners(foil_corners)
    session.foil_quad = _serialize_quad(foil_quad, include_digest=True)
    session.rectified_size_px = [wr, hr]
    session.outline_polygon = _make_rect_outline(wr, hr).model_dump(mode="json")
    session.out_of_quad_instances = _find_out_of_quad_instances(session.extraction, foil_corners)
    if session.front_rgb is not None:
        _recompute_front_projection(session, foil_quad_obj=foil_quad)
    else:
        session.front_quad = None
        session.pockets = []
        session.pocket_diagnostics = {}
        session.orientation_ranking = None
        session.default_transform = "0deg"
        session.projected_cavities = []
        session.registration_validation = None
        session.cells = []
        session.seam_polylines = []
        session.topology_validation = None


def _recompute_front_projection(session: PhotoSession, *, foil_quad_obj: Any = None) -> None:
    if session.foil_rgb is None or session.front_rgb is None:
        return
    foil_quad = foil_quad_obj if foil_quad_obj is not None else detect_strip_quad(session.foil_rgb)
    front_quad = detect_strip_quad(session.front_rgb)
    pockets_res = detect_pocket_proposals(session.front_rgb, front_quad)
    session.front_quad = _serialize_quad(front_quad, include_digest=False)
    session.pockets = list(pockets_res.proposals)
    session.pocket_diagnostics = dict(pockets_res.diagnostics)

    foil_corners = (
        session.foil_quad["corners_tl_tr_br_bl_px"]
        if session.foil_quad
        else [[round(float(x), 2), round(float(y), 2)] for x, y in foil_quad.corners_tl_tr_br_bl]
    )
    wr, hr = _rectified_dims_from_corners(foil_corners)
    if pockets_res.proposals:
        ranking = rank_front_to_foil_orientations(
            session.front_rgb, front_quad, session.foil_rgb, foil_quad, pockets_res.proposals
        )
        session.orientation_ranking = ranking.model_dump(mode="json")
        session.default_transform = ranking.recommended_transform
        proj, reg = project_pockets_to_foil(
            pockets_res.proposals,
            (float(session.front_rgb.shape[1]), float(session.front_rgb.shape[0])),
            [(float(c[0]), float(c[1])) for c in foil_corners],
            session.default_transform,
        )
        session.registration_validation = reg.model_dump(mode="json")
        _run_partition_and_topology(session, proj, wr, hr, adjust_cavities=False)
    else:
        session.orientation_ranking = None
        session.registration_validation = None
        _run_partition_and_topology(session, [], wr, hr, adjust_cavities=False)


def _run_ruler_detection(session: PhotoSession) -> None:
    if session.ruler_rgb is None:
        session.ruler_auto = None
        return
    pockets = session.pockets if session.pockets else None
    session.ruler_auto = detect_ruler_and_measure_strip(session.ruler_rgb, front_pockets=pockets)


def _compute_smart_review(session: PhotoSession) -> dict[str, Any] | None:
    if session.source_kind == "synthetic" or session.foil_quad is None:
        return None
    ruler_ui = _serialize_ruler_for_ui(session)
    sr = build_smart_review_summary(
        session.extraction,
        session.pockets,
        session.foil_quad,
        ocr_evidence=session.ocr_evidence,
        ruler_result=ruler_ui,
        orientation_ranking=session.orientation_ranking,
    )
    return sr.model_dump(mode="json")


def _empty_extraction_error(issues: str) -> HTTPException:
    """Return actionable, public messages without echoing upstream payloads."""
    if any(x in issues for x in ("permission_denied", "api_key_invalid", "api key not valid")):
        return HTTPException(503, "Gemini rejected the server credential. The operator must check the API key and permissions before retrying.")
    if "quota_exhausted" in issues or "rate_limit" in issues:
        return HTTPException(429, "Gemini quota or rate limit reached. Retry after capacity is available.")
    if "timeout" in issues or "deadline" in issues:
        return HTTPException(504, "Gemini timed out. Retry label extraction.")
    if "operational error" in issues or "unsupported_model" in issues:
        return HTTPException(502, "Gemini could not complete label extraction. Check the service and model configuration.")
    return HTTPException(422, "No label occurrences returned. Check the printed foil photo and retry.")


def _serialize_session(session: PhotoSession) -> dict[str, Any]:
    if session.source_kind == "synthetic" and session.preset is not None:
        sim = build_canonical_synthetic_simulation(
            preset=session.preset,
            granularity="independent_fields",
        )
        events, _, _ = resolve_primary_events_and_weights(sim.snapshot.geometry, sim.plan)
        aud = run_audit(
            AuditRequest(
                revision=sim.snapshot.revision,
                geometry=sim.snapshot.geometry,
                instances=sim.snapshot.instances,
                process_profile=sim.snapshot.process_profile,
                plan=sim.plan,
            )
        )
        img_bytes, manifest = _get_synthetic_render(session.preset, sim.snapshot)
        w_px = int(manifest["width_px"])
        h_px = int(manifest["height_px"])
        w_mm = float(manifest["physical_width_mm"])
        h_mm = float(manifest["physical_height_mm"])
        px_per_mm_x = w_px / max(1e-6, w_mm)
        px_per_mm_y = h_px / max(1e-6, h_mm)
        occ_by_id = {o["instance_id"]: o for o in manifest.get("occurrences", [])}

        # Map canonical 2x5 cells, seams, and pockets into pixel coordinates for Detect/Ruler.
        pockets_px: list[dict[str, Any]] = []
        cells_px: list[dict[str, Any]] = []
        seams_px: list[dict[str, Any]] = []
        for c in sim.snapshot.geometry.cells:
            c_pts = [
                {"x": round(p.x * px_per_mm_x, 2), "y": round(p.y * px_per_mm_y, 2)}
                for p in c.polygon.points
            ]
            c_dump = c.model_dump(mode="json")
            c_dump["polygon"] = {"points": c_pts}
            if c.pocket_keep_out is not None:
                c_dump["pocket_keep_out"] = {
                    "points": [
                        {"x": round(p.x * px_per_mm_x, 2), "y": round(p.y * px_per_mm_y, 2)}
                        for p in c.pocket_keep_out.points
                    ]
                }
                pxs = [p.x for p in c.pocket_keep_out.points]
                pys = [p.y for p in c.pocket_keep_out.points]
                cx_mm = (min(pxs) + max(pxs)) * 0.5
                cy_mm = (min(pys) + max(pys)) * 0.5
                pockets_px.append(
                    {
                        "pocket_id": f"p-{c.cell_id}",
                        "x_front_px": round(cx_mm * px_per_mm_x, 2),
                        "y_front_px": round(cy_mm * px_per_mm_y, 2),
                        "u_norm": round(cx_mm / w_mm, 4),
                        "v_norm": round(cy_mm / h_mm, 4),
                        "rx_norm": round(((max(pxs) - min(pxs)) * 0.5) / w_mm, 4),
                        "ry_norm": round(((max(pys) - min(pys)) * 0.5) / h_mm, 4),
                        "angle_deg": 0.0,
                        "shape_kind": "rounded_rect",
                        "confidence": 1.0,
                        "source": "lattice_gap_proposal",
                        "ambiguous": False,
                        "confirmed": True,
                        "size_discrepancy_flagged": False,
                    }
                )
            cells_px.append(c_dump)
        for s in sim.snapshot.geometry.seam_polylines:
            s_dump = s.model_dump(mode="json")
            s_dump["points"] = [
                {"x": round(p.x * px_per_mm_x, 2), "y": round(p.y * px_per_mm_y, 2)}
                for p in s.points
            ]
            seams_px.append(s_dump)

        px_instances: list[Instance] = []
        for inst in sim.snapshot.instances:
            occ = occ_by_id.get(inst.instance_id)
            if occ and occ.get("rendered_polygon_px"):
                poly_px = Polygon2D.model_validate(occ["rendered_polygon_px"])
            else:
                poly_px = Polygon2D(
                    points=[
                        Point2D(x=round(p.x * px_per_mm_x, 2), y=round(p.y * px_per_mm_y, 2))
                        for p in inst.polygon.points
                    ]
                )
            px_instances.append(inst.model_copy(update={"polygon": poly_px}))

        synth_ext = ExtractResponse(
            revision=sim.snapshot.revision.model_copy(
                update={
                    "width": float(w_px),
                    "height": float(h_px),
                    "unit": "px",
                    "artifact_digest": sha256_bytes(img_bytes),
                }
            ),
            instances=px_instances,
            model_used="manual_synthetic_fixture",
            fallback_triggered=False,
            unresolved_issues=[],
            manual_review_required=False,
        )
        synth_ocr = [
            e.model_dump(mode="json")
            for e in extract_partial_ocr_evidence(synth_ext)
        ]
        synth_corners = [[0.0, 0.0], [float(w_px), 0.0], [float(w_px), float(h_px)], [0.0, float(h_px)]]
        ruler_summary = {
            "session_id": session.session_id,
            "status": "synthetic_exact",
            "reliable": True,
            "confidence": 1.0,
            "strip_width_mm": w_mm,
            "strip_height_mm": h_mm,
            "foil_aligned_width_mm": w_mm,
            "foil_aligned_height_mm": h_mm,
            "axes_swapped_for_foil": False,
            "mm_per_px": round(25.4 / 300.0, 6),
            "ruler_orientation": "synthetic_exact",
            "measurement_summary": f"Synthetic exact ({w_mm:.1f} × {h_mm:.1f} mm)",
            "warnings": [],
        }
        return {
            "session_id": session.session_id,
            "sample_id": session.local_demo_id or session.session_id,
            "local_demo_id": session.local_demo_id,
            "label": session.label,
            "source_kind": "synthetic",
            "pii_hold": False,
            "cloud_status": "synthetic_calibrated",
            "session_revision": session.session_revision,
            "has_front": False,
            "has_ruler": False,
            "foil_size_px": [w_px, h_px],
            "front_size_px": None,
            "rectified_size_px": [w_px, h_px],
            "foil_quad": {
                "corners_tl_tr_br_bl_px": synth_corners,
                "physical_outline_px": synth_corners,
                "touches_image_border": False,
                "border_contact_edges": [],
                "cropped_review_required": False,
                "boundary_source": "synthetic_exact",
                "quality_diagnostics": {},
                "applied_foil_corners_digest": compute_foil_corners_digest(synth_corners),
            },
            "front_quad": None,
            "pockets": pockets_px,
            "pocket_diagnostics": {"synthetic_exact": True, "pocket_count": len(pockets_px)},
            "default_transform": "0deg",
            "orientation_ranking": None,
            "d4_transforms": list(DIHEDRAL_TRANSFORMS),
            "projected_cavities": [],
            "registration_validation": None,
            "outline_polygon": _make_rect_outline(w_px, h_px).model_dump(mode="json"),
            "cells": cells_px,
            "seam_polylines": seams_px,
            "topology_validation": {"valid": True, "blockers": [], "warnings": []},
            "ruler_summary": ruler_summary,
            "extraction": _serialize_extract_with_digest(synth_ext),
            "ocr_evidence": synth_ocr,
            "out_of_quad_instances": [],
            "saved_review": session.saved_review,
            "smart_review": None,
            "preset": session.preset,
            "evidence_level": sim.snapshot.revision.evidence_level.value,
            "snapshot": sim.snapshot.model_dump(mode="json"),
            "plan": sim.plan.model_dump(mode="json"),
            "audit_bundle": aud.bundle.model_dump(mode="json"),
            "event_ids": [e.event_id for e in events],
            "event_cells": {e.event_id: list(e.outgoing_cells) for e in events},
        }

    # Older persisted uploads can contain a failed response marked as extracted.
    empty = session.extraction is not None and not session.extraction.instances
    return {
        "session_id": session.session_id,
        "sample_id": session.local_demo_id or session.session_id,
        "local_demo_id": session.local_demo_id,
        "label": session.label,
        "source_kind": session.source_kind,
        "pii_hold": session.pii_hold,
        "cloud_status": "extraction_failed" if empty else session.cloud_status,
        "session_revision": session.session_revision,
        "has_front": session.has_front(),
        "has_ruler": session.has_ruler(),
        "foil_size_px": session.foil_size_px,
        "front_size_px": session.front_size_px,
        "rectified_size_px": session.rectified_size_px,
        "foil_quad": session.foil_quad,
        "front_quad": session.front_quad,
        "pockets": [p.model_dump(mode="json") for p in session.pockets],
        "pocket_diagnostics": session.pocket_diagnostics,
        "default_transform": session.default_transform,
        "orientation_ranking": session.orientation_ranking,
        "d4_transforms": list(DIHEDRAL_TRANSFORMS),
        "projected_cavities": session.projected_cavities,
        "registration_validation": session.registration_validation,
        "outline_polygon": session.outline_polygon,
        "cells": session.cells,
        "seam_polylines": session.seam_polylines,
        "topology_validation": session.topology_validation,
        "ruler_summary": _serialize_ruler_for_ui(session),
        "extraction": None if empty else _serialize_extract_with_digest(session.extraction),
        "ocr_evidence": session.ocr_evidence,
        "out_of_quad_instances": session.out_of_quad_instances,
        "saved_review": session.saved_review,
        "smart_review": _compute_smart_review(session),
    }


def _load_cached_local_extract(
    strip_id: str,
) -> tuple[ExtractResponse | None, dict[str, Any] | None, dict[str, Any] | None, bool]:
    ext_path = STAGE4_LIVE_DIR / strip_id / "extraction.json"
    if not ext_path.exists():
        return None, None, None, False
    raw = json.loads(ext_path.read_text(encoding="utf-8"))
    if raw.get("status") == "EXCLUDED_PENDING_PII_CONFIRMATION":
        return None, None, None, True
    ext = ExtractResponse.model_validate(raw)
    p1_path = STAGE4_LIVE_DIR / strip_id / "pass1_extraction.json"
    trace_path = STAGE4_LIVE_DIR / strip_id / "call_trace.json"
    p1 = json.loads(p1_path.read_text(encoding="utf-8")) if p1_path.exists() else None
    tr = json.loads(trace_path.read_text(encoding="utf-8")) if trace_path.exists() else None
    return ext, p1, tr, False


def _run_session_handoff(session: PhotoSession, bundle_dict: dict[str, Any]) -> ConfirmedDesignHandoff:
    if session.pii_hold:
        raise ReviewerWorkflowError(
            f"{session.session_id} has no authorized extraction (EXCLUDED_PENDING_PII_CONFIRMATION)."
        )
    if not session.extraction or not session.extraction.instances:
        raise ReviewerWorkflowError(
            f"{session.session_id} has no extraction yet. Run extraction first."
        )
    bundle = ReviewerConfirmationBundle.model_validate(bundle_dict)
    expected_strip_id = (
        session.local_demo_id if session.source_kind == "local_demo" else session.session_id
    )
    return validate_and_apply_reviewer_confirmation(
        bundle,
        session.extraction,
        expected_strip_id=expected_strip_id,
        foil_image_bytes=session.foil_bytes,
    )


def _require_non_synthetic(session: PhotoSession, feature: str) -> None:
    if session.source_kind == "synthetic":
        raise HTTPException(
            status_code=404,
            detail=f"{feature} is only available for uploaded or local demo photo sessions.",
        )


def _enforce_json_size_limit(payload: dict[str, Any], label: str) -> None:
    encoded = json.dumps(payload, default=str).encode("utf-8")
    if len(encoded) > MAX_JSON_PAYLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"{label} payload exceeds {MAX_JSON_PAYLOAD_BYTES} byte limit.",
        )


def _resolve_active_dimensions(
    session: PhotoSession,
    ruler_ui: dict[str, Any],
    wr: int,
    hr: int,
    override_width_mm: float | None,
    override_height_mm: float | None,
) -> tuple[float, float, str, Literal["width", "height"] | None]:
    if override_width_mm and override_height_mm:
        meas_source = (
            "ruler_direct_parallel"
            if ruler_ui.get("reliable")
            and abs(override_width_mm - (ruler_ui.get("foil_aligned_width_mm") or 0.0)) < 0.2
            and abs(override_height_mm - (ruler_ui.get("foil_aligned_height_mm") or 0.0)) < 0.2
            else "known_dimension_manual"
        )
        w_mm, h_mm = float(override_width_mm), float(override_height_mm)
    elif ruler_ui.get("foil_aligned_width_mm") and ruler_ui.get("foil_aligned_height_mm"):
        w_mm = float(ruler_ui["foil_aligned_width_mm"])
        h_mm = float(ruler_ui["foil_aligned_height_mm"])
        status = ruler_ui.get("status")
        if status == "calibrated_two_point":
            meas_source = "two_point_manual"
        elif status == "calibrated_known_dimension":
            meas_source = "known_dimension_manual"
        else:
            meas_source = "ruler_direct_parallel"
    else:
        aspect = float(wr) / max(1.0, float(hr))
        if aspect >= 1.0:
            w_mm, h_mm = 85.0, round(85.0 / aspect, 2)
        else:
            w_mm, h_mm = round(85.0 * aspect, 2), 85.0
        meas_source = "aspect_ratio_provisional_inferred"

    parallel_axis: Literal["width", "height"] | None = None
    if meas_source == "ruler_direct_parallel":
        ruler_horiz = ruler_ui.get("ruler_orientation") == "horizontal"
        swapped = bool(ruler_ui.get("axes_swapped_for_foil"))
        parallel_is_width = (not ruler_horiz) if swapped else ruler_horiz
        parallel_axis = "width" if parallel_is_width else "height"
    return w_mm, h_mm, meas_source, parallel_axis


def _extract_error_detail(exc: Exception) -> str:
    return sanitize_error_message(str(exc))


def _parse_quad_query_param(raw: str, label: str) -> list[tuple[float, float]]:
    parsed = json.loads(raw)
    if not isinstance(parsed, list) or len(parsed) != 4:
        raise ValueError(f"{label} must be a JSON list of 4 [x, y] coordinate pairs.")
    pts: list[tuple[float, float]] = []
    for item in parsed:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            raise ValueError(f"{label} entries must be [x, y] pairs.")
        x, y = float(item[0]), float(item[1])
        if not (math.isfinite(x) and math.isfinite(y)):
            raise ValueError(f"{label} coordinates must be finite numbers.")
        pts.append((x, y))
    return pts


def _local_samples_exposed() -> bool:
    explicit = (os.getenv("STRIPLINT_EXPOSE_LOCAL_SAMPLES") or "").strip().lower()
    if explicit in ("1", "true", "yes", "on"):
        return True
    if explicit in ("0", "false", "no", "off"):
        return False
    return (os.getenv("STRIPLINT_ENV") or "").strip().lower() != "production"


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------
@photo_router.get("/demos")
def list_demos() -> dict[str, Any]:
    """List built-in synthetic demos and any local real-photo demos present on disk."""
    synthetic_demos = [
        {
            "demo_id": demo_id,
            "label": meta["label"],
            "preset": meta["preset"],
            "source_kind": "synthetic",
            "cloud_status": "synthetic_calibrated",
            "pii_hold": False,
        }
        for demo_id, meta in SYNTH_DEMOS.items()
    ]
    local_demos: list[dict[str, Any]] = []
    if _local_samples_exposed() and SAMPLES_DIR.exists():
        for strip_id, meta in REAL_STRIP_FILES.items():
            foil_path = SAMPLES_DIR / meta["foil"]
            if not foil_path.exists():
                continue
            ext, _, _, pii_hold = _load_cached_local_extract(strip_id)
            local_demos.append(
                {
                    "demo_id": strip_id,
                    "label": meta["label"],
                    "source_kind": "local_demo",
                    "cloud_status": (
                        "stage4_live_extracted"
                        if ext is not None
                        else ("EXCLUDED_PENDING_PII_CONFIRMATION" if pii_hold else "unextracted")
                    ),
                    "pii_hold": pii_hold,
                    "has_front": (SAMPLES_DIR / meta["front"]).exists(),
                    "has_ruler": (SAMPLES_DIR / meta["ruler"]).exists(),
                }
            )
    cfg = VisionConfig.from_env(load_dotenv_file=False)
    cloud_enabled = bool(cfg.allow_cloud_extraction)
    has_key = bool(cfg.has_api_key())
    return {
        "synthetic_demos": synthetic_demos,
        "local_demos": local_demos,
        "gemini_configured": bool(has_key and cloud_enabled),
        "gemini_key_present": has_key,
        "cloud_extraction_enabled": cloud_enabled,
        "gemini_ready": bool(has_key and cloud_enabled),
    }


@photo_router.post("/sessions")
def create_photo_session(
    request: Request,
    response: Response,
    foil: Annotated[UploadFile, File()],
    front: Annotated[UploadFile | None, File()] = None,
    ruler: Annotated[UploadFile | None, File()] = None,
    label: Annotated[str | None, Form()] = None,
) -> dict[str, Any]:
    """Create an upload-backed photo session (foil required; front and ruler optional)."""
    foil_raw = _read_upload_capped(foil)
    foil_bytes, foil_mime, foil_rgb = _ingest_upload_image(foil_raw)

    front_bytes: bytes | None = None
    front_mime: Literal["image/png", "image/jpeg"] = "image/png"
    front_size: list[int] | None = None
    if front is not None:
        front_raw = _read_upload_capped(front)
        front_bytes, front_mime, front_rgb = _ingest_upload_image(front_raw)
        front_size = [int(front_rgb.shape[1]), int(front_rgb.shape[0])]

    ruler_bytes: bytes | None = None
    ruler_mime: Literal["image/png", "image/jpeg"] = "image/png"
    if ruler is not None:
        ruler_raw = _read_upload_capped(ruler)
        ruler_bytes, ruler_mime, _ruler_rgb = _ingest_upload_image(ruler_raw)

    owner_hash = _issue_or_reuse_owner_token(request, response)
    session_id = generate_session_id()
    clean_label = (label or foil.filename or f"Uploaded Strip {session_id}").strip()[:120]
    session = _new_photo_session(
        session_id=session_id,
        label=clean_label or f"Uploaded Strip {session_id}",
        source_kind="upload",
        owner_token_hash=owner_hash,
        pii_hold=False,
        cloud_status="uploaded_unextracted",
        foil_bytes=foil_bytes,
        foil_mime_type=foil_mime,
        foil_size_px=[int(foil_rgb.shape[1]), int(foil_rgb.shape[0])],
        front_bytes=front_bytes,
        front_mime_type=front_mime,
        front_size_px=front_size,
        ruler_bytes=ruler_bytes,
        ruler_mime_type=ruler_mime,
    )
    try:
        _detect_foil_state(session)
        if session.has_ruler():
            _run_ruler_detection(session)
    except VisionError as exc:
        raise map_vision_error(exc) from exc
    except (ValueError, cv2.error) as exc:
        raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc

    session_store.put_session(session)
    return _serialize_session(session)


@photo_router.post("/sessions/from-demo/{demo_id}")
def create_session_from_demo(demo_id: str, request: Request, response: Response) -> dict[str, Any]:
    """Create a session from a built-in synthetic demo or an available local ``tmp/`` strip."""
    if demo_id in SYNTH_DEMOS:
        meta = SYNTH_DEMOS[demo_id]
        owner_hash = _issue_or_reuse_owner_token(request, response)
        session = _new_photo_session(
            session_id=generate_session_id(),
            label=meta["label"],
            source_kind="synthetic",
            owner_token_hash=owner_hash,
            preset=meta["preset"],  # type: ignore[arg-type]
            cloud_status="synthetic_calibrated",
        )
        session_store.put_session(session)
        return _serialize_session(session)

    if not _local_samples_exposed() or demo_id not in REAL_STRIP_FILES:
        raise HTTPException(status_code=404, detail=f"Unknown demo_id {demo_id!r}.")

    meta = REAL_STRIP_FILES[demo_id]
    foil_path = (SAMPLES_DIR / meta["foil"]).resolve()
    if foil_path.parent != SAMPLES_DIR.resolve() or not foil_path.exists():
        raise HTTPException(status_code=404, detail=f"Local demo {demo_id!r} is not available on disk.")

    foil_bytes, foil_mime, foil_rgb = _ingest_upload_image(foil_path.read_bytes())
    front_bytes: bytes | None = None
    front_mime: Literal["image/png", "image/jpeg"] = "image/png"
    front_size: list[int] | None = None
    front_path = (SAMPLES_DIR / meta["front"]).resolve()
    if front_path.parent == SAMPLES_DIR.resolve() and front_path.exists():
        front_bytes, front_mime, front_rgb = _ingest_upload_image(front_path.read_bytes())
        front_size = [int(front_rgb.shape[1]), int(front_rgb.shape[0])]

    ruler_bytes: bytes | None = None
    ruler_mime: Literal["image/png", "image/jpeg"] = "image/png"
    ruler_path = (SAMPLES_DIR / meta["ruler"]).resolve()
    if ruler_path.parent == SAMPLES_DIR.resolve() and ruler_path.exists():
        ruler_bytes, ruler_mime, _ruler_rgb = _ingest_upload_image(ruler_path.read_bytes())

    ext, p1, tr, pii_hold = _load_cached_local_extract(demo_id)
    ocr_ev = (
        [
            e.model_dump(mode="json")
            for e in extract_partial_ocr_evidence(ext, pass1_extract=p1, call_trace=tr)
        ]
        if ext is not None
        else []
    )
    owner_hash = _issue_or_reuse_owner_token(request, response)
    session = _new_photo_session(
        session_id=generate_session_id(),
        label=meta["label"],
        source_kind="local_demo",
        owner_token_hash=owner_hash,
        local_demo_id=demo_id,
        pii_hold=pii_hold,
        cloud_status=(
            "stage4_live_extracted"
            if ext is not None
            else ("EXCLUDED_PENDING_PII_CONFIRMATION" if pii_hold else "unextracted")
        ),
        foil_bytes=foil_bytes,
        foil_mime_type=foil_mime,
        foil_size_px=[int(foil_rgb.shape[1]), int(foil_rgb.shape[0])],
        front_bytes=front_bytes,
        front_mime_type=front_mime,
        front_size_px=front_size,
        ruler_bytes=ruler_bytes,
        ruler_mime_type=ruler_mime,
        extraction=ext,
        pass1_extract=p1,
        call_trace=tr,
        ocr_evidence=ocr_ev,
    )
    try:
        _detect_foil_state(session)
        if session.has_ruler():
            _run_ruler_detection(session)
    except VisionError as exc:
        raise map_vision_error(exc) from exc
    except (ValueError, cv2.error) as exc:
        raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc

    session_store.put_session(session)
    return _serialize_session(session)


@photo_router.get("/sessions/{session_id}")
def get_photo_session(session_id: str, request: Request) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    with session_store.session_lock(session_id):
        return _serialize_session(session)


@photo_router.delete("/sessions/{session_id}")
def delete_photo_session(session_id: str, request: Request) -> dict[str, Any]:
    session_store.get_authorized_session(session_id, request)
    deleted = session_store.delete_session(session_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Unknown photo session.")
    return {"deleted": True, "session_id": session_id}


@photo_router.put("/sessions/{session_id}/media/{kind}")
def replace_session_media(
    session_id: str,
    kind: Literal["foil", "front", "ruler"],
    request: Request,
    file: Annotated[UploadFile, File()],
) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    _require_non_synthetic(session, "Media replacement")
    raw = _read_upload_capped(file)
    sanitized_bytes, mime_type, rgb = _ingest_upload_image(raw)

    with session_store.session_lock(session_id):
        # Build an isolated staging object without sharing mutable lists/dicts or mutating live state.
        staged = PhotoSession(
            session_id=session.session_id,
            label=session.label,
            source_kind=session.source_kind,
            owner_token_hash=session.owner_token_hash,
            pii_hold=session.pii_hold,
            local_demo_id=session.local_demo_id,
            preset=session.preset,
            cloud_status=session.cloud_status,
            _foil_relpath=session._foil_relpath,
            _foil_sha256=session._foil_sha256,
            foil_mime_type=session.foil_mime_type,
            foil_size_px=list(session.foil_size_px),
            _front_relpath=session._front_relpath,
            _front_sha256=session._front_sha256,
            front_mime_type=session.front_mime_type,
            front_size_px=list(session.front_size_px) if session.front_size_px else None,
            _ruler_relpath=session._ruler_relpath,
            _ruler_sha256=session._ruler_sha256,
            ruler_mime_type=session.ruler_mime_type,
            foil_quad=json.loads(json.dumps(session.foil_quad)) if session.foil_quad else None,
            front_quad=json.loads(json.dumps(session.front_quad)) if session.front_quad else None,
            pockets=[p.model_copy(deep=True) for p in session.pockets],
            pocket_diagnostics=dict(session.pocket_diagnostics),
            orientation_ranking=session.orientation_ranking,
            default_transform=session.default_transform,
            projected_cavities=list(session.projected_cavities),
            registration_validation=session.registration_validation,
            outline_polygon=session.outline_polygon,
            cells=list(session.cells),
            seam_polylines=list(session.seam_polylines),
            topology_validation=session.topology_validation,
            rectified_size_px=list(session.rectified_size_px),
            ruler_auto=session.ruler_auto,
            ruler_custom=dict(session.ruler_custom) if session.ruler_custom else None,
            extraction=session.extraction,
            pass1_extract=session.pass1_extract,
            call_trace=session.call_trace,
            ocr_evidence=list(session.ocr_evidence),
            out_of_quad_instances=list(session.out_of_quad_instances),
            saved_review=session.saved_review,
            session_revision=session.session_revision,
            _db_ref=session._db_ref,
        )
        try:
            if kind == "foil":
                staged.foil_bytes = sanitized_bytes
                staged.foil_mime_type = mime_type
                staged.foil_size_px = [int(rgb.shape[1]), int(rgb.shape[0])]
                staged.extraction = None
                staged.pass1_extract = None
                staged.call_trace = None
                staged.ocr_evidence = []
                staged.out_of_quad_instances = []
                staged.saved_review = None
                staged.ruler_custom = None
                staged.cloud_status = "uploaded_unextracted"
                _detect_foil_state(staged)
            elif kind == "front":
                staged.front_bytes = sanitized_bytes
                staged.front_mime_type = mime_type
                staged.front_size_px = [int(rgb.shape[1]), int(rgb.shape[0])]
                _recompute_front_projection(staged)
                if staged.has_ruler():
                    _run_ruler_detection(staged)
            else:
                staged.ruler_bytes = sanitized_bytes
                staged.ruler_mime_type = mime_type
                staged.ruler_custom = None
                _run_ruler_detection(staged)
        except VisionError as exc:
            raise map_vision_error(exc) from exc
        except (ValueError, cv2.error) as exc:
            raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc

        for attr, val in staged.__dict__.items():
            if attr != "session_revision":
                setattr(session, attr, val)
        session_store.bump_revision_and_invalidate(session)
        return _serialize_session(session)


@photo_router.get("/sessions/{session_id}/media/{kind}")
def get_session_media(
    session_id: str,
    kind: Literal["foil", "front", "ruler"],
    request: Request,
) -> Response:
    session = session_store.get_authorized_session(session_id, request)
    with session_store.session_lock(session_id):
        if session.source_kind == "synthetic" and session.preset is not None:
            if kind != "foil":
                raise HTTPException(
                    status_code=404,
                    detail=f"Synthetic demo session has no {kind} image.",
                )
            sim = build_canonical_synthetic_simulation(
                preset=session.preset,
                granularity="independent_fields",
            )
            img_bytes, _ = _get_synthetic_render(session.preset, sim.snapshot)
            return Response(content=img_bytes, media_type="image/png")
        rgb = (
            session.foil_rgb
            if kind == "foil"
            else session.front_rgb
            if kind == "front"
            else session.ruler_rgb
        )
    if rgb is None:
        raise HTTPException(status_code=404, detail=f"Session has no {kind} image.")
    return Response(content=_encode_png(rgb), media_type="image/png")


@photo_router.get("/sessions/{session_id}/warp")
def get_session_warp(
    session_id: str,
    request: Request,
    transform: DihedralTransform = "h_flip",
    foil_corners: Annotated[str | None, Query()] = None,
    front_corners: Annotated[str | None, Query()] = None,
) -> Response:
    session = session_store.get_authorized_session(session_id, request)
    with session_store.session_lock(session_id):
        _require_non_synthetic(session, "Front-to-foil warp")
        front_rgb = session.front_rgb
        foil_rgb = session.foil_rgb
        front_quad = session.front_quad
        foil_quad = session.foil_quad
    if front_rgb is None or foil_rgb is None or front_quad is None or foil_quad is None:
        raise HTTPException(status_code=404, detail="Session has no front photograph to warp.")
    try:
        fc = (
            _parse_quad_query_param(front_corners, "front_corners")
            if front_corners
            else [(float(p[0]), float(p[1])) for p in front_quad["corners_tl_tr_br_bl_px"]]
        )
        bc = (
            _parse_quad_query_param(foil_corners, "foil_corners")
            if foil_corners
            else [(float(p[0]), float(p[1])) for p in foil_quad["corners_tl_tr_br_bl_px"]]
        )
        rgba = warp_front_to_foil_overlay(front_rgb, fc, foil_rgb, bc, transform)
    except (
        ValueError,
        TypeError,
        IndexError,
        KeyError,
        json.JSONDecodeError,
        RectificationError,
        CoordinateMappingError,
        cv2.error,
    ) as exc:
        raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc
    return Response(content=_encode_png(rgba), media_type="image/png")


@photo_router.get("/sessions/{session_id}/rectified-foil")
def get_session_rectified_foil(
    session_id: str,
    request: Request,
    foil_corners: Annotated[str | None, Query()] = None,
) -> Response:
    session = session_store.get_authorized_session(session_id, request)
    with session_store.session_lock(session_id):
        _require_non_synthetic(session, "Rectified foil")
        foil_rgb = session.foil_rgb
        foil_quad = session.foil_quad
    if foil_rgb is None or foil_quad is None:
        raise HTTPException(status_code=404, detail="Session has no foil photograph.")
    try:
        raw_corners = (
            [[x, y] for x, y in _parse_quad_query_param(foil_corners, "foil_corners")]
            if foil_corners
            else [[float(p[0]), float(p[1])] for p in foil_quad["corners_tl_tr_br_bl_px"]]
        )
        valid_corners, wr, hr = _validate_rectified_dims(raw_corners)
        src = np.asarray(valid_corners, dtype=np.float32)
        dst = np.asarray(
            [[0.0, 0.0], [float(wr), 0.0], [float(wr), float(hr)], [0.0, float(hr)]],
            dtype=np.float32,
        )
        mat = cv2.getPerspectiveTransform(src, dst)
        warped = cv2.warpPerspective(foil_rgb, mat, (wr, hr))
    except (
        ValueError,
        TypeError,
        IndexError,
        json.JSONDecodeError,
        CoordinateMappingError,
        cv2.error,
    ) as exc:
        raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc
    return Response(content=_encode_png(warped), media_type="image/png")


def _crop_foil_for_extraction(
    foil_bytes: bytes,
    foil_mime_type: Literal["image/png", "image/jpeg"],
    foil_quad: dict[str, Any] | None,
) -> tuple[bytes, Literal["image/png", "image/jpeg"], int, int, int, int] | None:
    """Crop foil image to a +6% padded bbox around ``foil_quad`` when it materially trims borders."""
    if not foil_quad:
        return None
    corners = foil_quad.get("corners_tl_tr_br_bl_px")
    if not isinstance(corners, list) or len(corners) != 4:
        return None
    try:
        pts = [(float(pt[0]), float(pt[1])) for pt in corners]
        if not all(math.isfinite(x) and math.isfinite(y) for x, y in pts):
            return None
        foil_rgb = rgb_cache.get_or_decode(foil_bytes)
        full_h, full_w = int(foil_rgb.shape[0]), int(foil_rgb.shape[1])
        if full_w < 16 or full_h < 16:
            return None
        xs = [x for x, _ in pts]
        ys = [y for _, y in pts]
        qx0, qx1 = min(xs), max(xs)
        qy0, qy1 = min(ys), max(ys)
        qw, qh = qx1 - qx0, qy1 - qy0
        if qw < 8.0 or qh < 8.0:
            return None
        pad_x = qw * 0.06
        pad_y = qh * 0.06
        x0 = max(0, math.floor(qx0 - pad_x))
        y0 = max(0, math.floor(qy0 - pad_y))
        x1 = min(full_w, math.ceil(qx1 + pad_x))
        y1 = min(full_h, math.ceil(qy1 + pad_y))
        crop_w, crop_h = x1 - x0, y1 - y0
        if crop_w < 8 or crop_h < 8:
            return None
        if (crop_w * crop_h) >= 0.92 * (full_w * full_h):
            return None
        crop_rgb = foil_rgb[y0:y1, x0:x1]
        buf = io.BytesIO()
        if foil_mime_type == "image/jpeg":
            Image.fromarray(crop_rgb).save(buf, format="JPEG", quality=95)
            out_mime: Literal["image/png", "image/jpeg"] = "image/jpeg"
        else:
            Image.fromarray(crop_rgb).save(buf, format="PNG")
            out_mime = "image/png"
        crop_bytes = buf.getvalue()
        if not crop_bytes:
            return None
        return (crop_bytes, out_mime, x0, y0, full_w, full_h)
    except (OSError, TypeError, ValueError, IndexError):
        return None


@photo_router.post("/sessions/{session_id}/extract")
async def extract_session_foil(
    session_id: str,
    req: SessionExtractRequest,
    request: Request,
) -> dict[str, Any]:
    """Run Gemini-assisted extraction on the session's sanitized foil photograph."""
    session = session_store.get_authorized_session(session_id, request)
    if not req.source_authorized:
        raise HTTPException(
            status_code=403,
            detail="Explicit source_authorized=True confirmation is required before extraction.",
        )

    def _snapshot_for_extract() -> tuple[int, bytes, Literal["image/png", "image/jpeg"], str, str, dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None]:
        with session_store.session_lock(session_id):
            _require_non_synthetic(session, "Extraction")
            if session.pii_hold:
                raise HTTPException(
                    status_code=403,
                    detail="Extraction is blocked while this demo is on PII hold.",
                )
            return (
                session.session_revision,
                session.foil_bytes,
                session.foil_mime_type,
                req.design_id or session.session_id,
                req.product_id or session.session_id,
                session.pass1_extract,
                session.call_trace,
                session.foil_quad,
            )

    (
        expected_rev,
        foil_bytes,
        foil_mime_type,
        design_id,
        product_id,
        pass1_extract,
        call_trace,
        foil_quad,
    ) = await asyncio.to_thread(_snapshot_for_extract)

    crop_meta = _crop_foil_for_extraction(foil_bytes, foil_mime_type, foil_quad)
    send_bytes = crop_meta[0] if crop_meta is not None else foil_bytes
    send_mime = crop_meta[1] if crop_meta is not None else foil_mime_type

    b64_payload = base64.b64encode(send_bytes).decode("ascii")
    if len(b64_payload) > MAX_EXTRACT_BASE64_CHARS:
        raise HTTPException(
            status_code=413,
            detail="Base64 image payload exceeds maximum allowed size.",
        )

    extract_req = ExtractRequest(
        design_id=design_id,
        product_id=product_id,
        source_authorized=True,
        source_permission=req.source_permission,
        image_base64=b64_payload,
        mime_type=send_mime,
        allow_fallback_neon=req.allow_fallback_neon,
    )
    try:
        ext = await extract(extract_req)
    except VisionError as exc:
        raise map_vision_error(exc) from exc

    if crop_meta is not None:
        _, _, crop_x0, crop_y0, full_w, full_h = crop_meta
        shifted_instances = [
            inst.model_copy(
                update={
                    "polygon": Polygon2D(
                        points=[
                            Point2D(x=p.x + crop_x0, y=p.y + crop_y0)
                            for p in inst.polygon.points
                        ]
                    )
                }
            )
            for inst in ext.instances
        ]
        updated_revision = ext.revision.model_copy(
            update={
                "width": float(full_w),
                "height": float(full_h),
                "artifact_digest": sha256_bytes(foil_bytes),
            }
        )
        ext = ext.model_copy(
            update={
                "revision": updated_revision,
                "instances": shifted_instances,
            }
        )

    issues_joined = " ".join(ext.unresolved_issues).lower()
    is_offline_or_unconfigured = (
        ext.model_used == "offline_manual"
        or "missing_credentials" in issues_joined
        or "cloud_extraction_disabled" in issues_joined
    )

    def _commit_extract() -> dict[str, Any]:
        with session_store.session_lock(session_id):
            if session.session_revision != expected_rev or session.foil_bytes != foil_bytes:
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "Session changed while extraction was in progress. "
                        "Discarded stale result; please re-run extraction."
                    ),
                )
            if is_offline_or_unconfigured:
                session.cloud_status = "extraction_failed"
                session_store.persist_session(session)
                cfg = VisionConfig.from_env(load_dotenv_file=False)
                if not cfg.allow_cloud_extraction:
                    detail = (
                        "Cloud extraction is disabled by environment "
                        "(STRIPLINT_ALLOW_CLOUD_EXTRACTION=false)."
                    )
                elif not cfg.has_api_key():
                    detail = (
                        "Gemini API key is not configured. Set GEMINI_API_KEY "
                        "(or GOOGLE_API_KEY) in .env and restart the server."
                    )
                else:
                    detail = "Cloud extraction could not run due to missing credentials or configuration."
                raise HTTPException(status_code=503, detail=detail)

            if not ext.instances:
                # A failed retry must never erase an earlier usable revision.
                if session.extraction is None or not session.extraction.instances:
                    session.cloud_status = "extraction_failed"
                    session.extraction = None
                    session.ocr_evidence = []
                    session_store.persist_session(session)
                raise _empty_extraction_error(issues_joined)

            session.extraction = ext
            session.cloud_status = "extracted"
            session.ocr_evidence = [
                e.model_dump(mode="json")
                for e in extract_partial_ocr_evidence(
                    ext, pass1_extract=pass1_extract, call_trace=call_trace
                )
            ]
            corners = (
                session.foil_quad["corners_tl_tr_br_bl_px"]
                if session.foil_quad
                else []
            )
            session.out_of_quad_instances = _find_out_of_quad_instances(ext, corners)
            rev = session_store.bump_revision_and_invalidate(session)
            return {
                "session_id": session.session_id,
                "session_revision": rev,
                "extraction": _serialize_extract_with_digest(ext),
                "ocr_evidence": session.ocr_evidence,
                "out_of_quad_instances": session.out_of_quad_instances,
                "smart_review": _compute_smart_review(session),
            }

    return await asyncio.to_thread(_commit_extract)


@photo_router.get("/sessions/{session_id}/ocr-preview/{instance_id}/{variant}")
def get_session_ocr_preview(
    session_id: str,
    instance_id: str,
    variant: str,
    request: Request,
) -> Response:
    session = session_store.get_authorized_session(session_id, request)
    if variant not in PREVIEW_VARIANTS:
        raise HTTPException(status_code=400, detail=f"Unknown preview variant {variant!r}.")
    with session_store.session_lock(session_id):
        if session.source_kind == "synthetic" and session.preset is not None:
            sim = build_canonical_synthetic_simulation(
                preset=session.preset,
                granularity="independent_fields",
            )
            img_bytes, manifest = _get_synthetic_render(session.preset, sim.snapshot)
            occ = next(
                (o for o in manifest.get("occurrences", []) if o["instance_id"] == instance_id),
                None,
            )
            if occ is None:
                raise HTTPException(status_code=404, detail=f"Unknown instance_id {instance_id!r}.")
            poly_px = Polygon2D.model_validate(occ["rendered_polygon_px"])
            foil_rgb = rgb_cache.get_or_decode(img_bytes)
            try:
                previews = generate_deterministic_crop_previews(
                    foil_rgb, poly_px, pad_px=16, scale=4
                )
            except (ValueError, cv2.error) as exc:
                raise HTTPException(
                    status_code=422, detail=sanitize_error_message(str(exc))
                ) from exc
            return Response(content=previews[variant], media_type="image/png")

        ext = session.extraction
        foil_rgb = session.foil_rgb
    if ext is None or foil_rgb is None:
        raise HTTPException(status_code=404, detail="Session has no extraction available.")
    inst = next((i for i in ext.instances if i.instance_id == instance_id), None)
    if inst is None:
        raise HTTPException(status_code=404, detail=f"Unknown instance_id {instance_id!r}.")
    try:
        previews = generate_deterministic_crop_previews(
            foil_rgb, inst.polygon, pad_px=16, scale=4
        )
    except (ValueError, cv2.error) as exc:
        raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc
    return Response(content=previews[variant], media_type="image/png")


@photo_router.get("/sessions/{session_id}/ruler")
def get_session_ruler(session_id: str, request: Request) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    with session_store.session_lock(session_id):
        if session.source_kind == "synthetic" and session.preset is not None:
            return {
                "session_id": session.session_id,
                "status": "synthetic_exact",
                "reliable": True,
                "confidence": 1.0,
                "strip_width_mm": 100.0,
                "strip_height_mm": 40.0,
                "foil_aligned_width_mm": 100.0,
                "foil_aligned_height_mm": 40.0,
                "axes_swapped_for_foil": False,
                "mm_per_px": round(25.4 / 300.0, 6),
                "ruler_orientation": "synthetic_exact",
                "measurement_summary": "Synthetic exact (100.0 × 40.0 mm)",
                "warnings": [],
            }
        return _serialize_ruler_for_ui(session)


@photo_router.get("/sessions/{session_id}/ruler/overlay")
def get_session_ruler_overlay(session_id: str, request: Request) -> Response:
    session = session_store.get_authorized_session(session_id, request)
    with session_store.session_lock(session_id):
        _require_non_synthetic(session, "Ruler overlay")
        ruler_rgb = session.ruler_rgb
        ruler_auto = session.ruler_auto
    if ruler_rgb is None or ruler_auto is None:
        raise HTTPException(status_code=404, detail="Session has no ruler photograph.")
    try:
        overlay = render_ruler_calibration_overlay(ruler_rgb, ruler_auto)
    except (ValueError, cv2.error) as exc:
        raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc
    return Response(content=_encode_png(overlay), media_type="image/png")


@photo_router.post("/sessions/{session_id}/ruler/two-point")
def apply_session_two_point_calibration(
    session_id: str,
    req: TwoPointRequest,
    request: Request,
) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    with session_store.session_lock(session_id):
        _require_non_synthetic(session, "Two-point calibration")
        expected_rev = session.session_revision
        ruler_rgb = session.ruler_rgb
        ruler_auto = session.ruler_auto
        pockets = list(session.pockets)
    if ruler_rgb is None or ruler_auto is None:
        raise HTTPException(status_code=404, detail="Session has no ruler photograph.")
    if len(req.p1_px) != 2 or len(req.p2_px) != 2:
        raise HTTPException(status_code=422, detail="p1_px and p2_px must be [x, y] pairs.")
    p1 = (float(req.p1_px[0]), float(req.p1_px[1]))
    p2 = (float(req.p2_px[0]), float(req.p2_px[1]))
    if not all(math.isfinite(v) for v in (*p1, *p2, float(req.known_distance_mm))):
        raise HTTPException(
            status_code=422,
            detail="p1_px, p2_px, and known_distance_mm must be finite numbers.",
        )
    quad = ruler_auto.strip_quad_px
    if len(quad) != 4:
        raise HTTPException(
            status_code=422,
            detail=(
                "Could not locate the blister strip inside the ruler photograph; "
                "use Known Dimension (W x H mm) manual entry instead."
            ),
        )
    try:
        tp = calibrate_from_two_points(
            p1,
            p2,
            req.known_distance_mm,
            quad,
            front_pockets=pockets if pockets else None,
            image_size_px=(int(ruler_rgb.shape[1]), int(ruler_rgb.shape[0])),
        )
    except (ValueError, CoordinateMappingError) as exc:
        raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc

    with session_store.session_lock(session_id):
        if session.session_revision != expected_rev:
            raise HTTPException(
                status_code=409,
                detail="Session changed during calibration. Please retry.",
            )
        rw, rh = (
            (float(session.rectified_size_px[0]), float(session.rectified_size_px[1]))
            if len(session.rectified_size_px) == 2
            else (1.0, 1.0)
        )
        w_f, h_f, swapped = _align_ruler_dims_to_foil(
            tp.strip_width_mm, tp.strip_height_mm, rw, rh
        )
        ui_dict = {
            **tp.model_dump(mode="json"),
            "session_id": session.session_id,
            "status": "calibrated_two_point",
            "confidence": 0.90,
            "reliable": True,
            "foil_aligned_width_mm": round(w_f, 2),
            "foil_aligned_height_mm": round(h_f, 2),
            "axes_swapped_for_foil": swapped,
            "ruler_orientation": "manual_span",
            "measurement_summary": f"2-point manual ({tp.known_distance_mm:.1f} mm span)",
        }
        session.ruler_custom = ui_dict
        rev = session_store.bump_revision_and_invalidate(session)
        return {**ui_dict, "session_revision": rev}


@photo_router.post("/sessions/{session_id}/ruler/known-dimension")
def apply_session_known_dimension(
    session_id: str,
    req: KnownDimensionRequest,
    request: Request,
) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    _require_non_synthetic(session, "Known-dimension calibration")
    if req.width_mm is None and req.height_mm is None:
        raise HTTPException(
            status_code=422,
            detail="Provide at least one positive width_mm or height_mm value (<= 500 mm).",
        )
    with session_store.session_lock(session_id):
        rw, rh = (
            (float(session.rectified_size_px[0]), float(session.rectified_size_px[1]))
            if len(session.rectified_size_px) == 2
            else (1.5, 1.0)
        )
        foil_ar = rw / max(1e-6, rh)
        try:
            kd = calibrate_from_known_dimension(
                known_width_mm=req.width_mm,
                known_height_mm=req.height_mm,
                strip_aspect_ratio=foil_ar,
            )
        except (ValueError, CoordinateMappingError) as exc:
            raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc

        w_f, h_f, swapped = _align_ruler_dims_to_foil(
            float(kd["strip_width_mm"]),
            float(kd["strip_height_mm"]),
            rw,
            rh,
        )
        summary = (
            f"known W×H ({w_f:.1f} × {h_f:.1f} mm)"
            if req.width_mm is not None and req.height_mm is not None
            else (
                f"known width ({w_f:.1f} mm, height aspect-inferred)"
                if req.width_mm is not None
                else f"known height ({h_f:.1f} mm, width aspect-inferred)"
            )
        )
        ui_dict: dict[str, Any] = {
            **kd,
            "session_id": session.session_id,
            "status": "calibrated_known_dimension",
            "confidence": 1.0 if (req.width_mm and req.height_mm) else 0.85,
            "reliable": True,
            "foil_aligned_width_mm": round(w_f, 2),
            "foil_aligned_height_mm": round(h_f, 2),
            "axes_swapped_for_foil": swapped,
            "ruler_orientation": "manual_known_dimension",
            "measurement_summary": summary,
            "warnings": (
                []
                if (req.width_mm is not None and req.height_mm is not None)
                else ["Unentered axis was inferred provisionally from rectified foil aspect ratio."]
            ),
        }
        session.ruler_custom = ui_dict
        rev = session_store.bump_revision_and_invalidate(session)
        return {**ui_dict, "session_revision": rev}


@photo_router.post("/sessions/{session_id}/geometry/project")
def project_session_geometry(
    session_id: str,
    req: ProjectRequest,
    request: Request,
) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    _require_non_synthetic(session, "Geometry projection")

    with session_store.session_lock(session_id):
        try:
            valid_corners, wr, hr = _validate_rectified_dims(req.foil_corners_tl_tr_br_bl_px)

            reg_payload: dict[str, Any] | None = None
            if not req.pockets:
                proj: list[dict[str, Any]] = []
            elif session.has_front() or req.front_size_px is not None:
                fsize = req.front_size_px or session.front_size_px
                if not fsize or len(fsize) != 2:
                    raise ValueError("front_size_px must be a [width, height] pair.")
                proj, reg = project_pockets_to_foil(
                    req.pockets,
                    (float(fsize[0]), float(fsize[1])),
                    valid_corners,
                    req.transform,
                )
                reg_payload = reg.model_dump(mode="json")
            else:
                proj, wr, hr = _project_pockets_foil_only(
                    req.pockets, req.foil_corners_tl_tr_br_bl_px, req.transform
                )

            adjust_info = _run_partition_and_topology(
                session, proj, wr, hr, adjust_cavities=req.adjust_cavities
            )
            rounded_corners = [[round(float(p[0]), 2), round(float(p[1]), 2)] for p in valid_corners]
            digest = compute_foil_corners_digest(rounded_corners)
            if session.foil_quad is None:
                session.foil_quad = {
                    "corners_tl_tr_br_bl_px": rounded_corners,
                    "physical_outline_px": rounded_corners,
                    "touches_image_border": False,
                    "border_contact_edges": [],
                    "cropped_review_required": False,
                    "boundary_source": "manual_override",
                    "quality_diagnostics": {},
                    "applied_foil_corners_digest": digest,
                }
            else:
                session.foil_quad = {
                    **session.foil_quad,
                    "corners_tl_tr_br_bl_px": rounded_corners,
                    "applied_foil_corners_digest": digest,
                }
            session.default_transform = req.transform
            session.pockets = list(req.pockets)
            session.registration_validation = reg_payload
            session.out_of_quad_instances = _find_out_of_quad_instances(
                session.extraction, rounded_corners
            )
            rev = session_store.bump_revision_and_invalidate(session)
        except (ValueError, CoordinateMappingError, RectificationError, cv2.error) as exc:
            raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc

        return {
            "session_id": session.session_id,
            "session_revision": rev,
            "rectified_size_px": [wr, hr],
            "foil_corners_digest": digest,
            "projected_cavities": session.projected_cavities,
            "registration_validation": session.registration_validation,
            "outline_polygon": session.outline_polygon,
            "cells": session.cells,
            "seam_polylines": session.seam_polylines,
            "topology_validation": session.topology_validation,
            "out_of_quad_instances": session.out_of_quad_instances,
            "seam_adjustment": (
                {
                    "feasible": bool(adjust_info.get("feasible", False)),
                    "adjusted": bool(adjust_info.get("adjusted", False)),
                    "infeasible_seams": list(adjust_info.get("infeasible_seams", [])),
                    "notes": list(adjust_info.get("notes", [])),
                }
                if adjust_info is not None
                else None
            ),
        }


@photo_router.post("/sessions/{session_id}/review")
def save_session_review(
    session_id: str,
    req: SaveReviewRequest,
    request: Request,
) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    _enforce_json_size_limit(req.review_state, "Review")
    with session_store.session_lock(session_id):
        session.saved_review = req.review_state
        rev = session_store.bump_revision_and_invalidate(session)
    return {"saved": True, "session_id": session.session_id, "session_revision": rev}


@photo_router.post("/sessions/{session_id}/audit")
def audit_photo_session(
    session_id: str,
    request: Request,
    req: AuditSessionRequest | None = None,
) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    if session.source_kind == "synthetic" and session.preset is not None:
        try:
            sim = build_canonical_synthetic_simulation(
                preset=session.preset, granularity="independent_fields"
            )
            with _acquire_solve_slot():
                aud = run_audit(
                    AuditRequest(
                        revision=sim.snapshot.revision,
                        geometry=sim.snapshot.geometry,
                        instances=sim.snapshot.instances,
                        process_profile=sim.snapshot.process_profile,
                        plan=sim.plan,
                    )
                )
        except (VerificationDiscrepancyError, ValueError) as exc:
            raise map_engine_error(exc, default_status=422) from exc
        return {
            "session_id": session.session_id,
            "evidence_level": sim.snapshot.revision.evidence_level.value,
            "audit": aud.model_dump(mode="json"),
        }

    bundle_dict = req.bundle if req is not None else None
    if not bundle_dict:
        raise HTTPException(
            status_code=422,
            detail=friendly_error(
                "Formal PHOTO_AUDIT requires explicit human confirmation first.",
                _build_confirmation_checklist(None),
                "Confirmed stage4b.v1 bundle required for real-photo audit.",
            ),
        )
    try:
        with session_store.session_lock(session_id):
            handoff = _run_session_handoff(session, bundle_dict)
        with _acquire_solve_slot():
            result = run_confirmed_offline_audit(handoff)
    except (ReviewerWorkflowError, VerificationDiscrepancyError, ValueError) as exc:
        items = _build_confirmation_checklist(bundle_dict)
        raise HTTPException(
            status_code=422,
            detail=friendly_error(
                f"{len(items)} item(s) require review before running a formal audit."
                if items
                else "Formal audit validation failed.",
                items,
                _extract_error_detail(exc),
            ),
        ) from exc

    return {
        "session_id": session.session_id,
        "evidence_level": handoff.child_revision.evidence_level.value,
        "child_revision_id": handoff.child_revision.revision_id,
        "audit": result.audit_response.model_dump(mode="json"),
        "vision_validation": handoff.vision_validation.model_dump(mode="json"),
        "engine_validation": handoff.engine_validation.model_dump(mode="json"),
    }


@photo_router.post("/sessions/{session_id}/auto-analyze")
def auto_analyze_session(
    session_id: str,
    req: AutoAnalyzeRequest,
    request: Request,
) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    with session_store.session_lock(session_id):
        expected_rev = session.session_revision
        source_kind = session.source_kind
        preset = session.preset
        session_store.invalidate_session_opt_runs(session.session_id)

        if source_kind == "synthetic" and preset is not None:
            sim = build_canonical_synthetic_simulation(
                preset=preset,
                granularity=req.granularity,
            )
            with _acquire_solve_slot():
                res = run_redesign_optimization(
                    sim,
                    mode=req.mode,
                    extra_copies=req.extra_copies,
                    extra_area_mm2=req.extra_area_mm2,
                    target_joint_fraction=req.target_joint_fraction,
                    allow_relocation=req.allow_relocation,
                    protect_floors=req.protect_floors,
                    fixed_sites_only=req.fixed_sites_only,
                )
            events, _, _ = resolve_primary_events_and_weights(
                res.baseline_snapshot.geometry, res.plan
            )
            input_fp = _compute_input_fingerprint(
                session.session_id, expected_rev, req.model_dump(mode="json")
            )
            opt_run_id = session_store.store_opt_run(
                session=session,
                input_fingerprint=input_fp,
                baseline_snapshot=res.baseline_snapshot,
                optimized_snapshot=res.optimized_snapshot,
                plan=res.plan,
            )
            return {
                "session_id": session.session_id,
                "session_revision": expected_rev,
                "stage_statuses": {
                    "boundary": "done",
                    "pockets": "done",
                    "ruler": "done",
                    "align": "done",
                    "ocr": "done",
                    "review": "done",
                    "optimize": "done",
                    "verify": "done" if res.independent_check_passed else "warn",
                },
                "optimization": {
                    "session_id": session.session_id,
                    "session_revision": expected_rev,
                    "opt_run_id": opt_run_id,
                    "input_fingerprint": input_fp,
                    "is_provisional_simulation": False,
                    "synthetic_fixture_allows_full_cell": True,
                    "result": res.model_dump(mode="json"),
                    "fit_warnings": sim.fit_warnings,
                    "anchor_count_by_field": sim.anchor_count_by_field,
                    "event_cells": {e.event_id: list(e.outgoing_cells) for e in events},
                },
            }

        foil_corners = req.foil_corners_tl_tr_br_bl_px or (
            session.foil_quad["corners_tl_tr_br_bl_px"] if session.foil_quad else []
        )
        selected_tf = req.selected_transform or session.default_transform
        pockets = req.pockets if req.pockets is not None else list(session.pockets)
        use_saved_partition = (
            req.pockets is None
            and req.foil_corners_tl_tr_br_bl_px is None
            and bool(session.cells)
            and bool(session.seam_polylines)
            and len(session.rectified_size_px) == 2
        )
        ruler_ui = _serialize_ruler_for_ui(session)
        sr = build_smart_review_summary(
            session.extraction,
            pockets,
            session.foil_quad,
            ocr_evidence=session.ocr_evidence,
            ruler_result=ruler_ui,
            orientation_ranking=session.orientation_ranking,
        )
        ruler_stage = "done" if ruler_ui.get("reliable") else "warn"

        missing = session.extraction is None or not session.extraction.instances
        if session.pii_hold or missing:
            reason_code = (
                "EXCLUDED_PENDING_PII_CONFIRMATION" if session.pii_hold else "EXTRACTION_REQUIRED"
            )
            summary_msg = (
                f"{session.label} OCR & optimization are paused pending PII review."
                if session.pii_hold
                else "No foil extraction is available yet. Run extraction before optimization."
            )
            return {
                "session_id": session.session_id,
                "session_revision": expected_rev,
                "pii_hold": session.pii_hold,
                "extraction_missing": missing,
                "message": summary_msg,
                "ruler_result": ruler_ui,
                "orientation_ranking": session.orientation_ranking,
                "smart_review": sr.model_dump(mode="json"),
                "stage_statuses": {
                    "boundary": "done" if session.foil_quad else "warn",
                    "pockets": "done" if pockets else "warn",
                    "ruler": ruler_stage,
                    "align": "done" if session.has_front() else "warn",
                    "ocr": "warn",
                    "review": "warn",
                    "optimize": "",
                    "verify": "",
                },
                "error_payload": friendly_error(
                    summary_msg,
                    [
                        {
                            "message": (
                                "Upload/inspect geometry and ruler measurements in Stage 1."
                                if session.pii_hold
                                else "Run foil extraction (with source authorization) in Stage 2."
                            ),
                            "action_stage": "detect" if session.pii_hold else "review",
                            "action_target": "frontCanvas" if session.pii_hold else "extractBtn",
                        }
                    ],
                    reason_code,
                ),
                "optimization": None,
            }

        try:
            valid_corners, wr, hr = _validate_rectified_dims(foil_corners)
            if use_saved_partition:
                wr, hr = int(session.rectified_size_px[0]), int(session.rectified_size_px[1])
                outline = _make_rect_outline(wr, hr)
                from shared.schemas.geometry import CellGeometry, SeamPolyline

                cells = [CellGeometry.model_validate(c) for c in session.cells]
                seams = [SeamPolyline.model_validate(s) for s in session.seam_polylines]
            else:
                if session.has_front() and pockets:
                    fsize = session.front_size_px or (
                        (int(session.front_rgb.shape[1]), int(session.front_rgb.shape[0]))
                        if session.front_rgb is not None
                        else None
                    )
                    if not fsize or len(fsize) != 2:
                        raise ValueError("Front image dimensions are missing.")
                    proj, _ = project_pockets_to_foil(
                        pockets,
                        (float(fsize[0]), float(fsize[1])),
                        valid_corners,
                        selected_tf,
                    )
                elif pockets:
                    proj, wr, hr = _project_pockets_foil_only(pockets, foil_corners, selected_tf)
                else:
                    raise ValueError(
                        "At least one pocket must be detected or provided before running auto-analyze."
                    )
                outline = _make_rect_outline(wr, hr)
                centers_rect = [tuple(item["center_foil_rectified_px"]) for item in proj]
                cells, seams = build_grid_or_voronoi_partition(centers_rect, outline)
                cavity_polys = [
                    Polygon2D.model_validate(item["polygon_foil_rectified"]) for item in proj
                ]
                if cavity_polys:
                    adj = adjust_seams_away_from_cavities(cells, seams, cavity_polys, outline)
                    if adj.get("adjusted") and adj.get("cells") is not None:
                        cells = adj["cells"]
                        seams = adj["seams"]
                cells = attach_cavity_keep_outs(cells, cavity_polys)

            w_mm, h_mm, meas_source, parallel_axis = _resolve_active_dimensions(
                session, ruler_ui, wr, hr, req.override_width_mm, req.override_height_mm
            )
            eff_allow_reloc = False if req.fixed_sites_only else req.allow_relocation
            sim = build_provisional_real_photo_simulation(
                strip_id=session.session_id,
                ext=session.extraction,
                strip_width_mm=w_mm,
                strip_height_mm=h_mm,
                cells=cells,
                seams=seams,
                outline=outline,
                measurement_source=meas_source,
                parallel_axis=parallel_axis,
                selected_transform=selected_tf,
                pockets=pockets,
                foil_corners_px=foil_corners,
                ocr_evidence=session.ocr_evidence,
                placement_granularity=req.granularity,
                allow_printing_over_cavities=req.allow_printing_over_cavities,
                allow_relocation_of_existing=eff_allow_reloc,
                pocket_margin_mm=req.pocket_margin_mm,
            )
            if sim.blockers:
                raise ValueError("; ".join(sim.blockers))
            with _acquire_solve_slot():
                res = run_provisional_real_photo_redesign(
                    sim,
                    mode=req.mode,
                    extra_copies=req.extra_copies,
                    extra_area_mm2=req.extra_area_mm2,
                    target_joint_fraction=req.target_joint_fraction,
                    allow_relocation=req.allow_relocation,
                    protect_floors=req.protect_floors,
                    fixed_sites_only=req.fixed_sites_only,
                )
        except (ValueError, CoordinateMappingError, RectificationError, VerificationDiscrepancyError) as exc:
            raise HTTPException(
                status_code=422,
                detail=friendly_error(
                    "Provisional simulation could not finish automatically.",
                    [
                        {
                            "message": (
                                "Verify strip dimensions (mm) and pocket layout before retrying."
                            ),
                            "action_stage": "detect",
                            "action_target": "rulerCard",
                        }
                    ],
                    _extract_error_detail(exc),
                ),
            ) from exc

        events, _, _ = resolve_primary_events_and_weights(res.baseline_snapshot.geometry, res.plan)
        input_fp = _compute_input_fingerprint(
            session.session_id, expected_rev, req.model_dump(mode="json")
        )
        opt_run_id = session_store.store_opt_run(
            session=session,
            input_fingerprint=input_fp,
            baseline_snapshot=res.baseline_snapshot,
            optimized_snapshot=res.optimized_snapshot,
            plan=res.plan,
        )
        return {
            "session_id": session.session_id,
            "session_revision": expected_rev,
            "pii_hold": False,
            "extraction_missing": False,
            "measurement_source": meas_source,
            "strip_width_mm": round(float(w_mm), 2),
            "strip_height_mm": round(float(h_mm), 2),
            "ruler_result": ruler_ui,
            "orientation_ranking": session.orientation_ranking,
            "smart_review": sr.model_dump(mode="json"),
            "stage_statuses": {
                "boundary": "done",
                "pockets": "done",
                "ruler": ruler_stage,
                "align": "done",
                "ocr": "done",
                "review": "warn" if sr.required_actions_count > 0 else "done",
                "optimize": "done",
                "verify": "done" if res.independent_check_passed else "warn",
            },
            "optimization": {
                "session_id": session.session_id,
                "session_revision": expected_rev,
                "opt_run_id": opt_run_id,
                "input_fingerprint": input_fp,
                "is_provisional_simulation": True,
                "result": res.model_dump(mode="json"),
                "fit_warnings": sim.fit_warnings,
                "anchor_count_by_field": sim.anchor_count_by_field,
                "event_cells": {e.event_id: list(e.outgoing_cells) for e in events},
                "assumptions_summary": sim.assumptions_summary,
            },
        }


@photo_router.post("/sessions/{session_id}/optimize")
def optimize_photo_session(
    session_id: str,
    req: OptimizeApiRequest,
    request: Request,
) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    with session_store.session_lock(session_id):
        session_store.invalidate_session_opt_runs(session.session_id)
        try:
            if session.source_kind == "synthetic" and session.preset is not None:
                sim = build_canonical_synthetic_simulation(
                    preset=session.preset,
                    granularity=req.granularity,
                )
            else:
                if not req.bundle or not req.assumptions:
                    items = _build_confirmation_checklist(req.bundle)
                    items.append(
                        {
                            "message": (
                                "Accept the hypothetical simulation assumptions, or click "
                                "Analyze & Optimize for a provisional simulation."
                            ),
                            "action_stage": "optimize",
                            "action_target": "simAcceptAssumptions",
                        }
                    )
                    raise HTTPException(
                        status_code=422,
                        detail=friendly_error(
                            "Formal real-photo optimization needs review confirmations and accepted assumptions.",
                            items,
                            "Real-photo DESIGN_SIMULATION requires both confirmed bundle and accepted hypothetical assumptions.",
                        ),
                    )
                if not req.assumptions.get("assumptions_accepted_by_reviewer"):
                    raise HTTPException(
                        status_code=422,
                        detail=friendly_error(
                            "Accept the hypothetical simulation assumptions before optimizing.",
                            [
                                {
                                    "message": "Check 'I accept these hypothetical assumptions' in Stage 4 OPTIMIZE.",
                                    "action_stage": "optimize",
                                    "action_target": "simAcceptAssumptions",
                                }
                            ],
                            "assumptions_accepted_by_reviewer=False",
                        ),
                    )
                handoff = _run_session_handoff(session, req.bundle)
                eff_allow_reloc = False if req.fixed_sites_only else req.allow_relocation
                a_in = dict(req.assumptions)
                strip_key = (
                    session.local_demo_id
                    if session.source_kind == "local_demo"
                    else session.session_id
                )
                a_in.setdefault("source_strip_id", strip_key)
                a_in.setdefault("source_photo_revision_id", handoff.child_revision.revision_id)
                a_in.setdefault(
                    "source_photo_revision_digest", handoff.child_revision.revision_digest
                )
                a_in.setdefault("allow_printing_over_cavities", req.allow_printing_over_cavities)
                a_in["allow_relocation_of_existing"] = eff_allow_reloc
                if "field_templates" in a_in and isinstance(a_in["field_templates"], list):
                    a_in["field_templates"] = [
                        FieldTemplateAssumptions.model_validate(ft) for ft in a_in["field_templates"]
                    ]
                else:
                    oxs = [p.x for p in handoff.geometry.oriented_outline.points]
                    oys = [p.y for p in handoff.geometry.oriented_outline.points]
                    a_in["field_templates"] = derive_cell_proportional_templates(
                        handoff.geometry.cells,
                        float(a_in.get("strip_width_mm", 85.0)),
                        float(a_in.get("strip_height_mm", 65.0)),
                        max(oxs) - min(oxs),
                        max(oys) - min(oys),
                        printable_margin_mm=float(a_in.get("printable_margin_mm", 1.0)),
                    )
                assumptions = HypotheticalRedesignAssumptions.model_validate(a_in)
                sim = build_design_simulation_snapshot(handoff, assumptions)
                if sim.blockers:
                    raise HTTPException(
                        status_code=422,
                        detail=friendly_error(
                            f"{len(sim.blockers)} simulation blocker(s) prevented optimization.",
                            [
                                {
                                    "message": b,
                                    "action_stage": "optimize",
                                    "action_target": "simAssumptionsBox",
                                }
                                for b in sim.blockers
                            ],
                            f"Simulation blockers: {sim.blockers}",
                        ),
                    )

            with _acquire_solve_slot():
                res = run_redesign_optimization(
                    sim,
                    mode=req.mode,
                    extra_copies=req.extra_copies,
                    extra_area_mm2=req.extra_area_mm2,
                    target_joint_fraction=req.target_joint_fraction,
                    allow_relocation=req.allow_relocation,
                    protect_floors=req.protect_floors,
                    fixed_sites_only=req.fixed_sites_only,
                )
        except HTTPException:
            raise
        except (ReviewerWorkflowError, VerificationDiscrepancyError, ValueError) as exc:
            items = _build_confirmation_checklist(req.bundle) if session.source_kind != "synthetic" else []
            raise HTTPException(
                status_code=422,
                detail=friendly_error(
                    f"{len(items)} item(s) require review before formal optimization."
                    if items
                    else "Optimization request could not be completed.",
                    items,
                    _extract_error_detail(exc),
                ),
            ) from exc

        events, _, _ = resolve_primary_events_and_weights(res.baseline_snapshot.geometry, res.plan)
        input_fp = _compute_input_fingerprint(
            session.session_id, session.session_revision, req.model_dump(mode="json")
        )
        opt_run_id = session_store.store_opt_run(
            session=session,
            input_fingerprint=input_fp,
            baseline_snapshot=res.baseline_snapshot,
            optimized_snapshot=res.optimized_snapshot,
            plan=res.plan,
        )
        return {
            "session_id": session.session_id,
            "session_revision": session.session_revision,
            "opt_run_id": opt_run_id,
            "input_fingerprint": input_fp,
            "is_provisional_simulation": False,
            "synthetic_fixture_allows_full_cell": session.source_kind == "synthetic",
            "result": res.model_dump(mode="json"),
            "fit_warnings": sim.fit_warnings,
            "anchor_count_by_field": sim.anchor_count_by_field,
            "event_cells": {e.event_id: list(e.outgoing_cells) for e in events},
        }


@photo_router.post("/sessions/{session_id}/compare-fragment")
def compare_session_fragment(
    session_id: str,
    req: FragmentCompareRequest,
    request: Request,
) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    if not req.opt_run_id:
        raise HTTPException(
            status_code=409,
            detail=(
                "Missing opt_run_id. Run Optimize for the active session first "
                "(stale comparisons are rejected)."
            ),
        )
    with session_store.session_lock(session_id):
        cached = session_store.get_opt_run(req.opt_run_id)
        if cached is None:
            raise HTTPException(
                status_code=409,
                detail="Optimization run is missing or invalidated. Re-run Optimize.",
            )
        if cached.get("session_id") != session_id:
            raise HTTPException(
                status_code=409,
                detail="Optimization run does not belong to this session.",
            )
        if cached.get("session_revision") != session.session_revision:
            raise HTTPException(
                status_code=409,
                detail="Optimization run is stale for the current session revision. Re-run Optimize.",
            )
        if cached.get("optimized_snapshot") is None:
            raise HTTPException(
                status_code=409,
                detail="This optimization run did not produce an optimized snapshot to compare.",
            )
        base_snap: DesignSnapshot = cached["baseline_snapshot"]
        opt_snap: DesignSnapshot = cached["optimized_snapshot"]
        plan: AuditPlan = cached["plan"]
    try:
        comp = compare_fragment_before_after(
            base_snap, opt_snap, plan, req.outgoing_cells, scenario_id=req.scenario_id
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=sanitize_error_message(str(exc))) from exc
    return comp.model_dump(mode="json")


@photo_router.post("/sessions/{session_id}/export")
def export_session_report(
    session_id: str,
    req: ExportReportRequest,
    request: Request,
) -> dict[str, Any]:
    session = session_store.get_authorized_session(session_id, request)
    _enforce_json_size_limit(req.payload, "Export")
    with session_store.session_lock(session_id):
        sid = session.session_id
        rev = session.session_revision
        src_kind = session.source_kind
        label = session.label
    filename = f"striplint_{sid}_r{rev}_report.json"
    bundle = {
        "schema_version": "striplint.export.v1",
        "session_id": sid,
        "session_revision": rev,
        "source_kind": src_kind,
        "label": label,
        "exported_at_utc": datetime.now(UTC).isoformat(),
        "non_regulatory_audit_only": True,
        "permits_pack_release": False,
        "evidence_note": (
            "Engineering decision-support prototype only. Does not constitute regulatory "
            "approval, clinical advice, manufacturing readiness, or pack release permission."
        ),
        "payload": req.payload,
    }
    return {
        "exported": True,
        "session_id": sid,
        "session_revision": rev,
        "filename": filename,
        "bundle": bundle,
    }
