/**
 * Upload a file to the store's VTEX File Manager.
 *
 * Writes straight to `vtex.file-manager` (`PUT .../assets/<bucket>/save/...`
 * on app.io.vtex.com), the same call a VTEX IO app makes with its own token.
 * Here the credential is a VtexId session token minted from the connection's
 * App Key/Token (`lib/vtexid-session.ts`): the router takes it from outside IO
 * and file-manager checks it against License Manager. So no VTEX IO app is
 * needed, and unlike `vtex.file-manager-graphql` `uploadFile` (images and
 * documents only, 4 MB) this takes MP4 video. Every file is also registered
 * in the admin's Storefront > Multimedia gallery (lib/multimedia.ts), so the
 * store's team sees it there. vtexassets serves a stored MP4 as
 * application/octet-stream; the storefront plays it through its own route
 * (newbalance-argentina `src/app/media/[file]/route.ts`), not this Worker.
 */
import { createTool } from "@decocms/runtime/tools";
import { z } from "zod";
import { registerMedia } from "../../lib/multimedia.ts";
import { getVtexIdSessionToken } from "../../lib/vtexid-session.ts";
import type { Env, VTEXCredentials } from "../../types/env.ts";

const TOOL_ID = "VTEX_FILE_MANAGER_UPLOAD";

/** The bucket the admin's own uploads live in; every account has it. */
export const BUCKET = "vtex.file-manager-graphql";

/** Images and documents: the same 4 MB the admin's upload allows. */
export const MAX_FILE_BYTES = 4_000_000;
/** Video: file-manager refuses PUT bodies over 30,000,000 bytes. */
export const MAX_VIDEO_BYTES = 30_000_000;
// ponytail: base64 in a JSON body costs about 3x its size in a 128 MB Worker,
// so it stops at 15 MB; larger files come by sourceUrl (held once, as bytes).
export const MAX_BASE64_BYTES = 15_000_000;
const SOURCE_FETCH_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;

/**
 * What the tool stores, by extension. Images and video are also checked by
 * their bytes. No SVG: it can carry script (an entity-encoded `javascript:`
 * passes any denylist), and vtexassets would serve it as a live document.
 */
export const ACCEPTED_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  mp4: "video/mp4",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  txt: "text/plain",
};

const ascii = (b: Uint8Array, start: number, len: number) =>
  String.fromCharCode(...b.subarray(start, start + len));

const MP4_BRANDS = /^(isom|iso[2-9]|mp41|mp42|avc1|dash|M4V |mmp4)$/;

/** The bytes' real type for images and MP4, so a renamed file cannot pass. */
function bytesMatch(ext: string, b: Uint8Array): boolean {
  switch (ext) {
    case "png":
      return b[0] === 0x89 && ascii(b, 1, 3) === "PNG";
    case "jpg":
    case "jpeg":
      return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case "gif":
      return /^GIF8[79]a$/.test(ascii(b, 0, 6));
    case "webp":
      return ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP";
    case "mp4":
      return ascii(b, 4, 4) === "ftyp" && MP4_BRANDS.test(ascii(b, 8, 4));
    default:
      return true;
  }
}

/**
 * The connection's own credentials, from the request's token state only.
 * Never the Worker's VTEX_* env (`resolveCredentials` falls back to it): a
 * caller with no token must not write to the Worker's account.
 */
export function stateCredentials(
  state: Partial<VTEXCredentials> | undefined,
): VTEXCredentials | null {
  if (!state?.accountName || !state.appKey || !state.appToken) return null;
  return {
    accountName: state.accountName,
    appKey: state.appKey,
    appToken: state.appToken,
  };
}

/**
 * Where and how a file is stored, or a clear error before any request: the
 * extension must be accepted, the bytes must match it, and the size must fit.
 */
export function checkUpload(filename: string, bytes: Uint8Array) {
  const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  const contentType = ACCEPTED_TYPES[ext];
  if (!contentType) {
    throw new Error(
      `".${ext}" is not accepted (the tool takes ${Object.keys(ACCEPTED_TYPES).join(", ")}; video only as MP4).`,
    );
  }
  if (!bytesMatch(ext, bytes)) {
    throw new Error(`The file's content does not match ".${ext}".`);
  }
  const video = ext === "mp4";
  const max = video ? MAX_VIDEO_BYTES : MAX_FILE_BYTES;
  if (bytes.byteLength > max) {
    throw new Error(`File is larger than ${max} bytes.`);
  }
  return {
    ext,
    contentType,
    video,
    folder: video
      ? "videos"
      : contentType.startsWith("image/")
        ? "images"
        : "files",
  };
}

export function buildSaveUrl(
  accountName: string,
  folder: string,
  name: string,
) {
  return `https://app.io.vtex.com/vtex.file-manager/v0/${accountName}/master/assets/${BUCKET}/save/${folder}/${name}`;
}

/** file-manager answers 201 with the public URL, as a JSON string or plain text. */
export function parseSaveResponse(text: string, accountName: string): string {
  let url: unknown = text.trim();
  try {
    url = JSON.parse(url as string);
  } catch {}
  if (
    typeof url !== "string" ||
    !url.startsWith(`https://${accountName}.vtexassets.com/assets/`)
  ) {
    throw new Error(
      `VTEX File Manager returned no file URL: ${text.slice(0, 200)}`,
    );
  }
  return url;
}

