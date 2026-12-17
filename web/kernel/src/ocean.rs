//! FFT ocean waves (Enhanced `fftWaves`, plan section 7).
//!
//! A Tessendorf-style ocean tile: a seeded JONSWAP wave spectrum on an
//! `N × N` grid of wave vectors, advanced in time with the deep-water
//! dispersion relation and transformed to the spatial domain with a radix-2
//! inverse FFT. The tile is periodic by construction (only wave vectors that
//! fit an integer number of times into the tile exist), so it tiles seamlessly.
//!
//! ## Spectrum
//!
//! For the wave vector `k = 2π/L · (m, n)`, `m, n ∈ [-N/2, N/2)`:
//!
//! - deep-water dispersion `ω(k) = sqrt(g |k|)`;
//! - JONSWAP frequency spectrum `S(ω) = α g² ω⁻⁵ exp(-5/4 (ω_p/ω)⁴) γ^r`,
//!   `r = exp(-(ω - ω_p)² / (2 σ² ω_p²))`, `γ = 3.3`, `σ = 0.07 / 0.09`,
//!   with the fetch-limited `α = 0.076 (U²/(F g))^0.22` and
//!   `ω_p = 22 (g²/(U F))^(1/3)` (wind speed `U`, fetch `F`);
//! - a `cos²` directional spread around the wind, zero against it;
//! - converted to a wave-number density
//!   `S(k) = S(ω) D(θ) (dω/dk) / |k| = S(ω) D(θ) g / (2 ω |k|)`.
//!
//! Each wave vector draws a complex Gaussian `ξ` from a hash of
//! `(seed, m, n)`, so the amplitudes never depend on evaluation order:
//! `h₀(k) = ξ · sqrt(S(k) Δk² / 2)`. The time-dependent spectrum is
//! `h̃(k, t) = h₀(k) e^{iωt} + conj(h₀(-k)) e^{-iωt}`, which is Hermitian
//! (`h̃(-k) = conj(h̃(k))`) term by term, so the heightfield is real. The DC
//! term and the Nyquist row and column are zero: a Nyquist bin is its own
//! mirror, where the slope spectra `i k h̃` could not be Hermitian.
//!
//! ## Outputs
//!
//! Eight real fields from four complex inverse FFTs (two Hermitian spectra
//! packed per transform as `A + iB`): the height `h`, its slopes `∂h/∂x`,
//! `∂h/∂y`, the horizontal (choppy) displacement `D = -i k/|k| h̃` and its
//! derivatives, which give the Jacobian of the displaced surface
//! `J = (1 + λ∂Dx/∂x)(1 + λ∂Dy/∂y) - (λ∂Dx/∂y)²` (below ~0.3 the surface
//! folds: whitecaps). The spatial transform is the unnormalised inverse DFT
//! `h(x) = Σ_k h̃(k) e^{ik·x}`, so Parseval reads `Σ|h(x)|² = N² Σ|h̃(k)|²`.
//!
//! ## Determinism
//!
//! `f64` throughout, a fixed evaluation order, and only `+ - * /`, the
//! correctly rounded `sqrt` and the polynomial [`det_exp`] / [`det_ln`] /
//! [`det_sin_cos`]: no platform libm. The native and wasm builds give the same
//! bits (the golden hash below, asserted again by the wasm Vitest test
//! `tests/unit/ocean-waves.test.ts`).

#![allow(clippy::needless_range_loop)]

use crate::sky::det_exp;

/// Gravity (m/s²).
pub const GRAVITY: f64 = 9.81;
/// The JONSWAP peak enhancement factor.
const GAMMA: f64 = 3.3;
/// Smallest and largest tile size (wave vectors per side; powers of two).
pub const MIN_SIZE: usize = 8;
pub const MAX_SIZE: usize = 512;

/// A complex number (re, im).
pub type Complex = (f64, f64);

/// The parameters of one ocean tile. Out-of-range values are clamped by
/// [`OceanParams::from_slice`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OceanParams {
    /// Samples per side, a power of two in `MIN_SIZE..=MAX_SIZE`.
    pub size: usize,
    /// Tile side length (m).
    pub tile_m: f64,
    /// Wind speed at 10 m (m/s).
    pub wind_speed: f64,
    /// Fetch (km).
    pub fetch_km: f64,
    /// Direction the wind blows toward, degrees counter-clockwise from +x (east).
    pub direction_deg: f64,
    /// Height multiplier on the spectrum's amplitudes.
    pub amplitude: f64,
    /// Horizontal displacement scale `λ` (0 = rounded swell, 1 = Tessendorf choppy).
    pub choppiness: f64,
    /// Time (s).
    pub time_s: f64,
    /// Seed of the per-wave-vector random amplitudes and phases.
    pub seed: u32,
}

