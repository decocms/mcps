/**
 * VTEX Commerce MCP
 *
 * MCP for VTEX Commerce APIs - Catalog, Orders, and Logistics/Inventory.
 */
import { withRuntime } from "@decocms/runtime";
import {
  ordersSalesCardResource,
  ordersTimelineResource,
} from "./resources/index.ts";
import { MEDIA_PREFIX, serveVideo, setMediaOrigin } from "./media-route.ts";
import { tools } from "./tools/index.ts";
import { type Env, StateSchema } from "./types/env.ts";
import packageJson from "../package.json" with { type: "json" };

console.log(`VTEX Commerce MCP v${packageJson.version}`);

export type { Env };
export { StateSchema };

const runtime = withRuntime<Env, typeof StateSchema>({
  configuration: {
    state: StateSchema,
  },
  tools,
  resources: [ordersTimelineResource, ordersSalesCardResource],
});

// Cloudflare Workers entry: the runtime's `{ fetch }` handler, plus the route
// that plays the videos VTEX_FILE_MANAGER_UPLOAD stores (see media-route.ts).
export default {
  ...runtime,
  fetch(req: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(req.url);
    setMediaOrigin(url.origin);
    if (url.pathname.startsWith(MEDIA_PREFIX)) return serveVideo(req);
    return runtime.fetch(req, env, ctx);
  },
};
