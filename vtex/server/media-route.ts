/**
 * Plays the videos `VTEX_FILE_MANAGER_UPLOAD` stores.
 *
 * file-manager-graphql's `uploadFile` takes no video, so the tool stores an
 * MP4's bytes as `<uuid>.txt` / `text/plain`, and vtexassets serves them back
 * as `application/octet-stream`. Browsers (iOS Safari above all) will not play
 * that, so this route serves the same bytes as `video/mp4`, passing Range
 * through so the player can seek. Only names file-manager gives and files
 * served as octet-stream or text/plain are served: this is not a general proxy.
 */

// What vtexassets answers for a stored .txt (octet-stream today, text/plain in case it ever sends the stored type).
const SERVED_AS = new Set(["application/octet-stream", "text/plain"]);
const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** file-manager's stored name: `<uuid>___<md5>`. */
const STORED_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}___[0-9a-f]{32}$/;
const ROUTE = /^\/media\/([^/]+)\/([^/]+)\.mp4$/;
const STORED_PATH =
  /^\/assets\/vtex\.file-manager-graphql\/[a-z0-9-]+\/([^/]+)\.txt$/;

export const MEDIA_PREFIX = "/media/";

const storedUrl = (account: string, name: string) =>
  `https://${account}.vtexassets.com/assets/vtex.file-manager-graphql/images/${name}.txt`;

/**
 * The playable URL of a video the tool stored, from the `fileUrl`
 * `uploadFile` returned (`https://<account>.vtexassets.com/.../<name>.txt`).
 */
export function videoRouteUrl(origin: string, fileUrl: string): string {
  const url = new URL(fileUrl);
  const account = url.hostname.replace(/\.vtexassets\.com$/, "");
  const name = STORED_PATH.exec(url.pathname)?.[1];
  if (
    url.hostname === account ||
    !ACCOUNT.test(account) ||
    !name ||
    !STORED_NAME.test(name)
  ) {
    throw new Error(`Unexpected File Manager URL for a video: ${fileUrl}`);
  }
  return `${origin}${MEDIA_PREFIX}${account}/${name}.mp4`;
}

const FORWARDED_REQUEST = [
  "range",
  "if-range",
  "if-none-match",
  "if-modified-since",
];
const FORWARDED_RESPONSE = [
  "content-length",
  "content-range",
  "etag",
  "last-modified",
];

const notFound = (status = 404) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });

export async function serveVideo(
  req: Request,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const match = ROUTE.exec(new URL(req.url).pathname);
  const [account, name] = match ? [match[1]!, match[2]!] : [];
  if (!account || !name || !ACCOUNT.test(account) || !STORED_NAME.test(name)) {
    return notFound();
  }

  const headers = new Headers();
  for (const h of FORWARDED_REQUEST) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  const upstream = await fetchImpl(storedUrl(account, name), {
    method: req.method,
    headers,
    redirect: "error",
  });

  const ok = upstream.status === 200 || upstream.status === 206;
  const stored = upstream.headers.get("content-type")?.split(";")[0]?.trim();
  if (ok && !SERVED_AS.has(stored ?? "")) {
    await upstream.body?.cancel();
    return notFound();
  }
  if (!ok && upstream.status !== 304 && upstream.status !== 416) {
    await upstream.body?.cancel();
    return notFound(upstream.status === 404 ? 404 : 502);
  }

  const out = new Headers({
    "content-type": "video/mp4",
    "accept-ranges": "bytes",
    // Stored names are content-addressed (`___<md5>`): the bytes never change.
    "cache-control": "public, max-age=31536000, immutable",
    "access-control-allow-origin": "*",
    "timing-allow-origin": "*",
    "x-content-type-options": "nosniff",
  });
  for (const h of FORWARDED_RESPONSE) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(req.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: out,
  });
}

/** The worker's public origin, read from the request that reached it. */
let origin: string | undefined;
export const setMediaOrigin = (value: string) => {
  origin = value;
};
export function mediaOrigin(): string {
  if (!origin) throw new Error("The worker's public origin is not known yet.");
  return origin;
}
