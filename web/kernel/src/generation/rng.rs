//! The renderer's three RNG streams and the position hash that
//! seeds the per-cell ones.
//!
//! docs/architecture.md rule 4:  sets all three streams to the
//! same 32-bit seed and the generator uses stream 0 only:
//!
//! ```text
//! state = state * 1103515245 + 12345        (mod 2^32)
//! draw  = ((state >> 16) & 0xff) - 128      in [-128, 127]
//! ```
//!
//! The same stream drives Erode's droplet lattice, the island/feature passes'
//! corner pick, the colour pass, water and trees; `the function` packs two
//! stream-2 steps and `the function` hashes a grid position into a seed. All of
//! them live here — `coloring`, `trees`, `objects` and `textures` re-export
//! these rather than keeping their own copies.

/// LCG multiplier `the implementation6d`.
pub const LCG_A: u32 = 1_103_515_245;
/// LCG increment `0x3039`.
pub const LCG_C: u32 = 12_345;

/// The signed dividend of the position hash (`the implementationd2`).
const HASH_A: i64 = 0x4996_02D2;
/// The unsigned dividend of the position hash (`0xedaec6b1`).
const HASH_B: u64 = 0xEDAE_C6B1;
/// The position hash's multiplier (`0xb7e7759`).
const HASH_M: u32 = 0x0B7E_7759;

/// One ANSI LCG step: `s*a + c` (mod 2^32).
#[inline]
pub fn lcg(state: u32) -> u32 {
    state.wrapping_mul(LCG_A).wrapping_add(LCG_C)
}

/// One draw of : step the state, then return
/// `((state >> 16) & 0xff) - 128`, in `[-128, 127]`.
#[inline]
pub fn draw(state: &mut u32) -> i32 {
    *state = lcg(*state);
    (((*state >> 16) & 0xff) as i32) - 0x80
}

/// One ANSI LCG stream, exactly the renderer's instruction sequence.
#[derive(Clone, Copy, Debug)]
pub struct Lcg {
    state: u32,
}

impl Lcg {
    /// Seed the stream. The caller passes the *stored* `random_seed` (rule 11);
    /// only the `.SCR` text path rounds it through f32 before this call.
    pub fn new(seed: i32) -> Self {
        Self { state: seed as u32 }
    }

    pub fn state(&self) -> u32 {
        self.state
    }

    /// A stream positioned at the shaded Preview's entry state for a
    /// `width × height` grid (docs/architecture.md rule 8, [`preview_state`]).
    pub fn after_preview(seed: i32, width: usize, height: usize) -> Self {
        Self {
            state: preview_state(seed, width, height),
        }
    }

    /// `the implementation(seed)`: reseed and return the first draw (a caller that
    /// ignores the return discards that draw).
    pub fn seed(&mut self, value: u32) -> i32 {
        self.state = value;
        self.step()
    }

    /// Advance one step and return the draw, in `[-128, 127]`.
    pub fn draw(&mut self) -> i32 {
        draw(&mut self.state)
    }

    /// One draw — the renderer's stream-0 step, under the name the
    /// tree/object passes use.
    pub fn step(&mut self) -> i32 {
        self.draw()
    }

    /// One draw masked to two bits (`draw & 3`). The low two bits of the draw
    /// are bits 16..17 of the state, so masking the draw is the same as
    /// masking the state (`0x80` is a multiple of 4).
    pub fn draw2(&mut self) -> u32 {
        self.draw() as u32 & 3
    }
}

/// : seed stream 0 with `seed`, one step, `[-128, 127]`.
pub fn rand_s8(seed: u32) -> i32 {
    let mut state = seed;
    draw(&mut state)
}

/// : stream 2 seeded with `seed`, two steps packed into an i32 as
/// `((s1>>16)-0x8000)<<16 + ((s2>>16)-0x8000)`.
pub fn stream2(seed: u32) -> i32 {
    let s1 = lcg(seed);
    let s2 = lcg(s1);
    (((s1 >> 16) as i32 - 0x8000) << 16).wrapping_add((s2 >> 16) as i32 - 0x8000)
}

