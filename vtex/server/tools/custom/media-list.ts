/**
 * Lists the admin's Storefront > Multimedia gallery (lib/multimedia.ts), so
 * Studio can show what the store already holds next to its own assets.
 */
import { createTool } from "@decocms/runtime/tools";
import { z } from "zod";
import { listMedia } from "../../lib/multimedia.ts";
import { getVtexIdSessionToken } from "../../lib/vtexid-session.ts";
import type { Env } from "../../types/env.ts";
import { stateCredentials } from "./file-manager-upload.ts";

const TOOL_ID = "VTEX_MEDIA_LIST";

export const mediaList = (_env: Env) =>
  createTool({
    id: TOOL_ID,
    description:
      "List the images and videos in the store's VTEX admin Storefront > Multimedia gallery, newest first: name, vtexassets URL, mimetype, size. Page with `after` (the previous page's nextCursor); filter by name with `search`.",
    inputSchema: z.object({
      first: z.number().int().min(1).max(100).default(50),
      after: z.string().optional().describe("nextCursor of the previous page."),
      search: z.string().optional().describe("Part of the file name."),
    }),
    outputSchema: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          url: z.string(),
          mimetype: z.string().optional(),
          size: z.number().optional(),
          createdAt: z.string().optional(),
        }),
      ),
      totalCount: z.number(),
      nextCursor: z.string().optional(),
    }),
    execute: async ({ context, runtimeContext }) => {
      const env = runtimeContext.env as Env;
      const creds = stateCredentials(env.MESH_REQUEST_CONTEXT?.state);
      if (!creds) {
        throw new Error(
          `${TOOL_ID} needs the connection's accountName, appKey and appToken.`,
        );
      }
      return listMedia(creds, await getVtexIdSessionToken(creds), context);
    },
  });
