import {
  finish_registry,
  read_registry_blocks,
  set_float_blocks,
} from "@voxelize/wasm-mesher";

import { type MeshRegistry } from "../registry";

/** Hands `registry` to this thread's wasm mesher, which must be started. */
export function loadMeshRegistry({ pieces, floatBlocks }: MeshRegistry) {
  for (const piece of pieces) read_registry_blocks(piece);
  finish_registry();
  set_float_blocks(Uint32Array.from(floatBlocks));
}
