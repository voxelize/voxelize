# AGENTS.md

Codex should follow the rule index at the end of this file. The Markdown links in
`.codex/rules/` and `.claude/rules/` share the sources in `.cursor/rules/`. Codex and
Claude Code discover the engine skills through links from `.agents/skills/` and
`.claude/skills/` to `.cursor/skills/`.

## Cursor Cloud specific instructions

Voxelize is a multiplayer voxel engine: a Rust authoritative server (`voxelize`), a WASM mesher,
and TypeScript client packages (`@voxelize/*`). See `README.md` for the canonical Quick Start,
package list, and development commands; this section only captures the non-obvious, durable
caveats for building, running, and testing it in the cloud VM.

### Build / run / test

- Setup: `pnpm install` -> `pnpm proto` -> `pnpm build` (`pnpm build` builds the WASM mesher and
  all packages).
- Standalone demo: `pnpm demo` runs the demo server (Rust `--example demo`, port **4000**) and the
  demo client (Vite, port **3000**); then open http://localhost:3000.
- Tests: `pnpm test` (TypeScript, vitest), `pnpm test:rust` (mesher + lighting + worldgen), `pnpm check`
  (`cargo check --workspace --all-targets`).

### Non-obvious caveats

- **Rust must be stable >= 1.90.** `rust-toolchain.toml` pins `channel = "stable"` and the
  dependency graph pulls edition-2024 crates; older toolchains (e.g. 1.83) fail to build the
  server, the WASM mesher, and `cargo-watch`.
- **`wasm-pack` and `protoc` are required** in addition to Rust / Node / pnpm / cargo-watch:
  `pnpm build` invokes `wasm-pack` for the client mesher, and `pnpm proto` needs `protoc`.
- **Port clashes when embedded.** `pnpm demo` defaults the client to port 3000 and the server to
  4000. When Voxelize is a submodule of a parent workspace that also uses those ports, run the demo
  client on another port (`cd examples/client && pnpm exec vite --port 3005`) or stop the parent
  stack first.
- **No GPU in the cloud VM** — the browser client runs software WebGL and is very CPU-heavy, so
  live browser sessions can be sluggish or drop the connection under load. For deterministic,
  reliable in-world testing prefer the headless `@voxelize/agent` package over manual browser
  gameplay.

### Programmatic checks

- Rust type check: `pnpm check` (or `cargo check --workspace --all-targets`).
- Rust tests: `pnpm test:rust` (or `pnpm test:rust:all`).
- TypeScript tests: `pnpm test`.

### Engine guidance (rules and skills)

Voxelize is the engine; games built on it are consumers. `.cursor/rules/engine-boundary.mdc`
(always on) keeps it that way, and `node scripts/engine-boundary/check.mjs` enforces it in CI.
The rest of the shared "how to use Voxelize" guidance lives next to the code it governs:

- Rules live in `.cursor/rules/`. The index below lists their scopes.
- Skills (`.cursor/skills/`): `voxelize-engine-boundary` (the gate, excuses, extension points, the
  periodic pass), `voxelize-instanced-entities` (roster, warmup, bone textures, density painting),
  `voxelize-agent-harness` (daemon, bridge contract, scenario SDK, measurement honesty).

### Agent-facing surfaces (for games that use Voxelize)

Agents in a game read what ships in `node_modules/@voxelize/core`, so the consumer docs live in the
package, not only in this repo (`.cursor/rules/agent-facing-api.mdc` has the rules):

- `packages/core/skills/<name>/SKILL.md`: consumer skills, shipped in the npm tarball; `skills/` at
  the repo root links to them so `npx skills add voxelize/voxelize --skill <name>` works. Each names
  its `sources:`; `packages/core/src/agent-skills.test.ts` checks them.
- `packages/core/AGENTS.consumer.md` + `npx voxelize-agents init` (`packages/core/bin/`): writes the
  managed Voxelize block into a game's AGENTS.md, imports it from CLAUDE.md, links the skills.
- `examples/`: the compiling, running version of every skill (`pnpm demo`; the instanced-entity
  example is `examples/client/src/critters.ts` + `spawn-critter`).
- `docs/static/llms.txt` and `context7.json`: indexes for agents that browse or use Context7.

A public API change updates its skill, its example and its docs page in the same change.

<!-- BEGIN:codex-rules -->

## Codex rules

Resolve rule files in `.codex/rules/` and match paths relative to this AGENTS.md.

Read and follow these rules at the start of every task.

`engine-boundary.md`, `honest-failures.md`, `no-banned-game-name.md`

Before working on a matching path, also read and follow each applicable rule.

- `agent-facing-api.md` — `packages/core/src/**/*.ts`, `packages/core/skills/**`, `examples/**`
- `agent-harness.md` — `packages/agent/**`
- `block-textures.md` — `server/world/voxels/**`, `examples/server/**`, `packages/core/src/core/world/**`
- `canvas-box.md` — `packages/core/src/libs/**/*.ts`, `examples/client/src/**/*.ts`
- `chunk-pipeline.md` — `server/world/**`, `crates/gen/**`, `examples/server/**`
- `ecs-component-storage.md` — `server/**/*.rs`, `examples/server/**/*.rs`
- `entity-lighting.md` — `packages/core/src/core/world/entity-light*.ts`, `packages/core/src/libs/**`, `packages/particles/**`
- `frame-budget.md` — `packages/**/src/**/*.ts`
- `mesher-parity.md` — `crates/mesher/**`, `crates/wasm-mesher/**`, `packages/core/src/core/world/workers/mesh-worker.ts`, `server/world/voxels/block/**`
- `physics-grounded-bodies.md` — `server/world/physics/**`, `server/world/systems/**`, `server/world/components/**`, `examples/server/**`
- `server-authority.md` — `server/**`, `packages/core/src/core/**`, `examples/**`
- `transparent-passes.md` — `packages/core/src/common.ts`, `packages/core/src/core/transparent-sorter.ts`, `packages/core/src/core/world/index.ts`, `packages/core/src/core/world/chunk-materials.ts`, `packages/core/src/core/world/order-independent-transparency.ts`, `packages/core/src/core/world/see-through-texels.ts`, `packages/core/src/core/world/textures.ts`, `packages/core/src/core/world/water-depth.ts`, `packages/core/src/core/world/shaders.ts`, `packages/particles/src/**`
- `uniform-texel-density.md` — `server/world/voxels/**`, `crates/core/**`, `crates/mesher/**`, `packages/core/src/libs/**`

<!-- END:codex-rules -->