impl Default for OceanParams {
    fn default() -> Self {
        Self {
            size: 256,
            tile_m: 256.0,
            wind_speed: 8.0,
            fetch_km: 50.0,
            direction_deg: 45.0,
            amplitude: 1.0,
            choppiness: 1.0,
            time_s: 0.0,
            seed: 0,
        }
    }
}

fn sane(value: f64, low: f64, high: f64, fallback: f64) -> f64 {
    if value.is_finite() {
        value.clamp(low, high)
    } else {
        fallback
    }
}

impl OceanParams {
    /// From the wasm slice `[size, tile_m, wind_speed, fetch_km,
    /// direction_deg, amplitude, choppiness, time_s]`; missing or non-finite
    /// entries take the defaults, the rest are clamped. The size is rounded
    /// down to a power of two.
    pub fn from_slice(values: &[f64], seed: u32) -> Self {
        let d = Self::default();
        let at = |i: usize, fallback: f64| values.get(i).copied().unwrap_or(fallback);
        let requested = sane(
            at(0, d.size as f64),
            MIN_SIZE as f64,
            MAX_SIZE as f64,
            256.0,
        ) as usize;
        let mut size = MIN_SIZE;
        while size * 2 <= requested {
            size *= 2;
        }
        let direction = at(4, d.direction_deg);
        Self {
            size,
            tile_m: sane(at(1, d.tile_m), 16.0, 4096.0, d.tile_m),
            wind_speed: sane(at(2, d.wind_speed), 0.5, 40.0, d.wind_speed),
            fetch_km: sane(at(3, d.fetch_km), 1.0, 1000.0, d.fetch_km),
            direction_deg: if direction.is_finite() {
                direction
            } else {
                d.direction_deg
            },
            amplitude: sane(at(5, d.amplitude), 0.0, 10.0, d.amplitude),
            choppiness: sane(at(6, d.choppiness), 0.0, 3.0, d.choppiness),
            time_s: sane(at(7, 0.0), -1e7, 1e7, 0.0),
            seed,
        }
    }
}

// --- deterministic elementary functions ------------------------------------

/// A deterministic natural logarithm for `x > 0`: `x = m · 2^e` with
/// `m ∈ [√½, √2)`, then `ln m = 2 atanh(s)`, `s = (m-1)/(m+1)`, by its odd
/// series (|s| ≤ 0.172, 14 terms). Non-positive input gives -∞ / NaN.
pub fn det_ln(x: f64) -> f64 {
    if x.is_nan() || x < 0.0 {
        return f64::NAN;
    }
    if x == 0.0 {
        return f64::NEG_INFINITY;
    }
    if x.is_infinite() {
        return x;
    }
    // Normalise subnormals first.
    let (x, bias) = if x < f64::MIN_POSITIVE {
        (x * 18_014_398_509_481_984.0, -54i64) // 2^54
    } else {
        (x, 0)
    };
    let bits = x.to_bits();
    let mut exponent = ((bits >> 52) & 0x7ff) as i64 - 1023 + bias;
    let mut m = f64::from_bits((bits & 0x000f_ffff_ffff_ffff) | 0x3ff0_0000_0000_0000);
    if m > std::f64::consts::SQRT_2 {
        m *= 0.5;
        exponent += 1;
    }
    let s = (m - 1.0) / (m + 1.0);
    let s2 = s * s;
    // 2 · Σ s^(2j+1) / (2j+1), Horner from the 27th power down.
    let mut p = 1.0 / 27.0;
    let mut j = 25.0;
    while j >= 1.0 {
        p = p * s2 + 1.0 / j;
        j -= 2.0;
    }
    const LN2_HI: f64 = 6.931_471_803_691_238e-1;
    const LN2_LO: f64 = 1.908_214_929_270_587_7e-10;
    let e = exponent as f64;
    e * LN2_HI + (e * LN2_LO + 2.0 * s * p)
}

