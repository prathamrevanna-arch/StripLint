"""Contract and invariant tests for StripLint FastAPI mock endpoints."""

from __future__ import annotations

from fastapi.testclient import TestClient

from backend.api.main import app
from shared.schemas.models import AuditPlan

client = TestClient(app)


def test_health_and_cors_preflight() -> None:
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["ready"] is True

    pre = client.options(
        "/audit",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "POST",
        },
    )
    assert pre.status_code == 200
    assert pre.headers.get("access-control-allow-origin") == "http://localhost:5173"


def test_fixture_endpoint_and_404() -> None:
    res = client.get("/fixtures/cg")
    assert res.status_code == 200
    snap = res.json()
    assert snap["design_label"] == "CG"
    assert len(snap["geometry"]["cells"]) == 10

    missing = client.get("/fixtures/nonexistent")
    assert missing.status_code == 404


def test_extract_authorization_and_provenance() -> None:
    denied = client.post(
        "/extract",
        json={
            "design_id": "d1",
            "product_id": "p1",
            "source_authorized": False,
        },
    )
    assert denied.status_code == 403

    ok = client.post(
        "/extract",
        json={
            "design_id": "d1",
            "product_id": "p1",
            "source_authorized": True,
            "allow_fallback_neon": True,
        },
    )
    assert ok.status_code == 200
    data = ok.json()
    assert data["model_used"] == "gemini-4-neon"
    assert data["fallback_triggered"] is True
    assert data["manual_review_required"] is True
    assert len(data["unresolved_issues"]) >= 1


