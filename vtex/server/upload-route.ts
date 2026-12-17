/**
 * Raw upload to the store's File Manager, for Studio's CMS.
 *
 * `VTEX_FILE_MANAGER_UPLOAD` takes the file inside its JSON arguments (base64),
 * which costs about three times the file in a 128 MB Worker. This route takes
 * the bytes as the request body instead, so a video can use file-manager's
 * whole 30 MB. It authenticates exactly like an MCP call: Studio sends the
 * same `x-mesh-token` it sends on a tools/call to this connection, and the
 * runtime puts its state in `env.MESH_REQUEST_CONTEXT` (see main.ts).
 *
 * Order of checks, so an unauthenticated caller costs nothing: method and
 * declared size, then credentials from the token only (never the Worker's
 * VTEX_* fallback), then a VtexId token mint (proves the key), and only then
 * the body is read, capped, typed by its bytes and stored.
 */
import { getVtexIdSessionToken } from "./lib/vtexid-session.ts";
import {
  MAX_VIDEO_BYTES,
  uploadToFileManager,
} from "./tools/custom/file-manager-upload.ts";
import type { Env } from "./types/env.ts";

export const UPLOAD_PATH = "/file-manager/upload";

const json = (status: number, body: unknown) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
const fail = (status: number, error: string) => json(status, { error });

/** The HTTP status for an upload error, from its message. */
function statusOf(message: string): number {
  if (/refused this identity/i.test(message)) return 403;
  if (/larger than/i.test(message)) return 413;
  if (/not accepted|does not match/i.test(message)) return 415;
  return 502;
}

/** Reads at most `max` bytes; null when the body is longer. */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  max: number,
): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function handleUpload(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  const filename = new URL(req.url).searchParams.get("filename") ?? "";
  if (!/^[^/\\]{1,200}\.[A-Za-z0-9]+$/.test(filename)) {
    return fail(400, "filename with an extension is required.");
  }
  const declared = Number(req.headers.get("content-length"));
  if (!req.body || !Number.isFinite(declared) || declared <= 0) {
    return fail(411, "Content-Length is required.");
  }
  if (declared > MAX_VIDEO_BYTES) {
    return fail(413, `File is larger than ${MAX_VIDEO_BYTES} bytes.`);
  }

  // Only what the caller's token carries: the Worker's own VTEX_* env vars
  // must never serve an anonymous request.
  const state = env.MESH_REQUEST_CONTEXT?.state as
    | { accountName?: string; appKey?: string; appToken?: string }
    | undefined;
  if (!state?.accountName || !state.appKey || !state.appToken) {
    return fail(401, "A VTEX connection token is required.");
  }
  const creds = {
    accountName: state.accountName,
    appKey: state.appKey,
    appToken: state.appToken,
  };
  try {
    await getVtexIdSessionToken(creds);
  } catch {
    await req.body.cancel();
    return fail(401, "VTEX refused the connection's App Key.");
  }

  const bytes = await readCapped(req.body, Math.min(declared, MAX_VIDEO_BYTES));
  if (!bytes) {
    return fail(413, "The body is longer than its Content-Length.");
  }
  try {
    const result = await uploadToFileManager(
      creds,
      bytes,
      filename,
      () => new URL(req.url).origin,
    );
    return json(200, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail(statusOf(message), message);
  }
}
