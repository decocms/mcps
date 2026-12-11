import { afterEach, describe, expect, it } from "bun:test";
import { uploadMediaTool } from "../tools/media.ts";
import type { Env } from "../types/env.ts";
import {
  BodyTooLargeError,
  MAX_BODY_BYTES,
  readBodyLimited,
  readTextLimited,
} from "./body.ts";
import { readSiteSignals } from "./page-builder.ts";
import { createWpClient } from "./wp.ts";

const MB = 1024 * 1024;

/** A body of `chunks` 1 MB chunks that counts how many were pulled. */
function countingBody(chunks: number, headers: Record<string, string> = {}) {
  const chunk = new Uint8Array(MB).fill(0x61);
  const state = { pulled: 0 };
  const response = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (state.pulled >= chunks) return controller.close();
          state.pulled++;
          controller.enqueue(chunk);
        },
      }),
      { status: 200, headers },
    );
  return { response, state };
}

/**
 * Chunks a capped read may pull: the cap, the chunk that crosses it, and one
 * the stream queues ahead. Reading everything would pull all 60.
 */
const CAP_CHUNKS = MAX_BODY_BYTES / MB + 2;

describe("readBodyLimited", () => {
  it("returns small bodies whole", async () => {
    expect(await readTextLimited(new Response("hello"))).toBe("hello");
  });

  it("stops reading at the cap instead of buffering the whole body", async () => {
    const { response, state } = countingBody(60);
    await expect(readBodyLimited(response())).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
    expect(state.pulled).toBeLessThanOrEqual(CAP_CHUNKS);
  });

  it("truncates when asked to", async () => {
    const { response, state } = countingBody(10);
    const bytes = await readBodyLimited(response(), MB + 10, {
      truncate: true,
    });
    expect(bytes.byteLength).toBe(MB + 10);
    expect(state.pulled).toBeLessThanOrEqual(3);
  });

  it("counts decoded bytes of a compressed response, not Content-Length", async () => {
    // 40 MB of zeros gzip to ~40 KB. Decoded the way fetch decodes a gzip
    // body, while Content-Length still gives the compressed size.
    const gzipped = Bun.gzipSync(new Uint8Array(40 * MB));
    const response = new Response(
      new Response(gzipped).body!.pipeThrough(new DecompressionStream("gzip")),
      { headers: { "content-length": String(gzipped.byteLength) } },
    );
    expect(gzipped.byteLength).toBeLessThan(MB);
    await expect(readBodyLimited(response)).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
  });
});

describe("capped reads where the MCP downloads", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("WORDPRESS_UPLOAD_MEDIA refuses an oversized URL whose Content-Length lies", async () => {
    const { response, state } = countingBody(60, {
      "content-type": "image/png",
      "content-length": "400000",
    });
    globalThis.fetch = (async () => response()) as unknown as typeof fetch;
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
    await expect(
      uploadMediaTool(env).execute({
        context: { url: "https://93.184.216.35/huge.png" },
        runtimeContext: { env },
      } as never),
    ).rejects.toThrow(/larger than 25 MB/);
    expect(state.pulled).toBeLessThanOrEqual(CAP_CHUNKS);
  });

  it("the WordPress client refuses an oversized response", async () => {
    const { response, state } = countingBody(60, {
      "content-type": "application/json",
    });
    const client = createWpClient(
      {
        siteUrl: "https://example.com",
        username: "a",
        applicationPassword: "b",
      },
      (async () => response()) as unknown as typeof fetch,
      async () => ["93.184.216.34"],
    );
    await expect(client.request("/wp/v2/pages")).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
    expect(state.pulled).toBeLessThanOrEqual(CAP_CHUNKS);
  });

  it("site info reads only the start of the homepage", async () => {
    const { response, state } = countingBody(60, {
      "content-type": "text/html",
    });
    const forbidden = () =>
      Response.json({ code: "rest_forbidden" }, { status: 403 });
    const route = (async (url: URL | string) =>
      String(url).includes("/wp-json/")
        ? forbidden()
        : response()) as unknown as typeof fetch;
    globalThis.fetch = route;
    const client = createWpClient(
      {
        siteUrl: "https://example.com",
        username: "a",
        applicationPassword: "b",
      },
      route,
      async () => ["93.184.216.34"],
    );
    const site = await readSiteSignals(client);
    expect(site.homepageHtml?.length).toBe(MB);
    expect(state.pulled).toBeLessThanOrEqual(3);
  });
});
