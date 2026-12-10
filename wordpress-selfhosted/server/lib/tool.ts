/**
 * Tool factory: resolves the WordPress client from the connection's
 * configuration for every call and hands it to the handler.
 */
import { createPrivateTool } from "@decocms/runtime/tools";
import { z } from "zod";
import type { Env } from "../types/env.ts";
import { clientFromEnv, type WpClient } from "./wp.ts";

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export function createWpTool<
  TSchema extends z.ZodObject<z.ZodRawShape>,
>(config: {
  id: string;
  description: string;
  inputSchema: TSchema;
  /** Defaults to a read-only tool. */
  annotations?: ToolAnnotations;
  handler: (
    input: z.infer<TSchema>,
    client: WpClient,
  ) => Promise<Record<string, unknown>>;
}) {
  return (_env: Env) =>
    createPrivateTool({
      id: config.id,
      description: config.description,
      inputSchema: config.inputSchema,
      annotations: config.annotations ?? { readOnlyHint: true },
      execute: async ({ context, runtimeContext }) => {
        const client = clientFromEnv(runtimeContext.env as Env);
        return config.handler(context as z.infer<TSchema>, client);
      },
    });
}

export const contentType = z
  .enum(["page", "post"])
  .describe(
    '"page" for site pages (home, about, contact…), "post" for blog posts',
  );

export const routeFor = (type: "page" | "post") =>
  type === "page" ? "/wp/v2/pages" : "/wp/v2/posts";
