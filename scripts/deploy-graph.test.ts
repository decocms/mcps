import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { appDirs, depsOf, root, watchCovers } from "./lib/deploy-graph";

type Entry = { site: string; platformName: string; watch: string[] };
const deploy: Record<string, Entry> = JSON.parse(
  readFileSync(path.join(root, "deploy.json"), "utf8"),
);
const dirs = appDirs();

// deploy.json key -> app directory, when they differ.
// ponytail: only whatsappagent today (its dir is `whatsapp`); fix the key in the
// PR that migrates it instead of growing this map.
const DIR_OF: Record<string, string> = { whatsappagent: "whatsapp" };

// Sanity: every watch has shared/**, so coverage alone passes even if the graph
// breaks and returns []. These fail when the graph stops seeing dependencies.
describe("dependency graph sanity", () => {
  test("airtable uses shared serve + registry", () => {
    const { shared } = depsOf("airtable", dirs);
    expect(shared).toContain("shared/serve.ts");
    expect(shared).toContain("shared/registry.ts");
  });
  test("google-drive imports google-oauth", () => {
    expect(depsOf("google-drive", dirs).shared).toContain(
      "shared/google-oauth.ts",
    );
  });
  test("object-storage uses no shared files", () => {
    expect(depsOf("object-storage", dirs).shared).toEqual([]);
  });
  test("watchCovers uses glob semantics", () => {
    expect(watchCovers(["shared/serve.ts"], "shared/serve.ts")).toBe(true);
    expect(watchCovers(["shared/serve.ts"], "shared/auth.ts")).toBe(false);
    expect(watchCovers(["a/**"], "a/b/c.ts")).toBe(true);
  });
});

describe("deploy.json watch covers every in-repo dependency", () => {
  for (const [key, cfg] of Object.entries(deploy)) {
    const app = DIR_OF[key] ?? key;
    test(key, () => {
      expect(dirs.has(app)).toBe(true);
      const deps = depsOf(app, dirs);
      const missing = [
        ...(watchCovers(cfg.watch, `${app}/x`) ? [] : [`${app}/**`]),
        ...deps.shared.filter((f) => !watchCovers(cfg.watch, f)),
        ...deps.siblings
          .filter((s) => !watchCovers(cfg.watch, `${s}/x`))
          .map((s) => `${s}/**`),
      ];
      expect(missing).toEqual([]);
    });
  }
});
