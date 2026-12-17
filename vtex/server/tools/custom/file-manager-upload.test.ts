import { afterEach, describe, expect, mock, test } from "bun:test";
import { _clearSessionCache } from "../../lib/vtexid-session.ts";
import {
  acceptedUpload,
  buildPrivateGraphqlUrl,
  buildUploadForm,
  inputSchema,
  parseUploadResponse,
  UPLOAD_FILE_MUTATION,
  uploadToFileManager,
} from "./file-manager-upload.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  _clearSessionCache();
});

const creds = { accountName: "lojafarm", appKey: "key", appToken: "secret" };

describe("buildPrivateGraphqlUrl", () => {
  test("targets the account's private IO GraphQL endpoint", () => {
    expect(buildPrivateGraphqlUrl("lojafarm")).toBe(
      "https://lojafarm.myvtex.com/_v/private/graphql/v1",
    );
  });
});

describe("buildUploadForm", () => {
  test("follows the GraphQL multipart request spec", async () => {
    const form = buildUploadForm(
      new Blob(["abc"], { type: "image/jpeg" }),
      "banner.jpg",
      "images",
    );
    const operations = JSON.parse(form.get("operations") as string);
    expect(operations.query).toBe(UPLOAD_FILE_MUTATION);
    expect(operations.query).toContain(
      '@context(provider: "vtex.file-manager-graphql")',
    );
    expect(operations.variables).toEqual({ file: null, bucket: "images" });
    expect(JSON.parse(form.get("map") as string)).toEqual({
      "0": ["variables.file"],
    });
    const file = form.get("0") as File;
    expect(file.name).toBe("banner.jpg");
    expect(await file.text()).toBe("abc");
  });
});

describe("parseUploadResponse", () => {
  test("returns the uploaded file", () => {
    const file = {
      fileUrl: "https://x/y.jpg",
      mimetype: "image/jpeg",
      encoding: "7bit",
    };
    expect(parseUploadResponse({ data: { uploadFile: file } })).toEqual(file);
  });

  test("surfaces GraphQL errors", () => {
    expect(() =>
      parseUploadResponse({ errors: [{ message: "Forbidden" }] }),
    ).toThrow(/Forbidden/);
  });

  test("fails when no fileUrl comes back", () => {
    expect(() => parseUploadResponse({ data: { uploadFile: null } })).toThrow(
      /no fileUrl/,
    );
  });
});

describe("acceptedUpload", () => {
  test("lowercases the extension and takes its Content-Type", () => {
    expect(acceptedUpload("Banner.PNG", "image/png")).toEqual({
      filename: "Banner.png",
      contentType: "image/png",
    });
    expect(acceptedUpload("hero.jpeg", "application/octet-stream")).toEqual({
      filename: "hero.jpeg",
      contentType: "image/jpeg",
    });
  });

  test("refuses video and other formats the File Manager rejects", () => {
    expect(() => acceptedUpload("clip.mp4", "video/mp4")).toThrow(/^Video/);
    expect(() => acceptedUpload("photo.avif", "image/avif")).toThrow(/\.avif/);
  });

  test("refuses a Content-Type that does not match the extension", () => {
    expect(() => acceptedUpload("banner.png", "image/jpeg")).toThrow(
      /does not match/,
    );
  });
});

describe("parseUploadResponse access errors", () => {
  test("adds the upstream status and the access hint", () => {
    expect(() =>
      parseUploadResponse({
        errors: [
          {
            message: "Fail to save file",
            extensions: { exception: { status: 403 } },
          },
        ],
      }),
    ).toThrow(/Fail to save file \(403\).*writeAccess/);
  });
});

describe("inputSchema", () => {
  test("requires exactly one source", () => {
    expect(inputSchema.safeParse({ filename: "a.jpg" }).success).toBe(false);
    expect(
      inputSchema.safeParse({
        filename: "a.jpg",
        sourceUrl: "https://x/a.jpg",
        contentBase64: "YQ==",
      }).success,
    ).toBe(false);
    const ok = inputSchema.parse({ filename: "a.jpg", contentBase64: "YQ==" });
    expect(ok.bucket).toBe("images");
  });

  test("requires an extension in filename", () => {
    expect(
      inputSchema.safeParse({ filename: "banner", contentBase64: "YQ==" })
        .success,
    ).toBe(false);
  });
});

describe("uploadToFileManager", () => {
  test("mints a VtexId token and sends it, not the App Key, to GraphQL", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("/api/vtexid/apptoken/login")) {
        return Response.json({ token: "session-token" });
      }
      return Response.json({
        data: {
          uploadFile: {
            fileUrl:
              "https://lojafarm.vtexassets.com/assets/vtex.file-manager-graphql/images/abc___banner.jpg",
            mimetype: "image/jpeg",
            encoding: "7bit",
          },
        },
      });
    }) as unknown as typeof fetch;

    const result = await uploadToFileManager(
      creds,
      new Blob(["abc"], { type: "image/jpeg" }),
      "banner.jpg",
      "images",
    );

    expect(result.fileUrl).toContain("vtexassets.com");
    expect(calls).toHaveLength(2);
    const upload = calls[1];
    expect(upload.url).toBe(
      "https://lojafarm.myvtex.com/_v/private/graphql/v1",
    );
    expect(upload.init?.method).toBe("POST");
    expect(upload.init?.redirect).toBe("error");
    const headers = upload.init?.headers as Record<string, string>;
    expect(headers.VtexIdclientAutCookie).toBe("session-token");
    expect(headers.Cookie).toBe("VtexIdclientAutCookie=session-token");
    expect(headers["X-VTEX-API-AppKey"]).toBeUndefined();
    expect(headers["X-VTEX-API-AppToken"]).toBeUndefined();
    expect(upload.init?.body).toBeInstanceOf(FormData);
  });

  test("refuses video before minting a token", async () => {
    const fetchMock = mock(async () => Response.json({}));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(
      uploadToFileManager(
        creds,
        new Blob(["abc"], { type: "video/mp4" }),
        "clip.mp4",
        "images",
      ),
    ).rejects.toThrow(/Video is not accepted/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("refuses files over the 4 MB limit before minting a token", async () => {
    const fetchMock = mock(async () => Response.json({}));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(
      uploadToFileManager(
        creds,
        new Blob([new Uint8Array(4_000_001)], { type: "image/png" }),
        "big.png",
        "images",
      ),
    ).rejects.toThrow(/larger than 4000000/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("throws with the status on a non-JSON failure", async () => {
    globalThis.fetch = mock(async (url: string | URL) => {
      if (String(url).includes("/api/vtexid/apptoken/login")) {
        return Response.json({ token: "session-token" });
      }
      return new Response("forbidden", { status: 403 });
    }) as unknown as typeof fetch;

    await expect(
      uploadToFileManager(creds, new Blob(["abc"]), "a.jpg", "images"),
    ).rejects.toThrow(/403/);
  });
});
