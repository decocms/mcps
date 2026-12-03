/**
 * Lets a request that authenticates with a Client ID and Client secret past
 * the runtime's OAuth challenge.
 *
 * With OAuth configured, the runtime answers 401 to every `/mcp` request that
 * has no Authorization header (`tools/list` aside), before any tool runs. A
 * connection that carries its app's Client ID and Client secret has no token
 * to send: the pair travels in the connection state and the tools mint the
 * token. Without this, such a connection can't even initialize.
 *
 * Only a request whose state has the whole set — a myshopify.com store
 * domain, a Client ID and a Client secret — gets through. Everything else
 * still meets the OAuth challenge.
 */
import { isMyshopifyDomain } from "./client-credentials.ts";
import { resolveCredentials } from "./client.ts";

/** The header the runtime reads the connection state from. */
const STATE_TOKEN_HEADER = "x-mesh-token";

/**
 * The runtime only asks whether an Authorization header is present. This one
 * is never used as a token: with a Client ID and Client secret in state,
 * `resolveCredentials` ignores the header and the token is minted.
 */
const PLACEHOLDER_AUTHORIZATION = "Bearer client-credentials";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The connection state the runtime will hand to the tools for this token: the
 * token's payload, unverified, with `state` taken before `metadata.state`.
 * This must stay in step with the runtime, or a request could get past the
 * challenge on a state its tools never see. Anything unreadable is no state.
 */
export function stateFromToken(token: string | null): Record<string, unknown> {
  if (!token) return {};
  const segments = token.split(".");
  if (segments.length !== 3 || !segments[1]) return {};
  let payload: unknown;
  try {
    payload = JSON.parse(
      Buffer.from(segments[1], "base64url").toString("utf8"),
    );
  } catch {
    return {};
  }
  if (!isRecord(payload)) return {};
  const metadata = isRecord(payload.metadata) ? payload.metadata : {};
  const state = payload.state ?? metadata.state ?? {};
  return isRecord(state) ? state : {};
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** Whether the request's state has a store domain, a Client ID and a Client secret the tools can mint with. */
export function carriesClientCredentials(req: Request): boolean {
  const state = stateFromToken(req.headers.get(STATE_TOKEN_HEADER));
  const creds = resolveCredentials({
    authorization: null,
    state: {
      storeDomain: text(state.storeDomain),
      clientId: text(state.clientId),
      clientSecret: text(state.clientSecret),
    },
  });
  return (
    Boolean(creds.clientCredentials) && isMyshopifyDomain(creds.storeDomain)
  );
}

/**
 * The request to hand to the runtime: the same one, or a copy the runtime
 * won't challenge when it is a `/mcp` call with no Authorization header whose
 * state carries client credentials.
 */
export function withClientCredentialsAccess(req: Request): Request {
  if (
    req.method !== "POST" ||
    req.headers.has("Authorization") ||
    new URL(req.url).pathname !== "/mcp" ||
    !carriesClientCredentials(req)
  ) {
    return req;
  }
  const headers = new Headers(req.headers);
  headers.set("Authorization", PLACEHOLDER_AUTHORIZATION);
  return new Request(req, { headers });
}
