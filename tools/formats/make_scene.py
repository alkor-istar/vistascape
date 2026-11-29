#!/usr/bin/env python3
"""Write a small VP4 test scene with chosen header fields / colours.

Many scene parameters have no script command (see docs/parameters.md). This
writes a scene file that sets them directly, so a script can load it and
render it.

    make_scene.py OUT.v4s --base SCENE --heights SCENE
                  [--set key=value ...] [--color slot=R,G,B ...]
                  [--defaults [JSON]] [--colors-from SCENE]

--base         header + colour tables to start from; must be a VP4 scene or
               colour scheme (no sample is bundled)
--heights      scene whose elevation grid is used; width/height/grid spacing
               are taken from it, origin is set to 0
--set          header field by key (see `v4s.py info`), e.g. --set haze=1000
--color        colour slot by name or index (v4s_fields.COLOR_SLOTS),
               e.g. --color sky=255,0,0
--defaults     overwrite the header (after --base, before --set) with values
               from a local defaults JSON dump, when one is available
--colors-from  take the 256-entry colour table from this scene instead of
               the --base one; the attribute table stays the --base's

The output path is passed to the script's `LoadLandscape`, whose argument is a
single word: keep the path free of spaces.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from v4s import Scene  # noqa: E402
import v4s_fields  # noqa: E402

INSTALL = Path(__file__).resolve().parents[2] / "legacy-install"


def _value(old, text: str):
    return float(text) if isinstance(old, float) else int(text, 0)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("out")
    ap.add_argument("--base", default=str(INSTALL / "base.scm"))
    ap.add_argument("--heights", default=str(INSTALL / "heights.v4s"))
    ap.add_argument("--set", action="append", default=[], metavar="KEY=VALUE")
    ap.add_argument("--color", action="append", default=[], metavar="SLOT=R,G,B")
    ap.add_argument("--defaults", nargs="?", const=str(Path(__file__).resolve().parents[2]
                   / "defaults.json"),
                   metavar="JSON")
    ap.add_argument("--colors-from")
    a = ap.parse_args()

    base = Scene.from_bytes(Path(a.base).read_bytes())
    if base.meta["format"] != "vp4":
        ap.error("--base must be a VP4 scene or colour scheme")
    src = Scene.from_bytes(Path(a.heights).read_bytes())
    h = base.meta["header"]
    hs = src.meta["header"]
    grid = src.grids["heights"]
    gridup = dict(has_landscape=1, width=grid.shape[1], height=grid.shape[0],
                  grid_dx=hs["grid_dx"] or 30.0, grid_dy=hs["grid_dy"] or 30.0,
                  origin_x=0, origin_y=0)
    h.update(gridup)
    if a.defaults:
        # defaults.json holds saved parameter values; coerce each
        # to the file field's type (i32 fields are stored truncated)
        ftype = {k: t for (_, t, k, _, _) in v4s_fields.VP4_FIELDS}
        dj = json.loads(Path(a.defaults).read_text())["fields"]
        for k, v in dj.items():
            if k in h and k not in gridup:
                t = ftype.get(k)
                if t == "i32":
                    v = int(v)
                elif t == "f32":
                    v = float(v)
                elif t == "u8":
                    v = int(v)
                h[k] = v
        h.update(gridup)   # grid geometry always comes from --heights
    if a.colors_from:
        base.meta["colors"] = Scene.from_bytes(Path(a.colors_from).read_bytes()).meta["colors"]
    # keep only colour tables + elevations; everything else is derived by the legacy reader
    keep = {"format", "header", "header_extra", "colors", "attributes"}
    base.meta = {k: v for k, v in base.meta.items() if k in keep}
    base.grids = {"heights": grid}

    names = {v: k for k, v in v4s_fields.COLOR_SLOTS.items()}
    for item in a.set:
        key, val = item.split("=", 1)
        if key not in h:
            ap.error(f"unknown header field {key!r}")
        h[key] = _value(h[key], val)
    for item in a.color:
        slot, rgb = item.split("=", 1)
        idx = names[slot] if slot in names else int(slot, 0)
        base.meta["colors"]["entries"][idx] = [0] + [int(c) for c in rgb.split(",")]

    Path(a.out).write_bytes(base.to_bytes())
    return 0


if __name__ == "__main__":
    sys.exit(main())
