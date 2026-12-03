/**
 * Environment Type Definitions
 */
import { type DefaultEnv } from "@decocms/runtime";
import { z } from "zod";
import type { ClientCredentials } from "../lib/client-credentials.ts";

// An OAuth connection needs none of this: the store comes from its token.
// These fields are the other way in — a custom app of the store's own
// organization, whose Client ID and Client secret mint the Admin API token
// (see lib/client-credentials.ts). All three go together.
// The Admin API version is hardcoded (see DEFAULT_API_VERSION in constants.ts).
export const StateSchema = z.object({
  storeDomain: z
    .string()
    .optional()
    .describe(
      "Store domain, e.g. my-store.myshopify.com. Needed with a Client ID and Client secret; leave empty when connecting with OAuth.",
    ),
  clientId: z
    .string()
    .optional()
    .describe(
      "Client ID of a custom app created in the Dev Dashboard of the store's own organization and installed on the store. Leave empty when connecting with OAuth.",
    ),
  clientSecret: z
    .string()
    .meta({ format: "password" }) // masked input in Studio
    .optional()
    .describe("Client secret of that app."),
});

export type Env = DefaultEnv<typeof StateSchema>;

export interface ShopifyCredentials {
  storeDomain: string;
  /** Empty when `clientCredentials` is set: the token is minted on demand. */
  accessToken: string;
  clientCredentials?: ClientCredentials;
}
