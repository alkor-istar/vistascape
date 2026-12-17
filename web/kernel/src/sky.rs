//! Physically based sky: the two precomputed lookup tables of the Enhanced
//! `physicalSky` feature (plan section 3, Hillaire 2020).
//!
//! - [`transmittance_lut`]: the transmittance from a point at radius `r` to the
//!   top of the atmosphere along a ray with cosine-of-zenith `mu`, in the
//!   Bruneton parametrisation (`x_mu`, `x_r`). 256 × 64 by default.
//! - [`multi_scatter_lut`]: the isotropic multiple-scattering contribution
//!   `Psi_ms = L_2nd / (1 - f_ms)` as a function of the sun's cosine zenith
//!   (`u`, -1..1) and the altitude (`v`, ground..top). 32 × 32 by default.
//!
//! Units are kilometres. The planet radius is 6360 km and the atmosphere is
//! 100 km thick. Radiance is relative to a white solar irradiance of 1.
//!
//! The renderer renders the sky-view and aerial-perspective tables on the GPU
//! from these two (`web/src/render/sky.ts`); a low-tier device marches the sky
//! per fragment against them instead.
//!
//! Determinism: every routine uses only `+ - * /`, `sqrt` (correctly rounded
//! by IEEE 754) and [`det_exp`], a polynomial exponential, never the platform
//! libm. The native test build and the wasm build therefore produce the same
//! bits (the golden hashes in the tests, and the wasm parity test in
//! `web/tests/unit/sky-luts.test.ts`).

#![allow(clippy::needless_range_loop)]

/// Planet radius (km).
pub const BOTTOM_RADIUS: f64 = 6360.0;
/// Radius of the top of the atmosphere (km).
pub const TOP_RADIUS: f64 = 6460.0;
/// Rayleigh scattering at sea level (1/km), RGB.
pub const RAYLEIGH_SCATTERING: [f64; 3] = [5.802e-3, 13.558e-3, 33.1e-3];
/// Rayleigh density scale height (km).
pub const RAYLEIGH_SCALE_HEIGHT: f64 = 8.0;
/// Mie (aerosol) scattering and absorption at sea level (1/km).
pub const MIE_SCATTERING: f64 = 3.996e-3;
pub const MIE_ABSORPTION: f64 = 4.40e-3;
/// Mie density scale height (km).
pub const MIE_SCALE_HEIGHT: f64 = 1.2;
/// Ozone absorption at the layer's peak (1/km), RGB.
pub const OZONE_ABSORPTION: [f64; 3] = [0.650e-3, 1.881e-3, 0.085e-3];
/// The ozone layer is a tent centred at 25 km with a 15 km half width.
pub const OZONE_CENTRE: f64 = 25.0;
pub const OZONE_HALF_WIDTH: f64 = 15.0;

/// Default LUT sizes (plan section 3).
pub const TRANSMITTANCE_WIDTH: usize = 256;
pub const TRANSMITTANCE_HEIGHT: usize = 64;
pub const MULTI_SCATTER_SIZE: usize = 32;

/// Integration steps of the transmittance and multi-scattering integrals.
const TRANSMITTANCE_STEPS: usize = 64;
const MULTI_SCATTER_STEPS: usize = 20;
/// Directions the multi-scattering integral averages over (spherical Fibonacci).
const MULTI_SCATTER_DIRECTIONS: usize = 64;
/// Altitude floor/ceiling offset of the multi-scattering table (km), so the
/// bottom row is not exactly on the ground.
const MULTI_SCATTER_ALTITUDE_OFFSET: f64 = 0.01;

/// The scene's `atmosphere` setting: `[Rayleigh scale, Mie/aerosol density,
/// Mie g, ozone scale, ground albedo]`. Non-finite or negative inputs are
/// sanitised so a hostile document cannot poison the tables.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AtmosphereParams {
    pub rayleigh_scale: f64,
    pub mie_density: f64,
    pub mie_g: f64,
    pub ozone_scale: f64,
    pub ground_albedo: f64,
}

