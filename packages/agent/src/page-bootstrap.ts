import type { Page } from "puppeteer";

type Binding = { origin: string; key: string; value: string };

// A closure keeps the value out of the agent's enumerable state and reports.
export type PageBootstrap = {
  install(page: Page): Promise<void>;
  redact(text: string): string;
};

/** Consume once, before any browser, wrapper or watchdog inherits the env. */
export function takePageBootstrap(
  clientUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): PageBootstrap | undefined {
  const raw = env.AGENT_PAGE_BOOTSTRAP;
  if (raw === undefined) return;
  delete env.AGENT_PAGE_BOOTSTRAP;

  let binding: Binding;
  let client: URL;
  try {
    binding = JSON.parse(raw);
    client = new URL(clientUrl);
  } catch {
    // Native parse errors can quote the input, including the secret.
    throw new Error("Invalid AGENT_PAGE_BOOTSTRAP or client URL");
  }
  if (
    !binding ||
    typeof binding.key !== "string" ||
    !/^__[A-Za-z]\w{0,125}$/.test(binding.key) ||
    binding.key === "__proto__" ||
    typeof binding.value !== "string" ||
    !binding.value.trim()
  ) {
    throw new Error("AGENT_PAGE_BOOTSTRAP needs a private key and a value");
  }
  const loopback =
    client.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(client.hostname);
  if (
    client.origin !== binding.origin ||
    client.username ||
    client.password ||
    (client.protocol !== "https:" && !loopback)
  ) {
    throw new Error("AGENT_PAGE_BOOTSTRAP requires the secure client origin");
  }

  const { origin, key, value } = binding;
  return {
    async install(page) {
      await page.evaluateOnNewDocument(
        (origin, key, value) => {
          // The hook also runs on redirects, subframes and reloads.
          if (
            window !== window.top ||
            window.origin !== origin ||
            location.origin !== origin ||
            !/^https?:$/.test(location.protocol) ||
            key in window
          )
            return;
          Object.defineProperty(window, key, { value, configurable: true });
        },
        origin,
        key,
        value,
      );
    },
    redact: (text) => text.replaceAll(value, "[redacted]"),
  };
}
