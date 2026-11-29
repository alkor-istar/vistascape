#!/usr/bin/env python3
"""Read and write legacy landscape scene files (.V4S, .SCM) losslessly.

Two on-disk variants share one model:

* ``vp4``   — magic "VP4 DEM File", little-endian 0x400-byte header with
  section offsets (typical for .V4S landscapes and all .SCM schemes).
* ``vista`` — magic "Vista DEM File", older big-endian 0x800-byte header,
  elevation rows at 0x800.

Layout, compression and field meanings: docs/formats/v4s.md. The field tables
live in v4s_fields.py.

Usage:
    v4s.py dump  SCENE OUTDIR     # scene.json + raw grids (*.bin)
    v4s.py build OUTDIR SCENE     # inverse of dump
    v4s.py check SCENE...         # parse -> write, compare bytes
    v4s.py info  SCENE            # print the header fields

Grids in OUTDIR are raw little-endian arrays, row-major (row = y):
heights.bin / colormap.bin / shademap.bin int16 [height][width],
clouds.bin uint8 [256][256].
"""
from __future__ import annotations

import json
import struct
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from v4s_fields import (ATTRIBUTE_BYTES, COLOR_SLOTS, VISTA_FIELDS,  # noqa: E402
                        VISTA_SECTION_KEYS, VP4_FIELDS, VP4_SECTION_KEYS,
                        VP4_STRINGS)

VP4_MAGIC = b"VP4 DEM File"
VISTA_MAGIC = b"Vista DEM File"
OBJECT_TABLE_SIZE = 0x19400          # 256 entries x 0x194
PATH_SIZE = 0x50 + 0x9c40            # path settings + 1000 nodes x 0x28
CLOUD_SIZE = 256


# --------------------------------------------------------------------------
# Row codecs (matching the documented behaviour, so re-encoding is
# byte-identical)
# --------------------------------------------------------------------------

def packbits_decode(src: bytes) -> bytes:
    """PackBits decode: n>=0 -> copy n+1 literal bytes; n<0 -> repeat next byte 1-n times."""
    out = bytearray()
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        i += 1
        if c < 128:
            out += src[i:i + c + 1]
            i += c + 1
        else:
            out += bytes([src[i]]) * (257 - c)
            i += 1
    return bytes(out)


def _literal_len(buf: bytes, pos: int, n: int) -> int:
    """First k < n-3 with buf[k]==buf[k+1]==buf[k+2], else n."""
    end = pos + n - 3
    k = pos
    while k < end:
        b = buf[k]
        if buf[k + 1] == b and buf[k + 2] == b:
            return k - pos
        k += 1
    return n


def _repeat_len(buf: bytes, pos: int, n: int) -> int:
    """Length of the run of buf[pos] (at least 1), capped at n."""
    b = buf[pos]
    k = 1
    while k < n and buf[pos + k] == b:
        k += 1
    return k


def packbits_encode(src: bytes) -> bytes:
    """PackBits encode (runs and literals capped at 127)."""
    out = bytearray()
    pos, left = 0, len(src)
    while left > 0:
        lit = _literal_len(src, pos, left)
        while lit > 0:
            c = min(lit, 127)
            out.append(c - 1)
            out += src[pos:pos + c]
            pos += c
            left -= c
            lit -= c
        if left > 0:
            rep = _repeat_len(src, pos, left)
            while rep > 0:
                c = min(rep, 127)
                out.append((1 - c) & 0xFF)
                out.append(src[pos])
                pos += c
                left -= c
                rep -= c
    return bytes(out)


def delta_decode(src: bytes, count: int) -> np.ndarray:
    """Delta decode: BE int16 start value, then signed byte deltas; 0x80 escapes
    to a new absolute BE int16."""
    out = np.empty(count, dtype=np.int16)
    v = (src[0] << 8) | src[1]
    out[0] = v - 0x10000 if v & 0x8000 else v
    cur = int(out[0])
    i, j, n = 2, 1, len(src)
    while i < n and j < count:
        b = src[i]
        i += 1
        if b == 0x80:
            cur = (src[i] << 8) | src[i + 1]
            if cur & 0x8000:
                cur -= 0x10000
            i += 2
        else:
            cur = ((cur + (b - 256 if b & 0x80 else b)) + 0x8000) % 0x10000 - 0x8000
        out[j] = cur
        j += 1
    if j != count:
        raise ValueError(f"delta row decoded {j} of {count} values")
    return out


