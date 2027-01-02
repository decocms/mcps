import type { CreatedTool } from "@decocms/runtime/tools";
import type { Env } from "../types/env.ts";

/**
 * The runtime resolves a tool factory once per process and reuses the result
 * for every caller, so the `env` a factory closes over belongs to whichever
 * request built it. Keep that first build for the definition (id, schemas,
 * description) and rebuild the tool from the env of the request being served
 * before running it, so `execute` reads the current caller's token and
 * connection.
 */
export function perRequestTool(
  build: (env: Env) => CreatedTool,
): (definitionEnv: Env) => CreatedTool {
  return (definitionEnv) => ({
    ...build(definitionEnv),
    execute: (input, ctx) =>
      build(input.runtimeContext.env as unknown as Env).execute(input, ctx),
  });
}