/// A deterministic `x^y` for `x > 0` (`exp(y ln x)`); `0^y = 0` for `y > 0`.
pub fn det_pow(x: f64, y: f64) -> f64 {
    if x == 0.0 {
        return if y > 0.0 { 0.0 } else { f64::INFINITY };
    }
    det_exp(y * det_ln(x))
}

/// `1/n!` for `n = 0..=21` (compile-time literals, identical on every target).
const INV_FACTORIAL: [f64; 22] = [
    1.0,
    1.0,
    1.0 / 2.0,
    1.0 / 6.0,
    1.0 / 24.0,
    1.0 / 120.0,
    1.0 / 720.0,
    1.0 / 5040.0,
    1.0 / 40320.0,
    1.0 / 362880.0,
    1.0 / 3628800.0,
    1.0 / 39916800.0,
    1.0 / 479001600.0,
    1.0 / 6227020800.0,
    1.0 / 87178291200.0,
    1.0 / 1307674368000.0,
    1.0 / 20922789888000.0,
    1.0 / 355687428096000.0,
    1.0 / 6402373705728000.0,
    1.0 / 121645100408832000.0,
    1.0 / 2432902008176640000.0,
    1.0 / 51090942171709440000.0,
];

/// Deterministic `(sin x, cos x)`: Cody-Waite reduction by π/2 (three-part
/// split) to `|r| ≤ π/4`, then Taylor polynomials (degree 19 / 20). Accurate
/// to a few ulp for `|x| < 1e6`; any finite input is still deterministic.
pub fn det_sin_cos(x: f64) -> (f64, f64) {
    if !x.is_finite() {
        return (f64::NAN, f64::NAN);
    }
    const TWO_OVER_PI: f64 = std::f64::consts::FRAC_2_PI;
    const PIO2_1: f64 = 1.570_796_326_734_125_6e0;
    const PIO2_2: f64 = 6.077_100_506_303_966e-11;
    const PIO2_3: f64 = 2.022_266_248_795_950_6e-21;
    let q = x * TWO_OVER_PI;
    let k = if q < 0.0 { q - 0.5 } else { q + 0.5 } as i64;
    let kf = k as f64;
    let r = ((x - kf * PIO2_1) - kf * PIO2_2) - kf * PIO2_3;
    let r2 = r * r;
    // sin r = r Σ (-1)^j r^(2j) / (2j+1)!, cos r = Σ (-1)^j r^(2j) / (2j)!.
    let mut s = 0.0;
    for j in (0..10).rev() {
        let term = INV_FACTORIAL[2 * j + 1];
        s = s * r2 + if j % 2 == 0 { term } else { -term };
    }
    let mut c = 0.0;
    for j in (0..11).rev() {
        let term = INV_FACTORIAL[2 * j];
        c = c * r2 + if j % 2 == 0 { term } else { -term };
    }
    let sin_r = r * s;
    let cos_r = c;
    match k.rem_euclid(4) {
        0 => (sin_r, cos_r),
        1 => (cos_r, -sin_r),
        2 => (-sin_r, -cos_r),
        _ => (-cos_r, sin_r),
    }
}

// --- random amplitudes ------------------------------------------------------

