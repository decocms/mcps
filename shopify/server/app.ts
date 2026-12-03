/**
 * The Shopify MCP's request handler, kept apart from `main.ts` so tests can
 * call it without starting a server.
 */
import { withRuntime } from "@decocms/runtime";
import { withClientCredentialsAccess } from "./lib/client-credentials-access.ts";
import { handleOAuthRoute, shopifyOAuth } from "./lib/oauth.ts";
import { tools } from "./tools/index.ts";
import { type Env, StateSchema } from "./types/env.ts";

const runtime = withRuntime<Env, typeof StateSchema>({
  oauth: shopifyOAuth,
  configuration: {
    state: StateSchema,
  },
  tools,
});

// Intercept the two custom OAuth routes (store-domain prompt + Shopify
// callback); everything else falls through to the runtime.
export async function handleRequest(
  req: Request,
  env: Env,
  ctx?: unknown,
): Promise<Response> {
  const oauthResponse = await handleOAuthRoute(req);
  if (oauthResponse) return oauthResponse;
  return runtime.fetch(withClientCredentialsAccess(req), env, ctx);
}
