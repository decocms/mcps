/**
 * WordPress (self-hosted) MCP — Main Entry Point
 *
 * Edits a self-hosted WordPress site through its core REST API (wp/v2),
 * authenticated with an application password stored in the connection's
 * configuration (siteUrl, username, applicationPassword).
 *
 * Runs as a Cloudflare Worker (wrangler.jsonc), like google-firestore/. The
 * handler is built on the first request, from that request's worker env, so a
 * missing AUTH_TOKEN secret answers 500 instead of failing the deploy.
 */
import { withRuntime } from "@decocms/runtime";
import { withAuth } from "@decocms/mcps-shared/auth";

import { tools } from "./tools/index.ts";
import { type Env, StateSchema } from "./types/env.ts";

export type { Env };
export { StateSchema };

const runtime = withRuntime<Env, typeof StateSchema>({
  configuration: {
    state: StateSchema,
  },
  tools,
});

type Handler = (req: Request, env: Env, ctx: unknown) => Promise<Response>;

let handler: Handler | undefined;

/**
 * The endpoint is guarded by the AUTH_TOKEN shared secret, which Studio sends
 * as the connection token (`Authorization: Bearer <AUTH_TOKEN>`). The
 * WordPress credentials travel in the configuration state, not in a header.
 */
async function handle(req: Request, env: Env, ctx: unknown): Promise<Response> {
  try {
    handler ??= withAuth(runtime.fetch, {
      env: env as unknown as Record<string, string | undefined>,
    }) as Handler;
  } catch (error) {
    return new Response((error as Error).message, { status: 500 });
  }
  return handler(req, env, ctx);
}

export default { fetch: handle };
