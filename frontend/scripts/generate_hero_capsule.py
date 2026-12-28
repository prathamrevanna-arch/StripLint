"""Generate Draco-compressed hero_capsule.glb for StripLint.

Run via Blender MCP or headless:
  blender --background --python frontend/scripts/generate_hero_capsule.py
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


def _make_capsule_material(
    name: str,
    base_color: tuple[float, float, float, float],
    roughness: float,
    ior: float,
    coat_roughness: float,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    if bsdf is None:
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    _set_bsdf_input(bsdf, ("Base Color",), base_color)
    _set_bsdf_input(bsdf, ("Metallic",), 0.0)
    _set_bsdf_input(bsdf, ("Roughness",), roughness)
    _set_bsdf_input(bsdf, ("IOR",), ior)
    _set_bsdf_input(bsdf, ("Coat Weight", "Clearcoat"), 1.0)
    _set_bsdf_input(bsdf, ("Coat Roughness", "Clearcoat Roughness"), coat_roughness)
    _set_bsdf_input(bsdf, ("Specular IOR Level",), 0.55)
    return mat


def _build_capsule_half(
    name: str,
    radius: float,
    straight_len: float,
    direction: float,
    overlap_lip: bool,
    segments: int = 64,
    rings: int = 24,
) -> bpy.types.Object:
    """Create a smooth lathe half-capsule centered along the Y axis."""
    profile: list[tuple[float, float]] = []

    if overlap_lip:
        # Subtle inner chamfered rim where cap slips over body
        lip_r = radius - 0.018
        profile.append((lip_r, 0.0))
        profile.append((radius, 0.015 * direction))
    else:
        profile.append((radius * 0.96, 0.0))
        profile.append((radius, 0.01 * direction))

    # Straight barrel
    barrel_steps = 8
    for i in range(1, barrel_steps + 1):
        t = i / barrel_steps
        profile.append((radius, t * straight_len * direction))

    # Hemispherical dome
    for i in range(1, rings + 1):
        angle = (math.pi / 2.0) * (i / rings)
        r = radius * math.cos(angle)
        y = (straight_len + radius * math.sin(angle)) * direction
        if i == rings:
            r = 0.0
        profile.append((r, y))

    bm = bmesh.new()
    prev_ring: list[bpy.types.BMVert] | None = None
    for idx, (r, y) in enumerate(profile):
        if r == 0.0:
            pole = bm.verts.new((0.0, y, 0.0))
            if prev_ring is not None:
                for s in range(segments):
                    v1 = prev_ring[s]
                    v2 = prev_ring[(s + 1) % segments]
                    if direction > 0:
                        bm.faces.new((v1, v2, pole))
                    else:
                        bm.faces.new((v2, v1, pole))
            break

        ring: list[bpy.types.BMVert] = []
        for s in range(segments):
            theta = (2.0 * math.pi * s) / segments
            x = r * math.cos(theta)
            z = r * math.sin(theta)
            ring.append(bm.verts.new((x, y, z)))

        if prev_ring is not None:
            for s in range(segments):
                ns = (s + 1) % segments
                if direction > 0:
                    bm.faces.new((prev_ring[s], prev_ring[ns], ring[ns], ring[s]))
                else:
                    bm.faces.new((prev_ring[ns], prev_ring[s], ring[s], ring[ns]))
        prev_ring = ring

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    for poly in mesh.polygons:
        poly.use_smooth = True

    obj = bpy.data.objects.new(name, mesh)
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

    cap_mat = _make_capsule_material(
        name="Mat_Capsule_Crimson",
        base_color=(0.578, 0.013, 0.024, 1.0),
        roughness=0.10,
        ior=1.52,
        coat_roughness=0.04,
    )
    body_mat = _make_capsule_material(
        name="Mat_Capsule_White",
        base_color=(0.888, 0.905, 0.913, 1.0),
        roughness=0.12,
        ior=1.50,
        coat_roughness=0.05,
    )

    cap = _build_capsule_half(
        name="Capsule_Crimson_Cap",
        radius=0.425,
        straight_len=0.58,
        direction=1.0,
        overlap_lip=True,
    )
    cap.location = (0.0, -0.06, 0.0)
    cap.data.materials.append(cap_mat)

    body = _build_capsule_half(
        name="Capsule_White_Body",
        radius=0.402,
        straight_len=0.62,
        direction=-1.0,
        overlap_lip=False,
    )
    body.location = (0.0, 0.06, 0.0)
    body.data.materials.append(body_mat)

    # Slight editorial tilt matching hero capsule framing
    root = bpy.data.objects.new("Hero_Capsule_Root", None)
    bpy.context.collection.objects.link(root)
    cap.parent = root
    body.parent = root
    root.rotation_euler = (math.radians(8.0), math.radians(12.0), math.radians(-30.0))

    bpy.ops.object.select_all(action="DESELECT")
    for obj in (cap, body, root):
        obj.select_set(True)
    bpy.context.view_layer.objects.active = cap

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
    print(f"Exported {out_path} ({out_path.stat().st_size} bytes)")


if __name__ == "__main__":
    target = Path(__file__).resolve().parent.parent / "public" / "models" / "hero_capsule.glb"
    build_and_export(target)
