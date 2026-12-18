"""UnstableAI <-> Blender for the 3D View tab. Run by Blender in the background:
    blender -b --factory-startup --python blender_splat.py -- args.json
args["mode"]:
  export  the .ksplat becomes a Blender scene: the splat as a point mesh (every gaussian a vertex, its data in
          attributes, shown as coloured points by a Geometry Nodes modifier) + the 3D View's camera; saved as .blend
  import  read a (possibly edited) .blend back: the points that are left (moved / deleted) become a new .ksplat;
          the object's move / rotate / scale and the camera go back to the 3D View
The result goes to args["result"] (JSON). Coordinates: the .ksplat is in the 3D gaussian splat convention (Y down),
the 3D View works Y up, Blender Z up."""
import json
import math
import struct
import sys

import bpy
import numpy as np
from mathutils import Matrix

args = json.load(open(sys.argv[sys.argv.index("--") + 1], encoding="utf-8"))
C = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]], float)           # 3D View (Y up) -> Blender (Z up)
F = np.eye(3) if args.get("flip") else np.diag([1.0, -1.0, -1.0])  # file -> 3D View
OBJ, CAM = "UnstableAI_Splat", "UnstableAI_Camera"
REC = np.dtype([("f", "<f4", 10), ("c", "u1", 4)])                 # center xyz, scale xyz, rot wxyz; rgba


def read_ksplat(path):
    b = open(path, "rb").read()
    maxs, n = struct.unpack_from("<I", b, 4)[0], struct.unpack_from("<I", b, 16)[0]
    rec = np.frombuffer(b, dtype=REC, count=n, offset=4096 + 1024 * maxs)
    return rec["f"].astype(np.float64), rec["c"].copy()


def write_ksplat(path, f, c):
    n = len(f)
    head = bytearray(4096)
    head[0], head[1] = 0, 1
    for off, v in ((4, 1), (8, 1), (12, n), (16, n)):
        struct.pack_into("<I", head, off, v)
    sec = bytearray(1024)
    for off, v in ((0, n), (4, n), (28, n * 44)):
        struct.pack_into("<I", sec, off, v)
    rec = np.empty(n, dtype=REC)
    rec["f"], rec["c"] = f.astype("<f4"), c
    with open(path, "wb") as fh:
        fh.write(bytes(head) + bytes(sec) + rec.tobytes())


def euler_m(r):
    """3D View rotation: R = Ry Rx Rz (degrees)."""
    x, y, z = (math.radians(a) for a in r)
    Rx = np.array([[1, 0, 0], [0, math.cos(x), -math.sin(x)], [0, math.sin(x), math.cos(x)]])
    Ry = np.array([[math.cos(y), 0, math.sin(y)], [0, 1, 0], [-math.sin(y), 0, math.cos(y)]])
    Rz = np.array([[math.cos(z), -math.sin(z), 0], [math.sin(z), math.cos(z), 0], [0, 0, 1]])
    return Ry @ Rx @ Rz


def mat4(m3, loc):
    m = Matrix.Identity(4)
    for i in range(3):
        for j in range(3):
            m[i][j] = float(m3[i][j])
        m[i][3] = float(loc[i])
    return m


def attr(mesh, name, kind, data, prop):
    a = mesh.attributes.get(name) or mesh.attributes.new(name, kind, "POINT")
    a.data.foreach_set(prop, np.ascontiguousarray(data, np.float32).ravel())


def get_attr(mesh, name, width, default):
    a = mesh.attributes.get(name)
    n = len(mesh.vertices)
    if a is None or a.domain != "POINT":
        return np.tile(np.array(default, np.float32), (n, 1))
    prop = "vector" if width == 3 else "color" if width == 4 else "value"
    if a.data_type == "FLOAT2":
        prop = "vector"
    buf = np.empty(n * width, np.float32)
    a.data.foreach_get(prop, buf)
    return buf.reshape(n, width)


