//! Row codecs shared by every grid section: PackBits, the elevation delta
//! code, and the 2-byte big-endian row-length framing.
//!
//! All three match the expected behaviour (docs/formats/v4s.md
//! "Row compression"), so re-encoding a decoded row reproduces the renderer
//! bytes. The Python tool `tools/formats/v4s.py` is the standalone equivalent.

/// Decode PackBits data: `n >= 0` copies the next `n + 1` bytes,
/// `n < 0` repeats the next byte `1 - n` times.
pub fn packbits_decode(src: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len() * 2);
    let mut i = 0;
    while i < src.len() {
        let c = src[i];
        i += 1;
        if c < 128 {
            let n = c as usize + 1;
            let end = (i + n).min(src.len());
            out.extend_from_slice(&src[i..end]);
            i = end;
        } else {
            let n = 257 - c as usize;
            if i < src.len() {
                out.extend(std::iter::repeat_n(src[i], n));
                i += 1;
            }
        }
    }
    out
}

/// Length of the literal run starting at `pos`: the first `k < n-3`
/// where three equal bytes start, else `n`.
fn literal_len(buf: &[u8], pos: usize, n: usize) -> usize {
    if n < 3 {
        return n;
    }
    let end = pos + n - 3;
    let mut k = pos;
    while k < end {
        let b = buf[k];
        if buf[k + 1] == b && buf[k + 2] == b {
            return k - pos;
        }
        k += 1;
    }
    n
}

/// Length of the run of `buf[pos]`, at least 1, capped at `n`.
fn repeat_len(buf: &[u8], pos: usize, n: usize) -> usize {
    let b = buf[pos];
    let mut k = 1;
    while k < n && buf[pos + k] == b {
        k += 1;
    }
    k
}

/// The saver's PackBits encoder; runs and literals cap at 127.
pub fn packbits_encode(src: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len() + src.len() / 64 + 2);
    let mut pos = 0;
    let mut left = src.len();
    while left > 0 {
        let mut lit = literal_len(src, pos, left);
        while lit > 0 {
            let c = lit.min(127);
            out.push((c - 1) as u8);
            out.extend_from_slice(&src[pos..pos + c]);
            pos += c;
            left -= c;
            lit -= c;
        }
        if left > 0 {
            let mut rep = repeat_len(src, pos, left);
            while rep > 0 {
                let c = rep.min(127);
                out.push((1i32 - c as i32) as u8);
                out.push(src[pos]);
                pos += c;
                left -= c;
                rep -= c;
            }
        }
    }
    out
}

fn be_i16(b: &[u8], i: usize) -> i16 {
    i16::from_be_bytes([b[i], b[i + 1]])
}

/// Decode a delta-coded elevation row: a big-endian int16 start
/// value, then one signed byte per value holding the difference; `0x80` escapes
/// to a new absolute big-endian int16.
pub fn delta_decode(src: &[u8], count: usize) -> Result<Vec<i16>, String> {
    let mut out = vec![0i16; count];
    if count == 0 {
        if src.is_empty() {
            return Ok(out);
        }
        return Err(format!("delta row has {} trailing bytes", src.len()));
    }
    if src.len() < 2 {
        return Err(format!("delta row too short: {} bytes", src.len()));
    }
    let mut cur = be_i16(src, 0) as i32;
    out[0] = cur as i16;
    let mut i = 2;
    let mut j = 1;
    while i < src.len() && j < count {
        let b = src[i];
        i += 1;
        if b == 0x80 {
            if i + 1 >= src.len() {
                return Err("delta row: truncated escape".to_owned());
            }
            cur = be_i16(src, i) as i32;
            i += 2;
        } else {
            let d = b as i8 as i32;
            // (cur + d) wrapped to int16, like the C code's 16-bit arithmetic.
            cur = ((cur + d + 0x8000).rem_euclid(0x1_0000)) - 0x8000;
        }
        out[j] = cur as i16;
        j += 1;
    }
    if j != count {
        return Err(format!("delta row decoded {j} of {count} values"));
    }
    // Like `decode_words`' exact row length: the encoder writes one value per
    // delta, so anything left after the last value is a malformed row.
    if i != src.len() {
        return Err(format!("delta row has {} trailing bytes", src.len() - i));
    }
    Ok(out)
}