fn splitmix64(mut z: u64) -> u64 {
    z = z.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// A standard complex Gaussian pair `(ξr, ξi)` (each `N(0, 1)`) for the wave
/// vector `(m, n)` (signed indices), by Box–Muller on a hash of the seed and
/// the indices.
pub fn gaussian_pair(seed: u32, m: i64, n: i64) -> (f64, f64) {
    let key = (u64::from(seed) << 32) ^ (((m as u64) & 0xffff) << 16) ^ ((n as u64) & 0xffff);
    let a = splitmix64(key);
    let b = splitmix64(a ^ 0x5851_f42d_4c95_7f2d);
    // Uniforms in (0, 1] and [0, 1) from the top 53 bits.
    let u1 = ((a >> 11) as f64 + 1.0) * (1.0 / 9_007_199_254_740_992.0);
    let u2 = (b >> 11) as f64 * (1.0 / 9_007_199_254_740_992.0);
    let radius = (-2.0 * det_ln(u1)).sqrt();
    let (s, c) = det_sin_cos(2.0 * std::f64::consts::PI * u2);
    (radius * c, radius * s)
}

// --- spectrum ---------------------------------------------------------------

/// The signed frequency index of FFT bin `i` of `n`.
fn signed(i: usize, n: usize) -> i64 {
    if i < n / 2 {
        i as i64
    } else {
        i as i64 - n as i64
    }
}

/// The JONSWAP frequency spectrum `S(ω)` (m²·s) for wind `u` (m/s) and fetch
/// `fetch` (m).
pub fn jonswap(omega: f64, u: f64, fetch: f64) -> f64 {
    if omega <= 0.0 {
        return 0.0;
    }
    let g = GRAVITY;
    let alpha = 0.076 * det_pow(u * u / (fetch * g), 0.22);
    let omega_p = 22.0 * det_pow(g * g / (u * fetch), 1.0 / 3.0);
    let sigma = if omega <= omega_p { 0.07 } else { 0.09 };
    let d = omega - omega_p;
    let r = det_exp(-(d * d) / (2.0 * sigma * sigma * omega_p * omega_p));
    let ratio = omega_p / omega;
    let ratio2 = ratio * ratio;
    let omega2 = omega * omega;
    alpha * g * g / (omega2 * omega2 * omega) * det_exp(-1.25 * ratio2 * ratio2) * det_pow(GAMMA, r)
}

/// The directional wave-number density `S(k)` (m⁴) at wave vector `(kx, ky)`.
pub fn wave_number_spectrum(kx: f64, ky: f64, params: &OceanParams) -> f64 {
    let k = (kx * kx + ky * ky).sqrt();
    if k <= 0.0 {
        return 0.0;
    }
    let omega = (GRAVITY * k).sqrt();
    let (sin_w, cos_w) = det_sin_cos(params.direction_deg * (std::f64::consts::PI / 180.0));
    let cos_delta = (kx * cos_w + ky * sin_w) / k;
    if cos_delta <= 0.0 {
        return 0.0;
    }
    let spread = (2.0 / std::f64::consts::PI) * cos_delta * cos_delta;
    let s = jonswap(omega, params.wind_speed, params.fetch_km * 1000.0);
    s * spread * GRAVITY / (2.0 * omega * k)
}

/// Whether bin `(i, j)` carries a wave: not DC, not the Nyquist row/column.
fn live_bin(i: usize, j: usize, n: usize) -> bool {
    !(i == 0 && j == 0) && i != n / 2 && j != n / 2
}

/// The time-0 amplitudes `h₀(k)`, row-major `[j * n + i]` (`i` along x).
pub fn initial_spectrum(params: &OceanParams) -> Vec<Complex> {
    let n = params.size;
    let dk = 2.0 * std::f64::consts::PI / params.tile_m;
    let mut out = vec![(0.0, 0.0); n * n];
    for j in 0..n {
        for i in 0..n {
            if !live_bin(i, j, n) {
                continue;
            }
            let (m, l) = (signed(i, n), signed(j, n));
            let s = wave_number_spectrum(m as f64 * dk, l as f64 * dk, params);
            if s <= 0.0 {
                continue;
            }
            let scale =
                params.amplitude * (s * dk * dk * 0.5).sqrt() * std::f64::consts::FRAC_1_SQRT_2;
            let (xr, xi) = gaussian_pair(params.seed, m, l);
            out[j * n + i] = (xr * scale, xi * scale);
        }
    }
    out
}

/// The expected total energy `Σ_k E|h̃(k)|² = Σ_k S(k) Δk²` (m²) of the
/// spectrum over the live bins: the heightfield variance the tile realises on
/// average (before the amplitude multiplier).
pub fn expected_variance(params: &OceanParams) -> f64 {
    let n = params.size;
    let dk = 2.0 * std::f64::consts::PI / params.tile_m;
    let mut sum = 0.0;
    for j in 0..n {
        for i in 0..n {
            if live_bin(i, j, n) {
                let (m, l) = (signed(i, n), signed(j, n));
                sum += wave_number_spectrum(m as f64 * dk, l as f64 * dk, params);
            }
        }
    }
    sum * dk * dk * params.amplitude * params.amplitude
}

/// `h̃(k, t) = h₀(k) e^{iωt} + conj(h₀(-k)) e^{-iωt}` for every bin.
pub fn spectrum_at(h0: &[Complex], params: &OceanParams) -> Vec<Complex> {
    let n = params.size;
    let dk = 2.0 * std::f64::consts::PI / params.tile_m;
    let mut out = vec![(0.0, 0.0); n * n];
    for j in 0..n {
        for i in 0..n {
            if !live_bin(i, j, n) {
                continue;
            }
            let (m, l) = (signed(i, n) as f64 * dk, signed(j, n) as f64 * dk);
            let k = (m * m + l * l).sqrt();
            let omega = (GRAVITY * k).sqrt();
            let (s, c) = det_sin_cos(omega * params.time_s);
            let a = h0[j * n + i];
            let b = h0[((n - j) % n) * n + (n - i) % n];
            // a·e^{iωt} + conj(b)·e^{-iωt}
            let re = (a.0 * c - a.1 * s) + (b.0 * c - b.1 * s);
            let im = (a.0 * s + a.1 * c) - (b.0 * s + b.1 * c);
            out[j * n + i] = (re, im);
        }
    }
    out
}

// --- FFT --------------------------------------------------------------------

/// In-place iterative radix-2 FFT of `data` (length a power of two) with the
/// kernel `e^{sign·2πi jk/n}`, unnormalised. `sign = +1` is the inverse
/// transform used for the heightfield.
pub fn fft_1d(data: &mut [Complex], sign: f64) {
    let n = data.len();
    if n <= 1 {
        return;
    }
    debug_assert!(n.is_power_of_two());
    // Bit reversal.
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            data.swap(i, j);
        }
    }
    // Twiddles e^{sign 2πi k/n}, k < n/2.
    let twiddles: Vec<Complex> = (0..n / 2)
        .map(|k| {
            let (s, c) = det_sin_cos(2.0 * std::f64::consts::PI * k as f64 / n as f64);
            (c, sign * s)
        })
        .collect();
    let mut len = 2;
    while len <= n {
        let half = len / 2;
        let step = n / len;
        for start in (0..n).step_by(len) {
            for k in 0..half {
                let w = twiddles[k * step];
                let a = data[start + k];
                let b = data[start + k + half];
                let t = (b.0 * w.0 - b.1 * w.1, b.0 * w.1 + b.1 * w.0);
                data[start + k] = (a.0 + t.0, a.1 + t.1);
                data[start + k + half] = (a.0 - t.0, a.1 - t.1);
            }
        }
        len *= 2;
    }
}

