import { afterEach, describe, expect, mock, test } from "bun:test";
import { _clearSessionCache } from "../../lib/vtexid-session.ts";
import {
  buildSaveUrl,
  checkUpload,
  inputSchema,
  MAX_FILE_BYTES,
  MAX_VIDEO_BYTES,
  parseSaveResponse,
  stateCredentials,
  uploadToFileManager,
} from "./file-manager-upload.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  _clearSessionCache();
});

const creds = { accountName: "lojafarm", appKey: "key", appToken: "secret" };
const NAME =
  "0b3c7a8e-1f2d-4c5b-9a6e-7d8f9e0a1b2c___0123456789abcdef0123456789abcdef";

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((p) =>
      typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p,
    ),
  );
const PNG = bytes([0x89], "PNG\r\n\x1a\n");
const MP4 = bytes([0, 0, 0, 0x20], "ftypisom");

const REGISTERED = () =>
  Response.json({ data: { createContent: { content: { id: "content-1" } } } });

/** Answers the VtexId login, the save with `answer`, the Multimedia call with `gallery`. */
function vtex(answer: () => Response, gallery: () => Response = REGISTERED) {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("/api/vtexid/apptoken/login")) {
      return Response.json({ token: "session-token" });
    }
    if (String(url).includes("/_v/private/graphql/v1")) return gallery();
    return answer();
  }) as unknown as typeof fetch;
  return calls;
}

describe("checkUpload", () => {
  test("takes the type from the extension, case-insensitively", () => {
    expect(checkUpload("Banner.PNG", PNG)).toEqual({
      ext: "png",
      contentType: "image/png",
      video: false,
      folder: "images",
    });
    expect(checkUpload("clip.mp4", MP4).folder).toBe("videos");
    expect(checkUpload("doc.pdf", bytes("%PDF")).folder).toBe("files");
  });

  test("refuses a renamed file whose bytes do not match", () => {
    expect(() => checkUpload("clip.mp4", bytes("not a video"))).toThrow(
      /does not match "\.mp4"/,
    );
    expect(() => checkUpload("a.png", MP4)).toThrow(/does not match/);
  });

  test("refuses other formats", () => {
    expect(() => checkUpload("clip.webm", bytes("x"))).toThrow(
      /"\.webm" is not accepted/,
    );
    expect(() => checkUpload("photo.avif", bytes("x"))).toThrow(/not accepted/);
  });

  test("caps images at 4 MB and video at 30 MB", () => {
    const big = (head: Uint8Array, size: number) => {
      const b = new Uint8Array(size);
      b.set(head);
      return b;
    };
    expect(() => checkUpload("a.png", big(PNG, MAX_FILE_BYTES + 1))).toThrow(
      /larger than 4000000/,
    );
    expect(checkUpload("a.mp4", big(MP4, MAX_FILE_BYTES + 1)).video).toBe(true);
    expect(() => checkUpload("a.mp4", big(MP4, MAX_VIDEO_BYTES + 1))).toThrow(
      /larger than 30000000/,
    );
  });

  test("refuses SVG, even one with no script in plain text", () => {
    expect(() => checkUpload("a.svg", bytes("<svg></svg>"))).toThrow(
      /not accepted/,
    );
    expect(() =>
      checkUpload(
        "a.svg",
        bytes('<svg><a href="&#106;avascript:alert(1)"><rect/></a></svg>'),
      ),
    ).toThrow(/not accepted/);
  });
});

describe("stateCredentials", () => {
  test("takes the token's credentials only, never the Worker's env", () => {
    process.env.VTEX_ACCOUNT_NAME = "worker-default";
    process.env.VTEX_APP_KEY = "worker-key";
    process.env.VTEX_APP_TOKEN = "worker-token";
    try {
      expect(stateCredentials(undefined)).toBeNull();
      expect(stateCredentials({ accountName: "lojafarm" })).toBeNull();
      expect(stateCredentials({ ...creds, extra: 1 } as never)).toEqual(creds);
    } finally {
      delete process.env.VTEX_ACCOUNT_NAME;
      delete process.env.VTEX_APP_KEY;
      delete process.env.VTEX_APP_TOKEN;
    }
  });
});

describe("parseSaveResponse", () => {
  const url = `https://lojafarm.vtexassets.com/assets/vtex.file-manager-graphql/images/${NAME}.png`;
  test("reads the URL as a JSON string or plain text", () => {
    expect(parseSaveResponse(JSON.stringify(url), "lojafarm")).toBe(url);
    expect(parseSaveResponse(url, "lojafarm")).toBe(url);
  });
  test("refuses anything but this account's vtexassets", () => {
    expect(() => parseSaveResponse("{}", "lojafarm")).toThrow(/no file URL/);
    expect(() => parseSaveResponse(url, "other")).toThrow(/no file URL/);
  });
});

describe("inputSchema", () => {
  test("requires exactly one source and an extension", () => {
    expect(inputSchema.safeParse({ filename: "a.jpg" }).success).toBe(false);
    expect(
      inputSchema.safeParse({
        filename: "a.jpg",
        sourceUrl: "https://x/a.jpg",
        contentBase64: "YQ==",
      }).success,
    ).toBe(false);
    expect(
      inputSchema.safeParse({ filename: "banner", contentBase64: "YQ==" })
        .success,
    ).toBe(false);
    expect(
      inputSchema.safeParse({ filename: "a.jpg", contentBase64: "YQ==" })
        .success,
    ).toBe(true);
  });
});

