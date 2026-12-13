use crate::{ClientFlag, EntityFlag, KdTree, PositionComp};
use hashbrown::HashSet;
use specs::{Entities, ReadStorage, System, Write};

const POSITION_THRESHOLD_SQ: f32 = 0.01;

pub struct EntityTreeSystem;

impl<'a> System<'a> for EntityTreeSystem {
    type SystemData = (
        Entities<'a>,
        Write<'a, KdTree>,
        ReadStorage<'a, EntityFlag>,
        ReadStorage<'a, ClientFlag>,
        ReadStorage<'a, PositionComp>,
    );

    fn run(&mut self, data: Self::SystemData) {
        use specs::Join;

        let (entities, mut tree, entity_flags, client_flags, positions) = data;

        let mut current_ids = if tree.incremental {
            // Specs storage membership checks the generation as well as
            // the index. A newly allocated occupant must bypass the
            // movement threshold even if the old point hasn't moved.
            tree.retain_handles(|ent, player| {
                positions.contains(ent)
                    && if player {
                        client_flags.contains(ent)
                    } else {
                        entity_flags.contains(ent) && !client_flags.contains(ent)
                    }
            });
            None
        } else {
            Some(HashSet::new())
        };

        for (ent, pos, _) in (&entities, &positions, &entity_flags).join() {
            if let Some(ids) = &mut current_ids {
                ids.insert(ent.id());
            } else if client_flags.contains(ent) {
                continue;
            }

            if tree.contains_entity(ent) {
                if let Some(old_pos) = tree.get_position(ent) {
                    let dx = pos.0 .0 - old_pos[0];
                    let dy = pos.0 .1 - old_pos[1];
                    let dz = pos.0 .2 - old_pos[2];
                    let dist_sq = dx * dx + dy * dy + dz * dz;
                    if dist_sq > POSITION_THRESHOLD_SQ {
                        tree.update_entity(ent, pos.0.clone());
                    }
                }
            } else {
                tree.add_entity(ent, pos.0.clone());
            }
        }

        for (ent, pos, _) in (&entities, &positions, &client_flags).join() {
            if let Some(ids) = &mut current_ids {
                ids.insert(ent.id());
            }

            if tree.contains_player(ent) {
                if let Some(old_pos) = tree.get_position(ent) {
                    let dx = pos.0 .0 - old_pos[0];
                    let dy = pos.0 .1 - old_pos[1];
                    let dz = pos.0 .2 - old_pos[2];
                    let dist_sq = dx * dx + dy * dy + dz * dz;
                    if dist_sq > POSITION_THRESHOLD_SQ {
                        tree.update_player(ent, pos.0.clone());
                    }
                }
            } else {
                tree.add_player(ent, pos.0.clone());
            }
        }

        if let Some(ids) = current_ids {
            tree.retain(|ent_id| ids.contains(&ent_id));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Vec3, WorldConfig};
    use specs::{Builder, Entity, RunNow, World, WorldExt};

    fn scene(incremental: bool) -> World {
        let mut world = World::new();
        world.register::<PositionComp>();
        world.register::<EntityFlag>();
        world.register::<ClientFlag>();
        let config = WorldConfig::new()
            .incremental_entity_index(incremental)
            .build();
        world.insert(KdTree::from_config(&config));
        world
    }

    fn insert(world: &mut World, player: bool, x: f32) -> Entity {
        let builder = world.create_entity().with(PositionComp::new(x, 7., 1.));
        if player {
            builder.with(ClientFlag).build()
        } else {
            builder.with(EntityFlag).build()
        }
    }

    #[test]
    fn recycled_handles_are_replaced_before_motion_filtering() {
        assert!(!WorldConfig::default().incremental_entity_index);
        for was_player in [true, false] {
            for player in [true, false] {
                for x in [4., 4.01, 84.] {
                    let mut world = scene(true);
                    let old = insert(&mut world, was_player, 4.);
                    EntityTreeSystem.run_now(&world);
                    world.delete_entity(old).unwrap();
                    world.maintain();
                    let new = insert(&mut world, player, x);
                    assert_eq!(old.id(), new.id());
                    assert_ne!(old, new);
                    EntityTreeSystem.run_now(&world);

                    let mut tree = world.write_resource::<KdTree>();
                    // Late motion/removal for the previous occupant must not
                    // move or erase the replacement.
                    if was_player {
                        tree.update_player(old, Vec3(-8., 7., 1.));
                        tree.remove_player(old);
                    } else {
                        tree.update_entity(old, Vec3(-8., 7., 1.));
                        tree.remove_entity(old);
                    }
                    assert!(!tree.contains(old));
                    assert_eq!(tree.get_position(old), None);
                    assert_eq!(tree.get_position(new), Some([x, 7., 1.]));
                    let pos = Vec3(x, 7., 1.);
                    let all = tree.all_within_radius(&pos, 100.);
                    assert_eq!(all.len(), 1);
                    assert_eq!(*all[0].1, new);
                    assert_eq!(
                        tree.players_within_radius(&pos, 100.).len(),
                        usize::from(player)
                    );
                    assert_eq!(
                        tree.entities_within_radius(&pos, 100.).len(),
                        usize::from(!player)
                    );
                }
            }
        }
    }

    #[test]
    fn eager_publication_and_flag_changes_keep_one_radius_entry() {
        let mut world = scene(true);
        let player = insert(&mut world, true, 2.);
        EntityTreeSystem.run_now(&world);
        world.delete_entity(player).unwrap();
        world.maintain();
        let actor = insert(&mut world, false, 3.);
        let pos = Vec3(3., 7., 1.);
        {
            let mut tree = world.write_resource::<KdTree>();
            tree.add_entity(actor, pos.clone());
            assert!(tree.players_within_radius(&pos, 5.).is_empty());
            assert_eq!(tree.entities_within_radius(&pos, 5.).len(), 1);
        }
        world
            .write_storage::<ClientFlag>()
            .insert(actor, ClientFlag)
            .unwrap();
        EntityTreeSystem.run_now(&world);
        {
            let tree = world.read_resource::<KdTree>();
            assert_eq!(tree.players_within_radius(&pos, 5.), vec![&actor]);
            assert!(tree.entities_within_radius(&pos, 5.).is_empty());
        }
        world.write_storage::<PositionComp>().remove(actor);
        EntityTreeSystem.run_now(&world);
        assert!(world
            .read_resource::<KdTree>()
            .all_within_radius(&pos, 5.)
            .is_empty());
    }

    #[test]
    #[ignore = "spatial survey timing fixture"]
    fn survey_cost() {
        for incremental in [false, true] {
            let mut world = scene(incremental);
            let actors: Vec<_> = (0..1024)
                .map(|i| {
                    let e = insert(&mut world, i % 64 == 0, (i % 32) as f32);
                    world
                        .write_storage::<PositionComp>()
                        .get_mut(e)
                        .unwrap()
                        .0
                         .2 = (i / 32) as f32;
                    e
                })
                .collect();
            let mut times = Vec::new();
            for frame in 0..1100 {
                {
                    let mut positions = world.write_storage::<PositionComp>();
                    for e in actors.iter().skip(frame % 8).step_by(8) {
                        positions.get_mut(*e).unwrap().0 .0 += 0.125;
                    }
                }
                let start = std::time::Instant::now();
                EntityTreeSystem.run_now(&world);
                if frame >= 100 {
                    times.push(start.elapsed().as_nanos());
                }
            }
            times.sort_unstable();
            println!(
                "incremental={incremental} survey 1024 points, 128 moved, ns median {} p95 {}",
                times[500], times[950]
            );
        }
    }
}
