/**
 * Size-capped response reading.
 *
 * `Content-Length` is the compressed size and may be missing or wrong, and
 * `arrayBuffer()`/`text()` decompress the whole body before anyone can look
 * at its size. So the body is read as a stream, counting decoded bytes, and
 * reading stops at the cap.
 */

/** Largest body this MCP reads: media downloads and WordPress responses. */
export const MAX_BODY_BYTES = 25 * 1024 * 1024;

export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
    this.name = "BodyTooLargeError";
  }
}

/**
 * Reads at most `maxBytes` of the decoded body. Past the cap it throws
 * {@link BodyTooLargeError}, or with `truncate` returns the first `maxBytes`.
 * Either way the rest of the body is never read.
 */
export async function readBodyLimited(
  response: Response,
  maxBytes: number = MAX_BODY_BYTES,
  options: { truncate?: boolean } = {},
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (!options.truncate && Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new BodyTooLargeError(maxBytes);
  }
  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      await reader.cancel().catch(() => {});
      if (!options.truncate) throw new BodyTooLargeError(maxBytes);
      chunks.push(value.subarray(0, maxBytes - size));
      size = maxBytes;
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** {@link readBodyLimited}, decoded as UTF-8 text. */
export async function readTextLimited(
  response: Response,
  maxBytes: number = MAX_BODY_BYTES,
  options: { truncate?: boolean } = {},
): Promise<string> {
  return new TextDecoder().decode(
    await readBodyLimited(response, maxBytes, options),
  );
}