impl Default for AtmosphereParams {
    fn default() -> Self {
        Self {
            rayleigh_scale: 1.0,
            mie_density: 1.0,
            mie_g: 0.8,
            ozone_scale: 1.0,
            ground_albedo: 0.3,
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

impl AtmosphereParams {
    /// From the `atmosphere` setting; missing entries take the defaults.
    pub fn from_slice(values: &[f32]) -> Self {
        let d = Self::default();
        let at = |i: usize, fallback: f64| values.get(i).map_or(fallback, |&v| f64::from(v));
        Self {
            rayleigh_scale: sane(at(0, d.rayleigh_scale), 0.0, 10.0, d.rayleigh_scale),
            mie_density: sane(at(1, d.mie_density), 0.0, 50.0, d.mie_density),
            mie_g: sane(at(2, d.mie_g), -0.99, 0.99, d.mie_g),
            ozone_scale: sane(at(3, d.ozone_scale), 0.0, 10.0, d.ozone_scale),
            ground_albedo: sane(at(4, d.ground_albedo), 0.0, 1.0, d.ground_albedo),
        }
    }

    /// Scattering (RGB) and extinction (RGB) at altitude `h` km.
    fn medium(&self, h: f64) -> ([f64; 3], [f64; 3]) {
        let h = h.max(0.0);
        let rayleigh = det_exp(-h / RAYLEIGH_SCALE_HEIGHT) * self.rayleigh_scale;
        let mie = det_exp(-h / MIE_SCALE_HEIGHT) * self.mie_density;
        let ozone = (1.0 - (h - OZONE_CENTRE).abs() / OZONE_HALF_WIDTH).max(0.0) * self.ozone_scale;
        let mut scattering = [0.0; 3];
        let mut extinction = [0.0; 3];
        for c in 0..3 {
            scattering[c] = RAYLEIGH_SCATTERING[c] * rayleigh + MIE_SCATTERING * mie;
            extinction[c] = RAYLEIGH_SCATTERING[c] * rayleigh
                + (MIE_SCATTERING + MIE_ABSORPTION) * mie
                + OZONE_ABSORPTION[c] * ozone;
        }
        (scattering, extinction)
    }
}

/// A deterministic `e^x`: range reduction by `ln 2` (Cody-Waite split) and a
/// degree-13 Taylor polynomial on `|r| <= ln2/2`, then an exact power-of-two
/// scale. Relative error below 2e-16; identical on every IEEE 754 target.
pub fn det_exp(x: f64) -> f64 {
    if x.is_nan() {
        return x;
    }
    if x < -708.0 {
        return 0.0;
    }
    let x = x.min(709.0);
    const LN2_HI: f64 = 6.931_471_803_691_238e-1;
    const LN2_LO: f64 = 1.908_214_929_270_587_7e-10;
    const INV_LN2: f64 = std::f64::consts::LOG2_E;
    let k = (x * INV_LN2 + if x < 0.0 { -0.5 } else { 0.5 }) as i64;
    let kf = k as f64;
    let r = (x - kf * LN2_HI) - kf * LN2_LO;
    // Horner over 1/n!.
    let mut p = 1.0 / 6_227_020_800.0; // 1/13!
    let inverse_factorials = [
        1.0 / 479_001_600.0,
        1.0 / 39_916_800.0,
        1.0 / 3_628_800.0,
        1.0 / 362_880.0,
        1.0 / 40_320.0,
        1.0 / 5_040.0,
        1.0 / 720.0,
        1.0 / 120.0,
        1.0 / 24.0,
        1.0 / 6.0,
        0.5,
        1.0,
        1.0,
    ];
    for c in inverse_factorials {
        p = p * r + c;
    }
    // Scale by 2^k in two halves so a subnormal result stays exact-ish.
    let half = k / 2;
    p * pow2(half) * pow2(k - half)
}

fn pow2(k: i64) -> f64 {
    f64::from_bits(((k + 1023) as u64) << 52)
}

/// IEEE 754 binary16 bits of `value`, round to nearest even. NaN maps to a
/// quiet NaN, overflow to infinity.
pub fn f32_to_f16_bits(value: f32) -> u16 {
    let bits = value.to_bits();
    let sign = ((bits >> 16) & 0x8000) as u16;
    let exponent = ((bits >> 23) & 0xff) as i32;
    let mantissa = bits & 0x007f_ffff;
    if exponent == 0xff {
        return sign | 0x7c00 | if mantissa != 0 { 0x0200 } else { 0 };
    }
    let e = exponent - 127 + 15;
    if e >= 0x1f {
        return sign | 0x7c00;
    }
    if e <= 0 {
        if e < -10 {
            return sign;
        }
        // Subnormal: shift the full mantissa (with the implicit bit) down.
        let m = mantissa | 0x0080_0000;
        let shift = (14 - e) as u32;
        let half = m >> shift;
        let rest = m & ((1 << shift) - 1);
        let halfway = 1 << (shift - 1);
        let rounded = if rest > halfway || (rest == halfway && (half & 1) == 1) {
            half + 1
        } else {
            half
        };
        return sign | rounded as u16;
    }
    let half = ((e as u32) << 10) | (mantissa >> 13);
    let rest = mantissa & 0x1fff;
    let rounded = if rest > 0x1000 || (rest == 0x1000 && (half & 1) == 1) {
        half + 1
    } else {
        half
    };
    // A mantissa carry rolls into the exponent, and 0x7c00 is infinity.
    sign | rounded as u16
}

/// The value of binary16 `bits` (for tests and the CPU mirrors).
pub fn f16_bits_to_f32(bits: u16) -> f32 {
    let sign = if bits & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exponent = i32::from((bits >> 10) & 0x1f);
    let mantissa = f32::from(bits & 0x03ff);
    if exponent == 0 {
        return sign * mantissa * (2.0f32).powi(-24);
    }
    if exponent == 0x1f {
        return if mantissa == 0.0 {
            sign * f32::INFINITY
        } else {
            f32::NAN
        };
    }
    sign * (1.0 + mantissa / 1024.0) * (2.0f32).powi(exponent - 15)
}

/// Distance along a ray from radius `r` with cosine `mu` to the sphere of
/// radius `radius`, outward intersection; `None` when it misses.
fn distance_to_sphere(r: f64, mu: f64, radius: f64) -> Option<f64> {
    let discriminant = r * r * (mu * mu - 1.0) + radius * radius;
    if discriminant < 0.0 {
        return None;
    }
    let root = discriminant.sqrt();
    let far = -r * mu + root;
    if far < 0.0 {
        None
    } else {
        Some(far)
    }
}

/// Distance to the ground along a ray that hits it, or `None`.
fn distance_to_ground(r: f64, mu: f64) -> Option<f64> {
    if mu >= 0.0 {
        return None;
    }
    let discriminant = r * r * (mu * mu - 1.0) + BOTTOM_RADIUS * BOTTOM_RADIUS;
    if discriminant < 0.0 {
        return None;
    }
    let near = -r * mu - discriminant.sqrt();
    // A point on (or rounded just below) the ground looking down hits it at 0.
    if near >= -1e-6 * BOTTOM_RADIUS {
        Some(near.max(0.0))
    } else {
        None
    }
}

fn horizon_distance() -> f64 {
    (TOP_RADIUS * TOP_RADIUS - BOTTOM_RADIUS * BOTTOM_RADIUS).sqrt()
}

/// The transmittance table's texel → `(r, mu)` (Bruneton's mapping; texel
/// centres sit at `x = i / (size - 1)`).
pub fn transmittance_params_from_unit(x_mu: f64, x_r: f64) -> (f64, f64) {
    let h = horizon_distance();
    let rho = h * x_r.clamp(0.0, 1.0);
    let r = (rho * rho + BOTTOM_RADIUS * BOTTOM_RADIUS).sqrt();
    let d_min = TOP_RADIUS - r;
    let d_max = rho + h;
    let d = d_min + x_mu.clamp(0.0, 1.0) * (d_max - d_min);
    let mu = if d == 0.0 {
        1.0
    } else {
        ((h * h - rho * rho - d * d) / (2.0 * r * d)).clamp(-1.0, 1.0)
    };
    (r, mu)
}

/// `(r, mu)` → the transmittance table's unit coordinates.
pub fn transmittance_unit_from_params(r: f64, mu: f64) -> (f64, f64) {
    let h = horizon_distance();
    let r = r.clamp(BOTTOM_RADIUS, TOP_RADIUS);
    let rho = (r * r - BOTTOM_RADIUS * BOTTOM_RADIUS).max(0.0).sqrt();
    let d = distance_to_sphere(r, mu, TOP_RADIUS)
        .unwrap_or(0.0)
        .max(0.0);
    let d_min = TOP_RADIUS - r;
    let d_max = rho + h;
    let x_mu = if d_max > d_min {
        (d - d_min) / (d_max - d_min)
    } else {
        0.0
    };
    (x_mu.clamp(0.0, 1.0), (rho / h).clamp(0.0, 1.0))
}

/// Transmittance from `(r, mu)` to the top of the atmosphere, integrated
/// directly (midpoint rule). A ray that hits the ground returns zero.
pub fn transmittance_to_top(params: &AtmosphereParams, r: f64, mu: f64) -> [f64; 3] {
    let r = r.clamp(BOTTOM_RADIUS, TOP_RADIUS);
    let mu = if mu.is_finite() {
        mu.clamp(-1.0, 1.0)
    } else {
        1.0
    };
    if distance_to_ground(r, mu).is_some() {
        return [0.0; 3];
    }
    let length = distance_to_sphere(r, mu, TOP_RADIUS).unwrap_or(0.0);
    let dt = length / TRANSMITTANCE_STEPS as f64;
    let mut depth = [0.0; 3];
    for i in 0..TRANSMITTANCE_STEPS {
        let t = (i as f64 + 0.5) * dt;
        let radius = (r * r + t * t + 2.0 * r * mu * t).sqrt();
        let (_, extinction) = params.medium(radius - BOTTOM_RADIUS);
        for c in 0..3 {
            depth[c] += extinction[c] * dt;
        }
    }
    [det_exp(-depth[0]), det_exp(-depth[1]), det_exp(-depth[2])]
}

/// A float RGB table, row-major (`y * width + x`).
#[derive(Clone, Debug)]
pub struct Table {
    pub width: usize,
    pub height: usize,
    pub rgb: Vec<[f64; 3]>,
}

impl Table {
    /// Bilinear sample at unit coordinates with texel centres on
    /// `i / (size - 1)`, clamped to the edges.
    fn sample(&self, u: f64, v: f64) -> [f64; 3] {
        let fx = u.clamp(0.0, 1.0) * (self.width - 1) as f64;
        let fy = v.clamp(0.0, 1.0) * (self.height - 1) as f64;
        let x0 = (fx as usize).min(self.width - 1);
        let y0 = (fy as usize).min(self.height - 1);
        let x1 = (x0 + 1).min(self.width - 1);
        let y1 = (y0 + 1).min(self.height - 1);
        let tx = fx - x0 as f64;
        let ty = fy - y0 as f64;
        let at = |x: usize, y: usize| self.rgb[y * self.width + x];
        let mut out = [0.0; 3];
        for (c, value) in out.iter_mut().enumerate() {
            let top = at(x0, y0)[c] * (1.0 - tx) + at(x1, y0)[c] * tx;
            let bottom = at(x0, y1)[c] * (1.0 - tx) + at(x1, y1)[c] * tx;
            *value = top * (1.0 - ty) + bottom * ty;
        }
        out
    }

    /// RGBA binary16 texels (alpha 1), row-major.
    pub fn to_half_rgba(&self) -> Vec<u16> {
        let one = f32_to_f16_bits(1.0);
        let mut out = Vec::with_capacity(self.rgb.len() * 4);
        for texel in &self.rgb {
            for &value in texel {
                out.push(f32_to_f16_bits(value as f32));
            }
            out.push(one);
        }
        out
    }
}

/// The transmittance table (`width × height`, rows are altitude).
pub fn transmittance_lut(params: &AtmosphereParams, width: usize, height: usize) -> Table {
    let width = width.max(2);
    let height = height.max(2);
    let mut rgb = Vec::with_capacity(width * height);
    for y in 0..height {
        for x in 0..width {
            let (r, mu) = transmittance_params_from_unit(
                x as f64 / (width - 1) as f64,
                y as f64 / (height - 1) as f64,
            );
            rgb.push(transmittance_to_top(params, r, mu));
        }
    }
    Table { width, height, rgb }
}

/// Transmittance from `(r, mu)` to the top read from `table`, zero when the
/// ray is in the planet's shadow.
fn sun_transmittance(table: &Table, r: f64, mu: f64) -> [f64; 3] {
    if distance_to_ground(r, mu).is_some() {
        return [0.0; 3];
    }
    let (u, v) = transmittance_unit_from_params(r, mu);
    table.sample(u, v)
}

/// The spherical Fibonacci directions the multi-scattering integral averages
/// over. Built with a rotation recurrence (no `sin`/`cos`), so it is
/// bit-identical on every target.
fn fibonacci_directions(count: usize) -> Vec<[f64; 3]> {
    // cos and sin of the golden angle pi·(3 - sqrt 5).
    const COS_GOLDEN: f64 = -0.737_368_878_078_319_7;
    const SIN_GOLDEN: f64 = 0.675_490_294_261_523_8;
    let mut c = 1.0;
    let mut s = 0.0;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let z = 1.0 - (2.0 * i as f64 + 1.0) / count as f64;
        let radius = (1.0 - z * z).max(0.0).sqrt();
        out.push([radius * c, radius * s, z]);
        let next_c = c * COS_GOLDEN - s * SIN_GOLDEN;
        let next_s = c * SIN_GOLDEN + s * COS_GOLDEN;
        // Renormalise so the recurrence does not drift.
        let norm = (next_c * next_c + next_s * next_s).sqrt();
        c = next_c / norm;
        s = next_s / norm;
    }
    out
}

/// The multi-scattering table's texel → `(r, mu_s)`.
pub fn multi_scatter_params_from_unit(u: f64, v: f64) -> (f64, f64) {
    let mu_s = (u.clamp(0.0, 1.0) * 2.0 - 1.0).clamp(-1.0, 1.0);
    let r = (BOTTOM_RADIUS + v.clamp(0.0, 1.0) * (TOP_RADIUS - BOTTOM_RADIUS)).clamp(
        BOTTOM_RADIUS + MULTI_SCATTER_ALTITUDE_OFFSET,
        TOP_RADIUS - MULTI_SCATTER_ALTITUDE_OFFSET,
    );
    (r, mu_s)
}

/// One multi-scattering texel: `(Psi_ms, f_ms)` for a point at radius `r`
/// lit by a sun at cosine zenith `mu_s` (Hillaire 2020, section 5.5).
pub fn multi_scatter_texel(
    params: &AtmosphereParams,
    transmittance: &Table,
    directions: &[[f64; 3]],
    r: f64,
    mu_s: f64,
) -> ([f64; 3], [f64; 3]) {
    let sun = [(1.0 - mu_s * mu_s).max(0.0).sqrt(), 0.0, mu_s];
    let mut luminance = [0.0; 3];
    let mut transfer = [0.0; 3];
    for dir in directions {
        let mu = dir[2];
        let ground = distance_to_ground(r, mu);
        let length = ground
            .or_else(|| distance_to_sphere(r, mu, TOP_RADIUS))
            .unwrap_or(0.0);
        let dt = length / MULTI_SCATTER_STEPS as f64;
        let mut throughput = [1.0; 3];
        let mut l = [0.0; 3];
        let mut f = [0.0; 3];
        for i in 0..MULTI_SCATTER_STEPS {
            let t = (i as f64 + 0.5) * dt;
            let p = [dir[0] * t, dir[1] * t, r + dir[2] * t];
            let radius = (p[0] * p[0] + p[1] * p[1] + p[2] * p[2]).sqrt();
            let up = [p[0] / radius, p[1] / radius, p[2] / radius];
            let mu_sun = up[0] * sun[0] + up[1] * sun[1] + up[2] * sun[2];
            let sun_t = sun_transmittance(transmittance, radius, mu_sun);
            let (scattering, extinction) = params.medium(radius - BOTTOM_RADIUS);
            for c in 0..3 {
                let step_t = det_exp(-extinction[c] * dt);
                let isotropic = 1.0 / (4.0 * std::f64::consts::PI);
                let s = sun_t[c] * scattering[c] * isotropic;
                // Analytic integration of a constant source over the step.
                let (s_int, ms_int) = if extinction[c] > 0.0 {
                    (
                        (s - s * step_t) / extinction[c],
                        (scattering[c] - scattering[c] * step_t) / extinction[c],
                    )
                } else {
                    (s * dt, scattering[c] * dt)
                };
                l[c] += throughput[c] * s_int;
                f[c] += throughput[c] * ms_int;
                throughput[c] *= step_t;
            }
        }
        if let Some(distance) = ground {
            // Light bounced off the Lambertian ground at the ray's end.
            let p = [dir[0] * distance, dir[1] * distance, r + dir[2] * distance];
            let radius = (p[0] * p[0] + p[1] * p[1] + p[2] * p[2]).sqrt();
            let up = [p[0] / radius, p[1] / radius, p[2] / radius];
            let mu_sun = up[0] * sun[0] + up[1] * sun[1] + up[2] * sun[2];
            let sun_t = sun_transmittance(transmittance, radius, mu_sun);
            for c in 0..3 {
                l[c] += throughput[c] * sun_t[c] * mu_sun.max(0.0) * params.ground_albedo
                    / std::f64::consts::PI;
            }
        }
        for c in 0..3 {
            luminance[c] += l[c];
            transfer[c] += f[c];
        }
    }
    let n = directions.len().max(1) as f64;
    let mut psi = [0.0; 3];
    let mut f_ms = [0.0; 3];
    for c in 0..3 {
        let l2 = luminance[c] / n;
        f_ms[c] = transfer[c] / n;
        psi[c] = l2 / (1.0 - f_ms[c].min(0.999));
    }
    (psi, f_ms)
}

/// The multi-scattering table (`size × size`, `u` = sun cosine zenith,
/// `v` = altitude).
pub fn multi_scatter_lut(params: &AtmosphereParams, transmittance: &Table, size: usize) -> Table {
    let size = size.max(2);
    let directions = fibonacci_directions(MULTI_SCATTER_DIRECTIONS);
    let mut rgb = Vec::with_capacity(size * size);
    for y in 0..size {
        for x in 0..size {
            let (r, mu_s) = multi_scatter_params_from_unit(
                x as f64 / (size - 1) as f64,
                y as f64 / (size - 1) as f64,
            );
            rgb.push(multi_scatter_texel(params, transmittance, &directions, r, mu_s).0);
        }
    }
    Table {
        width: size,
        height: size,
        rgb,
    }
}

/// Both tables as RGBA binary16 texels, transmittance first then
/// multi-scattering: `(tw·th + ms·ms) · 4` halves. This is what the wasm
/// surface returns and the renderer uploads into its sky atlas.
pub fn sky_luts(
    params: &AtmosphereParams,
    transmittance_width: usize,
    transmittance_height: usize,
    multi_scatter_size: usize,
) -> Vec<u16> {
    let transmittance = transmittance_lut(params, transmittance_width, transmittance_height);
    let multi = multi_scatter_lut(params, &transmittance, multi_scatter_size);
    let mut out = transmittance.to_half_rgba();
    out.extend(multi.to_half_rgba());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fnv1a(halves: &[u16]) -> u64 {
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for half in halves {
            for byte in half.to_le_bytes() {
                hash ^= u64::from(byte);
                hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
        hash
    }

    #[test]
    fn det_exp_matches_the_platform_exp() {
        let mut x: f64 = -60.0;
        while x <= 60.0 {
            let expected = x.exp();
            let got = det_exp(x);
            assert!(
                ((got - expected) / expected).abs() < 1e-14,
                "exp({x}) = {got} vs {expected}"
            );
            x += 0.137;
        }
        assert_eq!(det_exp(0.0), 1.0);
        assert_eq!(det_exp(-1000.0), 0.0);
        assert!(det_exp(f64::NAN).is_nan());
    }

    #[test]
    fn half_conversion_rounds_to_nearest_even() {
        assert_eq!(f32_to_f16_bits(0.0), 0x0000);
        assert_eq!(f32_to_f16_bits(-0.0), 0x8000);
        assert_eq!(f32_to_f16_bits(1.0), 0x3c00);
        assert_eq!(f32_to_f16_bits(65504.0), 0x7bff);
        assert_eq!(f32_to_f16_bits(1e6), 0x7c00);
        assert_eq!(f32_to_f16_bits(f32::NAN) & 0x7e00, 0x7e00);
        // 1 + 2^-11 is exactly halfway between 1 and the next half: ties to even.
        assert_eq!(f32_to_f16_bits(1.0 + 2f32.powi(-11)), 0x3c00);
        assert_eq!(f32_to_f16_bits(1.0 + 3.0 * 2f32.powi(-11)), 0x3c02);
        // The smallest subnormal half.
        assert_eq!(f32_to_f16_bits(2f32.powi(-24)), 0x0001);
        for bits in [0x0001u16, 0x03ff, 0x0400, 0x3555, 0x3c00, 0x7bff] {
            assert_eq!(f32_to_f16_bits(f16_bits_to_f32(bits)), bits);
        }
    }

    #[test]
    fn transmittance_mapping_round_trips() {
        for &(x_mu, x_r) in &[(0.0, 0.0), (0.3, 0.1), (0.9, 0.5), (1.0, 1.0), (0.5, 0.02)] {
            let (r, mu) = transmittance_params_from_unit(x_mu, x_r);
            let (u, v) = transmittance_unit_from_params(r, mu);
            assert!((u - x_mu).abs() < 1e-9, "x_mu {x_mu} -> {u}");
            assert!((v - x_r).abs() < 1e-9, "x_r {x_r} -> {v}");
        }
        // The edges: x_mu = 1 is the horizon, x_mu = 0 the zenith.
        let (r, mu) = transmittance_params_from_unit(0.0, 0.0);
        assert!((r - BOTTOM_RADIUS).abs() < 1e-9 && (mu - 1.0).abs() < 1e-9);
        let (_, mu) = transmittance_params_from_unit(1.0, 0.0);
        assert!(mu.abs() < 1e-9);
    }

    #[test]
    fn zenith_transmittance_matches_the_analytic_rayleigh_depth() {
        let params = AtmosphereParams {
            mie_density: 0.0,
            ozone_scale: 0.0,
            ..Default::default()
        };
        let t = transmittance_to_top(&params, BOTTOM_RADIUS, 1.0);
        let thickness = TOP_RADIUS - BOTTOM_RADIUS;
        for c in 0..3 {
            let depth = RAYLEIGH_SCATTERING[c]
                * RAYLEIGH_SCALE_HEIGHT
                * (1.0 - (-thickness / RAYLEIGH_SCALE_HEIGHT).exp());
            let expected = (-depth).exp();
            assert!(
                ((t[c] - expected) / expected).abs() < 0.01,
                "channel {c}: {} vs {expected}",
                t[c]
            );
        }
        // Blue is scattered the most.
        assert!(t[2] < t[1] && t[1] < t[0]);
    }

    #[test]
    fn transmittance_is_monotonic_in_the_zenith_angle() {
        let params = AtmosphereParams::default();
        for &altitude in &[0.0, 0.5, 3.0, 20.0] {
            let r = BOTTOM_RADIUS + altitude;
            let mut previous = [f64::INFINITY; 3];
            for step in 0..=200 {
                let mu = 1.0 - 2.0 * step as f64 / 200.0;
                let t = transmittance_to_top(&params, r, mu);
                for c in 0..3 {
                    assert!(t[c].is_finite() && (0.0..=1.0).contains(&t[c]));
                    assert!(
                        t[c] <= previous[c] + 1e-12,
                        "alt {altitude} mu {mu} channel {c}"
                    );
                }
                previous = t;
            }
        }
    }

    #[test]
    fn no_nan_at_or_below_the_horizon() {
        let params = AtmosphereParams::default();
        let table = transmittance_lut(&params, 64, 16);
        for texel in &table.rgb {
            assert!(texel
                .iter()
                .all(|v| v.is_finite() && *v >= 0.0 && *v <= 1.0));
        }
        for &mu in &[0.0, -1e-9, -0.01, -0.5, -1.0, f64::NAN] {
            for &r in &[
                BOTTOM_RADIUS,
                BOTTOM_RADIUS + 1.0,
                TOP_RADIUS,
                TOP_RADIUS + 5.0,
            ] {
                let t = transmittance_to_top(&params, r, mu);
                assert!(t.iter().all(|v| v.is_finite()), "r {r} mu {mu}");
                let (u, v) = transmittance_unit_from_params(r, mu);
                assert!(u.is_finite() && v.is_finite());
            }
        }
        let directions = fibonacci_directions(MULTI_SCATTER_DIRECTIONS);
        for &mu_s in &[-1.0, -0.2, 0.0, 0.5, 1.0] {
            let (psi, f_ms) =
                multi_scatter_texel(&params, &table, &directions, BOTTOM_RADIUS + 0.01, mu_s);
            assert!(psi
                .iter()
                .chain(f_ms.iter())
                .all(|v| v.is_finite() && *v >= 0.0));
        }
    }

    #[test]
    fn multi_scattering_transfers_less_than_all_energy() {
        let params = AtmosphereParams {
            mie_density: 5.0,
            ground_albedo: 1.0,
            ..Default::default()
        };
        let table = transmittance_lut(&params, 64, 16);
        let directions = fibonacci_directions(MULTI_SCATTER_DIRECTIONS);
        for &altitude in &[0.01, 1.0, 10.0, 60.0] {
            for &mu_s in &[-0.3, 0.0, 0.3, 1.0] {
                let (psi, f_ms) = multi_scatter_texel(
                    &params,
                    &table,
                    &directions,
                    BOTTOM_RADIUS + altitude,
                    mu_s,
                );
                for c in 0..3 {
                    assert!(
                        f_ms[c] >= 0.0 && f_ms[c] < 1.0,
                        "f_ms {} at {altitude} {mu_s}",
                        f_ms[c]
                    );
                    assert!(
                        psi[c] >= 0.0 && psi[c] < 1.0,
                        "psi {} at {altitude} {mu_s}",
                        psi[c]
                    );
                }
            }
        }
        // A lit sky scatters more than a sun far below the horizon.
        let (day, _) = multi_scatter_texel(&params, &table, &directions, BOTTOM_RADIUS + 0.5, 1.0);
        let (night, _) =
            multi_scatter_texel(&params, &table, &directions, BOTTOM_RADIUS + 0.5, -1.0);
        assert!(day[2] > night[2] * 10.0);
    }

    #[test]
    fn fibonacci_directions_are_unit_and_balanced() {
        let dirs = fibonacci_directions(MULTI_SCATTER_DIRECTIONS);
        let mut sum = [0.0; 3];
        for d in &dirs {
            let length = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
            assert!((length - 1.0).abs() < 1e-12);
            for c in 0..3 {
                sum[c] += d[c];
            }
        }
        for c in 0..3 {
            assert!(
                sum[c].abs() / (dirs.len() as f64) < 0.05,
                "axis {c} bias {}",
                sum[c]
            );
        }
    }

    #[test]
    fn params_are_sanitised() {
        let p = AtmosphereParams::from_slice(&[f32::NAN, -3.0, 2.0, 1e9]);
        assert_eq!(p.rayleigh_scale, 1.0);
        assert_eq!(p.mie_density, 0.0);
        assert_eq!(p.mie_g, 0.99);
        assert_eq!(p.ozone_scale, 10.0);
        assert_eq!(p.ground_albedo, 0.3);
        assert_eq!(
            AtmosphereParams::from_slice(&[]),
            AtmosphereParams::default()
        );
    }

    #[test]
    fn luts_have_the_documented_layout() {
        let halves = sky_luts(&AtmosphereParams::default(), 32, 16, 8);
        assert_eq!(halves.len(), (32 * 16 + 8 * 8) * 4);
        // Alpha is one everywhere.
        assert!(halves.chunks(4).all(|texel| texel[3] == 0x3c00));
    }

    /// The golden hash of a small table pair. The same value is asserted
    /// against the wasm build in `web/tests/unit/sky-luts.test.ts`, so a
    /// change here must update both (and is a deliberate model change).
    #[test]
    fn golden_hash_of_a_32x16_lut() {
        let halves = sky_luts(&AtmosphereParams::default(), 32, 16, 8);
        let transmittance = &halves[..32 * 16 * 4];
        assert_eq!(
            format!("{:016x}", fnv1a(transmittance)),
            GOLDEN_TRANSMITTANCE_32X16
        );
        assert_eq!(format!("{:016x}", fnv1a(&halves)), GOLDEN_LUTS_32X16_MS8);
    }

    const GOLDEN_TRANSMITTANCE_32X16: &str = "88f9ffe26449461a";
    const GOLDEN_LUTS_32X16_MS8: &str = "a0f2ac8165be411e";
}
