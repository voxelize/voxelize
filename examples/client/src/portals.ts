import * as VOXELIZE from "@voxelize/core";
import * as THREE from "three/webgpu";

import { paintSky, setupWorld } from "./world";

/// The example's see-through portals: everything a game needs to wire.
///
/// The server side places them (`add_portal_test_gate` in
/// examples/server/worlds/portal_test): join `?world=portal-near` and walk
/// through the obsidian frame in front of spawn. Here: make `Portals`,
/// register it before joining, prepare it while loading, update it once a
/// frame and draw the frame through it.
///
/// A far world is a `World` with the same blocks (there are two: the one in
/// the window and the way back). `setup` makes each look like the world
/// itself (sky, block textures, fog, the players in it dressed alike), so
/// nothing on screen changes when the player crosses and the world itself
/// takes over.

export function setupPortals({
  world,
  network,
  controls,
  camera,
  voice,
  dressCharacter,
}: {
  world: VOXELIZE.World;
  network: VOXELIZE.Network;
  controls: VOXELIZE.RigidControls;
  camera: THREE.PerspectiveCamera;
  voice: VOXELIZE.VoiceChat;
  dressCharacter: (character: VOXELIZE.Character) => void;
}) {
  const portals = new VOXELIZE.Portals({
    world,
    network,
    controls,
    camera,
    voice,
    createWorld: () => new VOXELIZE.World({ textureUnitDimension: 8 }),
    setup: async ({ world: far, network: farNetwork }) => {
      paintSky(far);
      await setupWorld(far);
      const farPeers = createFarPeers(dressCharacter);
      far.add(farPeers);
      farNetwork.register(farPeers);
      const fog = world.chunkRenderer.uniforms;
      const farFog = far.chunkRenderer.uniforms;
      return {
        update: () => {
          farFog.fogNear.value = fog.fogNear.value;
          farFog.fogFar.value = fog.fogFar.value;
          farPeers.update();
        },
      };
    },
  });
  network.register(portals);

  // A moment of daze on each crossing, drawn by main.ts's composer.
  const daze = new VOXELIZE.PortalCrossingEffect();
  portals.onCross = (portal) => {
    console.log(`[portals] Walked into ${portal.targetWorld}`);
    daze.play();
  };
  return { portals, daze };
}

/** The players in a far world: drawn, never sent anything from this side. */
function createFarPeers(
  dressCharacter: (character: VOXELIZE.Character) => void,
) {
  const peers = new VOXELIZE.Peers<VOXELIZE.Character>(new THREE.Object3D());
  peers.createPeer = () => {
    const character = new VOXELIZE.Character();
    dressCharacter(character);
    return character;
  };
  peers.onPeerUpdate = (character, data, { username }) => {
    const { position, direction } = data as {
      position: number[];
      direction: number[];
    };
    character.set(position, direction);
    character.username = username;
  };
  peers.packInfo = () => undefined;
  return peers;
}
