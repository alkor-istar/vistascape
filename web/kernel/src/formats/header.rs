//! Scene header parsing and building for both on-disk variants.
//!
//! The header is a fixed field table (`v4s_fields.rs`, generated from
//! `tools/formats/v4s_fields.py`) plus the three fixed strings. Every byte the
//! table does not cover is written as zero by the renderer saver; bytes that
//! are not zero in a file are kept verbatim in `header_extra` so an
//! import → export round-trip is byte-identical (same rule as `v4s.py`).
//!
//! Layout: docs/formats/v4s.md.

use serde_json::{Map, Value};

use super::v4s_fields::{Field, FieldEncoding, FieldType, HeaderString};

/// Decode Latin-1 bytes up to the first NUL.
pub fn latin1_to_string(bytes: &[u8]) -> String {
    bytes
        .iter()
        .take_while(|b| **b != 0)
        .map(|b| *b as char)
        .collect()
}

/// Encode a string as Latin-1 bytes (characters above U+00FF become `?`).
pub fn string_to_latin1(value: &str) -> Vec<u8> {
    value
        .chars()
        .map(|c| if (c as u32) < 0x100 { c as u8 } else { b'?' })
        .collect()
}

/// Lowercase hex, two digits per byte.
pub(super) fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0xf) as usize] as char);
    }
    out
}

/// Inverse of [`hex_encode`] (either case).
pub(super) fn hex_decode(text: &str) -> Result<Vec<u8>, String> {
    let (pairs, rest) = text.as_bytes().as_chunks::<2>();
    if !rest.is_empty() {
        return Err("odd-length hex string".to_owned());
    }
    let digit = |c: u8| (c as char).to_digit(16).ok_or("bad hex");
    pairs
        .iter()
        .map(|&[hi, lo]| Ok((digit(hi)? * 16 + digit(lo)?) as u8))
        .collect()
}

/// A parsed header: mapped fields by key, plus the raw bytes outside them.
pub struct ParsedHeader {
    pub fields: Map<String, Value>,
    pub extra: Map<String, Value>,
}

/// Decode the header block of `size` bytes.
pub fn parse(
    buf: &[u8],
    strings: &[HeaderString],
    table: &[Field],
    big_endian: bool,
    size: usize,
) -> Result<ParsedHeader, String> {
    if buf.len() < size {
        return Err(format!("header is {} bytes, need {size}", buf.len()));
    }
    let mut fields = Map::new();
    let mut extra = Map::new();
    let mut covered = vec![false; size];
    for s in strings {
        let raw = &buf[s.offset..s.offset + s.size];
        fields.insert(s.key.to_owned(), Value::from(latin1_to_string(raw)));
        covered[s.offset..s.offset + s.size].fill(true);
    }
    // The Vista header's flags dword (0x84) gates three parameter blocks
    // (bits 1-3, loader the implementation). A field whose bit is clear is *absent*: the
    // original keeps its previous value, so VistaScape keeps the catalog default
    // and the raw bytes stay in `extra` for a byte-identical write-back. VP4
    // has no gated fields, so this is a no-op there.
    let flags = table
        .iter()
        .find(|f| f.key == "has_landscape")
        .filter(|f| f.offset + 4 <= size)
        .map(|f| read_i32(buf, f.offset, big_endian))
        .unwrap_or(0);
    for f in table {
        let width = field_width(f);
        if f.offset + width > size {
            return Err(format!("field {} runs past the header", f.key));
        }
        if f.block > 0 && flags & (1 << f.block) == 0 {
            continue;
        }
        let value = match f.ty {
            FieldType::U8 => Value::from(buf[f.offset]),
            FieldType::I32 => decode_i32(
                f.encoding,
                read_i32(buf, f.offset, int_big_endian(f, big_endian)),
            ),
            FieldType::F32 => {
                let v = negate_f32(f.encoding, read_f32(buf, f.offset, big_endian));
                if !v.is_finite() {
                    // JSON has no NaN/Inf: the field becomes null and its raw
                    // on-disk bytes go to header_extra, which `build` writes
                    // back while the field is still null.
                    extra.insert(
                        format!("{:#x}", f.offset),
                        Value::from(hex_encode(&buf[f.offset..f.offset + 4])),
                    );
                }
                Value::from(v as f64)
            }
        };
        fields.insert(f.key.to_owned(), value);
        covered[f.offset..f.offset + width].fill(true);
    }

    for s in strings {
        let raw = &buf[s.offset..s.offset + s.size];
        let value = fields
            .get(s.key)
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut canon = string_to_latin1(value);
        canon.resize(s.size, 0);
        if raw != canon.as_slice() {
            extra.insert(format!("{:#x}", s.offset), Value::from(hex_encode(raw)));
        }
    }
    for offset in 0x80..size {
        if !covered[offset] && buf[offset] != 0 {
            extra.insert(
                format!("{offset:#x}"),
                Value::from(hex_encode(&buf[offset..offset + 1])),
            );
        }
    }
    Ok(ParsedHeader { fields, extra })
}

