import { afterEach, describe, expect, mock, test } from "bun:test";
import { displayName, listMedia } from "./multimedia.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const creds = { accountName: "lojafarm", appKey: "k", appToken: "t" };

const node = (id: string, data: unknown, type = "image") => ({
  cursor: `index_${id}`,
  node: {
    id,
    name: `${id}.png`,
    createdAt: "2026-12-20T00:00:00Z",
    contentType: { id: type },
    variants: {
      edges: [
        {
          node: {
            configurationDataSets: [
              { name: "Image", configurations: [{ name: "Image", data }] },
            ],
          },
        },
      ],
    },
  },
});

describe("listMedia", () => {
  test("returns the gallery's files and skips other contents", async () => {
    let sent: { variables: Record<string, unknown> } | undefined;
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return Response.json({
        data: {
          contents: {
            totalCount: 3,
            edges: [
              node("a", {
                url: "https://x/a.png",
                mimetype: "image/png",
                size: 10,
              }),
              node("b", { url: "https://x/b.mp4" }),
              node("c", { url: "https://x/c" }, "landing-page"),
            ],
          },
        },
      });
    }) as unknown as typeof fetch;

    const page = await listMedia(creds, "tok", { first: 3, search: "ban" });
    expect(page.items.map((i) => i.id)).toEqual(["a", "b"]);
    expect(page.items[0]).toMatchObject({ url: "https://x/a.png", size: 10 });
    expect(page.nextCursor).toBe("index_c");
    expect(sent?.variables.filters).toEqual({
      builderId: { value: "cms" },
      name: { value: "ban" },
    });
  });

  test("throws when the gallery refuses", async () => {
    globalThis.fetch = mock(async () =>
      Response.json({
        errors: [{ message: "x", extensions: { code: "LACK_OF_PERMISSION" } }],
      }),
    ) as unknown as typeof fetch;
    await expect(listMedia(creds, "tok", {})).rejects.toThrow(
      /refused this identity/,
    );
  });
});

test("displayName drops Studio's UUID prefix only", () => {
  expect(displayName("0b3c7a8e-1f2d-4c5b-9a6e-7d8f9e0a1b2c-banner.png")).toBe(
    "banner.png",
  );
  expect(displayName("banner-2026.png")).toBe("banner-2026.png");
});
