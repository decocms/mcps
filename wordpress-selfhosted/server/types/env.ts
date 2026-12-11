/**
 * Connection configuration for one self-hosted WordPress site.
 *
 * The three fields are what WordPress hands back from its "authorize
 * application" screen (wp-admin/authorize-application.php): the site address,
 * the user that approved, and the application password it generated. The MCP
 * sends them to `<siteUrl>/wp-json/wp/v2/...` as
 * `Authorization: Basic base64(username:applicationPassword)`.
 */
import type { DefaultEnv } from "@decocms/runtime";
import { z } from "zod";

export const StateSchema = z.object({
  siteUrl: z
    .string()
    .describe(
      "Address of the WordPress site, e.g. https://example.com (or https://example.com/blog when WordPress lives in a subfolder). HTTPS only.",
    ),
  username: z
    .string()
    .describe(
      "WordPress username (user_login) that owns the application password",
    ),
  applicationPassword: z
    .string()
    // Studio masks this field and never returns its value to clients.
    .meta({ format: "password" })
    .describe(
      "Application password created in Users → Profile → Application Passwords, or returned by the authorize-application screen",
    ),
});

export type Env = DefaultEnv<typeof StateSchema>;
