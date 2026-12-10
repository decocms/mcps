/**
 * WordPress (self-hosted) MCP — Main Entry Point
 *
 * Edits a self-hosted WordPress site through its core REST API (wp/v2),
 * authenticated with an application password stored in the connection's
 * configuration (siteUrl, username, applicationPassword).
 */
import { withRuntime } from "@decocms/runtime";
import { serve } from "@decocms/mcps-shared/serve";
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

/**
 * The endpoint is guarded by the AUTH_TOKEN shared secret, which Studio sends
 * as the connection token (`Authorization: Bearer <AUTH_TOKEN>`). The
 * WordPress credentials travel in the configuration state, not in a header.
 */
if (runtime.fetch) {
  serve(withAuth(runtime.fetch));
}