def delta_encode(row: np.ndarray) -> bytes:
    """Delta encode an elevation row."""
    vals = row.astype(np.int32)
    out = bytearray(struct.pack(">h", int(vals[0])))
    diffs = np.diff(vals)
    for k, d in enumerate(diffs.tolist()):
        if -127 <= d <= 127:
            out.append(d & 0xFF)
        else:
            out.append(0x80)
            out += struct.pack(">h", int(vals[k + 1]))
    return bytes(out)


def _read_rows(data: bytes, pos: int, nrows: int) -> tuple[list[bytes], int]:
    """Split a compressed section into per-row payloads (2-byte BE length)."""
    rows = []
    for _ in range(nrows):
        n = (data[pos] << 8) | data[pos + 1]
        rows.append(data[pos + 2:pos + 2 + n])
        pos += 2 + n
    return rows, pos


def _frame(payload: bytes) -> bytes:
    return struct.pack(">H", len(payload)) + payload


def decode_heights(data: bytes, pos: int, w: int, h: int, compressed: bool):
    if not compressed:   # loader reads native (LE) int16 rows
        n = w * h * 2
        return np.frombuffer(data, "<i2", w * h, pos).reshape(h, w).copy(), pos + n
    rows, end = _read_rows(data, pos, h)
    grid = np.empty((h, w), dtype=np.int16)
    for y, r in enumerate(rows):
        grid[y] = delta_decode(packbits_decode(r), w)
    return grid, end


def encode_heights(grid: np.ndarray, compressed: bool) -> bytes:
    if not compressed:
        return grid.astype("<i2").tobytes()
    return b"".join(_frame(packbits_encode(delta_encode(r))) for r in grid)


def decode_words(data: bytes, pos: int, w: int, h: int, compressed: bool):
    """Colour/shade maps: BE int16 per cell, PackBits per row."""
    if not compressed:
        n = w * h * 2
        return np.frombuffer(data, ">i2", w * h, pos).reshape(h, w).astype(np.int16), pos + n
    rows, end = _read_rows(data, pos, h)
    grid = np.empty((h, w), dtype=np.int16)
    for y, r in enumerate(rows):
        raw = packbits_decode(r)
        if len(raw) != 2 * w:
            raise ValueError(f"row {y}: {len(raw)} bytes, expected {2 * w}")
        grid[y] = np.frombuffer(raw, ">i2")
    return grid, end


def encode_words(grid: np.ndarray, compressed: bool) -> bytes:
    if not compressed:
        return grid.astype(">i2").tobytes()
    return b"".join(_frame(packbits_encode(r.astype(">i2").tobytes())) for r in grid)


def decode_clouds(data: bytes, pos: int, compressed: bool):
    if not compressed:
        n = CLOUD_SIZE * CLOUD_SIZE
        return np.frombuffer(data, np.uint8, n, pos).reshape(CLOUD_SIZE, CLOUD_SIZE).copy(), pos + n
    rows, end = _read_rows(data, pos, CLOUD_SIZE)
    grid = np.empty((CLOUD_SIZE, CLOUD_SIZE), dtype=np.uint8)
    for y, r in enumerate(rows):
        grid[y] = np.frombuffer(packbits_decode(r), np.uint8)
    return grid, end


def encode_clouds(grid: np.ndarray, compressed: bool) -> bytes:
    if not compressed:
        return grid.astype(np.uint8).tobytes()
    return b"".join(_frame(packbits_encode(r.tobytes())) for r in grid)


# --------------------------------------------------------------------------
# Header
# --------------------------------------------------------------------------

