/**
 * Upload a file to the store's VTEX File Manager.
 *
 * `vtex.file-manager-graphql` `uploadFile` ignores the `X-VTEX-API-AppKey` /
 * `X-VTEX-API-AppToken` headers: it reads the caller from the
 * `VtexIdclientAutCookie` and lets file-manager check it against the bucket's
 * `writeAccess`. So we exchange the connection's App Key/Token for a VtexId
 * session token (`lib/vtexid-session.ts`) and send the file as a GraphQL
 * multipart upload with that token. No VTEX IO app has to be installed.
 */
import { createTool } from "@decocms/runtime/tools";
import { z } from "zod";
import {
  assertValidCredentials,
  resolveCredentials,
} from "../../lib/client-factory.ts";
import {
  getVtexIdSessionToken,
  vtexIdAuthHeaders,
} from "../../lib/vtexid-session.ts";
import { mediaOrigin, videoRouteUrl } from "../../media-route.ts";
import type { Env, VTEXCredentials } from "../../types/env.ts";

const TOOL_ID = "VTEX_FILE_MANAGER_UPLOAD";

/**
 * file-manager-graphql cuts every upload at 4 * 1e6 bytes (`maxFileSizeMB`:
 * 4); anything larger fails there, so it is refused here before buffering.
 */
export const MAX_UPLOAD_BYTES = 4_000_000;
const SOURCE_FETCH_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;

/**
 * The only extensions `uploadFile` takes, each with the one Content-Type it
 * must come with (file-manager-graphql `isValidFileFormat`). It answers
 * "Invalid file format" for anything else; an MP4 goes as text/plain (see
 * uploadToFileManager).
 */
export const ACCEPTED_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  txt: "text/plain",
};

/**
 * The file name and Content-Type `uploadFile` will accept for this file, or a
 * clear error before any request. The extension is lowercased (the app checks
 * it case-sensitively, so `banner.PNG` would be refused) and the Content-Type
 * comes from the extension, since the app requires that exact pair.
 */
export function acceptedUpload(filename: string, contentType?: string) {
  const dot = filename.lastIndexOf(".");
  const extension = filename.slice(dot + 1).toLowerCase();
  const expected = ACCEPTED_TYPES[extension];
  const declared = contentType?.split(";")[0]?.trim().toLowerCase();
  if (!expected) {
    const kind = declared?.startsWith("video/") ? "Video" : `".${extension}"`;
    throw new Error(
      `${kind} is not accepted by the VTEX File Manager (uploadFile takes only ${Object.keys(ACCEPTED_TYPES).join(", ")}; video only as MP4).`,
    );
  }
  if (
    declared &&
    declared !== "application/octet-stream" &&
    declared !== expected
  ) {
    throw new Error(
      `Content-Type ${declared} does not match ".${extension}" (VTEX File Manager expects ${expected}).`,
    );
  }
  return {
    filename: `${filename.slice(0, dot)}.${extension}`,
    contentType: expected,
  };
}

export const UPLOAD_FILE_MUTATION =
  'mutation UploadFile($file: Upload!, $bucket: String) @context(provider: "vtex.file-manager-graphql") { uploadFile(file: $file, bucket: $bucket) { fileUrl mimetype encoding } }';

export function buildPrivateGraphqlUrl(accountName: string): string {
  return `https://${accountName}.myvtex.com/_v/private/graphql/v1`;
}

/**
 * GraphQL multipart request (spec: jaydenseric/graphql-multipart-request-spec),
 * the format IO's graphql-upload expects for `Upload!` variables. Written by
 * hand, not with FormData: file-manager-graphql compares the part's
 * Content-Type exactly, and some runtimes (Bun) send `text/plain` as
 * `text/plain;charset=utf-8`.
 */
