#!/usr/bin/env python3
"""asciiz.py — readers/writers for legacy elevation exports (ASCII Z, GRD) and DXF mesh.

Layouts: docs/formats/dem.md "Elevation export". Files are CRLF; every
parser here splits on whitespace so either line ending works.

  read_asciiz(path)  -> int32 ndarray (rows = y ascending, cols = x ascending)
  read_grd(path)     -> (header dict, int32 ndarray)
  read_dxf(path)     -> list of objects {layer, verts (n,3) float32, faces (m,3) int, visible (m,3) bool}
  dxf_to_grid(objs, dx, dy, origin) -> dict {(row,col): z} (skirt-lowered verts reported separately)
  write_asciiz(grid) -> str  (the app's "%d " per value, "\\n" per row, LF)
CLI:  asciiz.py FILE.txt|FILE.grd|FILE.dxf   prints a summary.
"""
import sys
import numpy as np


def read_asciiz(path):
    rows = [l.split() for l in open(path).read().replace("\r", "").split("\n") if l.strip()]
    return np.array(rows, dtype=np.int32)


def write_asciiz(grid):
    return "".join("".join("%d " % int(v) for v in r) + "\n" for r in grid)


def read_grd(path):
    tok = open(path).read().split()
    if tok[0] != "DSAA":
        raise ValueError("not a Surfer DSAA grid")
    nc, nr = int(tok[1]), int(tok[2])
    # zlo/zhi are the writer's display range, not a validation of the data.
    hdr = dict(ncols=nc, nrows=nr, xlo=int(tok[3]), xhi=int(tok[4]), ylo=int(tok[5]),
               yhi=int(tok[6]), zlo=int(tok[7]), zhi=int(tok[8]))
    z = np.array(tok[9:], dtype=np.int32)
    if z.size != nc * nr:
        raise ValueError("GRD has %d values, header says %d" % (z.size, nc * nr))
    return hdr, z.reshape(nr, nc)


def read_dxf(path):
    t = open(path).read().replace("\r", "").split("\n")
    objs, i, n = [], 0, len(t)
    while i < n:
        if t[i] == "POLYLINE" and t[i - 1] == "0":
            o = dict(layer=t[i + 2], nv=int(t[i + 8]), nf=int(t[i + 10]))
            i += 12
            v, f, vis = [], [], []
            while t[i] != "SEQEND":
                assert t[i] == "VERTEX", (i, t[i])
                # group/value pairs up to the next "0"
                j, g = i + 1, {}
                while t[j] != "0":
                    g[t[j]] = t[j + 1]
                    j += 2
                if g["70"] == "192":
                    v.append((float(g["10"]), float(g["20"]), float(g["30"])))
                elif g["70"] == "128":
                    idx = [int(g["71"]), int(g["72"]), int(g["73"])]
                    f.append([abs(x) for x in idx])
                    vis.append([x > 0 for x in idx])
                else:
                    raise ValueError("unknown VERTEX flags " + g["70"])
                i = j + 1
            o["verts"] = np.array(v, dtype=np.float32)
            o["faces"] = np.array(f, dtype=np.int64)
            o["visible"] = np.array(vis, dtype=bool)
            assert len(v) == o["nv"] and len(f) == o["nf"]
            objs.append(o)
        i += 1
    return objs


if __name__ == "__main__":
    p = sys.argv[1]
    ext = p.rsplit(".", 1)[-1].lower()
    if ext == "txt":
        g = read_asciiz(p)
        print("ASCII Z", g.shape, "min", g.min(), "max", g.max())
    elif ext == "grd":
        h, g = read_grd(p)
        print("GRD", h, "data min/max", g.min(), g.max())
    elif ext == "dxf":
        for o in read_dxf(p):
            print(o["layer"], "verts", len(o["verts"]), "faces", len(o["faces"]),
                  "x", o["verts"][:, 0].min(), o["verts"][:, 0].max(),
                  "y", o["verts"][:, 1].min(), o["verts"][:, 1].max())
