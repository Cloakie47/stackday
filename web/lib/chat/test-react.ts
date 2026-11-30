/**
 * Runs real components and hooks in node, for tests only: a few hooks written by hand, .tsx files turned
 * into JavaScript with the installed TypeScript, and stand-ins for wagmi, React Query and child components.
 * A component is called like React calls it; what it returns is searched for text, buttons and fields.
 */
import * as nodeModule from "node:module";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export const root = path.resolve(import.meta.dirname, "../..");

// ---- Hooks ----------------------------------------------------------------------------------------

type Effect = { deps?: unknown[]; run: () => unknown; clean?: unknown; due: boolean };
type Inst = { slots: unknown[]; at: number; dirty: boolean; effects: Effect[]; dead: boolean };
let current: Inst;
const same = (a?: unknown[], b?: unknown[]) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
const slot = <T>(make: () => T): T => {
  const i = current.at++;
  if (!(i in current.slots)) current.slots[i] = make();
  return current.slots[i] as T;
};
const hooks = {
  useState(initial: unknown) {
    const me = current;
    const s = slot(() => ({ v: typeof initial === "function" ? (initial as () => unknown)() : initial }));
    const set = slot(() => (v: unknown) => {
      const next = typeof v === "function" ? (v as (x: unknown) => unknown)(s.v) : v;
      if (Object.is(next, s.v)) return;
      s.v = next;
      me.dirty = true;
    });
    return [s.v, set];
  },
  useRef: (initial: unknown) => slot(() => ({ current: initial })),
  useId: () => slot(() => `id${current.at}`),
  useCallback: (f: unknown, deps?: unknown[]) => hooks.useMemo(() => f, deps),
  useMemo(f: () => unknown, deps?: unknown[]) {
    const m = slot(() => ({ v: undefined as unknown, deps: undefined as unknown[] | undefined }));
    if (!same(m.deps, deps)) Object.assign(m, { v: f(), deps });
    return m.v;
  },
  useEffect(run: () => unknown, deps?: unknown[]) {
    const e = slot((): Effect => ({ run, due: true }));
    if (!same(e.deps, deps)) e.due = true;
    e.run = run;
    e.deps = deps;
    if (!current.effects.includes(e)) current.effects.push(e);
  },
  useLayoutEffect: (run: () => unknown, deps?: unknown[]) => hooks.useEffect(run, deps),
};

/** A component or a hook, mounted. `get()` renders it (until nothing changes) and runs its effects. */
export function mount<P, R>(fn: (p: P) => R, props: P) {
  const inst: Inst = { slots: [], at: 0, dirty: false, effects: [], dead: false };
  let p = props;
  const get = (): R => {
    let out!: R;
    for (let n = 0; n < 60; n++) {
      inst.dirty = false;
      inst.at = 0;
      const before = current;
      current = inst;
      out = fn(p);
      current = before;
      if (inst.dirty) continue;
      for (const e of inst.effects.filter((x) => x.due)) {
        e.due = false;
        if (typeof e.clean === "function") e.clean();
        e.clean = e.run();
      }
      if (!inst.dirty) return out;
    }
    throw new Error("renders forever");
  };
  return {
    get,
    set: (next: Partial<P>) => void (p = { ...p, ...next }),
    unmount() {
      for (const e of inst.effects) if (typeof e.clean === "function") e.clean();
    },
  };
}

// ---- What a component returned --------------------------------------------------------------------

export type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
const isEl = (x: unknown): x is El => !!x && typeof x === "object" && "props" in x;
/** Every element in the tree, parents first. */
export function all(x: unknown): El[] {
  if (Array.isArray(x)) return x.flatMap(all);
  if (!isEl(x)) return [];
  return [x, ...Object.entries(x.props).flatMap(([k, v]) => (k === "children" || isEl(v) ? all(v) : []))];
}
export function text(x: unknown): string {
  if (typeof x === "string" || typeof x === "number") return String(x);
  if (Array.isArray(x)) return x.map(text).join(" ");
  return isEl(x) ? text(x.props.children) : "";
}
const nameOf = (t: unknown) => (typeof t === "string" ? t : (t as { name?: string } | undefined)?.name);
export const find = (tree: unknown, name: string) => all(tree).filter((e) => nameOf(e.type) === name);
/** The button with this text. */
export const button = (tree: unknown, label: string) => all(tree).find((e) => ["button", "Button"].includes(nameOf(e.type) ?? "") && text(e).replace(/\s+/g, " ").trim() === label);

export const settle = async (n = 60) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

// ---- Modules --------------------------------------------------------------------------------------

/** Stand-ins: module name -> its exports. Functions may be replaced at any time; calls look them up. */
const stubs: Record<string, Record<string, unknown>> = { react: hooks };
(globalThis as Record<string, unknown>).__stubs = stubs;

type Next = (specifier: string, context: { parentURL?: string }) => { url: string };
type Load = (url: string, context: unknown) => unknown;
let on = false;
/** Replaces modules by name ("wagmi", "@/lib/useTx", or a file name such as "./ask" seen from components/chat). */
export function stub(modules: Record<string, Record<string, unknown>>) {
  Object.assign(stubs, modules);
  if (on) return;
  on = true;
  const { registerHooks } = nodeModule as unknown as {
    registerHooks: (h: { resolve: (s: string, c: { parentURL?: string }, n: Next) => unknown; load: (u: string, c: unknown, n: Load) => unknown }) => void;
  };
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.includes("node_modules")) return next(specifier, context);
      if (stubs[specifier] && !(specifier === "react" && context.parentURL?.startsWith("data:"))) {
        const src = Object.keys(stubs[specifier])
          .map((n) => `export function ${n}(...a) { return globalThis.__stubs[${JSON.stringify(specifier)}][${JSON.stringify(n)}](...a); }`)
          .join("\n");
        return { url: `data:text/javascript,${encodeURIComponent(src)}`, shortCircuit: true };
      }
      const base = specifier.startsWith("@/") ? path.join(root, specifier.slice(2)) : /^\.\.?\//.test(specifier) && context.parentURL?.startsWith("file:") ? path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier) : null;
      const file = base && [base, `${base}.ts`, `${base}.tsx`].find((f) => /\.[a-z]+$/.test(f) && existsSync(f));
      return file ? next(pathToFileURL(file).href, context) : next(specifier, context);
    },
    load(url, context, next) {
      if (!url.endsWith(".tsx")) return next(url, context);
      const source = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
      return { format: "module", source, shortCircuit: true };
    },
  });
}

/** Components that are only recognised by name. */
export const named = (...names: string[]) => Object.fromEntries(names.map((n) => [n, () => null]));

/** A browser's storage. */
export function fakeStorage() {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}
