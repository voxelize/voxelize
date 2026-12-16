import { once } from "node:events";
import { createServer } from "node:http";

import { describe, expect, it } from "vitest";

import { takePageBootstrap } from "./page-bootstrap";

const binding = {
  origin: "https://example.org",
  key: "__sessionValue",
  value: "opaque-123",
};

describe("page bootstrap", () => {
  it("consumes the value only once and keeps it out of reports", () => {
    const env = { AGENT_PAGE_BOOTSTRAP: JSON.stringify(binding) };
    const url = `${binding.origin}/play?agent=true`;
    const bootstrap = takePageBootstrap(url, env);
    expect(bootstrap?.redact("opaque-123 + opaque-123")).toBe(
      "[redacted] + [redacted]",
    );
    expect(JSON.stringify(bootstrap)).not.toContain(binding.value);
    expect(takePageBootstrap(url, env)).toBeUndefined();
  });

  it.each([
    ["http://example.org", "http://example.org"],
    ["https://other.example.org", binding.origin],
    ["https://example.org:444", binding.origin],
    ["https://user@example.org", binding.origin],
    ["blob:https://example.org/id", binding.origin],
    [binding.origin, `${binding.origin}/path`],
    [binding.origin, "null"],
    ["http://localhost.example.org", "http://localhost.example.org"],
  ])("refuses client %s for origin %s", (url, origin) => {
    const env = {
      AGENT_PAGE_BOOTSTRAP: JSON.stringify({ ...binding, origin }),
    };
    expect(() => takePageBootstrap(url, env)).toThrow(/secure client origin/);
    expect(env).toEqual({});
  });

  it.each([
    "opaque-123 malformed",
    "",
    "null",
    JSON.stringify({ ...binding, value: " " }),
    JSON.stringify({ ...binding, value: {} }),
    JSON.stringify({ ...binding, key: "__proto__" }),
    JSON.stringify({ ...binding, key: "location" }),
  ])("fails closed without quoting invalid input %#", (raw) => {
    const env = { AGENT_PAGE_BOOTSTRAP: raw };
    expect(() => takePageBootstrap(binding.origin, env)).toThrow(
      /^(?!.*opaque-123).*AGENT_PAGE_BOOTSTRAP/,
    );
    expect(env).toEqual({});
  });
});

// AGENT_BROWSER_SMOKE=1 pnpm exec vitest run packages/agent/src/page-bootstrap.test.ts
it.runIf(process.env.AGENT_BROWSER_SMOKE === "1")(
  "binds before host scripts, only on the intended top-level origin",
  async () => {
    const { default: puppeteer } = await import("puppeteer");
    const browser = await puppeteer.launch({ headless: true });
    const report = `<script>
      document.title = Object.hasOwn(window, "__sessionValue") ? "bound" : "absent";
    </script>`;
    const other = createServer((_, res) => {
      res.writeHead(200, { "Content-Type": "text/html" }).end(report);
    });
    const server = createServer((req, res) => {
      if (req.url === "/away") {
        res.writeHead(302, { Location: originOf(other) }).end();
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end(
        report + (req.url === "/" ? '<iframe src="/child"></iframe>' : ""),
      );
    });
    function originOf(listener: typeof server) {
      const address = listener.address();
      if (!address || typeof address === "string") throw new Error("No port");
      return `http://127.0.0.1:${address.port}`;
    }
    try {
      await Promise.all(
        [server, other].map((listener) =>
          once(listener.listen(0, "127.0.0.1"), "listening"),
        ),
      );
      const origin = originOf(server);
      const bootstrap = takePageBootstrap(origin, {
        AGENT_PAGE_BOOTSTRAP: JSON.stringify({ ...binding, origin }),
      });
      if (!bootstrap) throw new Error("Bootstrap missing");
      const page = await browser.newPage();
      await bootstrap.install(page);
      await page.goto(origin);
      expect(await page.title()).toBe("bound");
      expect(await page.frames()[1].title()).toBe("absent");
      expect(
        await page.evaluate((key) => {
          const result = Object.getOwnPropertyDescriptor(window, key);
          Reflect.deleteProperty(window, key);
          return result;
        }, binding.key),
      ).toEqual({
        value: binding.value,
        enumerable: false,
        writable: false,
        configurable: true,
      });
      await page.reload();
      expect(await page.title()).toBe("bound");
      await page.goto(`${origin}/away`);
      expect(await page.title()).toBe("absent");
      const replacement = await browser.newPage();
      await bootstrap.install(replacement);
      await replacement.goto(origin);
      expect(await replacement.title()).toBe("bound");
    } finally {
      server.close();
      other.close();
      await browser.close();
    }
  },
  30_000,
);
