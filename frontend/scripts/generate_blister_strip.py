"""Generate Draco-compressed modular 2x5 blister_strip.glb for StripLint.

Sub-meshes per cell (01..10 mapped to row-major A..J):
  - Blister_Pocket_01..10 (clear thermoformed PVC dome + flange)
  - Foil_Back_01..10      (brushed aluminum lidding tile)
  - Capsule_Inside_01..10 (miniature crimson/white capsule inside pocket)

Run via Blender MCP or headless:
  blender --background --python frontend/scripts/generate_blister_strip.py
"""

from __future__ import annotations

import math
from pathlib import Path

import bmesh
import bpy


def _set_bsdf_input(bsdf: bpy.types.ShaderNode, names: tuple[str, ...], value) -> None:
    for name in names:
        if name in bsdf.inputs:
            bsdf.inputs[name].default_value = value
            return


def _make_materials() -> dict[str, bpy.types.Material]:
    # Clear PVC pocket
    pvc = bpy.data.materials.new("Mat_PVC_Clear")
    pvc.use_nodes = True
    bsdf = pvc.node_tree.nodes.get("Principled BSDF")
    _set_bsdf_input(bsdf, ("Base Color",), (0.86, 0.94, 0.96, 1.0))
    _set_bsdf_input(bsdf, ("Metallic",), 0.0)
    _set_bsdf_input(bsdf, ("Roughness",), 0.08)
    _set_bsdf_input(bsdf, ("IOR",), 1.49)
    _set_bsdf_input(bsdf, ("Alpha",), 0.34)
    _set_bsdf_input(bsdf, ("Coat Weight", "Clearcoat"), 1.0)
    _set_bsdf_input(bsdf, ("Coat Roughness", "Clearcoat Roughness"), 0.04)
    if hasattr(pvc, "blend_method"):
        pvc.blend_method = "BLEND"

    # Brushed aluminum foil backing
    foil = bpy.data.materials.new("Mat_Foil_Alu")
    foil.use_nodes = True
    bsdf = foil.node_tree.nodes.get("Principled BSDF")
    _set_bsdf_input(bsdf, ("Base Color",), (0.76, 0.79, 0.82, 1.0))
    _set_bsdf_input(bsdf, ("Metallic",), 0.92)
    _set_bsdf_input(bsdf, ("Roughness",), 0.24)
    _set_bsdf_input(bsdf, ("Coat Weight", "Clearcoat"), 0.25)
    _set_bsdf_input(bsdf, ("Coat Roughness", "Clearcoat Roughness"), 0.18)

    # Crimson capsule cap
    cap = bpy.data.materials.new("Mat_Inner_Crimson")
    cap.use_nodes = True
    bsdf = cap.node_tree.nodes.get("Principled BSDF")
    _set_bsdf_input(bsdf, ("Base Color",), (0.578, 0.013, 0.024, 1.0))
    _set_bsdf_input(bsdf, ("Metallic",), 0.0)
    _set_bsdf_input(bsdf, ("Roughness",), 0.11)
    _set_bsdf_input(bsdf, ("Coat Weight", "Clearcoat"), 1.0)
    _set_bsdf_input(bsdf, ("Coat Roughness", "Clearcoat Roughness"), 0.05)

    # White capsule body
    body = bpy.data.materials.new("Mat_Inner_White")
    body.use_nodes = True
    bsdf = body.node_tree.nodes.get("Principled BSDF")
    _set_bsdf_input(bsdf, ("Base Color",), (0.888, 0.905, 0.913, 1.0))
    _set_bsdf_input(bsdf, ("Metallic",), 0.0)
    _set_bsdf_input(bsdf, ("Roughness",), 0.13)
    _set_bsdf_input(bsdf, ("Coat Weight", "Clearcoat"), 1.0)
    _set_bsdf_input(bsdf, ("Coat Roughness", "Clearcoat Roughness"), 0.06)

    return {"pvc": pvc, "foil": foil, "cap": cap, "body": body}


def _create_foil_tile(name: str, cx: float, cy: float, mat: bpy.types.Material) -> bpy.types.Object:
    """Create a beveled aluminum foil tile with origin at (cx, cy, 0)."""
    half = 0.478
    z_bot = -0.028
    z_top = -0.002

    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        v.co.x *= half * 2.0
        v.co.y *= half * 2.0
        v.co.z = z_bot if v.co.z < 0 else z_top
    bmesh.ops.bevel(
        bm,
        geom=list(bm.edges),
        offset=0.012,
        segments=2,
        affect="EDGES",
        clamp_overlap=True,
    )
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    for poly in mesh.polygons:
        poly.use_smooth = True

    obj = bpy.data.objects.new(name, mesh)
    obj.location = (cx, cy, 0.0)
    obj.data.materials.append(mat)
    bpy.context.collection.objects.link(obj)
    return obj