/// In-place 2D FFT of a row-major `n × n` array (rows, then columns).
pub fn fft_2d(data: &mut [Complex], n: usize, sign: f64) {
    for row in data.chunks_mut(n) {
        fft_1d(row, sign);
    }
    let mut column = vec![(0.0, 0.0); n];
    for i in 0..n {
        for j in 0..n {
            column[j] = data[j * n + i];
        }
        fft_1d(&mut column, sign);
        for j in 0..n {
            data[j * n + i] = column[j];
        }
    }
}

/// The naive `O(n⁴)` 2D DFT with the same convention as [`fft_2d`] (tests).
pub fn dft_2d_naive(data: &[Complex], n: usize, sign: f64) -> Vec<Complex> {
    let mut out = vec![(0.0, 0.0); n * n];
    for y in 0..n {
        for x in 0..n {
            let mut acc = (0.0, 0.0);
            for v in 0..n {
                for u in 0..n {
                    // Reduce the phase index exactly before the angle.
                    let p = ((u * x + v * y) % n) as f64;
                    let (s, c) = det_sin_cos(2.0 * std::f64::consts::PI * p / n as f64);
                    let w = (c, sign * s);
                    let a = data[v * n + u];
                    acc.0 += a.0 * w.0 - a.1 * w.1;
                    acc.1 += a.0 * w.1 + a.1 * w.0;
                }
            }
            out[y * n + x] = acc;
        }
    }
    out
}

// --- the tile ---------------------------------------------------------------

/// One evaluated tile: eight real fields, row-major `n × n` (`x` along a row).
#[derive(Clone, Debug, PartialEq)]
pub struct OceanTile {
    pub size: usize,
    /// Height `h` (m).
    pub height: Vec<f32>,
    /// Slopes `∂h/∂x`, `∂h/∂y`.
    pub slope_x: Vec<f32>,
    pub slope_y: Vec<f32>,
    /// Horizontal displacement `λ D` (m).
    pub disp_x: Vec<f32>,
    pub disp_y: Vec<f32>,
    /// The Jacobian of the displaced surface (1 = undistorted, < 0 folded).
    pub jacobian: Vec<f32>,
}

