"""Tests for StripLint's upload-first photo workflow API."""

from __future__ import annotations

import base64
import hashlib
import io
import json
from pathlib import Path
from unittest.mock import AsyncMock

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

from backend.api import photo_workflow as pw
from backend.api.errors import MAX_IMAGE_UPLOAD_BYTES, MAX_JSON_PAYLOAD_BYTES
from backend.api.main import app
from backend.api.photo_workflow import PREVIEW_VARIANTS, AutoAnalyzeRequest
from backend.vision.errors import RectificationError
from backend.vision.pocket_geometry import (
    OrientationCandidateScore,
    OrientationRankingResult,
    PocketDetectionResult,
    PocketProposal,
)
from backend.vision.reviewer_workflow import compute_foil_corners_digest
from shared.schemas.api import ExtractRequest, ExtractResponse
from shared.schemas.enums import (
    EvidenceLevel,
    FieldType,
    ObservationState,
    ReviewState,
)
from shared.schemas.geometry import Point2D, Polygon2D
from shared.schemas.models import Instance, SourceRevision

client = TestClient(app)


@pytest.fixture(autouse=True)
def _clean_session_store() -> None:
    pw.session_store.clear()


def _make_png_bytes(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_foil_png(width: int = 420, height: int = 260) -> bytes:
    img = Image.new("RGB", (width, height), (35, 40, 48))
    draw = ImageDraw.Draw(img)
    draw.rectangle([40, 30, width - 40, height - 30], fill=(215, 220, 228), outline=(180, 185, 195))
    # Printed dark rectangles representing text lines
    draw.rectangle([70, 55, 185, 78], fill=(30, 35, 45))
    draw.rectangle([70, 95, 160, 114], fill=(45, 50, 60))
    draw.rectangle([230, 145, 350, 168], fill=(35, 40, 50))
    draw.rectangle([230, 182, 340, 200], fill=(35, 40, 50))
    return _make_png_bytes(img)


def _make_front_png(width: int = 420, height: int = 260) -> bytes:
    img = Image.new("RGB", (width, height), (30, 35, 42))
    draw = ImageDraw.Draw(img)
    draw.rectangle([40, 30, width - 40, height - 30], fill=(220, 225, 232))
    # 2x3 clear-ish blister domes
    for r in range(2):
        for c in range(3):
            cx = 115 + c * 95
            cy = 90 + r * 80
            draw.ellipse([cx - 26, cy - 22, cx + 26, cy + 22], fill=(165, 175, 190), outline=(90, 95, 105), width=3)
    return _make_png_bytes(img)


def _make_ruler_png(width: int = 420, height: int = 260) -> bytes:
    img = Image.new("RGB", (width, height), (40, 44, 52))
    draw = ImageDraw.Draw(img)
    draw.rectangle([40, 30, width - 40, 190], fill=(215, 220, 228))
    draw.rectangle([30, 200, width - 30, 245], fill=(240, 240, 240))
    for x in range(40, width - 39, 10):
        tick_h = 24 if (x - 40) % 50 == 0 else 14
        draw.line([(x, 200), (x, 200 + tick_h)], fill=(10, 10, 10), width=2)
    return _make_png_bytes(img)


def _make_mock_extract(design_id: str, foil_bytes: bytes) -> ExtractResponse:
    digest = hashlib.sha256(foil_bytes).hexdigest()
    rev = SourceRevision(
        revision_id=f"rev-{design_id}-1",
        design_id=design_id,
        product_id=design_id,
        source_permission="authorized_user_upload",
        artifact_digest=digest,
        evidence_level=EvidenceLevel.PHOTO_AUDIT,
        side="foil_back",
        width=420.0,
        height=260.0,
        unit="px",
        scale_evidence="uncalibrated_image_pixels",
        reviewer="unassigned",
    )
    instances = [
        Instance(
            instance_id="inst-name-1",
            type=FieldType.NAME,
            raw="DemoTab",
            observation_state=ObservationState.VISIBLE,
            review_state=ReviewState.UNREVIEWED,
            polygon=Polygon2D(
                points=[
                    Point2D(x=70.0, y=55.0),
                    Point2D(x=185.0, y=55.0),
                    Point2D(x=185.0, y=78.0),
                    Point2D(x=70.0, y=78.0),
                ]
            ),
        ),
        Instance(
            instance_id="inst-str-1",
            type=FieldType.STRENGTH,
            raw="500 mg",
            observation_state=ObservationState.VISIBLE,
            review_state=ReviewState.UNREVIEWED,
            polygon=Polygon2D(
                points=[
                    Point2D(x=70.0, y=95.0),
                    Point2D(x=160.0, y=95.0),
                    Point2D(x=160.0, y=114.0),
                    Point2D(x=70.0, y=114.0),
                ]
            ),
        ),
        Instance(
            instance_id="inst-bat-1",
            type=FieldType.BATCH,
            raw="LOT1234",
            observation_state=ObservationState.VISIBLE,
            review_state=ReviewState.UNREVIEWED,
            polygon=Polygon2D(
                points=[
                    Point2D(x=230.0, y=145.0),
                    Point2D(x=350.0, y=145.0),
                    Point2D(x=350.0, y=168.0),
                    Point2D(x=230.0, y=168.0),
                ]
            ),
        ),
        Instance(
            instance_id="inst-exp-1",
            type=FieldType.EXPIRY,
            raw="2028-12",
            observation_state=ObservationState.VISIBLE,
            review_state=ReviewState.UNREVIEWED,
            polygon=Polygon2D(
                points=[
                    Point2D(x=230.0, y=182.0),
                    Point2D(x=340.0, y=182.0),
                    Point2D(x=340.0, y=200.0),
                    Point2D(x=230.0, y=200.0),
                ]
            ),
        ),
    ]
    return ExtractResponse(
        revision=rev,
        instances=instances,
        model_used="gemini-helium",
        fallback_triggered=False,
        unresolved_issues=[],
        manual_review_required=False,
    )


def _sample_pockets() -> list[dict]:
    return [
        {
            "pocket_id": "P01",
            "x_front_px": 115.0,
            "y_front_px": 130.0,
            "u_norm": 0.25,
            "v_norm": 0.5,
            "rx_norm": 0.08,
            "ry_norm": 0.14,
            "angle_deg": 0.0,
            "confidence": 0.9,
            "source": "multi_cue_cv",
            "shape_kind": "ellipse",
        },
        {
            "pocket_id": "P02",
            "x_front_px": 210.0,
            "y_front_px": 130.0,
            "u_norm": 0.50,
            "v_norm": 0.5,
            "rx_norm": 0.08,
            "ry_norm": 0.14,
            "angle_deg": 0.0,
            "confidence": 0.9,
            "source": "multi_cue_cv",
            "shape_kind": "ellipse",
        },
        {
            "pocket_id": "P03",
            "x_front_px": 305.0,
            "y_front_px": 130.0,
            "u_norm": 0.75,
            "v_norm": 0.5,
            "rx_norm": 0.08,
            "ry_norm": 0.14,
            "angle_deg": 0.0,
            "confidence": 0.9,
            "source": "multi_cue_cv",
            "shape_kind": "ellipse",
        },
    ]


def test_demos_when_tmp_absent(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(pw, "SAMPLES_DIR", tmp_path / "missing_samples")
    monkeypatch.setattr(pw, "STAGE4_LIVE_DIR", tmp_path / "missing_live")
    r = client.get("/photo/demos")
    assert r.status_code == 200
    body = r.json()
    assert len(body["synthetic_demos"]) == 2
    assert body["local_demos"] == []

    # Missing local demo returns 404
    assert client.post("/photo/sessions/from-demo/strip01").status_code == 404
    # Synthetic demo works
    rs = client.post("/api/photo/sessions/from-demo/synth_cg")
    assert rs.status_code == 200
    assert rs.json()["source_kind"] == "synthetic"
    assert rs.json()["preset"] == "CG"


def test_upload_foil_front_ruler_and_media_endpoints() -> None:
    foil = _make_foil_png()
    front = _make_front_png()
    ruler = _make_ruler_png()
    r = client.post(
        "/photo/sessions",
        files={
            "foil": ("foil.png", foil, "image/png"),
            "front": ("front.png", front, "image/png"),
            "ruler": ("ruler.png", ruler, "image/png"),
        },
        data={"label": "Synthetic Test Strip"},
    )
    assert r.status_code == 200
    s = r.json()
    sid = s["session_id"]
    assert s["session_revision"] == 1
    assert s["has_front"] is True
    assert s["has_ruler"] is True
    assert s["foil_quad"] is not None

    for kind in ("foil", "front", "ruler"):
        rm = client.get(f"/photo/sessions/{sid}/media/{kind}")
        assert rm.status_code == 200
        assert rm.headers["content-type"] == "image/png"
        assert rm.content[:8] == b"\x89PNG\r\n\x1a\n"

    r_warp = client.get(f"/photo/sessions/{sid}/warp?transform=h_flip")
    assert r_warp.status_code == 200
    assert r_warp.headers["content-type"] == "image/png"

    r_rect = client.get(f"/photo/sessions/{sid}/rectified-foil")
    assert r_rect.status_code == 200
    assert r_rect.headers["content-type"] == "image/png"

    r_ruler_ov = client.get(f"/photo/sessions/{sid}/ruler/overlay")
    assert r_ruler_ov.status_code == 200
    assert r_ruler_ov.headers["content-type"] == "image/png"

    # Parity on /api prefix
    assert client.get(f"/api/photo/sessions/{sid}").status_code == 200


def test_foil_only_session_put_front_and_known_dimension() -> None:
    foil = _make_foil_png()
    r = client.post("/photo/sessions", files={"foil": ("foil.png", foil, "image/png")})
    assert r.status_code == 200
    s = r.json()
    sid = s["session_id"]
    assert s["has_front"] is False
    assert s["has_ruler"] is False
    assert s["ruler_summary"]["status"] == "no_ruler_photo"
    assert client.get(f"/photo/sessions/{sid}/warp").status_code == 404

    # Known dimension works WITHOUT a ruler photo
    rk = client.post(
        f"/photo/sessions/{sid}/ruler/known-dimension",
        json={"width_mm": 90.0, "height_mm": 55.0},
    )
    assert rk.status_code == 200
    assert rk.json()["status"] == "calibrated_known_dimension"
    assert rk.json()["reliable"] is True
    assert rk.json()["session_revision"] == 2

    # Upload front photo later via PUT
    rf = client.put(
        f"/photo/sessions/{sid}/media/front",
        files={"file": ("front.png", _make_front_png(), "image/png")},
    )
    assert rf.status_code == 200
    assert rf.json()["has_front"] is True
    assert rf.json()["session_revision"] == 3


def test_upload_rejects_non_image_and_oversized() -> None:
    r_bad = client.post(
        "/photo/sessions",
        files={"foil": ("not_img.txt", b"hello world not an image", "text/plain")},
    )
    assert r_bad.status_code in (400, 415)

    r_big = client.post(
        "/photo/sessions",
        files={"foil": ("big.png", b"\x89PNG\r\n\x1a\n" + b"0" * (MAX_IMAGE_UPLOAD_BYTES + 1), "image/png")},
    )
    assert r_big.status_code == 413


def test_extract_ocr_previews_project_auto_analyze_and_stale_409(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    foil = _make_foil_png()
    r = client.post("/photo/sessions", files={"foil": ("foil.png", foil, "image/png")})
    assert r.status_code == 200
    s = r.json()
    sid = s["session_id"]
    corners = s["foil_quad"]["corners_tl_tr_br_bl_px"]

    # Unauthorized extract rejected with 403
    assert client.post(f"/photo/sessions/{sid}/extract", json={"source_authorized": False}).status_code == 403

    # Mock extract returning deterministic instances matching session foil bytes digest
    session_obj = pw.session_store.get_session(sid)
    mock_resp = _make_mock_extract(sid, session_obj.foil_bytes)
    monkeypatch.setattr("backend.api.photo_workflow.extract", AsyncMock(return_value=mock_resp))

    r_ext = client.post(f"/photo/sessions/{sid}/extract", json={"source_authorized": True})
    assert r_ext.status_code == 200
    ext_body = r_ext.json()
    assert ext_body["session_revision"] == 2
    assert len(ext_body["ocr_evidence"]) == 4

    # All 7 OCR preview variants return PNG bytes; unknown variant returns 400
    for variant in sorted(PREVIEW_VARIANTS):
        rp = client.get(f"/photo/sessions/{sid}/ocr-preview/inst-name-1/{variant}")
        assert rp.status_code == 200
        assert rp.headers["content-type"] == "image/png"
    assert client.get(f"/photo/sessions/{sid}/ocr-preview/inst-name-1/unknown").status_code == 400

    # Set known physical size & project 3 pockets (foil-only!)
    assert (
        client.post(
            f"/photo/sessions/{sid}/ruler/known-dimension",
            json={"width_mm": 90.0, "height_mm": 55.0},
        ).status_code
        == 200
    )
    r_proj = client.post(
        f"/photo/sessions/{sid}/geometry/project",
        json={
            "foil_corners_tl_tr_br_bl_px": corners,
            "transform": "0deg",
            "pockets": _sample_pockets(),
            "adjust_cavities": False,
        },
    )
    assert r_proj.status_code == 200
    proj_body = r_proj.json()
    assert len(proj_body["cells"]) == 3
    assert proj_body["session_revision"] == 4

    # Run auto-analyze -> returns opt_run_id
    r_aa = client.post(
        f"/photo/sessions/{sid}/auto-analyze",
        json={"mode": "additional_budget", "extra_copies": 1, "granularity": "independent_fields"},
    )
    assert r_aa.status_code == 200
    aa_body = r_aa.json()
    assert aa_body["optimization"] is not None
    opt_run_id = aa_body["optimization"]["opt_run_id"]
    event_cells = aa_body["optimization"]["event_cells"]
    first_cells = next(iter(event_cells.values()))

    # Compare fragment succeeds with fresh opt_run_id
    r_cmp = client.post(
        f"/photo/sessions/{sid}/compare-fragment",
        json={"opt_run_id": opt_run_id, "outgoing_cells": first_cells},
    )
    assert r_cmp.status_code == 200

    # Stale/missing/cross-session guards -> 409
    assert (
        client.post(
            f"/photo/sessions/{sid}/compare-fragment",
            json={"outgoing_cells": first_cells},
        ).status_code
        == 409
    )
    assert (
        client.post(
            f"/photo/sessions/{sid}/compare-fragment",
            json={"opt_run_id": "run-000000000000", "outgoing_cells": first_cells},
        ).status_code
        == 409
    )

    # Create a second session for cross-session check
    sid2 = client.post("/photo/sessions/from-demo/synth_cg").json()["session_id"]
    assert (
        client.post(
            f"/photo/sessions/{sid2}/compare-fragment",
            json={"opt_run_id": opt_run_id, "outgoing_cells": first_cells},
        ).status_code
        == 409
    )

    # Saving review invalidates opt_run_id -> 409
    r_rev = client.post(
        f"/photo/sessions/{sid}/review",
        json={"review_state": {"reviewer": "tester", "notes": "checked"}},
    )
    assert r_rev.status_code == 200
    assert (
        client.post(
            f"/photo/sessions/{sid}/compare-fragment",
            json={"opt_run_id": opt_run_id, "outgoing_cells": first_cells},
        ).status_code
        == 409
    )

    # Re-run auto-analyze, then geometry edit invalidates opt_run_id -> 409
    r_aa2 = client.post(
        f"/photo/sessions/{sid}/auto-analyze",
        json={"mode": "additional_budget", "extra_copies": 1, "granularity": "independent_fields"},
    )
    opt_run_id_2 = r_aa2.json()["optimization"]["opt_run_id"]
    assert (
        client.post(
            f"/photo/sessions/{sid}/geometry/project",
            json={
                "foil_corners_tl_tr_br_bl_px": corners,
                "transform": "0deg",
                "pockets": _sample_pockets(),
            },
        ).status_code
        == 200
    )
    assert (
        client.post(
            f"/photo/sessions/{sid}/compare-fragment",
            json={"opt_run_id": opt_run_id_2, "outgoing_cells": first_cells},
        ).status_code
        == 409
    )


def test_unconfirmed_audit_optimize_422_and_export_safety_flags() -> None:
    foil = _make_foil_png()
    sid = client.post("/photo/sessions", files={"foil": ("foil.png", foil, "image/png")}).json()["session_id"]

    r_aud = client.post(f"/photo/sessions/{sid}/audit", json={})
    assert r_aud.status_code == 422
    assert r_aud.json()["detail"]["items"]

    r_opt = client.post(f"/photo/sessions/{sid}/optimize", json={"mode": "fixed_budget"})
    assert r_opt.status_code == 422
    assert r_opt.json()["detail"]["items"]

    # Export returns non-regulatory flags and enforces 2 MB cap
    r_exp = client.post(f"/photo/sessions/{sid}/export", json={"payload": {"note": "demo"}})
    assert r_exp.status_code == 200
    bundle = r_exp.json()["bundle"]
    assert bundle["non_regulatory_audit_only"] is True
    assert bundle["permits_pack_release"] is False

    r_exp_big = client.post(
        f"/photo/sessions/{sid}/export",
        json={"payload": {"blob": "x" * (MAX_JSON_PAYLOAD_BYTES + 10)}},
    )
    assert r_exp_big.status_code == 413


def test_geometry_project_empty_pockets_is_graceful() -> None:
    foil = _make_foil_png()
    s = client.post("/photo/sessions", files={"foil": ("foil.png", foil, "image/png")}).json()
    sid = s["session_id"]
    corners = s["foil_quad"]["corners_tl_tr_br_bl_px"]

    r = client.post(
        f"/photo/sessions/{sid}/geometry/project",
        json={"foil_corners_tl_tr_br_bl_px": corners, "transform": "0deg", "pockets": []},
    )
    assert r.status_code == 200
    assert r.json()["cells"] == []
    assert r.json()["seam_polylines"] == []
    assert np.isfinite(r.json()["rectified_size_px"][0])


def _make_foil_jpeg(width: int = 420, height: int = 260) -> bytes:
    img = Image.new("RGB", (width, height), (35, 40, 48))
    draw = ImageDraw.Draw(img)
    draw.rectangle([40, 30, width - 40, height - 30], fill=(215, 220, 228), outline=(180, 185, 195))
    draw.rectangle([70, 55, 185, 78], fill=(30, 35, 45))
    draw.rectangle([70, 95, 160, 114], fill=(45, 50, 60))
    draw.rectangle([230, 145, 350, 168], fill=(35, 40, 50))
    draw.rectangle([230, 182, 340, 200], fill=(35, 40, 50))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=92)
    return buf.getvalue()


def test_jpeg_upload_extract_confirmed_audit_and_optimize(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    jpeg_bytes = _make_foil_jpeg()
    r = client.post("/photo/sessions", files={"foil": ("foil.jpg", jpeg_bytes, "image/jpeg")})
    assert r.status_code == 200
    s = r.json()
    sid = s["session_id"]
    assert s["sample_id"] == sid
    assert s["local_demo_id"] is None
    corners = s["foil_quad"]["corners_tl_tr_br_bl_px"]

    received: dict[str, object] = {}

    async def fake_extract(req: ExtractRequest) -> ExtractResponse:
        assert req.mime_type == "image/jpeg"
        raw = base64.b64decode(req.image_base64 or "")
        received["bytes"] = raw
        return _make_mock_extract(sid, raw)

    monkeypatch.setattr("backend.api.photo_workflow.extract", fake_extract)

    r_ext = client.post(f"/photo/sessions/{sid}/extract", json={"source_authorized": True})
    assert r_ext.status_code == 200
    ext = r_ext.json()["extraction"]
    session_obj = pw.session_store.get_session(sid)
    # Extraction sends a padded foil_quad crop when the foil occupies <92% of frame,
    # while preserving the full foil artifact_digest for reviewer handoff validation.
    assert ext["revision"]["artifact_digest"] == hashlib.sha256(session_obj.foil_bytes).hexdigest()
    sent_img = Image.open(io.BytesIO(received["bytes"]))  # type: ignore[arg-type]
    assert sent_img.format == "JPEG"
    assert sent_img.width <= session_obj.foil_size_px[0]
    assert sent_img.height <= session_obj.foil_size_px[1]
    assert ext["revision"]["artifact_digest"] == hashlib.sha256(session_obj.foil_bytes).hexdigest()

    # Project 3 pockets in foil-only space
    r_proj = client.post(
        f"/photo/sessions/{sid}/geometry/project",
        json={
            "foil_corners_tl_tr_br_bl_px": corners,
            "transform": "0deg",
            "pockets": _sample_pockets(),
        },
    )
    assert r_proj.status_code == 200
    proj = r_proj.json()
    digest = compute_foil_corners_digest(corners)

    # Build a confirmed stage4b.v1 bundle matching the session's revision/digest/geometry
    inst_confirmations = [
        {
            "confirmed": True,
            "coordinate_frame": "foil_image",
            "applied_foil_corners_digest": digest,
            "instance_id": inst["instance_id"],
            "type": inst["type"],
            "original_raw": inst["raw"],
            "raw": inst["raw"],
            "observation_state": inst["observation_state"],
            "review_state": "confirmed",
            "polygon": inst["polygon"],
        }
        for inst in ext["instances"]
    ]
    pocket_items = [
        {
            **p,
            "confirmed": True,
        }
        for p in _sample_pockets()
    ]
    bundle = {
        "schema_version": "stage4b.v1",
        "status": "CONFIRMED",
        "strip_id": sid,
        "human_confirmation_required": True,
        "confirmed": True,
        "reviewer": "qa-engineer",
        "source_revision_id": ext["revision"]["revision_id"],
        "source_revision_digest": ext["revision"]["revision_digest"],
        "source_artifact_digest": ext["revision"]["artifact_digest"],
        "foil_rectification_proposal": {
            "confirmed": True,
            "corners_tl_tr_br_bl_px": corners,
            "applied_foil_corners_digest": digest,
            "unit": "px",
            "scale_calibrated": False,
        },
        "orientation_correspondence": {
            "confirmed": True,
            "selected_transform": "0deg",
            "mirror_verified": True,
        },
        "pocket_proposals": {
            "confirmed": True,
            "items": pocket_items,
        },
        "cell_partition_proposal": {
            "confirmed": True,
            "status": "CONFIRMED",
            "partition_mode": "voronoi_from_front_pockets",
            "geometry_id": f"geom-{sid}",
            "unit": "px",
            "path_policy": "unrestricted_shared_edge",
            "applied_transform": "0deg",
            "applied_foil_corners_digest": digest,
            "outline_polygon": proj["outline_polygon"],
            "cells": proj["cells"],
            "seam_polylines": proj["seam_polylines"],
            "topology_validation": proj["topology_validation"],
        },
        "instance_confirmations": inst_confirmations,
    }

    r_aud = client.post(f"/photo/sessions/{sid}/audit", json={"bundle": bundle})
    assert r_aud.status_code == 200, r_aud.text
    assert r_aud.json()["evidence_level"] == "photo_audit"

    r_opt = client.post(
        f"/photo/sessions/{sid}/optimize",
        json={
            "mode": "additional_budget",
            "granularity": "independent_fields",
            "extra_copies": 1,
            "bundle": bundle,
            "assumptions": {
                "strip_width_mm": 90.0,
                "strip_height_mm": 55.0,
                "printable_margin_mm": 1.0,
                "assumptions_accepted_by_reviewer": True,
            },
        },
    )
    assert r_opt.status_code == 200, r_opt.text
    assert r_opt.json()["opt_run_id"].startswith("run-")


def test_extract_toctou_returns_409_and_does_not_overwrite(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    foil = _make_foil_png()
    sid = client.post("/photo/sessions", files={"foil": ("foil.png", foil, "image/png")}).json()["session_id"]

    async def mutating_extract(req: ExtractRequest) -> ExtractResponse:
        session = pw.session_store.get_session(sid)
        with pw.session_store.lock():
            session.foil_bytes = foil + b"mutated"
            pw.session_store.bump_revision_and_invalidate(session)
        return _make_mock_extract(sid, foil)

    monkeypatch.setattr("backend.api.photo_workflow.extract", mutating_extract)
    r = client.post(f"/photo/sessions/{sid}/extract", json={"source_authorized": True})
    assert r.status_code == 409
    assert pw.session_store.get_session(sid).extraction is None


def test_replace_media_failure_is_atomic(monkeypatch: pytest.MonkeyPatch) -> None:
    foil = _make_foil_png()
    s = client.post("/photo/sessions", files={"foil": ("foil.png", foil, "image/png")}).json()
    sid = s["session_id"]
    orig_rev = s["session_revision"]
    orig_quad = s["foil_quad"]
    orig_bytes = pw.session_store.get_session(sid).foil_bytes

    def fail_detect(_rgb: np.ndarray):
        raise RectificationError("Simulated quad failure.")

    monkeypatch.setattr(pw, "detect_strip_quad", fail_detect)
    r = client.put(
        f"/photo/sessions/{sid}/media/foil",
        files={"file": ("new_foil.png", _make_foil_png(440, 280), "image/png")},
    )
    assert r.status_code == 422
    after = pw.session_store.get_session(sid)
    assert after.session_revision == orig_rev
    assert after.foil_bytes == orig_bytes
    assert after.foil_quad == orig_quad


def test_rectified_pixel_budget_and_removed_front_corners_field() -> None:
    assert "front_corners_tl_tr_br_bl_px" not in AutoAnalyzeRequest.model_fields

    foil = _make_foil_png()
    sid = client.post("/photo/sessions", files={"foil": ("foil.png", foil, "image/png")}).json()["session_id"]

    # 5000x5000 = 25,000,000 > 24,000,000 pixel cap (each side <= 6000)
    big_quad = [[0.0, 0.0], [5000.0, 0.0], [5000.0, 5000.0], [0.0, 5000.0]]
    r_rect = client.get(
        f"/photo/sessions/{sid}/rectified-foil",
        params={"foil_corners": json.dumps(big_quad)},
    )
    assert r_rect.status_code == 422

    r_proj = client.post(
        f"/photo/sessions/{sid}/geometry/project",
        json={"foil_corners_tl_tr_br_bl_px": big_quad, "transform": "0deg", "pockets": []},
    )
    assert r_proj.status_code == 422


def _make_2x5_pockets() -> list[dict]:
    pockets: list[dict] = []
    idx = 1
    for row in range(2):
        v = 0.30 if row == 0 else 0.70
        for col in range(5):
            u = 0.12 + col * 0.19
            pockets.append(
                {
                    "pocket_id": f"P{idx:02d}",
                    "x_front_px": round(u * 420.0, 1),
                    "y_front_px": round(v * 260.0, 1),
                    "u_norm": round(u, 4),
                    "v_norm": round(v, 4),
                    "rx_norm": 0.055,
                    "ry_norm": 0.10,
                    "angle_deg": 0.0,
                    "confidence": 0.95,
                    "source": "multi_cue_cv",
                    "shape_kind": "ellipse",
                }
            )
            idx += 1
    return pockets


def test_demos_gemini_readiness_flags_without_leaking_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dummy_key = "AIzaDummySecretValueForUnitTest987654"

    # Case 1: key unset, cloud enabled -> gemini_configured=False, cloud_extraction_enabled=True
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setenv("STRIPLINT_ALLOW_CLOUD_EXTRACTION", "true")
    r1 = client.get("/photo/demos")
    assert r1.status_code == 200
    assert r1.json()["gemini_configured"] is False
    assert r1.json()["cloud_extraction_enabled"] is True

    # Case 2: key set, cloud enabled -> gemini_configured=True, key never leaked
    monkeypatch.setenv("GEMINI_API_KEY", dummy_key)
    monkeypatch.setenv("STRIPLINT_ALLOW_CLOUD_EXTRACTION", "true")
    r2 = client.get("/photo/demos")
    assert r2.status_code == 200
    assert r2.json()["gemini_configured"] is True
    assert r2.json()["cloud_extraction_enabled"] is True
    assert dummy_key not in r2.text

    # Case 3: key set, cloud disabled -> gemini_configured=False, cloud_extraction_enabled=False
    monkeypatch.setenv("GEMINI_API_KEY", dummy_key)
    monkeypatch.setenv("STRIPLINT_ALLOW_CLOUD_EXTRACTION", "false")
    r3 = client.get("/photo/demos")
    assert r3.status_code == 200
    assert r3.json()["gemini_configured"] is False
    assert r3.json()["cloud_extraction_enabled"] is False
    assert dummy_key not in r3.text


def test_foil_only_default_transform_2x5_grid_auto_analyze_and_compare(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    foil = _make_foil_png()
    r = client.post("/photo/sessions", files={"foil": ("foil.png", foil, "image/png")})
    assert r.status_code == 200
    s = r.json()
    sid = s["session_id"]
    assert s["has_front"] is False
    assert s["default_transform"] == "0deg"
    corners = s["foil_quad"]["corners_tl_tr_br_bl_px"]

    # Replacing foil on a foil-only session keeps default_transform == "0deg"
    r_rep = client.put(
        f"/photo/sessions/{sid}/media/foil",
        files={"file": ("foil2.png", _make_foil_png(), "image/png")},
    )
    assert r_rep.status_code == 200
    assert r_rep.json()["default_transform"] == "0deg"
    corners = r_rep.json()["foil_quad"]["corners_tl_tr_br_bl_px"]

    # Project 2x5 grid using session default_transform ("0deg") -> 10 cells, 13 seams, unmirrored
    pockets = _make_2x5_pockets()
    r_proj = client.post(
        f"/photo/sessions/{sid}/geometry/project",
        json={
            "foil_corners_tl_tr_br_bl_px": corners,
            "transform": r_rep.json()["default_transform"],
            "pockets": pockets,
            "adjust_cavities": False,
        },
    )
    assert r_proj.status_code == 200
    proj = r_proj.json()
    assert len(proj["cells"]) == 10
    assert len(proj["seam_polylines"]) == 13
    wr = proj["rectified_size_px"][0]
    p01_x = proj["projected_cavities"][0]["center_foil_rectified_px"][0]
    p05_x = proj["projected_cavities"][4]["center_foil_rectified_px"][0]
    assert p01_x < wr / 2.0 < p05_x

    # Mock extract -> run /extract -> run /auto-analyze -> run /compare-fragment
    session_obj = pw.session_store.get_session(sid)
    mock_resp = _make_mock_extract(sid, session_obj.foil_bytes)
    monkeypatch.setattr("backend.api.photo_workflow.extract", AsyncMock(return_value=mock_resp))

    r_ext = client.post(f"/photo/sessions/{sid}/extract", json={"source_authorized": True})
    assert r_ext.status_code == 200

    r_aa = client.post(
        f"/photo/sessions/{sid}/auto-analyze",
        json={"mode": "additional_budget", "extra_copies": 1, "granularity": "independent_fields"},
    )
    assert r_aa.status_code == 200, r_aa.text
    opt = r_aa.json()["optimization"]
    assert opt is not None
    assert opt["opt_run_id"].startswith("run-")
    assert opt["result"]["independent_check_passed"] is True

    first_cells = next(iter(opt["event_cells"].values()))
    r_cmp = client.post(
        f"/photo/sessions/{sid}/compare-fragment",
        json={"opt_run_id": opt["opt_run_id"], "outgoing_cells": first_cells},
    )
    assert r_cmp.status_code == 200, r_cmp.text


def test_put_front_on_foil_only_updates_default_transform_from_ranking(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    foil = _make_foil_png()
    r = client.post("/photo/sessions", files={"foil": ("foil.png", foil, "image/png")})
    assert r.status_code == 200
    s = r.json()
    sid = s["session_id"]
    assert s["default_transform"] == "0deg"
    assert s["orientation_ranking"] is None

    def _fake_detect_pockets(_front_rgb: np.ndarray, front_quad: object) -> PocketDetectionResult:
        return PocketDetectionResult(
            strip_quad=front_quad,  # type: ignore[arg-type]
            front_rectified_size=(340, 200),
            proposals=[PocketProposal.model_validate(p) for p in _sample_pockets()],
            rejected_candidates_count=0,
            diagnostics={"source": "test_stub"},
        )

    def _fake_rank(*_args: object, **_kwargs: object) -> OrientationRankingResult:
        return OrientationRankingResult(
            recommended_transform="h_flip",
            candidates=[
                OrientationCandidateScore(
                    transform="h_flip",
                    total_score=0.91,
                    aspect_score=1.0,
                    reflection_prior=0.9,
                    containment_score=0.9,
                    embossing_corr_score=0.8,
                    asymmetry_score=0.8,
                )
            ],
            score_gap_top2=0.25,
            ambiguous=False,
            requires_user_choice=False,
        )

    monkeypatch.setattr(pw, "detect_pocket_proposals", _fake_detect_pockets)
    monkeypatch.setattr(pw, "rank_front_to_foil_orientations", _fake_rank)

    rf = client.put(
        f"/photo/sessions/{sid}/media/front",
        files={"file": ("front.png", _make_front_png(), "image/png")},
    )
    assert rf.status_code == 200
    body = rf.json()
    assert body["has_front"] is True
    assert body["orientation_ranking"] is not None
    assert body["default_transform"] == "h_flip"
    assert body["default_transform"] == body["orientation_ranking"]["recommended_transform"]
    assert len(body["cells"]) == 3
    wr = body["rectified_size_px"][0]
    p01_x = body["projected_cavities"][0]["center_foil_rectified_px"][0]
    assert p01_x > wr / 2.0  # h_flip mirrors u=0.25 to 0.75


def test_single_file_over_10_mib_rejected_on_multipart_sessions() -> None:
    oversized_single = b"\x89PNG\r\n\x1a\n" + b"0" * (MAX_IMAGE_UPLOAD_BYTES + 1)
    r = client.post(
        "/photo/sessions",
        files={"foil": ("big.png", oversized_single, "image/png")},
    )
    assert r.status_code == 413
    assert "uploaded image exceeds" in r.json()["detail"].lower()



@pytest.mark.parametrize(
    ("issue", "status", "hint"),
    [
        ("Pass 1 operational error (permission_denied): API_KEY_INVALID private-detail", 503, "credential"),
        ("Pass 1 operational error (quota_exhausted): private-detail", 429, "quota"),
        ("Pass 1 operational error (timeout): private-detail", 504, "timed out"),
        ("No labels visible", 422, "printed foil"),
    ],
)
def test_empty_extraction_cannot_produce_placeholder_report(
    monkeypatch: pytest.MonkeyPatch, issue: str, status: int, hint: str
) -> None:
    upload = client.post("/photo/sessions", files={"foil": ("foil.png", _make_foil_png(), "image/png")})
    sid = upload.json()["session_id"]
    path = f"/photo/sessions/{sid}"
    session = pw.session_store.get_session(sid)
    good = _make_mock_extract(sid, session.foil_bytes)
    empty = good.model_copy(update={"instances": [], "unresolved_issues": [issue]})
    fake = AsyncMock(side_effect=[empty, good])
    monkeypatch.setattr(pw, "extract", fake)
    failed = client.post(path + "/extract", json={"source_authorized": True})
    assert failed.status_code == status
    assert hint in failed.json()["detail"]
    assert "private-detail" not in failed.text
    assert client.get(path).json()["cloud_status"] == "extraction_failed"
    assert client.get(path).json()["extraction"] is None

    # Sessions saved by the previous release may still contain an empty response.
    session = pw.session_store.get_session(sid)
    session.extraction = empty
    session.cloud_status = "extracted"
    pw.session_store.persist_session(session)
    assert client.get(path).json()["extraction"] is None
    analysis = client.post(path + "/auto-analyze", json={})
    assert analysis.status_code == 200
    assert analysis.json()["extraction_missing"]
    assert not analysis.json().get("optimization")
    retry = client.post(path + "/extract", json={"source_authorized": True})
    assert retry.status_code == 200
    assert retry.json()["ocr_evidence"]
    assert client.get(path).json()["cloud_status"] == "extracted"

