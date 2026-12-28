# StripLint Frontend, 3D Assets, and FastAPI Mock Plan

This document specifies the implementation plan for `backend/api/` and `frontend/`. It does not replace the root `plan.md`.

## 1. Visual Direction ("Clinical Editorial")

The interface pairs glossy crimson-and-white pharmaceutical capsule photography with a dark editorial layout inspired by `frontend/design-refs/`.

| Token | Value | Purpose |
| :--- | :--- | :--- |
| `--color-obsidian` | `#0B0D0E` | Primary page and stage background |
| `--color-surface` | `#121517` | Elevated cards and right telemetry panel |
| `--color-surface-raised` | `#181C1F` | Controls, interactive cells, table hover |
| `--color-ceramic` | `#F2F4F5` | Primary ink and white capsule body |
| `--color-muted` | `#9CA8AE` | Secondary captions and metadata |
| `--color-crimson` | `#C81E2B` | Primary CTAs and capsule cap |
| `--color-crimson-bright` | `#E63946` | Missing fields, severed seams, regressions |
| `--color-petrol` | `#0E4D54` | Deep ambient atmospheric gradient |
| `--color-teal` | `#4A8B92` | Preserved fields and surviving packets |
| `--color-teal-bright` | `#6BB4BC` | Active borders and key data callouts |
| `--color-amber` | `#D4A14A` | Unresolved `UNKNOWN` outcomes and triage alerts |

Typography uses three font families loaded from Google Fonts with `display=swap`:
- `Instrument Serif` for editorial display headings.
- `Inter` for interface copy, tables, and controls.
- `JetBrains Mono` with `tabular-nums` for metrics, digests, cell IDs, and API routes.

## 2. Blender 3D Asset Pipeline

Blender 5.3.1 runs live over MCP on `localhost:9876`. Reproducible scripts live in `frontend/scripts/` and write Draco-compressed GLBs to `frontend/public/models/`.

| Asset | Sub-meshes | Material and Geometry Notes |
| :--- | :--- | :--- |
| `hero_capsule.glb` | `Capsule_Crimson_Cap`, `Capsule_White_Body` | Smooth-shaded interlocking capsule halves; `Coat Weight = 1.0`, roughness `0.10` (cap) and `0.12` (body). |
| `blister_strip.glb` | `Blister_Pocket_01` to `10`, `Foil_Back_01` to `10`, `Capsule_Inside_01` to `10` | Modular 2x5 pack centered at origin with per-cell origins for independent tear and fan animations. |

Local Three.js Draco decoders (`draco_decoder.js`, `draco_decoder.wasm`, `draco_wasm_wrapper.js`) are copied into `frontend/public/draco/` so `useGLTF(url, '/draco/')` loads offline with no external CDN calls.

## 3. FastAPI Mock Backend (`backend/api/`)

The mock service implements all 8 endpoints from `shared/schemas/api.py` using FastAPI and Pydantic v2 with CORS enabled for Vite (`http://localhost:5173`, `http://127.0.0.1:5173`, `http://localhost:4173`, and `STRIPLINT_CORS_ORIGINS`).

| Route | Behavior |
| :--- | :--- |
| `GET /health` | Returns `HealthResponse`. |
| `POST /extract` | Enforces `source_authorized=true` (HTTP 403 otherwise) and 10 MB payload limit. Simulates `gemini-helium` extraction and `gemini-4-neon` retry with `UNKNOWN` issues for glare crops. |
| `POST /validate` | Computes `revision_digest`, checks conflicting values per `FieldType`, and returns allowed operations and withheld reasons based on `EvidenceLevel`. |
| `POST /audit` | Returns `shared/schemas/fixtures/mock_audit_cg_bundle.json` for `CG`, and matching canonical bundles for `CGJ`, `BEG`, and `cg-photo-triage`. |
| `POST /replay` | Runs BFS connected-component replay over `geometry.neighbor_pairs` to evaluate every step and report `peak_incomplete_stock_units` without double-counting. |
| `POST /optimize` | Rejects `photo_audit` revisions (HTTP 422). Returns `BEG` when `allow_relocation=true` and `CGJ` when `allow_relocation=false`. |
| `POST /budget` | Rejects `photo_audit` revisions (HTTP 422). Returns scarcity bounds (`90/274` two-packet ceiling, `0/274` one-copy expiry) and nondominated frontier points. |
| `POST /visual-test` | Returns deterministic mock blind fragment trials and `2x2` geometry versus recognition matrix counts. |

