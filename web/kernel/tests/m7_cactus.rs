//! Cactus emitters: the decoded arm/rosette structure and the shade stamp's
//! species list.
//!
//! Behaviour covered here:
//! - the shade stamp covers the tree codes `0x22, 0x23, 0x25, 0x3c, 0x3d,
//!   0x3f, 0x4b` but not `0x24`/`0x3e` (cactus), so a cactus cell casts no
//!   stamp;
//! - an arm draws two blades per arm and gates every sub-arm on
//!   `(step0() & 3) != 0` after reseeding from `H(h1, h2)`;
//! - the rosette loop step is `0xf + 4*lod` with the 2D LOD, so a rosette is
//!   a handful of `R/8` palm blades.

use vistascape_kernel::grid::Grid;
use vistascape_kernel::trees::{
    self, geometry, is_arm_cactus, placement, stamp_shadow, Plane, Prologue, TreeParams, TREE_BASE,
    TREE_SHADOW_BIT, UNDER_BASE, USER_TREE_BASE,
};

fn params() -> TreeParams {
    TreeParams {
        trees: 1,
        ..TreeParams::default()
    }
}

/// The blades a template variant of `sp` at 2D depth `depth` produces.
fn blades(sp: u8, depth: i32, seeds: (i32, i32, i32)) -> Vec<geometry::Blade> {
    geometry::blades_2d(
        &Prologue {
            sp,
            s: params().tree_size[sp as usize],
            r_a: seeds.0,
            r_b: seeds.1,
            r_c: seeds.2,
            lod: depth * 21,
            ang: 90,
        },
        Plane::Xz,
    )
}

#[test]
fn the_stamp_skips_every_cactus_code() {
    let grid = Grid::new(8, 8);
    let (_, cols) = trees::placement_shape(&grid);
    let stride = grid.full_width();
    // One cell per species, auto and user codes, plus a house code.
    let codes_in = [
        TREE_BASE,
        TREE_BASE + 1,
        TREE_BASE + 2,
        TREE_BASE + 3,
        USER_TREE_BASE,
        USER_TREE_BASE + 1,
        USER_TREE_BASE + 2,
        USER_TREE_BASE + 3,
        0x4b,
    ];
    let mut codes = vec![0u8; (grid.full_height() - 1) * cols];
    for (index, code) in codes_in.iter().enumerate() {
        codes[index] = *code;
    }
    let mut shade = vec![0u16; stride * grid.full_height()];
    stamp_shadow(&grid, &codes, &mut shade, [1.0, 1.0, 0.5], &params());
    for (index, code) in codes_in.iter().enumerate() {
        let row = index / cols;
        let col = index % cols;
        let marked = shade[row * stride + col] & TREE_SHADOW_BIT != 0;
        let expected = !matches!(code, 0x24 | 0x3e);
        assert_eq!(marked, expected, "code {code:#04x} stamp");
    }
}

#[test]
fn placement_does_not_depend_on_the_species() {
    // Placement uses a frustum cull of a box of radius `s'` about the cell,
    // and the emitters run after it: the *planted* cells are the same whatever
    // the zone list says. Only the geometry differs, so a cactus scene must not
    // change fewer cells.
    let grid = Grid::new(32, 32);
    let color_map = vec![UNDER_BASE; grid.full_width() * grid.full_height()];
    let mut params = TreeParams {
        trees: 1,
        tree_density: [128; 4],
        ..TreeParams::default()
    };
    let oak = {
        params.zone_lists = [2; 16];
        placement(&grid, &color_map, &params)
    };
    let cactus = {
        params.zone_lists = [4; 16];
        placement(&grid, &color_map, &params)
    };
    assert_eq!(oak.len(), cactus.len());
    for (index, (a, b)) in oak.iter().zip(cactus.iter()).enumerate() {
        assert_eq!(*a != 0, *b != 0, "cell {index}");
        if *a != 0 {
            assert_eq!(*a, TREE_BASE + 1);
            assert_eq!(*b, TREE_BASE + 2);
        }
    }
    assert!(oak.iter().filter(|code| **code != 0).count() > 50);
}

