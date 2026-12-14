/**
 * Computes what each app really depends on inside this monorepo (shared/*
 * submodules and sibling apps) so deploy.json `watch` can be checked against it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const root = path.resolve(import.meta.dirname, "../..");

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".wrangler",
  ".deco",
  ".vite",
]);
const IMPORT_RE =
  /(?:from|import)\s*\(?\s*["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)/g;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|jsx|mjs)$/.test(e.name) && !/\.d\.ts$/.test(e.name))
      out.push(p);
  }
  return out;
}

function importsOf(file: string): string[] {
  const src = readFileSync(file, "utf8");
  return [...src.matchAll(IMPORT_RE)].map((m) => m[1] ?? m[2]);
}

/** "@decocms/mcps-shared/<sub>" -> repo-relative file, via shared/package.json exports. */
const sharedExports: Record<string, string> = JSON.parse(
  readFileSync(path.join(root, "shared/package.json"), "utf8"),
).exports;

function resolveFile(from: string): string | null {
  for (const c of [
    from,
    `${from}.ts`,
    `${from}.tsx`,
    path.join(from, "index.ts"),
  ]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

/** Files under shared/ reachable from `entry` (relative imports followed transitively). */
function sharedClosure(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  for (const spec of importsOf(entry)) {
    if (!spec.startsWith(".")) continue;
    const f = resolveFile(path.resolve(path.dirname(entry), spec));
    if (f && f.startsWith(path.join(root, "shared") + path.sep))
      sharedClosure(f, seen);
  }
  return seen;
}

export interface AppDeps {
  /** repo-relative shared/ files the app needs */
  shared: string[];
  /** other app directories imported via relative paths */
  siblings: string[];
}

export function depsOf(app: string, appDirs: Set<string>): AppDeps {
  const shared = new Set<string>();
  const siblings = new Set<string>();
  for (const file of walk(path.join(root, app))) {
    for (const spec of importsOf(file)) {
      const m = spec.match(/^@decocms\/mcps-shared\/(.+)$/);
      if (m) {
        const target = sharedExports[`./${m[1]}`];
        if (!target) throw new Error(`${app}: unknown shared export ${spec}`);
        const f = resolveFile(path.join(root, "shared", target));
        if (f)
          for (const s of sharedClosure(f)) shared.add(path.relative(root, s));
      } else if (spec.startsWith(".")) {
        const f = resolveFile(path.resolve(path.dirname(file), spec));
        if (!f) continue;
        const rel = path.relative(root, f);
        const top = rel.split(path.sep)[0];
        if (top === "shared") {
          for (const s of sharedClosure(f)) shared.add(path.relative(root, s));
        } else if (top !== app && appDirs.has(top)) siblings.add(top);
      }
    }
  }
  return { shared: [...shared].sort(), siblings: [...siblings].sort() };
}

/** Same matching rules as scripts/detect-changed-mcps.ts. */
export function watchCovers(watch: string[], file: string): boolean {
  return watch.some((raw) => {
    const folder = raw.replace(/\/\*+$/, "").replace(/\*+$/, "");
    return folder.endsWith("/")
      ? file.startsWith(folder)
      : file === folder || file.startsWith(folder + "/");
  });
}

export function appDirs(): Set<string> {
  return new Set(
    readdirSync(root, { withFileTypes: true })
      .filter(
        (d) =>
          d.isDirectory() &&
          existsSync(path.join(root, d.name, "package.json")),
      )
      .map((d) => d.name)
      .filter((n) => n !== "shared" && n !== "scripts"),
  );
}
