# CLD — Legacy cloud pattern

A cloud pattern is a 256 × 256 density bitmap: one byte per cell, 0 = clear
and 255 = fully dense. A scene stores its pattern in the `clouds` section
([v4s.md](v4s.md#grids)); a standalone `.CLD` file carries the same bitmap.

## Two encodings

There are two encodings in circulation:

1. **Raw bitmap** — what the legacy save/load path uses. Exactly 65,536 bytes,
   row-major `idx = col + row × 256`, no header and no compression.
2. **PCX image** — some distributed patterns are ordinary 8-bit ZSoft PCX
   images whose pixel values are the density. The legacy loader has no PCX
   path, so loading one through the raw path treats the PCX header and RLE
   stream as density bytes.

The app's **Load `.CLD`…** follows the raw path: it overlays at most 65,536
bytes onto the current 256 × 256 buffer. A shorter file replaces only the bytes
it contains and leaves the rest of the buffer as it was (the default pattern,
a scene section or a previous load); a longer file is truncated. **Import
image…** deliberately decodes the picture instead, so a PCX sample can be used
as the image it is.

## PCX layout

The PCX samples are standard 8-bit, one-plane, 256 × 256 images:

| Offset | Size | Field | Value |
| --- | --- | --- | --- |
| 0x00 | 1 | manufacturer | 0x0a |
| 0x01 | 1 | version | 5 |
| 0x02 | 1 | encoding | 1 (RLE) |
| 0x03 | 1 | bits per pixel | 8 |
| 0x04 | 8 | xmin, ymin, xmax, ymax (u16 LE) | 0, 0, 255, 255 |
| 0x0c | 4 | horizontal/vertical dpi | 256, 256 |
| 0x41 | 1 | planes | 1 |
| 0x42 | 2 | bytes per line | 256 |
| 0x80 | … | RLE pixel data, row by row | see below |
| end − 769 | 769 | palette marker 0x0c + 256 × RGB | grey ramp `(i, i, i)` |

RLE: a byte ≥ 0xc0 is a run of `(byte & 0x3f)` copies of the next byte;
any other byte is a literal. Runs never cross a scan line; a single byte
≥ 0xc0 is written as a run of one. [`tools/formats/cld.py`](../../tools/formats/cld.py)
reads and writes this layout exactly.

## Import image conversion

**Import image…** on the Sky screen accepts an ordinary picture and converts it
to the density buffer, so a modern image can drive the cloud layer without
first being written as a raw `.CLD`.

- **Formats.** PNG/JPEG/WebP decode in the browser; BMP/TGA/PCX decode in the
  kernel. A PCX `.CLD` picked here is decoded as the picture it contains.
- **Density meaning.** The byte is cloud density: 0 clear, 255 dense.
- **Conversion:**
  1. luminance — Rec. 601 `0.299 R + 0.587 G + 0.114 B`;
  2. alpha over black — a transparent pixel contributes 0;
  3. cover, not stretch — a non-square picture is centre-cropped to its
     largest centred square;
  4. area-average box filter — each destination cell is the exact average of
     the source area it covers.
- The result becomes the document's `cloudPatternBlobId`, so it is one
  undoable edit, saved in `.vscape` and written to the `clouds` section of a
  legacy export.
- Decode failures are reported in the Sky screen's status line.

## Tools

`cld.py` reads and writes the PCX form (the raw form is a plain byte file):

```sh
python3 tools/formats/cld.py info pattern.cld
python3 tools/formats/cld.py check pattern.cld
```

## Validation

- Raw: accept 0…65,536 bytes; a longer file is truncated.
- PCX: require manufacturer 0x0a, encoding 1, 8 bits per pixel, one plane and
  a 256 × 256 image; reject a run that would cross a scan line.
- Density values are used as-is; no gamma or colour conversion is applied.