#[test]
fn the_arm_cactus_draws_two_blades_per_arm_and_gates_each_sub_arm() {
    // The real arm-cactus seeds (the first half of `variant_seeds`) and a
    // rosette one (the first of the second half) — the templates the renderer
    // instances.
    let seeds = trees::variant_seeds(2);
    let half = trees::TEMPLATE_VARIANTS_2D / 2;
    assert!(is_arm_cactus(seeds[0].0, seeds[0].1, seeds[0].2));
    assert!(is_arm_cactus(seeds[1].0, seeds[1].1, seeds[1].2));
    assert!(!is_arm_cactus(seeds[half].0, seeds[half].1, seeds[half].2));

    // Arm cacti: at the near 2D depths (`lod/21` >= 4, the arm drawer's clamp)
    // the recursion is four levels deep, so the count is fixed by the 3/4
    // gates — two blades per surviving arm, never an odd one.
    for (arm, seed) in seeds[..half].iter().enumerate() {
        for depth in 4..7 {
            let list = blades(2, depth, *seed);
            assert!(!list.is_empty(), "arm {arm} depth {depth}");
            assert_eq!(
                list.len() % 2,
                0,
                "arm {arm} depth {depth}: pairs of blades"
            );
            assert!(
                list.iter().all(|blade| blade.foliage),
                "the cactus draws foliage only"
            );
            // A blade pair per arm, plus the trunk blade: the arm is 25 m tall
            // at the default size 20 (`(s*0xa00)>>3` in 1/256 units).
            let top = list
                .iter()
                .flat_map(|blade| blade.tri)
                .fold(f64::MIN, |m, v| m.max(v[2]));
            assert!(top > 2000.0 && top < 9000.0, "arm {arm} top {top}");
        }
        // The clamp: depth 4 and 6 build the same recursion (`min(lod/21, 4)`
        // is 4 for every near bucket), so the counts agree.
        assert_eq!(
            blades(2, 4, *seed).len(),
            blades(2, 5, *seed).len(),
            "arm {arm} clamp"
        );
    }
    // The 1-in-8 arm test and its gates both trim: an arm cactus is a few
    // paired blades (never the 1 + 2 + 4 + 8 geometric tree — two blades per
    // arm tops it at 30).
    for seed in seeds[..half].iter() {
        let n = blades(2, 4, *seed).len();
        assert!((4..=30).contains(&n), "arm blades {n}");
    }
}

#[test]
fn the_rosette_is_a_few_palm_blades() {
    let seeds = trees::variant_seeds(2)[trees::TEMPLATE_VARIANTS_2D / 2];
    assert!(!is_arm_cactus(seeds.0, seeds.1, seeds.2));
    // The rosette loop step is `15 + 4*lod` over 181 slots with 3/4 of them
    // taken. The step is 15 at lod 0 (12 slots) and 39 at lod 6 (5 slots), so
    // the blade count falls with depth and never reaches a crown's 13+.
    let mut previous = usize::MAX;
    for depth in 0..7 {
        let n = blades(2, depth, seeds).len();
        assert!(n <= 12, "depth {depth}: {n} blades");
        assert!(n <= previous, "depth {depth}: {n} > {previous}");
        previous = n;
    }
    let near = blades(2, 6, seeds).len();
    assert!((1..=5).contains(&near), "near rosette {near} blades");
    // Every blade is one `R/8` palm blade at the base: 2.5 m tall at size 20.
    let tallest = blades(2, 6, seeds)
        .iter()
        .flat_map(|blade| blade.tri)
        .fold(f64::MIN, |m, v| m.max(v[2]));
    assert!(tallest > 400.0 && tallest < 800.0, "rosette top {tallest}");
}

#[test]
fn the_cactus_template_set_is_built_for_every_variant() {
    // The renderer instances one template per (species, depth, variant); a
    // cactus variant must exist at every 2D depth even when the 3/4 gates
    // leave it with a single blade.
    let list = trees::templates(&params());
    let cactus: Vec<&trees::Template> = list
        .iter()
        .filter(|template| template.species == 2 && template.kind == 0)
        .collect();
    assert_eq!(cactus.len(), trees::DEPTHS_2D * trees::TEMPLATE_VARIANTS_2D);
    for template in cactus {
        let triangles = template.mesh.triangle_count();
        assert!(
            triangles > 0,
            "depth {} variant {}",
            template.depth,
            template.variant
        );
    }
    // The 2D rosette (the second half of the variants, 7 cacti in 8) is a
    // 2.5 m speck at the species' default size, against the oak's 24 m; the arm
    // cactus (the first half) is the tall one, `r*3/2` up a four-level chain.
    let top = |species: u8, variant: Option<u8>| {
        list.iter()
            .filter(|template| {
                template.species == species
                    && template.kind == 0
                    && variant.is_none_or(|v| template.variant == v)
            })
            .flat_map(|template| template.mesh.vertices.chunks(3))
            .fold(f64::MIN, |m, v| m.max(v[2] as f64))
    };
    let half = trees::TEMPLATE_VARIANTS_2D as u8 / 2;
    assert!(
        top(2, Some(half)) < 3.0,
        "rosette {:.2} m",
        top(2, Some(half))
    );
    assert!(top(2, Some(0)) > 20.0, "arm {:.2} m", top(2, Some(0)));
    assert!(top(1, None) > 20.0, "oak {:.2} m", top(1, None));
}