///  `H(a, b)`: a signed 64-bit divide (truncating toward zero), an
/// unsigned one, xor, a 32-bit multiply, then stream 2.
///
/// Zero is replaced by `0x7b` / `0xea`. This is the canonical hash: the tree
/// and object passes and the texture value noise all seed from it.
pub fn position_hash(a: i32, b: i32) -> i32 {
    let a = if a == 0 { 0x7B } else { a };
    let b = if b == 0 { 0xEA } else { b };
    let q1 = (HASH_A / a as i64) as u64;
    let q2 = HASH_B / (b as u32 as u64);
    stream2((q1 ^ q2).wrapping_mul(HASH_M as u64) as u32)
}

/// The LCG state after `k` steps from `state` (`s_k = a^k·s + c·(a^k-1)/(a-1)`
/// by binary exponentiation; the algorithm specification `lcg_states`).
pub fn lcg_skip(state: u32, mut k: u64) -> u32 {
    let (mut acc_mul, mut acc_add) = (1u32, 0u32);
    let (mut mul, mut add) = (LCG_A, LCG_C);
    while k > 0 {
        if k & 1 == 1 {
            acc_mul = acc_mul.wrapping_mul(mul);
            acc_add = acc_add.wrapping_mul(mul).wrapping_add(add);
        }
        add = add.wrapping_mul(mul).wrapping_add(add);
        mul = mul.wrapping_mul(mul);
        k >>= 1;
    }
    state.wrapping_mul(acc_mul).wrapping_add(acc_add)
}

/// Stream-0 draws the shaded Preview  consumes: six per vertex of a
/// 65×65 lattice for the whole-map pass plus the same again for the zoomed
/// window (docs/architecture.md rule 8, open-questions-static §9).
pub const PREVIEW_DRAWS: u64 = 50_700;
/// The Preview's whole-map pass alone, when `W < 64` or `H < 64`: there is no
/// second (zoomed) 65×65 pass (docs/architecture.md rule 8).
pub const PREVIEW_DRAWS_SMALL: u64 = 25_350;

/// The number of draws the shaded Preview leaves behind on a `width × height`
/// working grid (docs/architecture.md rule 8).
pub fn preview_draws(width: usize, height: usize) -> u64 {
    if width < 64 || height < 64 {
        PREVIEW_DRAWS_SMALL
    } else {
        PREVIEW_DRAWS
    }
}

/// The state the shaded Preview leaves in stream 0: `LCG^k(random_seed)` with
/// `k = preview_draws(width, height)`. Every grid-editing command's redraw runs
/// the Preview, so this is the entry state of Roughen at feature size 1 and of
/// the sea/river/lake passes (docs/architecture.md rule 8, docs/architecture.md rule 6/6a).
pub fn preview_state(seed: i32, width: usize, height: usize) -> u32 {
    lcg_skip(seed as u32, preview_draws(width, height))
}

/// MSVC's signed divide by 2ⁿ: `(x + ((x >> 31) & (2ⁿ - 1))) >> n`, i.e.
/// truncation toward zero where `>>` alone would floor.
pub fn trunc_shr(x: i32, n: u32) -> i32 {
    (x + ((x >> 31) & ((1 << n) - 1))) >> n
}

/// 's return value from its two live draws: `trunc32(r1*r2*step*rough
/// / 2^17)` with 32-bit wrapping `IMUL`s (docs/architecture.md rule 5).
pub fn noise_from(r1: i32, r2: i32, step: i32, rough: i32) -> i32 {
    let x = r1.wrapping_mul(r2).wrapping_mul(step).wrapping_mul(rough);
    trunc_shr(x, 17)
}

