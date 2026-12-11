import { afterEach, describe, expect, it } from "bun:test";
import type { Env } from "../types/env.ts";
import { listContentTool } from "./content.ts";
import { uploadMediaTool } from "./media.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// An IP literal keeps DNS out of the test; the guard still checks it is public.
const env = {
  MESH_REQUEST_CONTEXT: {
    state: {
      siteUrl: "https://93.184.216.34",
      username: "admin",
      applicationPassword: "abcd",
    },
    ensureAuthenticated: () => ({ id: "user" }),
  },
} as unknown as Env;

const runtimeContext = { env };

describe("WORDPRESS_LIST_CONTENT", () => {
  const page = {
    id: 1,
    type: "page",
    title: { raw: "Home" },
    status: "publish",
  };
  const list = (headers: Record<string, string>) =>
    (globalThis.fetch = (async () =>
      Response.json([page], { headers })) as unknown as typeof fetch);
  const run = () =>
    listContentTool(env).execute({
      context: { type: "page", status: "any", perPage: 20, page: 1 },
      runtimeContext,
    } as never) as Promise<{ total: number | null; totalPages: number | null }>;

  it("reports WordPress's totals", async () => {
    list({ "x-wp-total": "42", "x-wp-totalpages": "3" });
    expect(await run()).toMatchObject({ total: 42, totalPages: 3 });
  });

  it("says the total is unknown when a cache or plugin dropped the headers", async () => {
    list({});
    expect(await run()).toMatchObject({ total: null, totalPages: null });
  });
});

describe("WORDPRESS_UPLOAD_MEDIA", () => {
  it("keeps a file name with a malformed escape instead of failing", async () => {
    const uploads: string[] = [];
    globalThis.fetch = (async (url: URL | string, init: RequestInit = {}) => {
      if (init.method === "POST") {
        uploads.push(
          (init.headers as Record<string, string>)["Content-Disposition"],
        );
        return Response.json({ id: 9, source_url: "https://x/a.png" });
      }
      expect(String(url)).toBe("https://93.184.216.35/promo%zz.png");
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/png" },
      });
    }) as unknown as typeof fetch;
    const result = await uploadMediaTool(env).execute({
      context: { url: "https://93.184.216.35/promo%zz.png" },
      runtimeContext,
    } as never);
    expect(result).toMatchObject({ id: 9 });
    expect(uploads).toEqual(['attachment; filename="promo%zz.png"']);
  });
});
