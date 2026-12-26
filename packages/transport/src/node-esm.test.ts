import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, ".node-esm-test-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("loads the built ESM entry in Node", () => {
  execFileSync("pnpm", ["exec", "vite", "build", "--outDir", outDir], {
    cwd: root,
    stdio: "pipe",
  });

  const entry = pathToFileURL(join(outDir, "index.mjs")).href;
  const script = `
    const { Transport } = await import(${JSON.stringify(entry)});
    const bytes = Transport.encodeSync({ type: "CHAT", text: "hi" });
    console.log(typeof new Transport().connect, Transport.decodeSync(bytes).text);
  `;
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { encoding: "utf8" },
  );

  expect(output.trim()).toBe("function hi");
}, 30_000);
