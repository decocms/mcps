import { withRuntime } from "@decocms/runtime";
import { serve } from "@decocms/mcps-shared/serve";
import { createGoogleOAuth } from "@decocms/mcps-shared/google-oauth";

import { tools } from "./tools/index.ts";
import {
  archiveCustomDimensionTool,
  createCustomDimensionTool,
} from "./tools/properties.ts";
import { GOOGLE_SCOPES } from "./constants.ts";
import { type Env, StateSchema } from "../shared/deco.gen.ts";

export type { Env };

const runtime = withRuntime<Env, typeof StateSchema>({
  configuration: {
    state: StateSchema,
  },
  // Write tools are OAuth-only (analytics.edit); see the note in tools/index.ts.
  tools: (env: Env) => [
    ...tools.map((createTool) => createTool(env)),
    createCustomDimensionTool(env),
    archiveCustomDimensionTool(env),
  ],
  oauth: createGoogleOAuth({
    scopes: [GOOGLE_SCOPES.ANALYTICS_READONLY, GOOGLE_SCOPES.ANALYTICS_EDIT],
  }),
});

serve(runtime.fetch);