def _get(buf: bytes, off: int, typ: str, endian: str):
    if typ == "u8":
        return buf[off]
    v = struct.unpack_from(endian + ("i" if typ == "i32" else "f"), buf, off)[0]
    return v


def _put(buf: bytearray, off: int, typ: str, endian: str, v) -> None:
    if typ == "u8":
        buf[off] = v
    else:
        # i32 fields may carry the sign bit (the Vista flags dword 0x8000001f)
        struct.pack_into(endian + ("I" if typ == "i32" else "f"), buf, off,
                         int(v) & 0xffffffff if typ == "i32" else v)


def _cstr(b: bytes) -> str:
    return b.split(b"\0", 1)[0].decode("latin-1")


def _decode(value, enc: str):
    """On-disk header value -> canonical (VP4-style) value."""
    if enc == "trunc":
        return float(value)
    if enc == "trunc_neg":
        return float(-value)
    if enc == "neg":
        return -value
    if enc == "mm":
        return value / 16.0
    if enc == "rev180":
        return float(180 - value)
    if enc == "div30":
        return float(value * 30)
    return value


def _encode(value, enc: str):
    """Canonical value -> on-disk header value."""
    if enc == "trunc":
        return int(value)
    if enc == "trunc_neg":
        return int(-value)
    if enc == "neg":
        return -value
    if enc == "mm":
        return int(value * 16.0)
    if enc == "rev180":
        return int(180 - value)
    if enc == "div30":
        return int(value / 30.0)
    return value


def _read_field(buf: bytes, off: int, typ: str, endian: str, enc: str):
    # A `le` field is a native little-endian dword inside the big-endian header
    # (the legacy byte-swap skips the tree density/size block).
    if enc == "le":
        return struct.unpack_from("<i", buf, off)[0]
    return _get(buf, off, typ, endian)


def _write_field(buf: bytearray, off: int, typ: str, endian: str, enc: str, v) -> None:
    if enc == "le":
        struct.pack_into("<I", buf, off, int(v) & 0xffffffff)
        return
    _put(buf, off, typ, endian, v)


def _field_meta(entry) -> tuple[str, int]:
    return (entry[5], entry[6]) if len(entry) > 5 else ("", 0)


def parse_header(buf: bytes, fields, endian: str, size: int) -> tuple[dict, dict]:
    hdr: dict = {}
    covered = bytearray(size)
    for off, sz, key in VP4_STRINGS:
        hdr[key] = _cstr(buf[off:off + sz])
        covered[off:off + sz] = b"\1" * sz
    # The Vista flags dword gates the parameter blocks. VP4 has no
    # block-gated fields, so this is a no-op there.
    flags = _get(buf, 0x84, "i32", endian) if size > 0x88 else 0
    for entry in fields:
        off, typ, key, _g, _n = entry[:5]
        enc, block = _field_meta(entry)
        if block and not (flags & (1 << block)):
            continue  # absent: a reader keeps its current value
        hdr[key] = _decode(_read_field(buf, off, typ, endian, enc), enc)
        n = 1 if typ == "u8" else 4
        covered[off:off + n] = b"\1" * n
    # anything else must be reproduced verbatim: string tails and any
    # non-zero byte outside the mapped fields
    extra = {}
    for off, sz, key in VP4_STRINGS:
        raw = buf[off:off + sz]
        canon = hdr[key].encode("latin-1").ljust(sz, b"\0")
        if raw != canon:
            extra[f"{off:#x}"] = raw.hex()
    for off in range(0x80, size):
        if not covered[off] and buf[off]:
            extra[f"{off:#x}"] = buf[off:off + 1].hex()
    return hdr, extra


def build_header(hdr: dict, extra: dict, fields, endian: str, size: int) -> bytearray:
    buf = bytearray(size)
    for off, sz, key in VP4_STRINGS:
        s = hdr[key].encode("latin-1")[:sz]
        buf[off:off + len(s)] = s
    for entry in fields:
        off, typ, key, _g, _n = entry[:5]
        enc, _block = _field_meta(entry)
        if key not in hdr:
            # A block the file did not carry: the legacy loader leaves the
            # value alone, so this tool writes the canonical default (0) and
            # lets `extra` restore any raw bytes the file had there.
            continue
        _write_field(buf, off, typ, endian, enc, _encode(hdr[key], enc))
    for k, hx in extra.items():
        o = int(k, 16)
        raw = bytes.fromhex(hx)
        buf[o:o + len(raw)] = raw
    return buf


