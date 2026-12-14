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