def _create_blister_pocket(
    name: str, cx: float, cy: float, mat: bpy.types.Material
) -> bpy.types.Object:
    """Create a thermoformed PVC flange + raised stadium dome with origin at (cx, cy, 0)."""
    bm = bmesh.new()

    # Flange base plate
    flange = bmesh.ops.create_cube(bm, size=1.0)
    for v in flange["verts"]:
        v.co.x *= 0.955
        v.co.y *= 0.955
        v.co.z = 0.002 if v.co.z < 0 else 0.032

    # Raised capsule blister cavity dome (elongated pill bubble)
    dome = bmesh.ops.create_uvsphere(bm, u_segments=28, v_segments=14, radius=1.0)
    for v in dome["verts"]:
        x = v.co.x * 0.23
        y = v.co.y * 0.34
        z = max(0.0, v.co.z) * 0.26 + 0.028
        # Slight flat shoulder
        v.co.x = x
        v.co.y = y
        v.co.z = z

    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-4)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    for poly in mesh.polygons:
        poly.use_smooth = True

    obj = bpy.data.objects.new(name, mesh)
    obj.location = (cx, cy, 0.0)
    obj.data.materials.append(mat)
    bpy.context.collection.objects.link(obj)
    return obj


def _create_inner_capsule(
    name: str,
    cx: float,
    cy: float,
    cap_mat: bpy.types.Material,
    body_mat: bpy.types.Material,
) -> bpy.types.Object:
    """Create a two-material miniature capsule seated inside the pocket dome."""
    bm = bmesh.new()
    radius_cap = 0.142
    radius_body = 0.132
    straight_len = 0.145
    segments = 24
    rings = 10

    def add_half(radius: float, direction: float, mat_index: int) -> None:
        profile: list[tuple[float, float]] = [(radius * 0.92, 0.0)]
        profile.append((radius, 0.008 * direction))
        profile.append((radius, straight_len * direction))
        for i in range(1, rings + 1):
            angle = (math.pi / 2.0) * (i / rings)
            r = radius * math.cos(angle)
            y = (straight_len + radius * math.sin(angle)) * direction
            if i == rings:
                r = 0.0
            profile.append((r, y))

        prev_ring: list[bpy.types.BMVert] | None = None
        for r, y in profile:
            if r == 0.0:
                pole = bm.verts.new((0.0, y, 0.155))
                if prev_ring is not None:
                    for s in range(segments):
                        v1 = prev_ring[s]
                        v2 = prev_ring[(s + 1) % segments]
                        f = bm.faces.new((v1, v2, pole) if direction > 0 else (v2, v1, pole))
                        f.material_index = mat_index
                break
            ring = [
                bm.verts.new(
                    (
                        r * math.cos(2.0 * math.pi * s / segments),
                        y,
                        0.155 + r * math.sin(2.0 * math.pi * s / segments),
                    )
                )
                for s in range(segments)
            ]
            if prev_ring is not None:
                for s in range(segments):
                    ns = (s + 1) % segments
                    verts = (
                        (prev_ring[s], prev_ring[ns], ring[ns], ring[s])
                        if direction > 0
                        else (prev_ring[ns], prev_ring[s], ring[s], ring[ns])
                    )
                    f = bm.faces.new(verts)
                    f.material_index = mat_index
            prev_ring = ring

    add_half(radius_cap, 1.0, 0)
    add_half(radius_body, -1.0, 1)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    for poly in mesh.polygons:
        poly.use_smooth = True

    obj = bpy.data.objects.new(name, mesh)
    obj.location = (cx, cy, 0.0)
    obj.data.materials.append(cap_mat)
    obj.data.materials.append(body_mat)
    bpy.context.collection.objects.link(obj)
    return obj


def _clear_scene() -> None:
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for mesh in list(bpy.data.meshes):
        bpy.data.meshes.remove(mesh)
    for mat in list(bpy.data.materials):
        bpy.data.materials.remove(mat)


def build_and_export(out_path: Path) -> None:
    _clear_scene()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    mats = _make_materials()

    # 2x5 layout centered at origin: row 0 (01..05 => A..E) at y=+0.5, row 1 (06..10 => F..J) at y=-0.5
    created: list[bpy.types.Object] = []
    idx = 1
    for row in range(2):
        cy = 0.5 - row * 1.0
        for col in range(5):
            cx = -2.0 + col * 1.0
            tag = f"{idx:02d}"
            created.append(_create_foil_tile(f"Foil_Back_{tag}", cx, cy, mats["foil"]))
            created.append(_create_blister_pocket(f"Blister_Pocket_{tag}", cx, cy, mats["pvc"]))
            created.append(
                _create_inner_capsule(
                    f"Capsule_Inside_{tag}", cx, cy, mats["cap"], mats["body"]
                )
            )
            idx += 1

    bpy.ops.object.select_all(action="DESELECT")
    for obj in created:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = created[0]

    bpy.ops.export_scene.gltf(
        filepath=str(out_path),
        export_format="GLB",
        export_apply=True,
        export_draco_mesh_compression_enable=True,
        export_draco_mesh_compression_level=6,
        export_draco_position_quantization=14,
        export_draco_normal_quantization=10,
        export_draco_texcoord_quantization=12,
    )
    print(f"Exported {out_path} ({out_path.stat().st_size} bytes, {len(created)} meshes)")


if __name__ == "__main__":
    target = Path(__file__).resolve().parent.parent / "public" / "models" / "blister_strip.glb"
    build_and_export(target)