function decodeBase64(value: string): Uint8Array {
  const raw = value.includes(",") ? value.slice(value.indexOf(",") + 1) : value;
  return Buffer.from(raw, "base64");
}

async function loadSource(input: {
  sourceUrl?: string;
  contentBase64?: string;
}): Promise<Uint8Array> {
  if (input.contentBase64) {
    // 4 base64 characters per 3 bytes: refuse before decoding.
    if (input.contentBase64.length * 0.75 > MAX_BASE64_BYTES + 3) {
      throw new Error(
        `File is larger than ${MAX_BASE64_BYTES} bytes, the base64 limit: pass it as sourceUrl (up to ${MAX_VIDEO_BYTES} bytes for MP4).`,
      );
    }
    return decodeBase64(input.contentBase64);
  }

  const url = new URL(input.sourceUrl!);
  if (url.protocol !== "https:") {
    throw new Error("sourceUrl must be an https URL.");
  }
  const response = await fetch(url, {
    signal: AbortSignal.timeout(SOURCE_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Fetching sourceUrl failed: ${response.status}`);
  }
  if (Number(response.headers.get("content-length") ?? 0) > MAX_VIDEO_BYTES) {
    throw new Error(`File is larger than ${MAX_VIDEO_BYTES} bytes.`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_VIDEO_BYTES) {
    throw new Error(`File is larger than ${MAX_VIDEO_BYTES} bytes.`);
  }
  return bytes;
}

/**
 * Stores a file in the File Manager, registers it in the admin's Multimedia
 * gallery (best effort: the file is stored either way), and returns its
 * vtexassets URL.
 */
export async function uploadToFileManager(
  creds: VTEXCredentials,
  bytes: Uint8Array,
  filename: string,
) {
  // Refuse what we would not store before minting a token or sending bytes.
  const file = checkUpload(filename, bytes);
  const token = await getVtexIdSessionToken(creds);

  const response = await fetch(
    buildSaveUrl(
      creds.accountName,
      file.folder,
      `${crypto.randomUUID()}.${file.ext}`,
    ),
    {
      method: "PUT",
      headers: {
        Authorization: token,
        VtexIdclientAutCookie: token,
        "Content-Type": file.contentType,
        "X-Vtex-Use-Https": "true",
      },
      body: bytes as BodyInit,
      redirect: "error",
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    },
  );
  const text = await response.text();
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `The VTEX File Manager refused this identity (${response.status}). The App Key's role needs the License Manager resource "Upload Image".`,
    );
  }
  if (!response.ok) {
    throw new Error(
      `VTEX File Manager upload failed: ${response.status} - ${text.slice(0, 300)}`,
    );
  }
  const fileUrl = parseSaveResponse(text, creds.accountName);
  const multimedia = await registerMedia(creds, token, {
    url: fileUrl,
    name: filename,
    mimetype: file.contentType,
    size: bytes.byteLength,
  });
  return { fileUrl, mimetype: file.contentType, ...multimedia };
}

export const inputSchema = z
  .object({
    filename: z
      .string()
      .min(1)
      .regex(/\.[A-Za-z0-9]+$/, "filename needs an extension, e.g. banner.jpg")
      .describe(
        "File name with extension (e.g. banner.jpg). The extension decides the type; the stored name is random.",
      ),
    sourceUrl: z
      .string()
      .url()
      .optional()
      .describe("https URL to fetch the file from. Use this or contentBase64."),
    contentBase64: z
      .string()
      .optional()
      .describe(
        "File content as base64 (a data: URL prefix is accepted). Use this or sourceUrl.",
      ),
    mimeType: z
      .string()
      .optional()
      .describe("Ignored: the type comes from the extension and the bytes."),
  })
  .refine((v) => Boolean(v.sourceUrl) !== Boolean(v.contentBase64), {
    message: "Pass exactly one of sourceUrl or contentBase64.",
  });

export const fileManagerUpload = (_env: Env) =>
  createTool({
    id: TOOL_ID,
    description:
      "Upload an image (png, jpg, gif, webp) or document (pdf, doc(x), xls(x), txt) up to 4 MB, or an MP4 video up to 30 MB (by sourceUrl; base64 stops at 15 MB), to the store's VTEX File Manager, register it in the admin's Storefront > Multimedia gallery, and return its vtexassets URL (an MP4 is served as application/octet-stream there: storefronts play it through their own /media route). Works with the connection's App Key/Token (exchanged for a VtexId session token), so no VTEX IO app is needed. The App Key's role needs the License Manager resource \"Upload Image\".",
    inputSchema,
    outputSchema: z.object({
      fileUrl: z.string(),
      mimetype: z.string(),
      registration: z
        .enum(["registered", "missing_permission", "failed"])
        .describe("Whether the file shows in the admin's Multimedia gallery."),
      mediaId: z.string().optional().describe("Its Multimedia content id."),
    }),
    execute: async ({ context, runtimeContext }) => {
      // Per-request env, see lib/tool-adapter.ts.
      const env = runtimeContext.env as Env;
      const credentials = stateCredentials(env.MESH_REQUEST_CONTEXT?.state);
      if (!credentials) {
        throw new Error(
          `${TOOL_ID} needs the connection's accountName, appKey and appToken.`,
        );
      }

      const bytes = await loadSource(context);
      return uploadToFileManager(credentials, bytes, context.filename);
    },
  });
