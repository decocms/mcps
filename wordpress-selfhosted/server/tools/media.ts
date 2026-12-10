/**
 * Media upload, from a public HTTPS URL or from base64.
 */
import { z } from "zod";
import {
  BodyTooLargeError,
  MAX_BODY_BYTES as MAX_BYTES,
  readBodyLimited,
} from "../lib/body.ts";
import { createWpTool } from "../lib/tool.ts";
import { assertSafeUrl } from "../lib/url-guard.ts";

interface WpMedia {
  id: number;
  source_url?: string;
  link?: string;
  mime_type?: string;
  alt_text?: string;
}

function fileNameFrom(url: URL, mimeType: string): string {
  const encoded = url.pathname.split("/").pop() ?? "";
  let last = encoded;
  try {
    last = decodeURIComponent(encoded);
  } catch {
    // Malformed escapes such as %zz: keep the name as it is.
  }
  if (/\.[a-z0-9]{2,5}$/i.test(last)) return last;
  const extension = mimeType.split("/")[1]?.split(/[+;]/)[0] || "bin";
  return `${last || "upload"}.${extension}`;
}

/** Downloads a public HTTPS file, refusing private hosts, redirects and oversized bodies. */
async function download(
  raw: string,
): Promise<{ bytes: Uint8Array; mimeType: string; fileName: string }> {
  const url = await assertSafeUrl(raw, "Media URL");
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(
      `Media URL redirected to ${response.headers.get("location") ?? "(no location)"}; pass the final URL.`,
    );
  }
  if (!response.ok)
    throw new Error(
      `Could not download the media URL: HTTP ${response.status}.`,
    );
  // Counts decoded bytes and stops at the cap: a small gzip body can expand
  // far past it, and Content-Length only gives the compressed size.
  const bytes = await readBodyLimited(response, MAX_BYTES).catch((error) => {
    if (error instanceof BodyTooLargeError) {
      throw new Error(`Media is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
    }
    throw error;
  });
  const mimeType = (
    response.headers.get("content-type") ?? "application/octet-stream"
  )
    .split(";")[0]
    .trim();
  return { bytes, mimeType, fileName: fileNameFrom(url, mimeType) };
}

export const uploadMediaTool = createWpTool({
  id: "WORDPRESS_UPLOAD_MEDIA",
  description:
    "Upload an image or file to the media library, from a public HTTPS URL or from base64 data. Returns the media id (for featured images) and its public URL (for use in content).",
  inputSchema: z.object({
    url: z
      .string()
      .optional()
      .describe("Public HTTPS URL to download the file from"),
    base64: z
      .string()
      .optional()
      .describe("File contents as base64 (instead of url)"),
    fileName: z
      .string()
      .optional()
      .describe(
        "File name with extension, e.g. banner.jpg. Required with base64; defaults to the URL's name",
      ),
    mimeType: z
      .string()
      .optional()
      .describe("MIME type, e.g. image/jpeg. Required with base64"),
    altText: z.string().optional().describe("Alternative text for the image"),
    title: z.string().optional().describe("Media title"),
  }),
  annotations: { readOnlyHint: false },
  handler: async (input, client) => {
    if (!!input.url === !!input.base64)
      throw new Error("Pass either url or base64.");
    let file: { bytes: Uint8Array; mimeType: string; fileName: string };
    if (input.url) {
      file = await download(input.url);
    } else {
      if (!input.fileName || !input.mimeType) {
        throw new Error("fileName and mimeType are required with base64.");
      }
      const bytes = Uint8Array.from(
        Buffer.from(input.base64!.replace(/^data:[^,]*,/, ""), "base64"),
      );
      if (bytes.byteLength === 0)
        throw new Error("base64 decoded to an empty file.");
      if (bytes.byteLength > MAX_BYTES)
        throw new Error(`Media is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
      file = { bytes, mimeType: input.mimeType, fileName: input.fileName };
    }
    const fileName = input.fileName ?? file.fileName;
    // Header values must be ASCII: drop accents (ção → cao), replace the rest.
    const asciiName = fileName
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\x20-\x7e]|["\\/]/g, "_");

    let { data } = await client.request<WpMedia>("/wp/v2/media", {
      method: "POST",
      body: file.bytes,
      headers: {
        "Content-Type": input.mimeType ?? file.mimeType,
        "Content-Disposition": `attachment; filename="${asciiName}"`,
      },
    });
    if (input.altText !== undefined || input.title !== undefined) {
      data = (
        await client.request<WpMedia>(`/wp/v2/media/${data.id}`, {
          method: "POST",
          json: {
            ...(input.altText !== undefined ? { alt_text: input.altText } : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
          },
        })
      ).data;
    }
    return {
      id: data.id,
      url: data.source_url ?? null,
      link: data.link ?? null,
      mimeType: data.mime_type ?? null,
      altText: data.alt_text ?? null,
    };
  },
});

export const mediaTools = [uploadMediaTool];
