import { describe, expect, mock, test } from "bun:test";
import { serveVideo, videoRouteUrl } from "./media-route.ts";

const NAME =
  "0b3c7a8e-1f2d-4c5b-9a6e-7d8f9e0a1b2c___0123456789abcdef0123456789abcdef";
const STORED = `https://lojafarm.vtexassets.com/assets/vtex.file-manager-graphql/videos/${NAME}.mp4`;
const ROUTE = `https://vtex.example.workers.dev/media/lojafarm/${NAME}.mp4`;

describe("videoRouteUrl", () => {
  test("maps a stored MP4 to its route", () => {
    expect(videoRouteUrl("https://vtex.example.workers.dev", STORED)).toBe(
      ROUTE,
    );
  });

  test("refuses URLs that are not a stored video", () => {
    for (const url of [
      STORED.replace(".mp4", ".png"),
      STORED.replace("/videos/", "/images/"),
      STORED.replace("vtexassets.com", "example.com"),
      STORED.replace(NAME, "whatever"),
    ]) {
      expect(() => videoRouteUrl("https://x", url)).toThrow();
    }
  });
});

describe("serveVideo", () => {
  const upstream = (status: number, headers: Record<string, string>) =>
    mock(
      async (_url: string | URL, _init?: RequestInit) =>
        new Response(status === 304 ? null : "bytes", { status, headers }),
    );

  test("serves the stored bytes as video/mp4, passing Range through", async () => {
    const fetchImpl = upstream(206, {
      "content-type": "application/octet-stream",
      "content-range": "bytes 0-4/1841",
      "content-length": "5",
      etag: '"abc"',
    });
    const res = await serveVideo(
      new Request(ROUTE, { headers: { range: "bytes=0-4", cookie: "x=1" } }),
      fetchImpl as unknown as typeof fetch,
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("content-range")).toBe("bytes 0-4/1841");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect(await res.text()).toBe("bytes");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(STORED);
    const sent = new Headers(init?.headers);
    expect(sent.get("range")).toBe("bytes=0-4");
    expect(sent.get("cookie")).toBeNull();
  });

  test("answers HEAD without a body", async () => {
    const res = await serveVideo(
      new Request(ROUTE, { method: "HEAD" }),
      upstream(200, {
        "content-type": "application/octet-stream",
        "content-length": "1841",
      }) as unknown as typeof fetch,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("1841");
    expect(res.body).toBeNull();
  });

  test("serves only what vtexassets sends as octet-stream or video/mp4", async () => {
    const res = await serveVideo(
      new Request(ROUTE),
      upstream(200, { "content-type": "image/png" }) as unknown as typeof fetch,
    );
    expect(res.status).toBe(404);
  });

  test("refuses names file-manager never gives, without fetching", async () => {
    const fetchImpl = upstream(200, {
      "content-type": "application/octet-stream",
    });
    for (const path of [
      "/media/lojafarm/whatever.mp4",
      `/media/evil.com/${NAME}.mp4`,
      `/media/lojafarm/${NAME}.txt`,
      `/media/lojafarm/..%2F${NAME}.mp4`,
    ]) {
      const res = await serveVideo(
        new Request(`https://vtex.example.workers.dev${path}`),
        fetchImpl as unknown as typeof fetch,
      );
      expect(res.status).toBe(404);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(
      (
        await serveVideo(
          new Request(ROUTE, { method: "POST" }),
          fetchImpl as unknown as typeof fetch,
        )
      ).status,
    ).toBe(405);
  });

  test("passes a missing file on as 404 and an upstream error as 502", async () => {
    expect(
      (
        await serveVideo(
          new Request(ROUTE),
          upstream(404, {}) as unknown as typeof fetch,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await serveVideo(
          new Request(ROUTE),
          upstream(503, {}) as unknown as typeof fetch,
        )
      ).status,
    ).toBe(502);
  });
});
