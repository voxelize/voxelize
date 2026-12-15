use super::*;
use crate::{Chunk, ChunkOptions, VoxelAccess};
use std::collections::BTreeMap;

fn options(width: u8, alignment: Alignment) -> RouteOptions {
    RouteOptions { width, alignment }
}

fn footprint(route: &Route, min: [i32; 2], max: [i32; 2]) -> BTreeMap<[i32; 3], Tile> {
    let mut tiles = BTreeMap::new();
    let profile = Profile {
        trim: true,
        rail_height: 2,
        piers: Some(Piers { every: 5, depth: 6 }),
    };
    route.visit(min, max, profile, |tile| {
        assert!(tiles.insert(tile.at, tile).is_none());
        true
    });
    tiles
}

#[test]
fn all_lanes_cross_each_step_and_reverse_exactly() {
    for width in 1..=3 {
        for alignment in [
            Alignment::Straight,
            Alignment::Winding {
                cells: CellField::new(41, 8),
                amplitude: 5,
            },
            Alignment::Elbow {
                along: Axis::X,
                landing: 3,
            },
        ] {
            let a = [-40, 9, -17];
            let b = [38, 23, 13];
            let route = Route::between(a, b, options(width, alignment)).unwrap();
            let mut prior = None::<Section>;
            assert_eq!(route.section(-40).unwrap().centre, a[2]);
            assert_eq!(route.section(38).unwrap().centre, b[2]);
            for u in route.stations() {
                let s = route.section(u).unwrap();
                assert!(s.high - s.low + 1 >= i32::from(width));
                if let Some(p) = prior {
                    assert!((s.height - p.height).abs() <= 1);
                    let shared = s.high.min(p.high) - s.low.max(p.low) + 1;
                    assert!(shared >= i32::from(width));
                }
                prior = Some(s);
            }
            let reversed = Route::between(b, a, options(width, alignment)).unwrap();
            assert_eq!(
                footprint(&route, [-50, -50], [50, 50]),
                footprint(&reversed, [-50, -50], [50, 50])
            );
        }
    }
}

#[test]
fn a_two_lane_diagonal_has_two_separate_ways_across_a_chunk_seam() {
    let r = Route::between([-1, 2, 0], [1, 3, 2], options(2, Alignment::Straight)).unwrap();
    let mut left = footprint(&r, [-1, -2], [-1, 5]);
    left.extend(footprint(&r, [0, -2], [1, 5]));
    for (x, height, low, high) in [(-1, 2, 0, 1), (0, 3, 0, 2), (1, 3, 1, 3)] {
        for z in low..=high {
            assert_eq!(left[&[x, height, z]].part, Part::Deck);
        }
        assert_eq!(left[&[x, height, low - 1]].part, Part::Trim);
        assert_eq!(left[&[x, height, high + 1]].part, Part::Trim);
    }
}

#[test]
fn sloped_returns_guard_the_high_tread_without_doubling_single_piers() {
    for (base, end, guard) in [(8, 10, [0, 10, 1]), (10, 8, [2, 10, 0])] {
        let route = Route::new([0, base, 0], [2, end, 2]).unwrap();
        let mut posts = Vec::new();
        let mut rails = Vec::new();
        let profile = Profile {
            rail_height: 1,
            piers: Some(Piers { every: 1, depth: 1 }),
            ..Profile::default()
        };
        // Clip to one station at a time to force the guard decision
        // to see across the seam in both directions.
        for x in 0..=2 {
            route.visit([x, -1], [x, 3], profile, |tile| {
                match tile.part {
                    Part::Support => posts.push(tile.at),
                    Part::Rail => rails.push(tile.at),
                    _ => {}
                }
                true
            });
        }
        assert_eq!(posts, [[0, base - 1, 0], [1, 8, 1], [2, end - 1, 2]]);
        assert!(rails.contains(&guard));
    }
}