def display_modifier(obj):
    """Geometry Nodes: the vertices as points (radius from the gaussian's size) with a material showing their colour."""
    ng = bpy.data.node_groups.new("UnstableAI splat points", "GeometryNodeTree")
    if hasattr(ng, "interface"):
        ng.interface.new_socket(name="Geometry", in_out="INPUT", socket_type="NodeSocketGeometry")
        ng.interface.new_socket(name="Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
    else:  # Blender 3.x
        ng.inputs.new("NodeSocketGeometry", "Geometry")
        ng.outputs.new("NodeSocketGeometry", "Geometry")
    n = ng.nodes
    gi, go = n.new("NodeGroupInput"), n.new("NodeGroupOutput")
    m2p, rad, sm = n.new("GeometryNodeMeshToPoints"), n.new("GeometryNodeInputNamedAttribute"), n.new("GeometryNodeSetMaterial")
    rad.data_type = "FLOAT"
    rad.inputs["Name"].default_value = "uai_radius"
    gi.location, rad.location, m2p.location, sm.location, go.location = (-500, 0), (-500, -150), (-250, 0), (0, 0), (250, 0)
    ng.links.new(gi.outputs[0], m2p.inputs["Mesh"])
    ng.links.new(rad.outputs["Attribute"], m2p.inputs["Radius"])
    ng.links.new(m2p.outputs[0], sm.inputs["Geometry"])
    ng.links.new(sm.outputs[0], go.inputs[0])
    mat = bpy.data.materials.new("UnstableAI splat colour")
    try:                                                               # always on from Blender 6
        if not mat.use_nodes:
            mat.use_nodes = True
    except Exception:  # noqa: BLE001
        pass
    t = mat.node_tree
    for x in list(t.nodes):
        t.nodes.remove(x)
    at, em, out = t.nodes.new("ShaderNodeAttribute"), t.nodes.new("ShaderNodeEmission"), t.nodes.new("ShaderNodeOutputMaterial")
    at.attribute_name = "Col"
    t.links.new(at.outputs["Color"], em.inputs["Color"])
    t.links.new(em.outputs[0], out.inputs["Surface"])
    sm.inputs["Material"].default_value = mat
    mod = obj.modifiers.new("UnstableAI points", "NODES")
    mod.node_group = ng


def export():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    f, c = read_ksplat(args["splat"])
    center = np.array(args["center"], float)                        # 3D View: the object's pivot
    pos_v = f[:, :3] @ F.T
    local_b = (pos_v - center) @ C.T
    n = len(f)
    mesh = bpy.data.meshes.new(OBJ)
    mesh.vertices.add(n)
    mesh.vertices.foreach_set("co", local_b.astype(np.float32).ravel())
    rgba = c.astype(np.float32) / 255.0
    attr(mesh, "uai_color", "FLOAT_VECTOR", rgba[:, :3], "vector")    # exact data for the way back
    attr(mesh, "uai_opacity", "FLOAT", rgba[:, 3], "value")
    attr(mesh, "uai_scale", "FLOAT_VECTOR", f[:, 3:6], "vector")
    attr(mesh, "uai_rot_wx", "FLOAT2", f[:, 6:8], "vector")
    attr(mesh, "uai_rot_yz", "FLOAT2", f[:, 8:10], "vector")
    attr(mesh, "uai_radius", "FLOAT", f[:, 3:6].max(axis=1) * 1.3, "value")
    lin = np.where(rgba[:, :3] <= 0.04045, rgba[:, :3] / 12.92, ((rgba[:, :3] + 0.055) / 1.055) ** 2.4)
    attr(mesh, "Col", "FLOAT_COLOR", np.concatenate([lin, rgba[:, 3:]], 1), "color")   # for display
    mesh.update()
    obj = bpy.data.objects.new(OBJ, mesh)
    sc.collection.objects.link(obj)
    xf = args.get("xf") or {}
    s, r, t = float(xf.get("s", 1)), xf.get("r", [0, 0, 0]), np.array(xf.get("t", [0, 0, 0]), float)
    obj.matrix_world = mat4(C @ (s * euler_m(r)) @ C.T, C @ (center + t))
    display_modifier(obj)
    # the camera: the 3D View's (eye, right / down / forward axes, vertical field of view)
    cam = args["cam"]
    cd = bpy.data.cameras.new(CAM)
    cd.sensor_fit = "VERTICAL"
    cd.lens = cd.sensor_height / 2 / math.tan(math.radians(args["fov"]) / 2)
    cd.clip_start, cd.clip_end = 0.01, 1000
    co = bpy.data.objects.new(CAM, cd)
    sc.collection.objects.link(co)
    right, up, back = (C @ np.array(cam["right"])), -(C @ np.array(cam["down"])), -(C @ np.array(cam["fwd"]))
    co.matrix_world = mat4(np.stack([right, up, back], 1), C @ np.array(cam["eye"]))
    sc.camera = co
    w, h = args.get("size") or [1024, 1024]
    sc.render.resolution_x, sc.render.resolution_y = int(w), int(h)
    sc.render.film_transparent = True
    if sc.world is None:
        sc.world = bpy.data.worlds.new("World")
    sc["unstableai"] = json.dumps({"version": 1, "splat": args["splat"], "flip": bool(args.get("flip")),
                                   "center": center.tolist(), "made": args.get("made", "")})
    for scr in bpy.data.screens:                                       # show the points' colours in the viewport
        for area in scr.areas:
            if area.type == "VIEW_3D":
                for sp in area.spaces:
                    if sp.type == "VIEW_3D":
                        sp.shading.type = "MATERIAL"
    bpy.ops.wm.save_as_mainfile(filepath=args["out"], compress=False)
    return {"blend": args["out"], "n": n}


def import_():
    bpy.ops.wm.open_mainfile(filepath=args["blend"])
    sc = bpy.context.scene
    info = json.loads(sc.get("unstableai", "{}") or "{}")
    center = np.array(info.get("center") or args.get("center") or [0, 0, 0], float)
    Fi = np.eye(3) if info.get("flip", args.get("flip")) else np.diag([1.0, -1.0, -1.0])
    obj = bpy.data.objects.get(OBJ)
    if obj is None or obj.type != "MESH":
        raise SystemExit(f"No object '{OBJ}' in the scene (it was renamed or deleted).")
    mesh = obj.data
    n = len(mesh.vertices)
    co = np.empty(n * 3, np.float32)
    mesh.vertices.foreach_get("co", co)
    local_b = co.reshape(n, 3).astype(np.float64)
    pos_file = ((local_b @ C) + center) @ Fi                          # Blender local -> 3D View -> file (Fi = Fi^-1)
    scale = get_attr(mesh, "uai_scale", 3, [0.005, 0.005, 0.005])
    rot = np.concatenate([get_attr(mesh, "uai_rot_wx", 2, [1, 0]), get_attr(mesh, "uai_rot_yz", 2, [0, 0])], 1)
    col = get_attr(mesh, "uai_color", 3, [0.8, 0.8, 0.8])
    opa = get_attr(mesh, "uai_opacity", 1, [1.0])
    f = np.concatenate([pos_file, scale, rot], 1)
    c = (np.clip(np.concatenate([col, opa], 1), 0, 1) * 255 + 0.5).astype(np.uint8)
    write_ksplat(args["out"], f, c)
    # the object's pose back into the 3D View's terms: t, rotation R = Ry Rx Rz (degrees), uniform scale
    M = np.array(obj.matrix_world)
    Mv = C.T @ M[:3, :3] @ C
    s = abs(np.linalg.det(Mv)) ** (1 / 3) or 1.0
    R = Mv / s
    rx = math.degrees(math.asin(max(-1.0, min(1.0, -R[1][2]))))
    ry = math.degrees(math.atan2(R[0][2], R[2][2]))
    rz = math.degrees(math.atan2(R[1][0], R[1][1]))
    t = (C.T @ M[:3, 3]) - center
    out = {"n": n, "xf": {"t": t.tolist(), "r": [rx, ry, rz], "s": s}, "center": center.tolist()}
    co_ = sc.camera or bpy.data.objects.get(CAM)
    if co_ is not None and co_.type == "CAMERA":
        Mc = np.array(co_.matrix_world)
        eye = C.T @ Mc[:3, 3]
        fwd = C.T @ (-Mc[:3, 2] / (np.linalg.norm(Mc[:3, 2]) or 1))
        out["cam"] = {"eye": eye.tolist(), "fwd": fwd.tolist(),
                      "pitch": math.degrees(math.asin(max(-1.0, min(1.0, -fwd[1])))),
                      "yaw": math.degrees(math.atan2(-fwd[0], -fwd[2]))}
        out["fov"] = math.degrees(co_.data.angle_y)
        out["size"] = [sc.render.resolution_x, sc.render.resolution_y]
    return out


try:
    res = export() if args["mode"] == "export" else import_()
    res["ok"] = True
except SystemExit as e:
    res = {"ok": False, "error": str(e)}
except Exception as e:  # noqa: BLE001
    import traceback
    res = {"ok": False, "error": f"{e.__class__.__name__}: {e}", "trace": traceback.format_exc()}
with open(args["result"], "w", encoding="utf-8") as fh:
    json.dump(res, fh)