/// Rebuild the header block from its fields and the preserved extra bytes.
pub fn build(
    fields: &Map<String, Value>,
    extra: &Map<String, Value>,
    strings: &[HeaderString],
    table: &[Field],
    big_endian: bool,
    size: usize,
) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; size];
    for s in strings {
        let text = fields
            .get(s.key)
            .and_then(Value::as_str)
            .unwrap_or_default();
        let bytes = string_to_latin1(text);
        let n = bytes.len().min(s.size);
        buf[s.offset..s.offset + n].copy_from_slice(&bytes[..n]);
    }
    for f in table {
        // A field absent from the map is a Vista parameter block the file did
        // not carry: write the canonical default (0). Any raw bytes the file
        // had there are restored from `extra` below.
        let Some(value) = fields.get(f.key) else {
            continue;
        };
        match f.ty {
            FieldType::U8 => buf[f.offset] = as_u8(value),
            FieldType::I32 => write_i32(
                &mut buf,
                f.offset,
                encode_i32(f.encoding, value),
                int_big_endian(f, big_endian),
            ),
            FieldType::F32 => write_f32(
                &mut buf,
                f.offset,
                negate_f32(f.encoding, as_f32(value)),
                big_endian,
            ),
        }
    }
    // `extra` restores bytes the fields do not describe: gaps, a gated Vista
    // block the file did not carry, a non-finite float (null field) and the
    // junk after a string's NUL. It must never overwrite a *live* field —
    // one present and non-null in `fields` whose Vista block (if any) is on in
    // the flags being written — or a stale entry would undo an edit.
    let flags = fields.get("has_landscape").map(as_i32).unwrap_or(0);
    let mut live = vec![false; size];
    for f in table {
        let gated_off = f.block > 0 && flags & (1 << f.block) == 0;
        if gated_off || fields.get(f.key).is_none_or(Value::is_null) {
            continue;
        }
        let end = (f.offset + field_width(f)).min(size);
        if f.offset < end {
            live[f.offset..end].fill(true);
        }
    }
    for s in strings {
        live[s.offset..(s.offset + s.size).min(size)].fill(true);
    }
    for (key, value) in extra {
        let offset = usize::from_str_radix(key.trim_start_matches("0x"), 16)
            .map_err(|_| format!("bad header_extra offset {key:?}"))?;
        let raw = hex_decode(value.as_str().unwrap_or_default())?;
        // A string's raw image (text, NUL, junk) applies whole while it still
        // decodes to the field's text; once the text is edited it is stale.
        let unchanged_string = strings.iter().any(|s| {
            s.offset == offset
                && raw.len() == s.size
                && fields
                    .get(s.key)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    == latin1_to_string(&raw)
        });
        let end = offset.saturating_add(raw.len()).min(size);
        for at in offset..end {
            if unchanged_string || !live[at] {
                buf[at] = raw[at - offset];
            }
        }
    }
    Ok(buf)
}

/// On-disk size of a field.
fn field_width(f: &Field) -> usize {
    match f.ty {
        FieldType::U8 => 1,
        _ => 4,
    }
}

/// Byte order of an int32 field: a `LittleEndian` field is a native dword
/// inside the big-endian header (the renderer's byte-swap skips it).
fn int_big_endian(f: &Field, big_endian: bool) -> bool {
    big_endian && f.encoding != FieldEncoding::LittleEndian
}

