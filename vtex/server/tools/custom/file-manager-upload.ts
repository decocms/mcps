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
import type { Env, VTEXCredentials } from "../../types/env.ts";

const TOOL_ID = "VTEX_FILE_MANAGER_UPLOAD";

/** Upper bound for what we buffer in the Worker; file-manager enforces its own limit. */
export const MAX_UPLOAD_BYTES = 30_000_000;
const SOURCE_FETCH_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;

export const UPLOAD_FILE_MUTATION =
  'mutation UploadFile($file: Upload!, $bucket: String) @context(provider: "vtex.file-manager-graphql") { uploadFile(file: $file, bucket: $bucket) { fileUrl mimetype encoding } }';

export function buildPrivateGraphqlUrl(accountName: string): string {
  return `https://${accountName}.myvtex.com/_v/private/graphql/v1`;
}

/**
 * GraphQL multipart request (spec: jaydenseric/graphql-multipart-request-spec),
 * the format IO's graphql-upload expects for `Upload!` variables.
 */
export function buildUploadForm(file: Blob, filename: string, bucket: string) {
  const form = new FormData();
  form.append(
    "operations",
    JSON.stringify({
      operationName: "UploadFile",
      query: UPLOAD_FILE_MUTATION,
      variables: { file: null, bucket },
    }),
  );
  form.append("map", JSON.stringify({ "0": ["variables.file"] }));
  form.append("0", file, filename);
  return form;
}

interface UploadFileResponse {
  data?: {
    uploadFile?: { fileUrl: string; mimetype: string; encoding: string } | null;
  } | null;
  errors?: { message?: string }[];
}

export function parseUploadResponse(body: UploadFileResponse) {
  if (body.errors?.length) {
    const message = body.errors.map((e) => e.message ?? "unknown").join("; ");
    throw new Error(
      `VTEX File Manager rejected the upload: ${message}. If this is an access error, check the bucket's writeAccess policy and that the App Key's role can write to the File Manager.`,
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

export async function uploadToFileManager(
  creds: VTEXCredentials,
  file: Blob,
  filename: string,
  bucket: string,
) {
  const token = await getVtexIdSessionToken(creds);
  // The token is the credential here; the App Key headers are left out on purpose.
  const headers = vtexIdAuthHeaders(creds.accountName, token);

  const response = await fetch(buildPrivateGraphqlUrl(creds.accountName), {
    method: "POST",
    headers,
    body: buildUploadForm(file, filename, bucket),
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
  return parseUploadResponse(body);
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
      "Upload a file (image, video, ...) to the store's VTEX File Manager and return its public vtexassets URL. Works with the connection's App Key/Token: they are exchanged for a VtexId session token under the hood, so no VTEX IO app is needed. The App Key needs write access to the File Manager bucket.",
    inputSchema,
    outputSchema: z.object({
      fileUrl: z.string(),
      mimetype: z.string(),
      encoding: z.string(),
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