#[test]
fn short_elbows_keep_every_lane_across_the_turn_or_decline_the_route() {
    for width in 1..=3 {
        for landing in [0, 1, 3, u8::MAX] {
            let keep = i32::from(landing.max(1));
            let lanes = i32::from(width);
            let run = keep * 2 + lanes - 1;
            for axis in [Axis::X, Axis::Z] {
                let config = options(
                    width,
                    Alignment::Elbow {
                        along: axis,
                        landing,
                    },
                );
                let anchor = |u, v| {
                    let (x, z) = axis.project(u - keep, v);
                    [x, 11, z]
                };
                let a = anchor(0, -5);
                let b = anchor(run, 5);
                assert!(matches!(
                    Route::between(a, anchor(run - 1, 5), config),
                    Err(RouteError::NoTurnSpace)
                ));
                // No bend is needed to connect aligned anchors.
                assert!(Route::between(a, anchor(1, -5), config).is_ok());

                // The transverse lane falls exactly on a seam at zero.
                // A traveller crossing v=0 needs the full requested width.
                for (start, end) in [(a, b), (b, a)] {
                    let route = Route::between(start, end, config).unwrap();
                    for u in route.stations() {
                        let row = route.section(u).unwrap();
                        let crosses = (row.low..=row.high).contains(&0);
                        assert_eq!(crosses, (0..lanes).contains(&u));
                        if !crosses {
                            assert_eq!(row.high - row.low + 1, lanes);
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn two_lanes_at_the_elbow_with_an_unbroken_outer_guard() {
    let r = Route::between(
        [8, 4, -6],
        [2, 4, 6],
        options(
            2,
            Alignment::Elbow {
                along: Axis::Z,
                landing: 2,
            },
        ),
    )
    .unwrap();
    let tiles = footprint(&r, [-12, -12], [12, 12]);
    for u in -6..=6 {
        let s = r.section(u).unwrap();
        assert_eq!(
            (s.low, s.high),
            if u < 0 {
                (8, 9)
            } else if u <= 1 {
                (2, 9)
            } else {
                (2, 3)
            }
        );
        for v in s.low..=s.high {
            let t = tiles[&[v, 4, u]];
            assert_eq!(t.part, Part::Deck);
            for [x, z] in [[v, u + 1], [v, u - 1], [v + 1, u], [v - 1, u]] {
                if u.abs() == 6 && z != u {
                    continue;
                }
                if tiles[&[x, 4, z]].part != Part::Deck {
                    assert_eq!(tiles[&[x, 5, z]].part, Part::Rail);
                }
            }
        }
    }
    assert_eq!(tiles[&[8, 4, -6]].weave(2), tiles[&[9, 4, -5]].weave(2));
    assert_ne!(tiles[&[8, 4, -6]].weave(2), tiles[&[8, 4, -4]].weave(2));
}

#[test]
fn negative_chunk_slices_equal_a_single_pass_including_supports() {
    for alignment in [
        Alignment::Straight,
        Alignment::Winding {
            cells: CellField::new(18, 9),
            amplitude: 5,
        },
        Alignment::Elbow {
            along: Axis::Z,
            landing: 1,
        },
    ] {
        let r = Route::between([-11, 10, -31], [15, 15, 26], options(3, alignment)).unwrap();
        let mut combined = BTreeMap::new();
        for x in (-2..2).rev() {
            for z in -2..2 {
                for (key, t) in footprint(&r, [16 * x, 16 * z], [16 * x + 15, 16 * z + 15]) {
                    assert!(combined.insert(key, t).is_none());
                }
            }
        }
        assert_eq!(combined, footprint(&r, [-40, -40], [40, 40]));
    }
}

#[test]
fn supports_stop_at_existing_ground_and_never_queue_neighbour_writes() {
    let mut chunk = Chunk::new(
        "test",
        0,
        0,
        &ChunkOptions {
            size: 16,
            max_height: 32,
            sub_chunks: 2,
        },
    );
    let r = Route::new([-16, 8, 1], [16, 8, 1]).unwrap();
    chunk.set_voxel(4, 3, 1, 20);
    chunk.set_voxel(4, 10, 1, 21);
    chunk.set_voxel(7, 8, 1, 22);
    let occ = |[x, y, z]: [i32; 3]| chunk.get_voxel(x, y, z) != 0;
    assert_eq!(r.obstruction(2, occ), Some([4, 10, 1]));
    assert_eq!(r.obstruction(1, occ), None);
    let p = Profile {
        trim: true,
        rail_height: 1,
        piers: Some(Piers { every: 4, depth: 8 }),
    };
    let paint = |tile: Tile| match tile.part {
        Part::Deck => 1,
        Part::Support => 2,
        Part::Trim => 3,
        Part::Rail => 4,
    };
    assert!(r.stamp(&mut chunk, p, paint) > 0);
    assert_eq!(r.stamp(&mut chunk, p, paint), 0);
    assert_eq!(chunk.get_voxel(7, 8, 1), 22);
    assert_eq!(chunk.get_voxel(4, 9, 2), 4);
    assert_eq!(chunk.get_voxel(4, 3, 1), 20);
    assert_eq!(chunk.get_voxel(4, 4, 1), 2);
    assert_eq!(chunk.get_voxel(4, 2, 1), 0);
    assert!(chunk.extra_changes.is_empty());
}

#[test]
fn field_roads_match_brute_cell_boundaries_on_both_sides_of_zero() {
    let field = CellField::new(615, 18);
    let mut count = 0;
    for x in -32..=32 {
        for z in -32..=32 {
            let owner = field.sample(x, z).id;
            for width in 1..=3 {
                let lo = -(i32::from(width) / 2) - 1;
                let hi = i32::from(width - 1) / 2;
                let expected =
                    (lo..=hi).any(|i| (lo..=hi).any(|j| field.sample(x + i, z + j).id != owner));
                assert_eq!(field.road(x, z, width), expected);
                count += usize::from(expected);
            }
        }
    }
    assert!(count > 1000 && count < 9000);
}

#[test]
fn rejects_unwalkable_inputs_before_any_writes() {
    assert!(matches!(
        Route::new([0, 0, 0], [0, 0, 0]),
        Err(RouteError::NoRun)
    ));
    assert!(matches!(
        Route::new([1, 2, 0], [1, 5, 2]),
        Err(RouteError::TooSteep)
    ));
    assert!(matches!(
        Route::between([1, 2, 0], [2, 2, 0], options(0, Alignment::Straight)),
        Err(RouteError::ZeroWidth)
    ));
    assert!(matches!(
        Route::between(
            [1, 2, 0],
            [2, 2, 4],
            options(
                2,
                Alignment::Elbow {
                    along: Axis::X,
                    landing: 2
                }
            )
        ),
        Err(RouteError::NoTurnSpace)
    ));
}
