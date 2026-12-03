/**
 * Environment Type Definitions
 */
import { type DefaultEnv } from "@decocms/runtime";
import { z } from "zod";

export const StateSchema = z.object({
  accountName: z.string().describe("VTEX account name"),
  appKey: z
    .string()
    // Studio masks this field and never returns its value to clients.
    .meta({ format: "password" })
    .optional()
    .describe(
      "VTEX App Key (required for private endpoints; not needed for public catalog searches)",
    ),
  appToken: z
    .string()
    // Studio masks this field and never returns its value to clients.
    .meta({ format: "password" })
    .optional()
    .describe(
      "VTEX App Token (required for private endpoints; not needed for public catalog searches)",
    ),
  currency: z
    .string()
    .optional()
    .describe(
      "Store currency for analytics endpoints, e.g. BRL or USD (default BRL)",
    ),
});

export type Env = DefaultEnv<typeof StateSchema>;

export interface VTEXCredentials {
  accountName: string;
  appKey?: string;
  appToken?: string;
}
