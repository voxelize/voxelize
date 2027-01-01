import { WGSLNodeBuilder } from "three/webgpu";

// Reads the WGSL that the GPU compiles for a TSL function and runs it on the
// CPU, so that a test can ask the shader itself. Only tests import this.

/** A scalar or a vector. */
export type V = number[];

const zip = (a: V, b: V, f: (x: number, y: number) => number): V =>
  (a.length >= b.length ? a : b).map((_, k) =>
    f(a[a.length === 1 ? 0 : k], b[b.length === 1 ? 0 : k]),
  );
const vec =
  (n: number) =>
  (...parts: V[]): V => {
    const flat = parts.flat();
    return flat.length === 1 ? new Array(n).fill(flat[0]) : flat;
  };
const CALLS: Record<string, (...args: V[]) => V> = {
  abs: (a) => a.map(Math.abs),
  clamp: (a, low, high) => zip(zip(a, low, Math.max), high, Math.min),
  dot: (a, b) => [a.reduce((sum, x, k) => sum + x * b[k], 0)],
  exp: (a) => a.map(Math.exp),
  floor: (a) => a.map(Math.floor),
  fract: (a) => a.map((x) => x - Math.floor(x)),
  max: (a, b) => zip(a, b, Math.max),
  min: (a, b) => zip(a, b, Math.min),
  mix: (a, b, t) =>
    zip(
      a,
      zip(
        zip(b, a, (y, x) => y - x),
        t,
        (d, s) => d * s,
      ),
      (x, d) => x + d,
    ),
  smoothstep: (low, high, x) => {
    const share = zip(
      zip(x, low, (v, from) => v - from),
      zip(high, low, (to, from) => to - from),
      (v, wide) => Math.min(1, Math.max(0, v / wide)),
    );
    return share.map((t) => t * t * (3 - 2 * t));
  },
  sin: (a) => a.map(Math.sin),
  sqrt: (a) => a.map(Math.sqrt),
  step: (edge, x) => zip(edge, x, (e, v) => (v < e ? 0 : 1)),
  tsl_mod_vec2: (a, b) => zip(a, b, (x, m) => x - m * Math.floor(x / m)),
  "vec2<f32>": vec(2),
  "vec3<f32>": vec(3),
};
const OPS: Record<string, (x: number, y: number) => number> = {
  "+": (x, y) => x + y,
  "-": (x, y) => x - y,
  "*": (x, y) => x * y,
  "/": (x, y) => x / y,
};

// TSL parenthesizes every operator it emits, so no precedence is needed (the
// same reader as `noise.test.ts`, with the calls the sheet makes).
function evaluate(source: string, scope: Map<string, V>): V {
  const tokens = source.match(/\d+(?:\.\d+)?(?:e[-+]?\d+)?|\w+(?:<f32>)?|\S/g);
  if (!tokens) throw new Error(`no WGSL expression in "${source}"`);
  let at = 0;
  const operand = (): V => {
    const token = tokens[at++];
    let value: V;
    if (token === "-") {
      value = operand().map((x) => -x);
    } else if (token === "(") {
      value = expression();
      at++;
    } else if (/^\d/.test(token)) {
      value = [Number(token)];
    } else if (tokens[at] === "(") {
      const call = CALLS[token];
      if (!call) throw new Error(`no JS for the WGSL call ${token}`);
      const args: V[] = [];
      do {
        at++;
        args.push(expression());
      } while (tokens[at] === ",");
      at++;
      value = call(...args);
    } else {
      const named = scope.get(token);
      if (!named) throw new Error(`unknown WGSL name ${token}`);
      value = named;
    }
    while (tokens[at] === ".") {
      const from = value;
      value = [...tokens[at + 1]].map((c) => from["xyzw".indexOf(c)]);
      at += 2;
    }
    return value;
  };
  const expression = (): V => {
    let value = operand();
    while (tokens[at] in OPS) {
      const op = OPS[tokens[at++]];
      value = zip(value, operand(), op);
    }
    return value;
  };
  return expression();
}

/** The WGSL the GPU compiles for a function, run statement by statement. */
export function compiledFunction(
  node: unknown,
): (inputs: Record<string, number>) => V {
  const Builder = WGSLNodeBuilder as unknown as new (
    object: null,
    renderer: object,
  ) => { buildFunctionCode(shaderNode: unknown): string };
  const code = new Builder(null, {
    debug: { diagnostics: { keywords: false } },
  }).buildFunctionCode((node as { shaderNode: unknown }).shaderNode);
  const statements = code
    .slice(code.indexOf("{") + 1, code.lastIndexOf("}"))
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "" && !statement.startsWith("var "));
  return (inputs) => {
    const scope = new Map<string, V>(
      Object.entries(inputs).map(([name, value]) => [name, [value]]),
    );
    for (const statement of statements) {
      if (statement.startsWith("return "))
        return evaluate(statement.slice("return ".length), scope);
      const [, name, value] = /^(?:let )?(\w+) = ([^]+)$/.exec(statement) ?? [];
      if (!name)
        throw new Error(`cannot run the WGSL statement "${statement}"`);
      scope.set(name, evaluate(value, scope));
    }
    throw new Error(`no return in\n${code}`);
  };
}