export function buildUploadBody(
  file: Blob,
  filename: string,
  contentType: string,
  bucket: string,
) {
  const boundary = `----vtex-mcp-${crypto.randomUUID()}`;
  const field = (name: string, value: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const body = new Blob([
    field(
      "operations",
      JSON.stringify({
        operationName: "UploadFile",
        query: UPLOAD_FILE_MUTATION,
        variables: { file: null, bucket },
      }),
    ),
    field("map", JSON.stringify({ "0": ["variables.file"] })),
    `--${boundary}\r\nContent-Disposition: form-data; name="0"; filename="${filename.replace(/["\r\n]/g, "_")}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    file,
    `\r\n--${boundary}--\r\n`,
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

interface UploadFileResponse {
  data?: {
    uploadFile?: { fileUrl: string; mimetype: string; encoding: string } | null;
  } | null;
  errors?: {
    message?: string;
    extensions?: {
      status?: number;
      exception?: { status?: number; response?: { status?: number } };
    };
  }[];
}

/** The HTTP status file-manager answered with, from the GraphQL error's extensions. */
function upstreamStatus(error: NonNullable<UploadFileResponse["errors"]>[0]) {
  const ext = error.extensions;
  return (
    ext?.status ?? ext?.exception?.status ?? ext?.exception?.response?.status
  );
}

export function parseUploadResponse(body: UploadFileResponse) {
  if (body.errors?.length) {
    const message = body.errors
      .map((e) => {
        const status = upstreamStatus(e);
        return status ? `${e.message ?? "unknown"} (${status})` : e.message;
      })
      .join("; ");
    // A write the bucket's policy refuses comes back as a generic "Fail to
    // save file". An Admin user's VtexId token passes the default `images`
    // policy; an App Key token only does when its role is allowed to write.
    const accessHint = /fail to save file|40[13]/i.test(message)
      ? " The File Manager refused this identity: the App Key's role must be allowed to write to the bucket (its writeAccess policy)."
      : "";
    throw new Error(
      `VTEX File Manager rejected the upload: ${message}.${accessHint}`,
    );
  }
  const file = body.data?.uploadFile;
  if (!file?.fileUrl) {
    throw new Error("VTEX File Manager returned no fileUrl for the upload.");
  }
  return file;
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const raw = value.includes(",") ? value.slice(value.indexOf(",") + 1) : value;
  const binary = atob(raw);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function loadSource(input: {
  sourceUrl?: string;
  contentBase64?: string;
  mimeType?: string;
}): Promise<Blob> {
  if (input.contentBase64) {
    const bytes = decodeBase64(input.contentBase64);
    if (bytes.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error(`File is larger than ${MAX_UPLOAD_BYTES} bytes.`);
    }
    return new Blob([bytes], {
      type: input.mimeType ?? "application/octet-stream",
    });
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
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_UPLOAD_BYTES) {
    throw new Error(`File is larger than ${MAX_UPLOAD_BYTES} bytes.`);
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error(`File is larger than ${MAX_UPLOAD_BYTES} bytes.`);
  }
  return new Blob([buffer], {
    type:
      input.mimeType ??
      response.headers.get("content-type") ??
      "application/octet-stream",
  });
}

const isVideoUpload = (filename: string, contentType?: string) =>
  /\.mp4$/i.test(filename) ||
  contentType?.split(";")[0]?.trim().toLowerCase() === "video/mp4";

/** An MP4 opens with an `ftyp` box: its type sits at bytes 4 to 8. */
export async function isMp4(file: Blob): Promise<boolean> {
  const head = new Uint8Array(await file.slice(4, 8).arrayBuffer());
  return String.fromCharCode(...head) === "ftyp";
}

/**
 * Stores a file through `uploadFile`. An MP4, which `uploadFile` does not
 * take, is stored as `text/plain` and comes back as the worker's
 * `/media/...mp4` URL, which plays it as `video/mp4` (see media-route.ts).
 */
export async function uploadToFileManager(
  creds: VTEXCredentials,
  file: Blob,
  filename: string,
  bucket: string,
  origin: () => string = mediaOrigin,
) {
  // Refuse what uploadFile would refuse before minting a token or sending bytes.
  const video = isVideoUpload(filename, file.type);
  if (video && !(await isMp4(file))) {
    throw new Error("Only MP4 video is accepted, and this file is not an MP4.");
  }
  const accepted = video
    ? { filename: "video.txt", contentType: "text/plain" }
    : acceptedUpload(filename, file.type);
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(
      `File is larger than ${MAX_UPLOAD_BYTES} bytes, the VTEX File Manager upload limit.`,
    );
  }

  const token = await getVtexIdSessionToken(creds);
  // The token is the credential here; the App Key headers are left out on purpose.
  const headers = vtexIdAuthHeaders(creds.accountName, token);
  // The part carries the exact Content-Type the extension maps to.
  const upload = buildUploadBody(
    file,
    accepted.filename,
    accepted.contentType,
    bucket,
  );

  const response = await fetch(buildPrivateGraphqlUrl(creds.accountName), {
    method: "POST",
    headers: { ...headers, "Content-Type": upload.contentType },
    body: upload.body,
    redirect: "error",
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });

  const text = await response.text();
  let body: UploadFileResponse;
  try {
    body = JSON.parse(text) as UploadFileResponse;
  } catch {
    throw new Error(
      `VTEX File Manager upload failed: ${response.status} - ${text.slice(0, 500)}`,
    );
  }
  if (!response.ok && !body.errors?.length) {
    throw new Error(
      `VTEX File Manager upload failed: ${response.status} - ${text.slice(0, 500)}`,
    );
  }
  const stored = parseUploadResponse(body);
  return video
    ? {
        ...stored,
        fileUrl: videoRouteUrl(origin(), stored.fileUrl),
        mimetype: "video/mp4",
        storedUrl: stored.fileUrl,
      }
    : stored;
}

export const inputSchema = z
  .object({
    filename: z
      .string()
      .min(1)
      .regex(/\.[A-Za-z0-9]+$/, "filename needs an extension, e.g. banner.jpg")
      .describe(
        "File name with extension (e.g. banner.jpg). File Manager derives the extension from it.",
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
      .describe(
        "Content type, e.g. image/jpeg. Defaults to the sourceUrl response's Content-Type.",
      ),
    bucket: z
      .string()
      .default("images")
      .describe('File Manager bucket. Defaults to "images".'),
  })
  .refine((v) => Boolean(v.sourceUrl) !== Boolean(v.contentBase64), {
    message: "Pass exactly one of sourceUrl or contentBase64.",
  });

export const fileManagerUpload = (_env: Env) =>
  createTool({
    id: TOOL_ID,
    description:
      "Upload an image (png, jpg, gif, webp, svg), an MP4 video or a document (pdf, doc(x), xls(x), txt) up to 4 MB to the store's VTEX File Manager and return its public URL: vtexassets for an image or document; for an MP4, this server's /media route, which serves it as video/mp4 with Range support (the File Manager does not take video, so it is stored as text/plain). Works with the connection's App Key/Token: they are exchanged for a VtexId session token under the hood, so no VTEX IO app is needed. The App Key's role must be allowed to write to the bucket.",
    inputSchema,
    outputSchema: z.object({
      fileUrl: z.string(),
      mimetype: z.string(),
      encoding: z.string(),
      storedUrl: z
        .string()
        .optional()
        .describe("For an MP4: where the File Manager stores its bytes."),
    }),
    execute: async ({ context, runtimeContext }) => {
      // Per-request env, see lib/tool-adapter.ts.
      const env = runtimeContext.env as Env;
      const credentials = resolveCredentials(env.MESH_REQUEST_CONTEXT?.state);
      assertValidCredentials(credentials, TOOL_ID);

      const file = await loadSource(context);
      return uploadToFileManager(
        credentials,
        file,
        context.filename,
        context.bucket,
      );
    },
  });
