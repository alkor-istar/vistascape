//! Byte-identical `.V4S` / `.SCM` / Vista-scene round trips.
//!
//! Every image is generated inside the test from the codec's public model;
//! the tests do not read an installation, a reference dump, or a fixture tree.

mod common;

use vistascape_kernel::formats::v4s_fields::{FieldType, VISTA_FIELDS, VP4_FIELDS};
use vistascape_kernel::formats::Scene;
use vistascape_kernel::textures::{self, ENTRY_STRIDE, TABLE_ENTRIES};

fn assert_round_trip(data: &[u8]) {
    let scene = Scene::from_bytes(data).expect("synthetic scene parses");
    let written = scene.to_bytes().expect("synthetic scene writes");
    if written != data {
        let shared = written.len().min(data.len());
        let at = (0..shared)
            .find(|index| written[*index] != data[*index])
            .unwrap_or(shared);
        panic!(
            "round trip changed the image: {} -> {} bytes, first difference at {at:#x}",
            data.len(),
            written.len()
        );
    }
    let container = scene.to_container().expect("container");
    let again = Scene::from_container(&container).expect("container parses");
    assert_eq!(
        again.to_bytes().expect("container writes"),
        data,
        "the worker container must preserve the image"
    );
}

#[test]
fn synthetic_vp4_scene_round_trips_byte_identically() {
    let data = common::vp4_bytes();
    let scene = Scene::from_bytes(&data).expect("VP4 parses");
    assert_eq!(scene.meta["format"].as_str(), Some("vp4"));
    assert_eq!(scene.header_i32("width"), common::FILE_WIDTH as i32);
    assert_eq!(scene.header_i32("height"), common::FILE_HEIGHT as i32);

    let heights = scene.grid("heights").expect("heights grid");
    assert_eq!(
        (heights.width, heights.height),
        (common::FILE_WIDTH, common::FILE_HEIGHT)
    );
    assert_eq!(heights.as_i16(), common::heights());
    assert!(scene.grid("colormap").is_some());
    assert!(scene.grid("shademap").is_some());

    assert_round_trip(&data);
}

#[test]
fn synthetic_scm_round_trips_byte_identically() {
    let data = common::scm_bytes();
    let scene = Scene::from_bytes(&data).expect("SCM parses");
    assert_eq!(scene.meta["format"].as_str(), Some("vp4"));
    assert!(
        scene.grids.is_empty(),
        "a scheme carries no landscape grids"
    );
    assert_round_trip(&data);
}

#[test]
fn synthetic_vista_scene_round_trips_byte_identically() {
    let data = common::vista_bytes();
    let scene = Scene::from_bytes(&data).expect("Vista scene parses");
    assert_eq!(scene.meta["format"].as_str(), Some("vista"));
    assert_eq!(scene.header_i32("width"), common::FILE_WIDTH as i32);
    assert_eq!(scene.header_i32("height"), common::FILE_HEIGHT as i32);
    let heights = scene.grid("heights").expect("heights grid");
    assert_eq!(heights.as_i16(), common::heights());
    assert_round_trip(&data);
}

#[test]
fn non_finite_header_floats_round_trip_in_both_byte_orders() {
    for (data, table, big_endian) in [
        (common::vp4_bytes(), VP4_FIELDS, false),
        (common::vista_bytes(), VISTA_FIELDS, true),
    ] {
        let field = table
            .iter()
            .find(|field| field.ty == FieldType::F32 && field.block == 0)
            .expect("an ungated float field");
        let mut edited = data;
        let bits = 0x7fc0_0001u32;
        let raw = if big_endian {
            bits.to_be_bytes()
        } else {
            bits.to_le_bytes()
        };
        edited[field.offset..field.offset + 4].copy_from_slice(&raw);

        let scene = Scene::from_bytes(&edited).expect("patched scene parses");
        assert!(
            scene.meta["header"][field.key].is_null(),
            "{} must parse as JSON null",
            field.key
        );
        assert_eq!(
            scene.to_bytes().expect("writes"),
            edited,
            "NaN payload in {} must round-trip",
            field.key
        );
    }
}

fn objects_section(scene: &Scene) -> (usize, Vec<u8>) {
    let at = scene.header_i32("ofs_objects") as usize;
    let hex = scene.meta["objects_raw"]
        .as_str()
        .expect("objects_raw section");
    (at, common::from_hex(hex))
}

fn level0_pointers(section: &[u8]) -> Vec<(usize, i32)> {
    let word = |at: usize| i32::from_le_bytes(section[at..at + 4].try_into().unwrap());
    (0..TABLE_ENTRIES)
        .filter_map(|slot| {
            let at = slot * ENTRY_STRIDE + 0x104 + 8;
            let size = word(at);
            let pointer = word(at + 4);
            (size > 0 && pointer != 0).then_some((slot, pointer))
        })
        .collect()
}

#[test]
fn an_embedded_texture_section_round_trips_byte_identically() {
    let data = common::vp4_bytes_with_objects();
    let scene = Scene::from_bytes(&data).expect("scene with objects parses");
    let (at, section) = objects_section(&scene);
    assert!(at > 0, "objects section has a file offset");
    assert_eq!(scene.meta["objects_offset"].as_u64(), Some(at as u64));
    assert_eq!(level0_pointers(&section).len(), 2);
    assert_round_trip(&data);
}

#[test]
fn moving_an_embedded_section_shifts_only_its_pointers() {
    let data = common::vp4_bytes_with_objects();
    let scene = Scene::from_bytes(&data).expect("scene with objects parses");
    let (old_at, old_section) = objects_section(&scene);
    let before = level0_pointers(&old_section);

    let mut moved = scene;
    moved.meta.as_object_mut().unwrap().remove("attributes");
    let written = moved.to_bytes().expect("moved scene writes");
    let reparsed = Scene::from_bytes(&written).expect("moved scene parses");
    let (new_at, new_section) = objects_section(&reparsed);

    assert_eq!(
        new_at + 0x500,
        old_at,
        "removing the attribute table moves the object section 0x500 bytes earlier"
    );
    let after = level0_pointers(&new_section);
    assert_eq!(before.len(), after.len());
    for ((slot, old), (_, new)) in before.iter().zip(&after) {
        assert_eq!(
            *new as usize - new_at,
            *old as usize - old_at,
            "slot {slot:#x} keeps its section-relative position"
        );
        let old_blob = &data[*old as usize..*old as usize + 64];
        let new_blob = &written[*new as usize..*new as usize + 64];
        assert_eq!(old_blob, new_blob, "slot {slot:#x} payload");
    }
}

#[test]
fn a_rebuilt_section_with_relative_pointers_is_relocated_once() {
    let data = common::vp4_bytes_with_objects();
    let scene = Scene::from_bytes(&data).expect("scene with objects parses");
    let (at, mut section) = objects_section(&scene);
    textures::relocate_level0_pointers(&mut section, -(at as i64));

    let mut rebuilt = scene;
    let meta = rebuilt.meta.as_object_mut().unwrap();
    meta.remove("objects_offset");
    meta.insert(
        "objects_raw".to_owned(),
        serde_json::Value::from(common::to_hex(&section)),
    );
    assert_eq!(
        rebuilt.to_bytes().expect("rebuilt scene writes"),
        data,
        "section-relative pointers must be relocated exactly once"
    );
}
