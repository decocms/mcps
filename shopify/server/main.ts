/**
 * Shopify MCP
 *
 * Mostly-read MCP for the Shopify Admin GraphQL API — products, collections,
 * orders, customers, inventory, fulfillment, discounts, online store content,
 * B2B, markets, Shopify Payments and ShopifyQL analytics. The only mutations
 * are the theme-file write tools (create/update/delete Liquid & theme assets).
 */
import { serve } from "@decocms/mcps-shared/serve";
import { handleRequest } from "./app.ts";
import { type Env, StateSchema } from "./types/env.ts";
import packageJson from "../package.json" with { type: "json" };

console.log(`Shopify MCP v${packageJson.version}`);

export type { Env };
export { StateSchema };

serve(handleRequest);