Three helper routes support UI bootstrap and revision control:
- `GET /fixtures/{name}` returns `cg`, `cgj`, `beg`, or `cg-photo-triage`.
- `POST /revisions/derive` creates an immutable child `SourceRevision` linked by `parent_revision_id`, preserving `original_raw` and invalidating downstream scores.
- `POST /export` validates and returns a portable `ResultBundle` with mandatory `ExportRestrictions`.

## 4. Frontend Architecture (`frontend/`)

All StripLint contract types are imported directly from `shared/schemas/generated/striplint.d.ts` via the `@shared-schemas` alias. No duplicate schema interfaces exist in `frontend/src/`.

### Landing Page
- `FloatingPillNav.tsx`: Fixed pill navigation with StripLint wordmark, anchor links, and workspace CTA.
- `HeroSection.tsx`: Obsidian-to-petrol hero with `hero_capsule.glb` inside a frosted glass reticle and mouse parallax.
- `StripApertureSection.tsx`: GSAP `ScrollTrigger` aperture reveal of `blister_strip.glb` paired with `44`, `274`, and `90` separation population counts.
- `KeyPillarsDiamond.tsx`: Rotated diamond viewport showing four interactive fragmentation states by fanning `blister_strip.glb` sub-meshes.
- `LifecycleStepper.tsx`: Sticky left stage telemetry panel paired with scrolling cards for Acquire, Confirm, Audit, Compare, and Verify.
- `ClinicalAuditTable.tsx`: Comparison table for `CG`, `CH`, `DG`, `CGJ`, and `BEG` with floor status, regression notes, per-row workspace launch, and non-regulatory disclaimer footer.

### Review Workspace (65% / 35% Split)
- `WorkspaceHeader.tsx`: Five-step reviewer navigation, pinned `evidence_level` badge, model provenance badge, revision history trigger, and `Current Strip` vs `Optimized Strip` toggle (locked for `photo_audit`).
- `BlisterAuditStage.tsx` and `StripSvgOverlay.tsx`: Left 65% stage supporting 2D SVG overlay, side-by-side rectified source comparison, and 3D fragment inspection. Cells support click-to-tear, keyboard activation, optional failure heatmap shading, `"Doses Consumed"` slider, and sequential replay controls (`ABC`, `FG`, `DEIJ`, `H`).
- `TelemetryPanel.tsx`: Right 35% panel displaying population transparency (`All Connected /274`, `Connected Stock /90`, `Rectangular /44`), live split component breakdowns with explicit three-state text labels (`PRESERVED`, `MISSING`, `UNKNOWN`), and dedicated sub-panels for Acquire, Triage Queue, Comparison Diff (`What the totals conceal`), and Verify/Export.

### Performance and Accessibility
- `<Canvas dpr={[1, 2]}>` with `Suspense`, `ErrorBoundary`, procedural `<Environment>` `<Lightformer>` lighting, memoized materials, and zero `setState` inside `useFrame`.
- GPU-composited transforms and `prefers-reduced-motion` fallbacks for Lenis, GSAP `ScrollTrigger`, and R3F animation loops.
- Keyboard triage (`j`/`k` or arrow keys, `Enter` to confirm, `e` to edit into a new `SourceRevision`, `u` for revision history).
- Text labels paired with color for every `PRESERVED`, `MISSING`, and `UNKNOWN` state.

## 5. Verification Checklist

1. Confirm `hero_capsule.glb` and `blister_strip.glb` carry `KHR_draco_mesh_compression` and all expected node names.
2. Run `uv run ruff check backend/api`.
3. Run `uv run pytest` (existing 24 schema contract tests plus `backend/api/test_api.py`).
4. Run `npm run lint` and `npm run build` in `frontend/`.
5. Probe the running FastAPI server locally on port 8000 for `/health`, `/fixtures/cg`, `/audit`, `/replay`, `/optimize`, `/budget`, and `/visual-test`.
6. Review `frontend/src/` copy against `unslop` and web interface accessibility guidelines.
7. Confirm `shared/`, `backend/engine/`, `backend/vision/`, `tests/schemas/`, and root `plan.md` remain untouched.