/// One displacement: three stream-0 draws, the first discarded (rule 5).
pub fn noise_one(rng: &mut Lcg, step: i32, rough: i32) -> i32 {
    rng.draw();
    let r1 = rng.draw();
    let r2 = rng.draw();
    noise_from(r1, r2, step, rough)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Vectors from the algorithm specification (`--selftest`'s scalar path).
    #[test]
    fn draws_match_the_specification() {
        let cases: [(i32, [i32; 10], u32); 4] = [
            (
                0x1234_5678,
                [-15, -57, -99, 20, 108, 9, 19, 71, -60, 60],
                0x93bc_cd8e,
            ),
            (
                -7,
                [20, -23, 19, -73, -63, -104, -72, -116, 4, -109],
                0x9713_e197,
            ),
            (
                0,
                [-128, 92, -124, -27, 42, -97, 45, -99, -38, 90],
                0x20da_7756,
            ),
            (
                1,
                [70, -2, 1, -21, -53, 123, 98, 123, -44, 118],
                0x0ff6_d5df,
            ),
        ];
        for (seed, expected, state) in cases {
            let mut rng = Lcg::new(seed);
            for want in expected {
                assert_eq!(rng.draw(), want, "seed {seed}");
            }
            assert_eq!(rng.state(), state, "state after 10 draws, seed {seed}");
        }
    }

    #[test]
    fn draws_stay_in_range_and_repeat() {
        let mut a = Lcg::new(12345);
        let mut b = Lcg::new(12345);
        for _ in 0..1000 {
            let v = a.draw();
            assert!((-128..=127).contains(&v));
            assert_eq!(v, b.draw());
        }
    }

    #[test]
    fn trunc_shr_truncates_toward_zero() {
        // 7/4 = 1.75 -> 1, -7/4 = -1.75 -> -1 (floor would give -2).
        assert_eq!(trunc_shr(7, 2), 1);
        assert_eq!(trunc_shr(-7, 2), -1);
        assert_eq!(trunc_shr(0, 17), 0);
        assert_eq!(trunc_shr(-1, 17), 0);
        assert_eq!(trunc_shr(1 << 17, 17), 1);
        assert_eq!(trunc_shr(-(1 << 17), 17), -1);
    }

    #[test]
    fn noise_is_linear_in_step_and_roughness() {
        // r1*r2 = 100, step 4, roughness 128 -> 100*4*128/2^17 = 0.39 -> 0.
        assert_eq!(noise_from(10, 10, 4, 128), 0);
        // 100*64*128/2^17 = 6.25 -> 6.
        assert_eq!(noise_from(10, 10, 64, 128), 6);
        // Sign follows the product of the draws.
        assert_eq!(noise_from(-10, 10, 64, 128), -6);
    }

    #[test]
    fn noise_one_discards_the_first_draw() {
        let mut rng = Lcg::new(1);
        let first = rng.draw();
        let r1 = rng.draw();
        let r2 = rng.draw();
        // The discarded draw is `first`; the value uses r1 and r2.
        assert_eq!(
            noise_one(&mut Lcg::new(1), 1024, 100),
            noise_from(r1, r2, 1024, 100)
        );
        assert_ne!(
            noise_from(first, r1, 1024, 100),
            noise_from(r1, r2, 1024, 100)
        );
    }

    #[test]
    fn draw2_masks_the_state() {
        let mut rng = Lcg::new(-7);
        for _ in 0..16 {
            let mut probe = rng;
            let draw = probe.draw();
            assert_eq!(rng.draw2(), (draw as u32) & 3);
        }
    }

    /// `rand_s8` is exactly one stream-0 step from the seed.
    #[test]
    fn rand_s8_is_one_step() {
        for seed in [0u32, 1, 0x3039, 0x1234_5678, 0xFFFF_FFFF] {
            let mut rng = Lcg::new(seed as i32);
            assert_eq!(rand_s8(seed), rng.draw(), "seed {seed:#x}");
            let mut state = seed;
            assert_eq!(rand_s8(seed), draw(&mut state));
            assert_eq!(state, lcg(seed));
        }
    }

    /// `Lcg::seed` reseeds and returns that first draw; `step` is `draw`.
    #[test]
    fn seed_and_step_alias_the_draw() {
        let mut rng = Lcg::new(0);
        let first = rng.draw();
        let reseeded = rng.seed(0x1234_5678);
        let mut probe = Lcg::new(0x1234_5678u32 as i32);
        assert_eq!(reseeded, probe.draw());
        assert_eq!(rng.state(), probe.state());
        assert_ne!(reseeded, first);
        let mut a = Lcg::new(12345);
        let mut b = Lcg::new(12345);
        for _ in 0..32 {
            assert_eq!(a.step(), b.draw());
        }
    }

    /// `stream2` packs two LCG steps.
    #[test]
    fn stream2_packs_two_steps() {
        for seed in [0u32, 1, 0x3039, 0x1234_5678, 0xFFFF_FFFF] {
            let s1 = lcg(seed);
            let s2 = lcg(s1);
            let expected =
                (((s1 >> 16) as i32 - 0x8000) << 16).wrapping_add((s2 >> 16) as i32 - 0x8000);
            assert_eq!(stream2(seed), expected, "seed {seed:#x}");
        }
    }

    /// Vectors from the updated the algorithm specification `position_hash`,
    /// including negative and zero divisors.
    #[test]
    fn position_hash_vectors() {
        let cases: [(i32, i32, i32); 9] = [
            (0, 0, -925_023_934),
            (0, 7, 522_075_863),
            (1, 7, 96_344_978),
            (-3, 456, 1_764_709_068),
            (30, 60, -422_315_329),
            (60, 30, 629_908_754),
            (-7, 3, 1_160_837_457),
            (123, 456, -92_036_305),
            (1000, 7, -20_430_205),
        ];
        for (a, b, want) in cases {
            assert_eq!(position_hash(a, b), want, "H({a}, {b})");
        }
    }

    /// The trees module re-exports the same functions, so `crate::trees::…`
    /// and `crate::generation::rng::…` cannot drift.
    #[test]
    fn trees_reexports_the_canonical_hash() {
        for a in -5..5 {
            for b in -5..5 {
                assert_eq!(crate::trees::position_hash(a, b), position_hash(a, b));
            }
        }
        assert_eq!(crate::trees::stream2(12345), stream2(12345));
        assert_eq!(crate::trees::lcg_skip(99, 17), lcg_skip(99, 17));
        let mut tree = crate::trees::Stream0::new(7);
        let mut rng = Lcg::new(7);
        for _ in 0..16 {
            assert_eq!(tree.step(), rng.draw());
        }
    }

    #[test]
    fn lcg_skip_matches_stepping() {
        for seed in [0u32, 1, 0x1234, 0xFFFF_FFFF] {
            let mut state = seed;
            for k in 0..200u64 {
                assert_eq!(lcg_skip(seed, k), state, "seed {seed:#x} k {k}");
                state = lcg(state);
            }
        }
    }

    /// The shaded Preview's entry state is `LCG^50700(seed)`, or `LCG^25350`
    /// when either working dimension is below 64 (docs/architecture.md rule 8).
    #[test]
    fn preview_state_is_the_skipped_stream() {
        assert_eq!(preview_draws(256, 256), 50_700);
        assert_eq!(preview_draws(64, 64), 50_700);
        assert_eq!(preview_draws(63, 256), 25_350);
        assert_eq!(preview_draws(256, 63), 25_350);
        for (seed, steps) in [(0i32, PREVIEW_DRAWS), (1, PREVIEW_DRAWS)] {
            let mut state = seed as u32;
            for _ in 0..steps {
                state = lcg(state);
            }
            assert_eq!(preview_state(seed, 256, 256), state, "seed {seed}");
            assert_eq!(
                Lcg::after_preview(seed, 256, 256).state(),
                state,
                "seed {seed}"
            );
        }
        let mut small = 12345u32;
        for _ in 0..PREVIEW_DRAWS_SMALL {
            small = lcg(small);
        }
        assert_eq!(preview_state(12_345, 32, 256), small);
        // The two entry states differ, so the size threshold is observable.
        assert_ne!(
            preview_state(12_345, 256, 256),
            preview_state(12_345, 32, 256)
        );
    }
}
