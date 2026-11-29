#!/usr/bin/env python3
"""Optimise the bundled texture library and write its manifest.

Reads the source artwork from ``textures/`` at the repository root and writes
browser-ready files under ``web/public/textures/``. Opaque images become JPEG;
images with an alpha channel become WebP so transparency survives.

Usage (from ``web/`` or the repo root):

    python3 web/scripts/optimize-textures.py
    python3 web/scripts/optimize-textures.py --check
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from PIL import Image

WEB = Path(__file__).resolve().parent.parent
REPO = WEB.parent
SOURCE = REPO / "textures"
OUT = WEB / "public" / "textures"
MANIFEST = WEB / "src" / "scene" / "textureManifest.json"

# Ground/water/tree/house maps are sampled at close range; the sky and overlay
# art covers large areas and keeps more detail.
MAX_WIDTH = {
    "BackGr": 1024,
    "ForeGr": 1024,
    "Ground": 512,
    "House": 512,
    "Sky": 1024,
    "Tree": 512,
    "Water": 512,
}
DEFAULT_MAX_WIDTH = 512
GROUPS = ("BackGr", "ForeGr", "Ground", "House", "Sky", "Tree", "Water")
WEBP_QUALITY = 82
JPEG_QUALITY = 85


def has_alpha(image: Image.Image) -> bool:
    return image.mode in ("RGBA", "LA") and image.getchannel("A").getextrema()[0] < 255


def convert(path: Path) -> tuple[Path, int, int, bool]:
    image = Image.open(path)
    transparent = has_alpha(image)
    group = path.parent.name
    limit = MAX_WIDTH.get(group, DEFAULT_MAX_WIDTH)
    if image.width > limit:
        height = round(image.height * limit / image.width)
        image = image.resize((limit, height), Image.LANCZOS)
    if transparent:
        image = image.convert("RGBA")
        target = OUT / group / f"{path.stem}.webp"
        target.parent.mkdir(parents=True, exist_ok=True)
        image.save(target, "WEBP", quality=WEBP_QUALITY, method=6)
    else:
        image = image.convert("RGB")
        target = OUT / group / f"{path.stem}.jpg"
        target.parent.mkdir(parents=True, exist_ok=True)
        image.save(target, "JPEG", quality=JPEG_QUALITY, optimize=True, progressive=True)
    return target, image.width, image.height, transparent


def build() -> list[dict[str, object]]:
    entries: list[dict[str, object]] = []
    for group in GROUPS:
        directory = SOURCE / group
        if not directory.is_dir():
            continue
        for path in sorted(directory.iterdir()):
            if path.suffix.lower() != ".png":
                continue
            target, width, height, transparent = convert(path)
            entries.append(
                {
                    "group": group,
                    "name": path.stem,
                    "legacy": f"Texture/{group}/{path.stem}.tga",
                    "file": target.relative_to(OUT).as_posix(),
                    "width": width,
                    "height": height,
                    "alpha": transparent,
                }
            )
    entries.sort(key=lambda item: (str(item["group"]), str(item["name"]).lower()))
    return entries


def check_outputs() -> int:
    """Validate the committed manifest and files without the source artwork."""
    if not MANIFEST.exists():
        print(f"missing manifest: {MANIFEST}", file=sys.stderr)
        return 1
    entries = json.loads(MANIFEST.read_text())
    for entry in entries:
        path = OUT / str(entry["file"])
        if not path.exists():
            print(f"missing texture: {path}", file=sys.stderr)
            return 1
        with Image.open(path) as image:
            if image.size != (entry["width"], entry["height"]):
                print(f"size mismatch: {path} {image.size} != {(entry['width'], entry['height'])}", file=sys.stderr)
                return 1
    listed = {str(entry["file"]) for entry in entries}
    actual = {
        path.relative_to(OUT).as_posix()
        for path in OUT.rglob("*")
        if path.is_file() and path.name != "LICENSE"
    }
    if listed != actual:
        print(f"manifest/file mismatch: {sorted(actual - listed)[:5]} / {sorted(listed - actual)[:5]}", file=sys.stderr)
        return 1
    print(f"ok   {MANIFEST} ({len(entries)} textures)")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="verify the outputs are current")
    args = parser.parse_args()

    if args.check:
        if not SOURCE.is_dir():
            return check_outputs()
        entries = build()
        text = json.dumps(entries, indent=1) + "\n"
        current = MANIFEST.read_text() if MANIFEST.exists() else ""
        if current != text:
            print(f"stale: {MANIFEST} — run python3 web/scripts/optimize-textures.py", file=sys.stderr)
            return 1
        print(f"ok   {MANIFEST} ({len(entries)} textures)")
        return 0

    if not SOURCE.is_dir():
        print(f"missing source library: {SOURCE}", file=sys.stderr)
        return 1

    entries = build()
    MANIFEST.write_text(json.dumps(entries, indent=1) + "\n")
    total = sum((OUT / str(item["file"])).stat().st_size for item in entries)
    print(f"wrote {len(entries)} textures, {total / 1e6:.1f} MB, manifest {MANIFEST}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
