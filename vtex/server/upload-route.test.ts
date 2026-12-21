import { afterEach, describe, expect, mock, test } from "bun:test";
import { _clearSessionCache } from "./lib/vtexid-session.ts";
import { handleUpload, UPLOAD_PATH } from "./upload-route.ts";
import type { Env } from "./types/env.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  _clearSessionCache();
});

const NAME =
  "0b3c7a8e-1f2d-4c5b-9a6e-7d8f9e0a1b2c___0123456789abcdef0123456789abcdef";
const MP4 = new Uint8Array([
  0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
]);
const STATE = { accountName: "lojafarm", appKey: "key", appToken: "secret" };
const envWith = (state?: object) =>
  ({ MESH_REQUEST_CONTEXT: { state } }) as unknown as Env;

const post = (
  body: Uint8Array,
  query = "filename=clip.mp4",
  length = body.byteLength,
) =>
  new Request(`https://vtex.example.workers.dev${UPLOAD_PATH}?${query}`, {
    method: "POST",
    body: body as BodyInit,
    headers: { "content-length": String(length) },
  });

/** VtexId login answers `login`; file-manager answers with the stored URL. */
function vtex(login = () => Response.json({ token: "session-token" })) {
  const calls: string[] = [];
  globalThis.fetch = mock(async (url: string | URL) => {
    calls.push(String(url));
    if (String(url).includes("/api/vtexid/apptoken/login")) return login();
    if (String(url).includes("/_v/private/graphql/v1")) {
      return Response.json({
        data: { createContent: { content: { id: "c1" } } },
      });
    }
    return new Response(
      `https://lojafarm.vtexassets.com/assets/vtex.file-manager-graphql/videos/${NAME}.mp4`,
      { status: 201 },
    );
  }) as unknown as typeof fetch;
  return calls;
}

describe("handleUpload", () => {
  test("stores the raw body and returns its vtexassets URL", async () => {
    const calls = vtex();
    const res = await handleUpload(post(MP4), envWith(STATE));
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({
      fileUrl: `https://lojafarm.vtexassets.com/assets/vtex.file-manager-graphql/videos/${NAME}.mp4`,
      mimetype: "video/mp4",
      registration: "registered",
      mediaId: "c1",
    });
    expect(calls[1]).toContain("/save/videos/");
  });

  test("never falls back to the Worker's own VTEX credentials", async () => {
    process.env.VTEX_ACCOUNT_NAME = "worker-default";
    process.env.VTEX_APP_KEY = "env-key";
    process.env.VTEX_APP_TOKEN = "env-token";
    try {
      const calls = vtex();
      for (const env of [envWith(undefined), envWith({ accountName: "x" })]) {
        const res = await handleUpload(post(MP4), env);
        expect(res.status).toBe(401);
      }
      expect(calls).toHaveLength(0);
    } finally {
      delete process.env.VTEX_ACCOUNT_NAME;
      delete process.env.VTEX_APP_KEY;
      delete process.env.VTEX_APP_TOKEN;
    }
  });

  test("refuses a key VTEX rejects before storing anything", async () => {
    const calls = vtex(() => new Response("no", { status: 401 }));
    const res = await handleUpload(post(MP4), envWith(STATE));
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(1);
  });

  test("refuses over 30 MB by Content-Length, before anything else", async () => {
    const calls = vtex();
    const res = await handleUpload(
      post(MP4, "filename=clip.mp4", 30_000_001),
      envWith(STATE),
    );
    expect(res.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  test("refuses bad names, methods and file types", async () => {
    vtex();
    expect(
      (await handleUpload(post(MP4, "filename=../x"), envWith(STATE))).status,
    ).toBe(400);
    expect(
      (await handleUpload(post(MP4, "filename=a/b.mp4"), envWith(STATE)))
        .status,
    ).toBe(400);
    expect(
      (
        await handleUpload(
          new Request(`https://x${UPLOAD_PATH}?filename=a.mp4`),
          envWith(STATE),
        )
      ).status,
    ).toBe(405);
    const renamed = await handleUpload(
      post(new Uint8Array([1, 2, 3]), "filename=a.mp4"),
      envWith(STATE),
    );
    expect(renamed.status).toBe(415);
  });
});