describe("uploadToFileManager", () => {
  test("PUTs the bytes to file-manager with the VtexId token, not the App Key", async () => {
    const stored = `https://lojafarm.vtexassets.com/assets/vtex.file-manager-graphql/images/${NAME}.png`;
    const calls = vtex(() => Response.json(stored, { status: 201 }));

    const result = await uploadToFileManager(creds, PNG, "Banner.PNG");

    expect(result).toEqual({
      fileUrl: stored,
      mimetype: "image/png",
      registration: "registered",
      mediaId: "content-1",
    });
    expect(calls).toHaveLength(3);
    const save = calls[1]!;
    expect(save.url).toMatch(
      /^https:\/\/app\.io\.vtex\.com\/vtex\.file-manager\/v0\/lojafarm\/master\/assets\/vtex\.file-manager-graphql\/save\/images\/[0-9a-f-]{36}\.png$/,
    );
    expect(save.init?.method).toBe("PUT");
    expect(save.init?.redirect).toBe("error");
    const headers = save.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("session-token");
    expect(headers.VtexIdclientAutCookie).toBe("session-token");
    expect(headers["Content-Type"]).toBe("image/png");
    expect(headers["X-VTEX-API-AppKey"]).toBeUndefined();
    expect(save.init?.body).toBe(PNG);
  });

  test("stores an MP4 as video/mp4 and returns its vtexassets URL", async () => {
    const stored = `https://lojafarm.vtexassets.com/assets/vtex.file-manager-graphql/videos/${NAME}.mp4`;
    const calls = vtex(() => new Response(stored, { status: 201 }));

    const result = await uploadToFileManager(creds, MP4, "Clip.MP4");

    expect(result).toMatchObject({ fileUrl: stored, mimetype: "video/mp4" });
    expect(calls[1]!.url).toContain("/save/videos/");
    expect(
      (calls[1]!.init?.headers as Record<string, string>)["Content-Type"],
    ).toBe("video/mp4");
  });

  test("refuses a bad file before minting a token", async () => {
    const calls = vtex(() => new Response(null, { status: 201 }));
    await expect(
      uploadToFileManager(creds, bytes("nope"), "clip.mp4"),
    ).rejects.toThrow(/does not match/);
    expect(calls).toHaveLength(0);
  });

  test("names the missing License Manager resource on 401/403", async () => {
    vtex(() => new Response("forbidden", { status: 403 }));
    await expect(uploadToFileManager(creds, PNG, "a.png")).rejects.toThrow(
      /refused this identity \(403\).*Upload Image/,
    );
  });

  test("throws with the status on other failures", async () => {
    vtex(() => new Response("boom", { status: 500 }));
    await expect(uploadToFileManager(creds, PNG, "a.png")).rejects.toThrow(
      /500 - boom/,
    );
  });
});

describe("Multimedia registration", () => {
  const stored = `https://lojafarm.vtexassets.com/assets/vtex.file-manager-graphql/images/${NAME}.png`;

  test("registers the file under the name the editor gave it", async () => {
    const calls = vtex(() => Response.json(stored, { status: 201 }));
    await uploadToFileManager(
      creds,
      PNG,
      "0b3c7a8e-1f2d-4c5b-9a6e-7d8f9e0a1b2c-Banner Verano.png",
    );
    const gallery = calls[2]!;
    expect(gallery.url).toStartWith(
      "https://lojafarm.myvtex.com/_v/private/graphql/v1?workspace=master",
    );
    const galleryHeaders = gallery.init?.headers as Record<string, string>;
    expect(galleryHeaders.Cookie).toBe("VtexIdclientAutCookie=session-token");
    expect(galleryHeaders.VtexIdclientAutCookie).toBe("session-token");
    const { input } = JSON.parse(String(gallery.init?.body)).variables;
    expect(input.contentInput).toEqual({
      contentName: "Banner Verano.png",
      contentTypeId: "image",
      builderId: "cms",
    });
    expect(
      input.variantInput[0].variantConfigurationDataSet[0].configurations[0]
        .data,
    ).toMatchObject({
      url: stored,
      mimetype: "image/png",
      size: PNG.byteLength,
    });
  });

  test("keeps the upload when the gallery refuses or fails", async () => {
    vtex(
      () => Response.json(stored, { status: 201 }),
      () =>
        Response.json({
          errors: [
            { message: "no", extensions: { code: "LACK_OF_PERMISSION" } },
          ],
        }),
    );
    expect(await uploadToFileManager(creds, PNG, "a.png")).toEqual({
      fileUrl: stored,
      mimetype: "image/png",
      registration: "missing_permission",
    });
    vtex(
      () => Response.json(stored, { status: 201 }),
      () => new Response("down", { status: 502 }),
    );
    expect((await uploadToFileManager(creds, PNG, "a.png")).registration).toBe(
      "failed",
    );
  });
});

test("buildSaveUrl", () => {
  expect(buildSaveUrl("lojafarm", "videos", "x.mp4")).toBe(
    "https://app.io.vtex.com/vtex.file-manager/v0/lojafarm/master/assets/vtex.file-manager-graphql/save/videos/x.mp4",
  );
});