/// Evaluate the tile at `params.time_s`.
pub fn ocean_tile(params: &OceanParams) -> OceanTile {
    let n = params.size;
    let h0 = initial_spectrum(params);
    let h = spectrum_at(&h0, params);
    let dk = 2.0 * std::f64::consts::PI / params.tile_m;
    let len = n * n;
    // Four packed transforms: (h + i·sx), (sy + i·Dx), (Dy + i·Dxx), (Dyy + i·Dxy).
    let mut c1 = vec![(0.0, 0.0); len];
    let mut c2 = vec![(0.0, 0.0); len];
    let mut c3 = vec![(0.0, 0.0); len];
    let mut c4 = vec![(0.0, 0.0); len];
    let i_times = |a: Complex| (-a.1, a.0);
    let add = |a: Complex, b: Complex| (a.0 + b.0, a.1 + b.1);
    let scale = |a: Complex, s: f64| (a.0 * s, a.1 * s);
    for j in 0..n {
        for i in 0..n {
            let index = j * n + i;
            let ht = h[index];
            if ht == (0.0, 0.0) {
                continue;
            }
            let kx = signed(i, n) as f64 * dk;
            let ky = signed(j, n) as f64 * dk;
            let k = (kx * kx + ky * ky).sqrt();
            let sx = scale(i_times(ht), kx);
            let sy = scale(i_times(ht), ky);
            // -i (k/|k|) h̃
            let dx = scale(i_times(ht), -kx / k);
            let dy = scale(i_times(ht), -ky / k);
            let dxx = scale(ht, kx * kx / k);
            let dyy = scale(ht, ky * ky / k);
            let dxy = scale(ht, kx * ky / k);
            c1[index] = add(ht, i_times(sx));
            c2[index] = add(sy, i_times(dx));
            c3[index] = add(dy, i_times(dxx));
            c4[index] = add(dyy, i_times(dxy));
        }
    }
    for c in [&mut c1, &mut c2, &mut c3, &mut c4] {
        fft_2d(c, n, 1.0);
    }
    let lambda = params.choppiness;
    let mut tile = OceanTile {
        size: n,
        height: Vec::with_capacity(len),
        slope_x: Vec::with_capacity(len),
        slope_y: Vec::with_capacity(len),
        disp_x: Vec::with_capacity(len),
        disp_y: Vec::with_capacity(len),
        jacobian: Vec::with_capacity(len),
    };
    for index in 0..len {
        let (hh, sx) = c1[index];
        let (sy, dx) = c2[index];
        let (dy, dxx) = c3[index];
        let (dyy, dxy) = c4[index];
        let jxx = 1.0 + lambda * dxx;
        let jyy = 1.0 + lambda * dyy;
        let jxy = lambda * dxy;
        tile.height.push(hh as f32);
        tile.slope_x.push(sx as f32);
        tile.slope_y.push(sy as f32);
        tile.disp_x.push((lambda * dx) as f32);
        tile.disp_y.push((lambda * dy) as f32);
        tile.jacobian.push((jxx * jyy - jxy * jxy) as f32);
    }
    tile
}

