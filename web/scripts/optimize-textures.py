#!/usr/bin/env python3
"""Optimise the bundled texture library and write its manifest.

Reads the source artwork from ``textures/`` at the repository root and writes
browser-ready files under ``web/public/textures/``. Opaque images become JPEG;
images with an alpha channel become WebP so transparency survives.

Ground maps also get a derived **relief map** (the Enhanced material
splatting's height and normal source): a grayscale height proxy computed from
the source art's luminance, written as ``Ground/height/<name>.webp`` at half the
bundled map's resolution and recorded in the manifest entry's ``relief`` field.
The renderer upsamples it to the map's size and derives the tangent-space
normal from it at load (``render/textureRelief.ts``), so no normal map is
shipped: it would be a pure function of the height, at several times the size.

Usage (from ``web/`` or the repo root):

    python3 web/scripts/optimize-textures.py
    python3 web/scripts/optimize-textures.py --normals
    python3 web/scripts/optimize-textures.py --check
    python3 web/scripts/optimize-textures.py --stale

``--normals`` rebuilds only the relief maps and the manifest's ``relief``
fields, leaving the albedo files untouched. ``--source DIR`` reads the source
artwork from another directory.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from PIL import Image, ImageFilter, ImageOps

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
# Relief maps: the groups that get one, their resolution against the bundled
# map (a relief proxy is low-frequency, and half resolution keeps the bundle
# small), the blur that removes per-texel colour noise from the height, and the
# share of the luminance histogram clipped at each end before the stretch.
RELIEF_GROUPS = ("Ground",)
RELIEF_DIR = "height"
RELIEF_SCALE = 2
RELIEF_BLUR = 0.75
RELIEF_CUTOFF = 1
RELIEF_QUALITY = 85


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


def relief_target(group: str, stem: str) -> Path:
    return OUT / group / RELIEF_DIR / f"{stem}.webp"


def relief_size(width: int, height: int) -> tuple[int, int]:
    return max(1, -(-width // RELIEF_SCALE)), max(1, -(-height // RELIEF_SCALE))


def wrap_tiled(image: Image.Image) -> Image.Image:
    """The image tiled 3 × 3, so filters see the wrapped neighbours at the edges."""
    tiled = Image.new(image.mode, (image.width * 3, image.height * 3))
    for ty in range(3):
        for tx in range(3):
            tiled.paste(image, (tx * image.width, ty * image.height))
    return tiled


def make_relief(path: Path, width: int, height: int) -> tuple[Path, int, int]:
    """Write the relief (height) map of one source image for a bundled map of `width`×`height`.

    Luminance of the full-resolution source, resampled to the relief size and
    lightly blurred with wrap-around (the maps tile), then stretched to the full
    0..255 range with 1 % clipped at each end.
    """
    rw, rh = relief_size(width, height)
    with Image.open(path) as source:
        luminance = source.convert("RGB").convert("L")
    tiled = wrap_tiled(luminance).resize((rw * 3, rh * 3), Image.LANCZOS)
    tiled = tiled.filter(ImageFilter.GaussianBlur(RELIEF_BLUR))
    relief = tiled.crop((rw, rh, rw * 2, rh * 2))
    relief = ImageOps.autocontrast(relief, cutoff=RELIEF_CUTOFF)
    target = relief_target(path.parent.name, path.stem)
    target.parent.mkdir(parents=True, exist_ok=True)
    relief.convert("RGB").save(target, "WEBP", quality=RELIEF_QUALITY, method=6)
    return target, rw, rh


def relief_entry(path: Path, width: int, height: int) -> dict[str, object]:
    target, rw, rh = make_relief(path, width, height)
    return {"file": target.relative_to(OUT).as_posix(), "width": rw, "height": rh}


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
            entry: dict[str, object] = {
                "group": group,
                "name": path.stem,
                "file": target.relative_to(OUT).as_posix(),
                "width": width,
                "height": height,
                "alpha": transparent,
            }
            if group in RELIEF_GROUPS:
                entry["relief"] = relief_entry(path, width, height)
            entries.append(entry)
    entries.sort(key=lambda item: (str(item["group"]), str(item["name"]).lower()))
    return entries


def build_reliefs() -> list[dict[str, object]]:
    """`--normals`: redo the relief maps of the bundled maps, leaving the maps themselves alone."""
    entries: list[dict[str, object]] = json.loads(MANIFEST.read_text())
    for entry in entries:
        group = str(entry["group"])
        if group not in RELIEF_GROUPS:
            continue
        path = SOURCE / group / f"{entry['name']}.png"
        if not path.exists():
            raise SystemExit(f"missing source artwork for {entry['file']}: {path}")
        entry["relief"] = relief_entry(path, int(entry["width"]), int(entry["height"]))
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
        relief = entry.get("relief")
        if relief is not None:
            relief_path = OUT / str(relief["file"])
            expected = relief_size(int(entry["width"]), int(entry["height"]))
            if (relief["width"], relief["height"]) != expected:
                print(f"relief size mismatch: {relief_path} != {expected}", file=sys.stderr)
                return 1
            if not relief_path.exists():
                print(f"missing relief map: {relief_path}", file=sys.stderr)
                return 1
            with Image.open(relief_path) as image:
                if image.size != expected:
                    print(f"relief size mismatch: {relief_path} {image.size} != {expected}", file=sys.stderr)
                    return 1
        elif entry["group"] in RELIEF_GROUPS:
            print(f"missing relief entry: {entry['file']}", file=sys.stderr)
            return 1
    listed = {str(entry["file"]) for entry in entries}
    listed |= {str(entry["relief"]["file"]) for entry in entries if entry.get("relief")}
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


def generated_files() -> set[str]:
    """The bundle files the current source artwork would produce (no encoding)."""
    files: set[str] = set()
    for group in GROUPS:
        directory = SOURCE / group
        if not directory.is_dir():
            continue
        for path in sorted(directory.iterdir()):
            if path.suffix.lower() != ".png":
                continue
            with Image.open(path) as image:
                ext = "webp" if has_alpha(image) else "jpg"
            files.add(f"{group}/{path.stem}.{ext}")
            if group in RELIEF_GROUPS:
                files.add(f"{group}/{RELIEF_DIR}/{path.stem}.webp")
    return files


def stale_report() -> int:
    """Print manifest entries and bundle files whose source artwork is gone."""
    if not SOURCE.is_dir():
        print(f"missing source library: {SOURCE}", file=sys.stderr)
        return 1
    entries = json.loads(MANIFEST.read_text()) if MANIFEST.exists() else []
    sources = {
        group: {path.stem for path in (SOURCE / group).iterdir() if path.suffix.lower() == ".png"}
        for group in GROUPS
        if (SOURCE / group).is_dir()
    }
    issues = 0

    stale_entries = [entry for entry in entries if entry["name"] not in sources.get(entry["group"], set())]
    if stale_entries:
        print("manifest entries with no source artwork (drop from the manifest and the bundle):")
        for entry in stale_entries:
            print(f"  {entry['file']}")
        issues += len(stale_entries)

    generated = generated_files()
    orphans = sorted(
        path.relative_to(OUT).as_posix()
        for path in OUT.rglob("*")
        if path.is_file()
        and path.name != "LICENSE"
        and path.relative_to(OUT).as_posix() not in generated
    )
    if orphans:
        print("bundle files the source no longer generates (delete from web/public/textures):")
        for name in orphans:
            print(f"  {name}")
        issues += len(orphans)

    if issues == 0:
        print("no stale bundled textures")
    return 1 if issues else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="verify the outputs are current")
    parser.add_argument(
        "--stale",
        action="store_true",
        help="print bundled files and manifest entries whose source artwork is gone",
    )
    parser.add_argument(
        "--normals",
        action="store_true",
        help="rebuild only the relief (height/normal source) maps and the manifest's relief fields",
    )
    parser.add_argument("--source", type=Path, help="read the source artwork from this directory")
    args = parser.parse_args()
    if args.source is not None:
        global SOURCE
        SOURCE = args.source.resolve()

    if args.stale:
        return stale_report()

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

    entries = build_reliefs() if args.normals else build()
    MANIFEST.write_text(json.dumps(entries, indent=1) + "\n")
    total = sum((OUT / str(item["file"])).stat().st_size for item in entries)
    relief = sum((OUT / str(item["relief"]["file"])).stat().st_size for item in entries if item.get("relief"))
    print(
        f"wrote {len(entries)} textures, {total / 1e6:.1f} MB "
        f"(+{relief / 1e6:.1f} MB relief maps), manifest {MANIFEST}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