def test_validate_photo_audit_withholds_optimize_and_budget() -> None:
    snap = client.get("/fixtures/cg-photo-triage").json()
    res = client.post(
        "/validate",
        json={
            "revision": snap["revision"],
            "geometry": snap["geometry"],
            "instances": snap["instances"],
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["allowed_evidence_level"] == "photo_audit"
    assert "optimize" in body["withheld_reasons"]
    assert "budget" in body["withheld_reasons"]
    assert body["scale_calibrated"] is False


def test_audit_cg_exact_reference_counts() -> None:
    snap = client.get("/fixtures/cg").json()
    plan = AuditPlan(plan_id="plan-test").model_dump(mode="json")
    res = client.post(
        "/audit",
        json={
            "revision": snap["revision"],
            "geometry": snap["geometry"],
            "instances": snap["instances"],
            "process_profile": snap["process_profile"],
            "plan": plan,
        },
    )
    assert res.status_code == 200
    bundle = res.json()["bundle"]
    assert bundle["population_summary"]["rectangular"]["total_events"] == 44
    assert bundle["population_summary"]["all_connected"]["total_events"] == 274
    assert bundle["population_summary"]["connected_stock"]["total_events"] == 90
    assert bundle["population_summary"]["all_connected"]["outgoing_successes"] == 247
    assert bundle["population_summary"]["all_connected"]["joint_successes"] == 48
    assert bundle["export_restrictions"]["non_regulatory_audit_only"] is True
    assert bundle["export_restrictions"]["permits_pack_release"] is False


def test_replay_matches_report_p12_cg_trace() -> None:
    snap = client.get("/fixtures/cg").json()
    plan = AuditPlan(plan_id="plan-replay").model_dump(mode="json")
    res = client.post(
        "/replay",
        json={
            "revision": snap["revision"],
            "geometry": snap["geometry"],
            "instances": snap["instances"],
            "plan": plan,
            "traces": [
                {
                    "trace_id": "trace-report-p12-CG",
                    "steps": [
                        {
                            "parent_component_cells": list("ABCDEFGHIJ"),
                            "outgoing_cells": ["A", "B", "C"],
                        },
                        {
                            "parent_component_cells": list("DEFGHIJ"),
                            "outgoing_cells": ["F", "G"],
                        },
                        {
                            "parent_component_cells": list("DEHIJ"),
                            "outgoing_cells": ["D", "E", "I", "J"],
                        },
                        {
                            "parent_component_cells": ["H"],
                            "outgoing_cells": ["H"],
                        },
                    ],
                }
            ],
        },
    )
    assert res.status_code == 200
    trace = res.json()["results"][0]
    assert trace["complete_issues"] == 2
    assert trace["joint_proper_splits"] == 1
    assert trace["first_stock_failure_step"] == 2
    assert trace["peak_incomplete_stock_units"] == 5


def test_optimize_and_budget_evidence_gating_and_results() -> None:
    plan = AuditPlan(plan_id="plan-opt", target_joint_fraction=0.35).model_dump(mode="json")
    cg = client.get("/fixtures/cg").json()
    photo = client.get("/fixtures/cg-photo-triage").json()

    blocked_opt = client.post(
        "/optimize",
        json={
            "revision": photo["revision"],
            "geometry": photo["geometry"],
            "instances": photo["instances"],
            "process_profile": cg["process_profile"],
            "plan": plan,
            "audit_digest": "0123456789abcdef",
        },
    )
    assert blocked_opt.status_code == 422

    beg = client.post(
        "/optimize",
        json={
            "revision": cg["revision"],
            "geometry": cg["geometry"],
            "instances": cg["instances"],
            "process_profile": cg["process_profile"],
            "plan": plan,
            "audit_digest": "0123456789abcdef",
            "allow_relocation": True,
        },
    )
    assert beg.status_code == 200
    beg_body = beg.json()
    assert beg_body["solver_status"] == "OPTIMAL"
    assert beg_body["delta"]["candidate_id"] == "BEG"
    assert len(beg_body["delta"]["outgoing_lost_ids"]) == 10
    assert len(beg_body["delta"]["outgoing_gained_ids"]) == 13
    assert len(beg_body["delta"]["joint_lost_ids"]) == 4
    assert len(beg_body["delta"]["joint_gained_ids"]) == 70

    cgj = client.post(
        "/optimize",
        json={
            "revision": cg["revision"],
            "geometry": cg["geometry"],
            "instances": cg["instances"],
            "process_profile": cg["process_profile"],
            "plan": plan,
            "audit_digest": "0123456789abcdef",
            "allow_relocation": False,
        },
    )
    assert cgj.status_code == 200
    assert cgj.json()["delta"]["candidate_id"] == "CGJ"

    bgt = client.post(
        "/budget",
        json={
            "revision": cg["revision"],
            "geometry": cg["geometry"],
            "instances": cg["instances"],
            "process_profile": cg["process_profile"],
            "plan": plan,
            "audit_digest": "0123456789abcdef",
            "target_joint_fraction": 0.35,
            "max_extra_copies": 6,
        },
    )
    assert bgt.status_code == 200
    assert bgt.json()["scarcity_bound"]["max_joint_events_by_count"] == 90
    assert bgt.json()["scarcity_bound"]["rules_out_target"] is True


def test_visual_test_and_immutable_revision_derive() -> None:
    snap = client.get("/fixtures/cg-photo-triage").json()
    vt = client.post(
        "/visual-test",
        json={
            "revision": snap["revision"],
            "geometry": snap["geometry"],
            "instances": snap["instances"],
            "event_ids": ["evt-CG", "evt-CH"],
            "conditions": ["clean", "glare"],
        },
    )
    assert vt.status_code == 200
    assert vt.json()["total_model_calls"] == 4

    target_inst = next(
        i for i in snap["instances"] if i["cell_hint"] == "C" and i["type"] == "EXPIRY"
    )
    derived = client.post(
        "/revisions/derive",
        json={
            "revision": snap["revision"],
            "instances": snap["instances"],
            "instance_id": target_inst["instance_id"],
            "new_raw": "EXP 12/2028",
            "review_state": "confirmed",
            "reviewer": "kesav_review",
        },
    )
    assert derived.status_code == 200
    body = derived.json()
    assert body["invalidated"] is True
    assert body["revision"]["parent_revision_id"] == snap["revision"]["revision_id"]
    assert body["revision"]["revision_id"] != snap["revision"]["revision_id"]
    updated_inst = next(
        i for i in body["instances"] if i["instance_id"] == target_inst["instance_id"]
    )
    assert updated_inst["raw"] == "EXP 12/2028"
    assert updated_inst["original_raw"] == "EXP 12/2?28"
    assert updated_inst["observation_state"] == "visible"
