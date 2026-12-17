//! The volumetric clouds' 3D noise volume (Enhanced `volumetricClouds`).
//!
//! A `size³` `RGBA8` volume that tiles seamlessly in all three axes (every
//! noise below is periodic with period 1 in volume coordinates), so the
//! renderer samples it with `REPEAT` wrapping:
//!
//! - **R** — Perlin–Worley: a three-octave periodic Perlin fbm remapped by
//!   an inverted Worley fbm, the billowy base shape of the clouds;
//! - **G, B, A** — inverted Worley fbm at increasing cell counts (8, 16, 32
//!   cells per period at the lowest octave), the erosion detail.
//!
//! The volume is a pure function of `(size, seed)`: it uses only integer
//! hashing, `f64` add/multiply/`floor`/`sqrt` (correctly rounded on every
//! target) and no transcendental calls, so the native and wasm builds are
//! bit-identical (the golden hash below is checked by both).

/// A 32-bit integer hash of a lattice point and a seed (wrapping, so the
/// same on every target).
fn hash(x: i64, y: i64, z: i64, seed: u32) -> u32 {
    let mut h = seed ^ 0x9e37_79b9;
    for v in [x as u32, y as u32, z as u32] {
        h ^= v.wrapping_mul(0x85eb_ca6b);
        h = h.rotate_left(13).wrapping_mul(0xc2b2_ae35);
        h ^= h >> 16;
    }
    h = h.wrapping_mul(0x27d4_eb2f);
    h ^ (h >> 15)
}

/// The hash as a fraction in `[0, 1)` (24 bits, exact in `f64`).
fn unit(h: u32) -> f64 {
    f64::from(h >> 8) / 16_777_216.0
}

fn wrap(v: i64, period: i64) -> i64 {
    v.rem_euclid(period)
}

/// The quintic fade of improved Perlin noise.
fn fade(t: f64) -> f64 {
    t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
}

/// The twelve cube-edge gradients of improved Perlin noise.
const GRADIENTS: [[f64; 3]; 12] = [
    [1.0, 1.0, 0.0],
    [-1.0, 1.0, 0.0],
    [1.0, -1.0, 0.0],
    [-1.0, -1.0, 0.0],
    [1.0, 0.0, 1.0],
    [-1.0, 0.0, 1.0],
    [1.0, 0.0, -1.0],
    [-1.0, 0.0, -1.0],
    [0.0, 1.0, 1.0],
    [0.0, -1.0, 1.0],
    [0.0, 1.0, -1.0],
    [0.0, -1.0, -1.0],
];

/// Periodic Perlin noise, roughly in `[-1, 1]`: `p` in volume units, `period`
/// lattice cells per unit.
pub fn perlin(p: [f64; 3], period: i64, seed: u32) -> f64 {
    let q = [
        p[0] * period as f64,
        p[1] * period as f64,
        p[2] * period as f64,
    ];
    let cell = [q[0].floor(), q[1].floor(), q[2].floor()];
    let f = [q[0] - cell[0], q[1] - cell[1], q[2] - cell[2]];
    let c = [cell[0] as i64, cell[1] as i64, cell[2] as i64];
    let mut corners = [0.0f64; 8];
    for (index, corner) in corners.iter_mut().enumerate() {
        let o = [
            (index & 1) as i64,
            ((index >> 1) & 1) as i64,
            ((index >> 2) & 1) as i64,
        ];
        let h = hash(
            wrap(c[0] + o[0], period),
            wrap(c[1] + o[1], period),
            wrap(c[2] + o[2], period),
            seed,
        );
        let g = GRADIENTS[(h % 12) as usize];
        let d = [f[0] - o[0] as f64, f[1] - o[1] as f64, f[2] - o[2] as f64];
        *corner = g[0] * d[0] + g[1] * d[1] + g[2] * d[2];
    }
    let u = [fade(f[0]), fade(f[1]), fade(f[2])];
    let lerp = |a: f64, b: f64, t: f64| a + (b - a) * t;
    let x00 = lerp(corners[0], corners[1], u[0]);
    let x10 = lerp(corners[2], corners[3], u[0]);
    let x01 = lerp(corners[4], corners[5], u[0]);
    let x11 = lerp(corners[6], corners[7], u[0]);
    lerp(lerp(x00, x10, u[1]), lerp(x01, x11, u[1]), u[2])
}

/// Periodic inverted Worley (cellular) noise in `[0, 1]`: 1 at a feature
/// point, 0 a cell or more away. `cells` feature cells per unit.
pub fn worley(p: [f64; 3], cells: i64, seed: u32) -> f64 {
    let q = [
        p[0] * cells as f64,
        p[1] * cells as f64,
        p[2] * cells as f64,
    ];
    let cell = [
        q[0].floor() as i64,
        q[1].floor() as i64,
        q[2].floor() as i64,
    ];
    let mut best = f64::INFINITY;
    for dz in -1..=1 {
        for dy in -1..=1 {
            for dx in -1..=1 {
                let n = [cell[0] + dx, cell[1] + dy, cell[2] + dz];
                let h = hash(
                    wrap(n[0], cells),
                    wrap(n[1], cells),
                    wrap(n[2], cells),
                    seed,
                );
                let jitter = [
                    unit(h),
                    unit(h.wrapping_mul(0x2c1b_3c6d)),
                    unit(h.wrapping_mul(0x297a_2d39)),
                ];
                let d = [
                    n[0] as f64 + jitter[0] - q[0],
                    n[1] as f64 + jitter[1] - q[1],
                    n[2] as f64 + jitter[2] - q[2],
                ];
                let d2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
                if d2 < best {
                    best = d2;
                }
            }
        }
    }
    1.0 - best.sqrt().min(1.0)
}