def _colors(raw: bytes) -> dict:
    table = [list(raw[i * 4:i * 4 + 4]) for i in range(256)]
    named = {name: table[idx][1:] for idx, name in COLOR_SLOTS.items()}
    return {"entries": table, "named_rgb": named}


def _attributes(raw: bytes) -> dict:
    table = [list(raw[i * 5:i * 5 + 5]) for i in range(256)]
    named = {name: dict(zip(ATTRIBUTE_BYTES, table[idx]))
             for idx, name in COLOR_SLOTS.items()}
    return {"entries": table, "named": named}


# --------------------------------------------------------------------------
# Scene model
# --------------------------------------------------------------------------

class Scene:
    """In-memory scene. `meta` is JSON-serialisable; `grids` holds arrays."""

    def __init__(self):
        self.meta: dict = {}
        self.grids: dict[str, np.ndarray] = {}

    # ---- reading -------------------------------------------------------
    @classmethod
    def from_bytes(cls, data: bytes) -> "Scene":
        s = cls()
        if data.startswith(VP4_MAGIC + b"\0"):
            s._read_vp4(data)
        elif data.startswith(VISTA_MAGIC + b"\0"):
            s._read_vista(data)
        else:
            raise ValueError("not a legacy landscape scene (bad magic)")
        return s

    def _read_sections(self, data: bytes, hdr: dict, w: int, h: int, comp: bool,
                       keys: list[str]) -> None:
        m, g = self.meta, self.grids
        for key in keys:
            off = hdr.get(key, 0)
            if not off:
                continue
            name = key[4:]
            if name == "colors":
                m["colors"] = _colors(data[off:off + 0x400])
            elif name == "attributes":
                m["attributes"] = _attributes(data[off:off + 0x500])
            elif name == "objects":
                nxt = min(v for k, v in hdr.items() if k.startswith("ofs_") and v > off)
                m["objects_raw"] = data[off:nxt].hex()
            elif name == "heights":
                g["heights"], _ = decode_heights(data, off, w, h, comp)
            elif name == "colormap":
                g["colormap"], _ = decode_words(data, off, w, h, comp)
            elif name == "shademap":
                g["shademap"], _ = decode_words(data, off, w, h, comp)
            elif name == "palette":
                raw = data[off:off + 0x400]
                m["palette"] = [list(raw[i * 4:i * 4 + 4]) for i in range(256)]
            elif name == "clouds":
                g["clouds"], _ = decode_clouds(data, off, comp)
            elif name == "cloud_colors":
                raw = data[off:off + 0x400]
                m["cloud_colors"] = [list(raw[i * 4:i * 4 + 4]) for i in range(256)]
            elif name in ("background_name", "foreground_name"):
                raw = data[off:off + 0x80]
                m[name] = _cstr(raw)
                if raw != m[name].encode("latin-1").ljust(0x80, b"\0"):
                    m[name + "_raw"] = raw.hex()
            elif name == "path":
                raw = data[off:off + PATH_SIZE]
                m["path_raw"] = raw.hex()
                m["path_nodes"] = struct.unpack_from("<i", raw, 0)[0]

    def _read_vp4(self, data: bytes) -> None:
        hdr, extra = parse_header(data[:0x400], VP4_FIELDS, "<", 0x400)
        self.meta = {"format": "vp4", "header": hdr, "header_extra": extra,
                     "file_size": len(data)}
        if hdr["compression"] >> 24 & 7:
            raise ValueError("scrambled rows (compression mode != 0) are not readable by the legacy reader either")
        self._read_sections(data, hdr, hdr["width"], hdr["height"],
                            bool(hdr["compression"] & 1), VP4_SECTION_KEYS)

    def _read_vista(self, data: bytes) -> None:
        hdr, extra = parse_header(data[:0x400], VISTA_FIELDS, ">", 0x400)
        self.meta = {"format": "vista", "header": hdr, "header_extra": extra,
                     "file_size": len(data)}
        # The loader copies the first leaf byte to all four flags.
        if "tree1_leaves" in hdr:
            for key in ("tree2_leaves", "tree3_leaves", "tree4_leaves"):
                hdr[key] = hdr["tree1_leaves"]
        self.meta["colors"] = _colors(data[0x400:0x800])
        # Flags == 0 forces 258 x 258 and skips the optional sections.
        flags = hdr["has_landscape"]
        w = 258 if flags == 0 else (hdr["width"] or 258)
        h = 258 if flags == 0 else (hdr["height"] or 258)
        comp = bool(hdr["compression"] & 1)
        # Heights are read unconditionally, regardless of has_landscape
        self.grids["heights"], end = decode_heights(data, 0x800, w, h, comp)
        if flags & 1:
            self._read_sections(data, hdr, w, h, comp, VISTA_SECTION_KEYS)

    # ---- writing -------------------------------------------------------
    def to_bytes(self) -> bytes:
        return self._write_vp4() if self.meta["format"] == "vp4" else self._write_vista()

    def _section_bytes(self, name: str, w: int, h: int, comp: bool) -> bytes:
        m, g = self.meta, self.grids
        if name == "colors":
            return bytes(b for e in m["colors"]["entries"] for b in e)
        if name == "attributes":
            return bytes(b for e in m["attributes"]["entries"] for b in e)
        if name == "objects":
            return bytes.fromhex(m["objects_raw"])
        if name == "heights":
            return encode_heights(g["heights"], comp)
        if name in ("colormap", "shademap"):
            return encode_words(g[name], comp)
        if name in ("palette", "cloud_colors"):
            return bytes(b for e in m[name] for b in e)
        if name == "clouds":
            return encode_clouds(g["clouds"], comp)
        if name in ("background_name", "foreground_name"):
            if name + "_raw" in m:
                return bytes.fromhex(m[name + "_raw"])
            return m[name].encode("latin-1").ljust(0x80, b"\0")
        if name == "path":
            return bytes.fromhex(m["path_raw"])
        raise KeyError(name)

    def _present(self, name: str) -> bool:
        if name in ("heights", "colormap", "shademap", "clouds"):
            return name in self.grids
        if name in ("colors", "attributes", "palette", "cloud_colors",
                    "background_name", "foreground_name"):
            return name in self.meta
        return f"{name}_raw" in self.meta

    def _write_vp4(self) -> bytes:
        hdr = dict(self.meta["header"])
        w, h = hdr["width"], hdr["height"]
        comp = bool(hdr["compression"] & 1)
        # Saver order: colours, attributes, objects, heights,
        # colour map, shade map, palette, clouds, cloud colours, background
        # name, foreground name, path
        order = ["colors", "attributes", "objects", "heights", "colormap",
                 "shademap", "palette", "clouds", "cloud_colors",
                 "background_name", "foreground_name", "path"]
        body = bytearray()
        for name in order:
            key = "ofs_" + name
            if self._present(name):
                hdr[key] = 0x400 + len(body)
                body += self._section_bytes(name, w, h, comp)
            else:
                hdr[key] = 0
        head = build_header(hdr, self.meta["header_extra"], VP4_FIELDS, "<", 0x400)
        return bytes(head + body)

    def _write_vista(self) -> bytes:
        hdr = dict(self.meta["header"])
        w = hdr["width"] or 258
        h = hdr["height"] or 258
        comp = bool(hdr["compression"] & 1)
        body = bytearray()
        if "heights" in self.grids:
            body += encode_heights(self.grids["heights"], comp)
        for name in ["colormap", "shademap", "palette", "clouds", "cloud_colors",
                     "background_name", "foreground_name"]:
            key = "ofs_" + name
            if self._present(name):
                hdr[key] = 0x800 + len(body)
                body += self._section_bytes(name, w, h, comp)
            else:
                hdr[key] = 0
        head = build_header(hdr, self.meta["header_extra"], VISTA_FIELDS, ">", 0x400)
        colors = self._section_bytes("colors", w, h, comp)
        return bytes(head + colors + body)

    # ---- directory form (JSON + raw grids) ------------------------------
    def save_dir(self, out: Path) -> None:
        out.mkdir(parents=True, exist_ok=True)
        meta = dict(self.meta)
        meta["grids"] = {}
        for name, arr in self.grids.items():
            fn = f"{name}.bin"
            dtype = "<i2" if arr.dtype == np.int16 else "u1"
            arr.astype(dtype).tofile(out / fn)
            meta["grids"][name] = {"file": fn, "dtype": dtype, "shape": list(arr.shape)}
        (out / "scene.json").write_text(json.dumps(meta, indent=1))

    @classmethod
    def load_dir(cls, src: Path) -> "Scene":
        s = cls()
        s.meta = json.loads((src / "scene.json").read_text())
        for name, g in s.meta.pop("grids").items():
            arr = np.fromfile(src / g["file"], dtype=g["dtype"]).reshape(g["shape"])
            s.grids[name] = arr.astype(np.int16 if g["dtype"] == "<i2" else np.uint8)
        # JSON turns the colour table into lists already; named views are
        # derived data and ignored on write
        return s