/// On-disk int32 -> canonical value (the Vista camera block is int32, the
/// canonical value is the float the renderer loads).
fn decode_i32(encoding: FieldEncoding, n: i32) -> Value {
    match encoding {
        FieldEncoding::Truncate => Value::from(n as f32 as f64),
        FieldEncoding::TruncateNegate => Value::from(-(n as f32) as f64),
        FieldEncoding::Millimetres => Value::from((n as f32 / 16.0) as f64),
        FieldEncoding::Reverse180 => Value::from((180.0 - n as f32) as f64),
        FieldEncoding::Divide30 => Value::from((n as f32 * 30.0) as f64),
        _ => Value::from(n),
    }
}

/// Canonical value -> on-disk int32.
fn encode_i32(encoding: FieldEncoding, value: &Value) -> i32 {
    match encoding {
        FieldEncoding::Truncate => as_f32(value) as i32,
        FieldEncoding::TruncateNegate => (-as_f32(value)) as i32,
        FieldEncoding::Millimetres => (as_f32(value) * 16.0) as i32,
        FieldEncoding::Reverse180 => (180.0 - as_f32(value)) as i32,
        FieldEncoding::Divide30 => (as_f32(value) / 30.0) as i32,
        _ => as_i32(value),
    }
}

/// Float32 on-disk <-> canonical value, both ways (only the sign differs, for
/// heading).
fn negate_f32(encoding: FieldEncoding, v: f32) -> f32 {
    match encoding {
        FieldEncoding::Negate => -v,
        _ => v,
    }
}

fn read_i32(buf: &[u8], offset: usize, big_endian: bool) -> i32 {
    let b = *buf[offset..]
        .first_chunk::<4>()
        .expect("field inside the header");
    if big_endian {
        i32::from_be_bytes(b)
    } else {
        i32::from_le_bytes(b)
    }
}

fn read_f32(buf: &[u8], offset: usize, big_endian: bool) -> f32 {
    f32::from_bits(read_i32(buf, offset, big_endian) as u32)
}

fn write_i32(buf: &mut [u8], offset: usize, value: i32, big_endian: bool) {
    let b = if big_endian {
        value.to_be_bytes()
    } else {
        value.to_le_bytes()
    };
    buf[offset..offset + 4].copy_from_slice(&b);
}

fn write_f32(buf: &mut [u8], offset: usize, value: f32, big_endian: bool) {
    write_i32(buf, offset, value.to_bits() as i32, big_endian);
}

/// Integer field value; a float in the JSON is truncated toward zero like the
/// expected `(int)` cast.
pub fn as_i32(value: &Value) -> i32 {
    match value.as_i64() {
        Some(i) => i as i32,
        None => value.as_f64().unwrap_or(0.0) as i32,
    }
}

/// Float field value.
pub fn as_f32(value: &Value) -> f32 {
    value.as_f64().unwrap_or(0.0) as f32
}