/// Three octaves of inverted Worley (`cells`, 2·`cells`, 4·`cells`),
/// weighted 0.625 / 0.25 / 0.125.
pub fn worley_fbm(p: [f64; 3], cells: i64, seed: u32) -> f64 {
    worley(p, cells, seed) * 0.625
        + worley(p, cells * 2, seed ^ 0x51) * 0.25
        + worley(p, cells * 4, seed ^ 0xa2) * 0.125
}

/// Three octaves of periodic Perlin noise mapped to `[0, 1]`.
pub fn perlin_fbm(p: [f64; 3], period: i64, seed: u32) -> f64 {
    let n = perlin(p, period, seed) * 0.5714
        + perlin(p, period * 2, seed ^ 0x13) * 0.2857
        + perlin(p, period * 4, seed ^ 0x26) * 0.1429;
    (0.5 + 0.5 * n * 1.4).clamp(0.0, 1.0)
}

/// `value` remapped from `[lo, hi]` to `[0, 1]` (unclamped).
fn remap(value: f64, lo: f64, hi: f64) -> f64 {
    let span = hi - lo;
    if span.abs() < 1e-12 {
        0.0
    } else {
        (value - lo) / span
    }
}

/// The four channels at a point in volume units (each periodic with period 1).
pub fn cloud_noise_at(p: [f64; 3], seed: u32) -> [f64; 4] {
    let base = perlin_fbm(p, 4, seed);
    let cells = worley_fbm(p, 4, seed ^ 0x100);
    let perlin_worley = remap(base, cells - 1.0, 1.0).clamp(0.0, 1.0);
    [
        perlin_worley,
        worley_fbm(p, 8, seed ^ 0x200),
        worley_fbm(p, 16, seed ^ 0x300),
        worley_fbm(p, 32, seed ^ 0x400),
    ]
}

/// The `size³` `RGBA8` volume, x fastest then y then z (the WebGL
/// `texImage3D` order). Voxel `i` samples volume coordinate `(i + 0.5)/size`.
pub fn cloud_noise(size: usize, seed: u32) -> Vec<u8> {
    let size = size.clamp(1, 128);
    let mut out = Vec::with_capacity(size * size * size * 4);
    let s = size as f64;
    for z in 0..size {
        for y in 0..size {
            for x in 0..size {
                let p = [
                    (x as f64 + 0.5) / s,
                    (y as f64 + 0.5) / s,
                    (z as f64 + 0.5) / s,
                ];
                for v in cloud_noise_at(p, seed) {
                    out.push((v.clamp(0.0, 1.0) * 255.0 + 0.5).floor() as u8);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fnv1a(bytes: &[u8]) -> u64 {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for &b in bytes {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
        h
    }

    #[test]
    fn every_channel_tiles_on_opposite_faces() {
        // The continuous noise is periodic with period 1: a point on one face
        // equals the matching point on the opposite face, exactly.
        for i in 0..7 {
            let a = f64::from(i) * 0.137 + 0.01;
            let b = f64::from(i) * 0.291 + 0.02;
            for axis in 0..3 {
                let mut low = [a, b, a * 0.5];
                let mut high = low;
                low[axis] = 0.0;
                high[axis] = 1.0;
                assert_eq!(
                    cloud_noise_at(low, 7),
                    cloud_noise_at(high, 7),
                    "axis {axis}"
                );
            }
        }
    }

    #[test]
    fn the_volume_wraps_like_the_continuous_noise() {
        // Voxel 0's left neighbour across the face is voxel size-1: sampling
        // the continuous noise half a voxel outside the volume lands on the
        // last voxel's value.
        let size = 8;
        let volume = cloud_noise(size, 3);
        let s = size as f64;
        let outside = cloud_noise_at([-0.5 / s, 0.5 / s, 0.5 / s], 3);
        let last = &volume[(size - 1) * 4..size * 4];
        for c in 0..4 {
            assert_eq!(
                last[c],
                (outside[c].clamp(0.0, 1.0) * 255.0 + 0.5).floor() as u8
            );
        }
    }

    #[test]
    fn channels_are_in_range_and_not_flat() {
        let volume = cloud_noise(16, 1);
        assert_eq!(volume.len(), 16 * 16 * 16 * 4);
        for c in 0..4 {
            let values: Vec<u8> = volume.iter().skip(c).step_by(4).copied().collect();
            let min = *values.iter().min().unwrap();
            let max = *values.iter().max().unwrap();
            assert!(max - min > 80, "channel {c} spans {min}..{max}");
        }
    }

    #[test]
    fn perlin_vanishes_on_the_lattice() {
        assert_eq!(perlin([0.25, 0.5, 0.75], 4, 9), 0.0);
    }

    #[test]
    fn golden_hash() {
        // Pinned on both targets: tests/unit/volumetric-clouds.test.ts checks
        // the wasm build against the same value.
        let volume = cloud_noise(16, 0x5eed);
        assert_eq!(format!("{:016x}", fnv1a(&volume)), GOLDEN);
    }

    const GOLDEN: &str = "437e45162286536e";
}
