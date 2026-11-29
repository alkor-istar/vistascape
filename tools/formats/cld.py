#!/usr/bin/env python3
"""Read and write the PCX form of a legacy cloud pattern (.CLD) losslessly.

Some distributed .CLD files are ordinary 8-bit ZSoft PCX images (version 5,
RLE, one plane), 256 x 256, with the 256-colour VGA palette appended
(0x0C + 768 bytes). The pixels are the cloud density map that a scene stores
in its `clouds` section (docs/formats/v4s.md, docs/formats/cld.md). The
save/load path also accepts a raw 64 KiB density buffer, which has no header;
this tool handles the PCX form.

Usage:
    cld.py check FILE...        # parse -> write, compare bytes
    cld.py info  FILE
"""
from __future__ import annotations

import struct
import sys
from pathlib import Path

import numpy as np

HEADER = struct.Struct("<BBBBHHHHHH48sBBHHHH54s")


def rle_decode(data: bytes, pos: int, count: int) -> tuple[bytes, int]:
    out = bytearray()
    while len(out) < count:
        b = data[pos]
        pos += 1
        if b >= 0xC0:
            out += bytes([data[pos]]) * (b & 0x3F)
            pos += 1
        else:
            out.append(b)
    return bytes(out), pos


def rle_encode_line(line: bytes) -> bytes:
    """Standard PCX run encoding, runs <= 63, never crossing a scan line."""
    out = bytearray()
    i, n = 0, len(line)
    while i < n:
        b = line[i]
        run = 1
        while i + run < n and run < 63 and line[i + run] == b:
            run += 1
        if run > 1 or b >= 0xC0:
            out += bytes([0xC0 | run, b])
        else:
            out.append(b)
        i += run
    return bytes(out)


def parse(data: bytes) -> dict:
    (manuf, ver, enc, bpp, x0, y0, x1, y1, hdpi, vdpi, egapal, _res, planes,
     bpl, paltype, hs, vs, filler) = HEADER.unpack_from(data, 0)
    if manuf != 0x0A or enc != 1 or bpp != 8 or planes != 1:
        raise ValueError("not an 8-bit RLE PCX")
    w, h = x1 - x0 + 1, y1 - y0 + 1
    pix, end = rle_decode(data, 128, bpl * h)
    img = np.frombuffer(pix, np.uint8).reshape(h, bpl)[:, :w].copy()
    palette = None
    tail = data[end:]
    if len(tail) >= 769 and tail[-769] == 0x0C:
        palette = np.frombuffer(tail[-768:], np.uint8).reshape(256, 3).copy()
        tail = tail[:-769]
    return {"header": data[:128], "width": w, "height": h, "bytes_per_line": bpl,
            "pixels": img, "palette": palette, "trailing": tail}


def write(p: dict) -> bytes:
    out = bytearray(p["header"])
    bpl = p["bytes_per_line"]
    for row in p["pixels"]:
        line = row.tobytes().ljust(bpl, b"\0")
        out += rle_encode_line(line)
    out += p["trailing"]
    if p["palette"] is not None:
        out += b"\x0c" + p["palette"].tobytes()
    return bytes(out)


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__)
        return 2
    cmd, files = argv[1], argv[2:]
    ok = True
    for f in files:
        data = Path(f).read_bytes()
        p = parse(data)
        if cmd == "info":
            print(f"{f}: {p['width']}x{p['height']}, values {p['pixels'].min()}..{p['pixels'].max()}, "
                  f"palette {'yes' if p['palette'] is not None else 'no'}, trailing {len(p['trailing'])} bytes")
        elif cmd == "check":
            same = write(p) == data
            ok &= same
            print(("ok   " if same else "FAIL ") + f)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