# --------------------------------------------------------------------------

def check(path: Path) -> bool:
    data = path.read_bytes()
    scene = Scene.from_bytes(data)
    again = scene.to_bytes()
    ok = again == data
    if not ok:
        n = min(len(again), len(data))
        diff = next((i for i in range(n) if again[i] != data[i]), n)
        print(f"FAIL {path}: sizes {len(data)} -> {len(again)}, first diff at {diff:#x}")
    else:
        grids = ", ".join(f"{k} {v.shape[1]}x{v.shape[0]}" for k, v in scene.grids.items())
        print(f"ok   {path} ({scene.meta['format']}, {len(data)} bytes; {grids or 'no grids'})")
    return ok


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 2
    cmd, args = argv[1], argv[2:]
    if cmd == "check":
        return 0 if all([check(Path(a)) for a in args]) else 1
    if cmd == "dump":
        Scene.from_bytes(Path(args[0]).read_bytes()).save_dir(Path(args[1]))
        return 0
    if cmd == "build":
        Path(args[1]).write_bytes(Scene.load_dir(Path(args[0])).to_bytes())
        return 0
    if cmd == "fields-md":
        # header field tables for docs/formats/v4s.md, with the values found
        # in the given VP4 files
        scenes = [(Path(a).name, Scene.from_bytes(Path(a).read_bytes())) for a in args]
        cols = " | ".join(n for n, _ in scenes)
        print(f"| Offset | Type | Field | Global | Meaning / script command | {cols} |")
        print("| --- | --- | --- | --- | --- |" + " --- |" * len(scenes))
        for off, typ, key, g, note in VP4_FIELDS:
            vals = []
            for _, s in scenes:
                v = s.meta["header"][key]
                vals.append(f"{v:.6g}" if isinstance(v, float) else str(v))
            gs = f"`{g:#x}`" if g else ""
            print(f"| `{off:#05x}` | {typ} | `{key}` | {gs} | {note} | " + " | ".join(vals) + " |")
        return 0
    if cmd == "info":
        s = Scene.from_bytes(Path(args[0]).read_bytes())
        fields = VP4_FIELDS if s.meta["format"] == "vp4" else VISTA_FIELDS
        print(f"format {s.meta['format']}")
        for entry in fields:
            off, typ, key, g, note = entry[:5]
            v = s.meta["header"].get(key, "<absent>")
            print(f"{off:#05x} {key:24} {v!r:>16}  {note}")
        if s.meta["header_extra"]:
            print("unmapped non-zero bytes:", s.meta["header_extra"])
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