/// Byte field value (clamped to 0..=255).
pub fn as_u8(value: &Value) -> u8 {
    let n = value
        .as_i64()
        .unwrap_or_else(|| value.as_f64().unwrap_or(0.0) as i64);
    n.clamp(0, 255) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latin1_round_trips_high_bytes() {
        let bytes = [b'A', 0xe9, 0, b'Z'];
        let text = latin1_to_string(&bytes);
        assert_eq!(text, "Aé");
        assert_eq!(string_to_latin1(&text), vec![b'A', 0xe9]);
    }

    #[test]
    fn hex_round_trips() {
        assert_eq!(
            hex_decode(&hex_encode(&[0, 1, 0xfe])).unwrap(),
            vec![0, 1, 0xfe]
        );
        assert!(hex_decode("abc").is_err());
    }

    #[test]
    fn non_finite_floats_round_trip_through_their_raw_bits() {
        use crate::formats::v4s_fields::{VP4_FIELDS, VP4_STRINGS};
        let field = VP4_FIELDS
            .iter()
            .find(|f| f.ty == FieldType::F32)
            .expect("a float field");
        for bits in [
            f32::NAN.to_bits(),
            0xffc0_1234,
            f32::INFINITY.to_bits(),
            f32::NEG_INFINITY.to_bits(),
        ] {
            let mut buf = vec![0u8; 0x400];
            buf[..12].copy_from_slice(b"VP4 DEM File");
            buf[field.offset..field.offset + 4].copy_from_slice(&bits.to_le_bytes());
            let parsed = parse(&buf, VP4_STRINGS, VP4_FIELDS, false, 0x400).unwrap();
            assert!(parsed.fields[field.key].is_null());
            let back = build(
                &parsed.fields,
                &parsed.extra,
                VP4_STRINGS,
                VP4_FIELDS,
                false,
                0x400,
            )
            .unwrap();
            assert_eq!(back, buf, "bits {bits:#x}");
            // An edited, finite value replaces the preserved bits.
            let mut fields = parsed.fields.clone();
            fields.insert(field.key.to_owned(), Value::from(2.5));
            let edited = build(
                &fields,
                &parsed.extra,
                VP4_STRINGS,
                VP4_FIELDS,
                false,
                0x400,
            )
            .unwrap();
            assert_eq!(
                &edited[field.offset..field.offset + 4],
                &2.5f32.to_le_bytes()
            );
        }
    }

    #[test]
    fn stale_extra_bytes_never_overwrite_a_live_gated_field() {
        use crate::formats::v4s_fields::{VISTA_FIELDS, VP4_STRINGS};
        let flags_at = 0x84;
        let camera = VISTA_FIELDS
            .iter()
            .find(|f| f.key == "camera_x")
            .expect("camera_x");
        assert_eq!(camera.block, 1);
        let mut buf = vec![0u8; 0x400];
        buf[..14].copy_from_slice(b"Vista DEM File");
        // Bit 1 clear: the camera block is absent, its bytes are stale.
        buf[flags_at..flags_at + 4].copy_from_slice(&1i32.to_be_bytes());
        buf[camera.offset..camera.offset + 4].copy_from_slice(&0x1234_5678i32.to_be_bytes());
        let parsed = parse(&buf, VP4_STRINGS, VISTA_FIELDS, true, 0x400).unwrap();
        assert!(!parsed.fields.contains_key("camera_x"));
        assert!(!parsed.extra.is_empty());
        let build_with = |fields: &Map<String, Value>| {
            build(
                fields,
                &parsed.extra,
                VP4_STRINGS,
                VISTA_FIELDS,
                true,
                0x400,
            )
            .unwrap()
        };
        // A no-op write keeps the stale bytes.
        assert_eq!(build_with(&parsed.fields), buf);
        // A present field whose block stays off is still dead: the file wins.
        let mut fields = parsed.fields.clone();
        fields.insert("camera_x".to_owned(), Value::from(1000.0));
        let dead = build_with(&fields);
        assert_eq!(
            &dead[camera.offset..camera.offset + 4],
            &0x1234_5678i32.to_be_bytes()
        );
        // Turning the block on makes the field live: its value wins.
        fields.insert("has_landscape".to_owned(), Value::from(3));
        let live = build_with(&fields);
        assert_eq!(
            &live[camera.offset..camera.offset + 4],
            &1000i32.to_be_bytes()
        );
        assert_eq!(&live[flags_at..flags_at + 4], &3i32.to_be_bytes());
    }

    #[test]
    fn a_string_keeps_its_junk_only_while_unchanged() {
        use crate::formats::v4s_fields::{VP4_FIELDS, VP4_STRINGS};
        let mut buf = vec![0u8; 0x400];
        buf[..12].copy_from_slice(b"VP4 DEM File");
        buf[0x20..0x26].copy_from_slice(b"Bay\0zz");
        let parsed = parse(&buf, VP4_STRINGS, VP4_FIELDS, false, 0x400).unwrap();
        assert_eq!(parsed.fields["name"], "Bay");
        let build_with = |fields: &Map<String, Value>| {
            build(fields, &parsed.extra, VP4_STRINGS, VP4_FIELDS, false, 0x400).unwrap()
        };
        assert_eq!(build_with(&parsed.fields), buf);
        let mut fields = parsed.fields.clone();
        fields.insert("name".to_owned(), Value::from("Yosemite"));
        let edited = build_with(&fields);
        let mut expected = [0u8; 0x20];
        expected[..8].copy_from_slice(b"Yosemite");
        assert_eq!(&edited[0x20..0x40], &expected);
    }

    #[test]
    fn int_fields_truncate_floats() {
        assert_eq!(as_i32(&Value::from(-105.7)), -105);
        assert_eq!(as_i32(&Value::from(7)), 7);
        assert_eq!(as_u8(&Value::from(300)), 255);
    }
}
