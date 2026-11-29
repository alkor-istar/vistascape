#!/usr/bin/env python3
"""Validate docs/parameters.json against the legacy header field table.

The catalogue is the documented source for the scene parameters and script
commands.  This check keeps it in step with the format code without needing an
installed copy of the legacy application:

* every VP4 header field in ``v4s_fields.VP4_FIELDS`` is either referenced by
  a catalogue row or listed in ``STRUCTURAL_FIELDS`` below;
* every referenced field exists, and its offset/type match the field table;
* every script command named by a parameter, colour slot or action exists in
  the script command table.

Usage (from the repository root or ``tools/formats``)::

    python3 tools/formats/validate_parameters.py
    python3 tools/formats/validate_parameters.py --json docs/parameters.json

The checker only reads ``docs/parameters.json``, ``v4s_fields.py`` and
``web/src/scene/script/commandTable.json``.  It never reads a legacy install,
sample scene or defaults dump.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]

sys.path.insert(0, str(HERE))
import v4s_fields  # noqa: E402

# Header fields that describe the container rather than a scene parameter.
# They are accounted for here because no catalogue row edits them.
STRUCTURAL_FIELDS = {
    # File identity and strings.
    "magic",
    "name",
    "description",
    # Section offsets and the section-table bookkeeping.
    "ofs_colors",
    "ofs_attributes",
    "ofs_objects",
    "ofs_heights",
    "ofs_colormap",
    "ofs_shademap",
    "ofs_palette",
    "ofs_clouds",
    "ofs_cloud_colors",
    "ofs_background_name",
    "ofs_foreground_name",
    "ofs_path",
    # Derived or reserved fields covered by a neighbouring catalogue row.
    "width",
    "height",
    "version",
    "compression",
    "has_landscape",
    "image_buffer_w",
    "image_buffer_h",
    "tree_density_mean",
    "tree_size_mean",
}

FRAME_LINE = "(frame line)"
# Vista-header fields with no VP4 counterpart (a separate, older layout).
VISTA_ONLY_FIELDS = {
    "polygon_size",
    "unused_header_f",
    "unused_header_g",
    "unused_header_h",
    "unused_header_i",
    "unused_header_d",
    "unused_header_e",
}
COMMAND_TABLE = REPO / "web/src/scene/script/commandTable.json"


def load_catalogue(path: Path) -> dict:
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def load_commands(path: Path) -> set[str]:
    if not path.exists():
        return set()
    with path.open(encoding="utf-8") as handle:
        table = json.load(handle)
    return {name.lower() for entry in table for name in entry.get("names", [])}


def field_table() -> dict[str, tuple[int, str]]:
    return {key: (offset, typ) for offset, typ, key, *_ in v4s_fields.VP4_FIELDS}


def referenced_fields(catalogue: dict) -> dict[str, tuple[str, int, str]]:
    out: dict[str, tuple[str, int, str]] = {}
    for parameter in catalogue.get("parameters", []):
        for entry in parameter.get("v4s", []):
            key = entry.get("key")
            if not key:
                continue
            out.setdefault(
                key,
                (parameter.get("id", "?"), int(entry.get("offset", "0"), 0), entry.get("type", "")),
            )
    return out


def script_commands(catalogue: dict) -> list[tuple[str, list[str]]]:
    uses: list[tuple[str, list[str]]] = []
    for parameter in catalogue.get("parameters", []):
        uses.append((f"parameter {parameter.get('id', '?')}", parameter.get("script", [])))
    for colour in catalogue.get("colors", []):
        uses.append((f"colour slot {colour.get('slot', '?')}", colour.get("script", [])))
    for action, description in catalogue.get("actions", {}).items():
        uses.append((f"action {action}", [action]))
    return uses


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--json",
        type=Path,
        default=REPO / "docs/parameters.json",
        help="catalogue to check (default: docs/parameters.json)",
    )
    parser.add_argument(
        "--commands",
        type=Path,
        default=COMMAND_TABLE,
        help="script command table (default: web/src/scene/script/commandTable.json)",
    )
    args = parser.parse_args(argv)

    catalogue = load_catalogue(args.json)
    fields = field_table()
    refs = referenced_fields(catalogue)
    errors: list[str] = []

    unknown = sorted(set(refs) - set(fields) - STRUCTURAL_FIELDS)
    for key in unknown:
        owner, offset, typ = refs[key]
        errors.append(
            f"{owner}: field {key!r} ({offset:#x} {typ}) is not in VP4_FIELDS"
        )

    for key, (owner, offset, typ) in sorted(refs.items()):
        if key not in fields:
            continue
        table_offset, table_type = fields[key]
        if offset != table_offset or typ != table_type:
            errors.append(
                f"{owner}: field {key!r} is {offset:#x} {typ} in parameters.json, "
                f"but {table_offset:#x} {table_type} in v4s_fields.py"
            )

    unaccounted = sorted(set(fields) - set(refs) - STRUCTURAL_FIELDS)
    for key in unaccounted:
        offset, typ = fields[key]
        errors.append(
            f"header field {key!r} ({offset:#x} {typ}) has no catalogue row; "
            "add a row or list it in STRUCTURAL_FIELDS"
        )

    commands = load_commands(args.commands)
    if not commands:
        errors.append(f"no script commands loaded from {args.commands}")

    for owner, names in script_commands(catalogue):
        for name in names:
            if name in (FRAME_LINE, "…") or not name:
                continue
            command = name.split()[0] if " " in name else name
            if command.lower() not in commands:
                errors.append(f"{owner}: script command {name!r} is not in the command table")

    # Vista-only field names must still be known canonical field names.
    canonical = set(fields)
    for offset, typ, key, *_ in v4s_fields.VISTA_FIELDS:
        if key not in canonical and key not in VISTA_ONLY_FIELDS:
            errors.append(
                f"Vista header field {key!r} ({offset:#x} {typ}) has no VP4 counterpart"
            )

    for error in errors:
        print(f"error: {error}", file=sys.stderr)
    if errors:
        print(f"{len(errors)} problem(s)", file=sys.stderr)
        return 1

    accounted = len(set(fields) & set(refs))
    print(
        f"ok: {accounted} header fields referenced by the catalogue, "
        f"{len(fields) - accounted} structural, "
        f"{sum(len(names) for _, names in script_commands(catalogue))} script entries"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