/// The renderer's layout: three two-channel planes of `n²` texels each,
/// interleaved per texel — `(slope_x, slope_y)`, `(height, jacobian)`,
/// `(disp_x, disp_y)` — so each plane uploads straight into an `RG` region.
pub fn pack_tile(tile: &OceanTile) -> Vec<f32> {
    let len = tile.size * tile.size;
    let mut out = Vec::with_capacity(6 * len);
    for i in 0..len {
        out.push(tile.slope_x[i]);
        out.push(tile.slope_y[i]);
    }
    for i in 0..len {
        out.push(tile.height[i]);
        out.push(tile.jacobian[i]);
    }
    for i in 0..len {
        out.push(tile.disp_x[i]);
        out.push(tile.disp_y[i]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn small(seed: u32) -> OceanParams {
        OceanParams {
            size: 32,
            tile_m: 64.0,
            wind_speed: 10.0,
            fetch_km: 80.0,
            direction_deg: 30.0,
            amplitude: 1.0,
            choppiness: 1.0,
            time_s: 3.7,
            seed,
        }
    }

    fn close(a: f64, b: f64, tol: f64) -> bool {
        (a - b).abs() <= tol * (1.0 + a.abs().max(b.abs()))
    }

    #[test]
    fn deterministic_elementary_functions_match_libm() {
        for &x in &[
            1e-300, 1e-5, 0.1, 0.5, 0.9, 1.0, 1.5, 2.0, 10.0, 12345.678, 1e300,
        ] {
            assert!(close(det_ln(x), x.ln(), 1e-15), "ln {x}");
        }
        for i in -2000..2000 {
            let x = i as f64 * 0.0137 + 0.001;
            let (s, c) = det_sin_cos(x);
            assert!((s - x.sin()).abs() < 1e-14, "sin {x}");
            assert!((c - x.cos()).abs() < 1e-14, "cos {x}");
        }
        let (s, c) = det_sin_cos(123_456.789);
        assert!((s - 123_456.789f64.sin()).abs() < 1e-10);
        assert!((c - 123_456.789f64.cos()).abs() < 1e-10);
        assert!(close(det_pow(3.3, 0.71), 3.3f64.powf(0.71), 1e-14));
        assert!(det_ln(0.0).is_infinite());
        assert!(det_ln(-1.0).is_nan());
    }

    #[test]
    fn fft_matches_the_naive_dft() {
        let n = 8;
        let data: Vec<Complex> = (0..n * n)
            .map(|i| {
                let (a, b) = gaussian_pair(7, i as i64, 3);
                (a, b)
            })
            .collect();
        for sign in [1.0, -1.0] {
            let mut fast = data.clone();
            fft_2d(&mut fast, n, sign);
            let slow = dft_2d_naive(&data, n, sign);
            for (f, s) in fast.iter().zip(&slow) {
                assert!((f.0 - s.0).abs() < 1e-12 && (f.1 - s.1).abs() < 1e-12);
            }
        }
        // Forward then inverse is n² times the identity.
        let mut round = data.clone();
        fft_2d(&mut round, n, -1.0);
        fft_2d(&mut round, n, 1.0);
        for (r, d) in round.iter().zip(&data) {
            assert!((r.0 / (n * n) as f64 - d.0).abs() < 1e-13);
            assert!((r.1 / (n * n) as f64 - d.1).abs() < 1e-13);
        }
    }

    #[test]
    fn the_spectrum_is_hermitian_so_the_heightfield_is_real() {
        let params = small(11);
        let h0 = initial_spectrum(&params);
        for time in [0.0, 1.25, 97.5] {
            let h = spectrum_at(
                &h0,
                &OceanParams {
                    time_s: time,
                    ..params
                },
            );
            let n = params.size;
            for j in 0..n {
                for i in 0..n {
                    let a = h[j * n + i];
                    let b = h[((n - j) % n) * n + (n - i) % n];
                    // Exactly the conjugate (== is exact; it only equates ±0).
                    assert!(a.0 == b.0 && a.1 == -b.1, "bin ({i}, {j})");
                }
            }
            let mut field = h.clone();
            fft_2d(&mut field, n, 1.0);
            let peak = field.iter().fold(0.0f64, |m, v| m.max(v.0.abs()));
            assert!(peak > 1e-3, "a non-trivial field");
            for v in &field {
                assert!(v.1.abs() <= 1e-12 * peak, "imaginary part {}", v.1);
            }
        }
    }

    #[test]
    fn parseval_holds_for_the_height_spectrum() {
        let params = small(5);
        let n = params.size;
        let h = spectrum_at(&initial_spectrum(&params), &params);
        let spectral: f64 = h.iter().map(|v| v.0 * v.0 + v.1 * v.1).sum();
        let mut field = h.clone();
        fft_2d(&mut field, n, 1.0);
        let spatial: f64 = field.iter().map(|v| v.0 * v.0 + v.1 * v.1).sum();
        assert!(close(spatial, (n * n) as f64 * spectral, 1e-12));
        // And the f32 tile's height plane carries the same energy.
        let tile = ocean_tile(&params);
        let tile_energy: f64 = tile
            .height
            .iter()
            .map(|&v| f64::from(v) * f64::from(v))
            .sum();
        assert!(close(tile_energy, spatial, 1e-5));
    }

    #[test]
    fn the_realised_energy_matches_the_spectrum_integral() {
        // The mean variance over seeds approaches Σ S(k) Δk² (the expected value).
        let base = OceanParams {
            size: 64,
            tile_m: 200.0,
            ..small(0)
        };
        let expected = expected_variance(&base);
        assert!(expected > 0.0);
        let seeds = 24;
        let mut mean = 0.0;
        for seed in 0..seeds {
            let params = OceanParams { seed, ..base };
            let tile = ocean_tile(&params);
            let n2 = (params.size * params.size) as f64;
            let variance: f64 = tile
                .height
                .iter()
                .map(|&v| f64::from(v) * f64::from(v))
                .sum::<f64>()
                / n2;
            mean += variance / f64::from(seeds);
        }
        assert!(
            (mean / expected - 1.0).abs() < 0.15,
            "mean {mean} expected {expected}"
        );
        // And the significant wave height is plausible for a 10 m/s wind.
        let hs = 4.0 * expected.sqrt();
        assert!(hs > 0.3 && hs < 4.0, "Hs {hs}");
    }

    #[test]
    fn the_tile_is_deterministic_and_seeded() {
        let a = pack_tile(&ocean_tile(&small(42)));
        let b = pack_tile(&ocean_tile(&small(42)));
        assert_eq!(a.len(), 6 * 32 * 32);
        assert!(a.iter().zip(&b).all(|(x, y)| x.to_bits() == y.to_bits()));
        let c = pack_tile(&ocean_tile(&small(43)));
        assert!(a.iter().zip(&c).any(|(x, y)| x.to_bits() != y.to_bits()));
        assert!(a.iter().all(|v| v.is_finite()));
    }

    /// FNV-1a over the packed tile's f32 bits (little-endian bytes).
    pub(crate) fn fnv1a(values: &[f32]) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        for v in values {
            for byte in v.to_bits().to_le_bytes() {
                hash ^= u64::from(byte);
                hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
        hash
    }

    /// The golden hash of a small tile; the wasm build must match it
    /// (`tests/unit/ocean-waves.test.ts` asserts the same value).
    #[test]
    fn golden_hash() {
        let params = OceanParams::from_slice(&[32.0, 64.0, 10.0, 80.0, 30.0, 1.0, 1.0, 3.7], 42);
        assert_eq!(params, small(42));
        let packed = pack_tile(&ocean_tile(&params));
        assert_eq!(fnv1a(&packed), GOLDEN_HASH, "{:#018x}", fnv1a(&packed));
    }

    const GOLDEN_HASH: u64 = 0x3bad_484c_b2f7_b519;

    #[test]
    fn the_tile_wraps_seamlessly() {
        // Periodic: the jump across the tile edge is no larger than the
        // largest step between interior neighbours.
        let tile = ocean_tile(&small(9));
        let n = tile.size;
        let at = |x: usize, y: usize| f64::from(tile.height[(y % n) * n + (x % n)]);
        let mut interior = 0.0f64;
        for y in 0..n {
            for x in 0..n - 1 {
                interior = interior.max((at(x + 1, y) - at(x, y)).abs());
            }
        }
        for y in 0..n {
            assert!((at(0, y) - at(n - 1, y)).abs() <= interior);
            assert!((at(y, 0) - at(y, n - 1)).abs() <= interior * 1.5 + 1e-9);
        }
        // And evaluating a shifted copy of the field by Fourier interpolation
        // at x = N lands exactly on x = 0 (the spectrum only holds tile harmonics).
        let params = small(9);
        let h = spectrum_at(&initial_spectrum(&params), &params);
        let dk = 2.0 * std::f64::consts::PI / params.tile_m;
        let eval = |x: f64, y: f64| {
            let mut acc = 0.0;
            for j in 0..n {
                for i in 0..n {
                    let v = h[j * n + i];
                    let phase = (signed(i, n) as f64 * x + signed(j, n) as f64 * y) * dk;
                    let (s, c) = det_sin_cos(phase);
                    acc += v.0 * c - v.1 * s;
                }
            }
            acc
        };
        let tile_m = params.tile_m;
        assert!((eval(3.3, 7.1) - eval(3.3 + tile_m, 7.1 - tile_m)).abs() < 1e-9);
    }

    #[test]
    fn parameters_are_clamped() {
        let p = OceanParams::from_slice(&[1000.0, f64::NAN, -5.0, 1e9, f64::INFINITY], 1);
        assert_eq!(p.size, MAX_SIZE);
        assert_eq!(p.tile_m, 256.0);
        assert_eq!(p.wind_speed, 0.5);
        assert_eq!(p.fetch_km, 1000.0);
        assert_eq!(p.direction_deg, 45.0);
        let p = OceanParams::from_slice(&[100.0], 1);
        assert_eq!(p.size, 64);
        let zero = ocean_tile(&OceanParams {
            amplitude: 0.0,
            ..small(1)
        });
        assert!(zero.height.iter().all(|&v| v == 0.0));
        assert!(zero.jacobian.iter().all(|&v| v == 1.0));
    }
}