/// Encode a delta row.
pub fn delta_encode(row: &[i16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(row.len() * 2);
    if row.is_empty() {
        return out;
    }
    out.extend_from_slice(&row[0].to_be_bytes());
    for k in 1..row.len() {
        let d = row[k] as i32 - row[k - 1] as i32;
        if (-127..=127).contains(&d) {
            out.push(d as i8 as u8);
        } else {
            out.push(0x80);
            out.extend_from_slice(&row[k].to_be_bytes());
        }
    }
    out
}

/// Split a compressed section into per-row payloads (2-byte BE length prefix).
pub fn read_rows(data: &[u8], pos: usize, nrows: usize) -> Result<(Vec<&[u8]>, usize), String> {
    let mut rows = Vec::with_capacity(nrows);
    let mut at = pos;
    for _ in 0..nrows {
        if at + 2 > data.len() {
            return Err("section ends inside a row length".to_owned());
        }
        let n = u16::from_be_bytes([data[at], data[at + 1]]) as usize;
        at += 2;
        if at + n > data.len() {
            return Err("section ends inside a row payload".to_owned());
        }
        rows.push(&data[at..at + n]);
        at += n;
    }
    Ok((rows, at))
}

/// Frame a payload with its 2-byte big-endian length.
pub fn frame(payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 2);
    out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packbits_round_trips_runs_and_literals() {
        let input: Vec<u8> = [vec![7u8; 300], (0..=200u8).collect(), vec![0u8; 3]].concat();
        let encoded = packbits_encode(&input);
        assert_eq!(packbits_decode(&encoded), input);
    }

    #[test]
    fn packbits_decodes_the_spec_example() {
        // n = 0x80 repeats the next byte 129 times.
        assert_eq!(packbits_decode(&[0x80, 0x2a]).len(), 129);
        // n = 2 copies the next 3 bytes.
        assert_eq!(packbits_decode(&[0x02, 1, 2, 3]), vec![1, 2, 3]);
    }

    #[test]
    fn delta_round_trips() {
        let row: Vec<i16> = vec![0, 1, -1, 300, -300, 32767, -32768, 5];
        let encoded = delta_encode(&row);
        assert_eq!(delta_decode(&encoded, row.len()).unwrap(), row);
    }

    #[test]
    fn delta_uses_the_escape_for_large_steps() {
        let encoded = delta_encode(&[0, 1000]);
        assert_eq!(encoded[2], 0x80);
        assert_eq!(delta_decode(&encoded, 2).unwrap(), vec![0, 1000]);
    }

    #[test]
    fn delta_rejects_a_row_with_trailing_bytes() {
        // Two values fit in start + one delta; the fourth byte is extra.
        assert!(delta_decode(&[0x00, 0x00, 0x01, 0x02], 2).is_err());
        // The exact row still decodes.
        assert_eq!(delta_decode(&[0x00, 0x00, 0x01], 2).unwrap(), vec![0, 1]);
        // A row that decodes nothing accepts only an empty payload.
        assert!(delta_decode(&[0x00], 0).is_err());
        assert_eq!(delta_decode(&[], 0).unwrap(), Vec::<i16>::new());
    }

    #[test]
    fn delta_decodes_a_wrapped_step() {
        // 0x7fff then +1 wraps to -32768 in the decoder's 16-bit arithmetic.
        assert_eq!(
            delta_decode(&[0x7f, 0xff, 0x01], 2).unwrap(),
            vec![32767, -32768]
        );
    }

    #[test]
    fn delta_escapes_a_full_range_step() {
        let encoded = delta_encode(&[32767, -32768]);
        assert_eq!(encoded.len(), 5);
        assert_eq!(delta_decode(&encoded, 2).unwrap(), vec![32767, -32768]);
    }
}
