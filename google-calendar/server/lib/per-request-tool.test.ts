import { describe, expect, it } from "bun:test";
import type { AppContext, CreatedTool } from "@decocms/runtime/tools";
import type { Env } from "../../shared/deco.gen.ts";
import { perRequestTool } from "./per-request-tool.ts";

const envWithToken = (token: string) =>
  ({ MESH_REQUEST_CONTEXT: { authorization: token } }) as unknown as Env;

const runtimeContextFor = (env: Env) =>
  ({ env, ctx: { waitUntil: () => {} } }) as unknown as AppContext;

// Same shape as the calendar tools: the token comes from the factory's env.
const buildTool = (env: Env): CreatedTool => ({
  id: "token_probe",
  inputSchema: {} as CreatedTool["inputSchema"],
  execute: async () => env.MESH_REQUEST_CONTEXT?.authorization,
});

describe("perRequestTool", () => {
  it("keeps the first build's definition but runs with each request's env", async () => {
    const tool = perRequestTool(buildTool, envWithToken("token-user-a"));
    expect(tool.id).toBe("token_probe");

    const results = [];
    for (const token of ["token-user-a", "token-user-b", "token-user-a"]) {
      const runtimeContext = runtimeContextFor(envWithToken(token));
      results.push(
        await tool.execute({ context: {}, runtimeContext }, runtimeContext),
      );
    }

    expect(results).toEqual(["token-user-a", "token-user-b", "token-user-a"]);
  });
});
