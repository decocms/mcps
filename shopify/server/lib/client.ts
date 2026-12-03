/**
 * Shopify Admin GraphQL client — credential resolution, endpoint building and
 * a retrying fetch wrapper.
 *
 * Credentials come from one of four places, in priority order:
 *   1. OAuth: the connection Authorization header carries a sealed credential
 *      (`{ shop, token }`, AES-GCM) minted by the OAuth flow — both the store
 *      domain and the access token come from there.
 *   2. Client credentials: `clientId` + `clientSecret` + `storeDomain`, all
 *      three in connection state. The token is minted on demand (see
 *      client-credentials.ts) and a raw token in the header is ignored.
 *   3. Legacy token: a raw Admin API token in the Authorization header, paired
 *      with a `storeDomain` from connection state (pre-OAuth connections).
 *   4. Env vars (SHOPIFY_STORE_DOMAIN / SHOPIFY_ACCESS_TOKEN) for local dev.
 */
import {
  DEFAULT_API_VERSION,
  INITIAL_RETRY_DELAY_MS,
  MAX_RETRIES,
  REQUEST_TIMEOUT_MS,
} from "../constants.ts";
import type { ShopifyCredentials } from "../types/env.ts";
import {
  forgetClientCredentialsToken,
  getClientCredentialsToken,
  isMyshopifyDomain,
} from "./client-credentials.ts";
import {
  decryptCredential,
  getTokenSecret,
  type SealedCredential,
} from "./token.ts";

export type { ShopifyCredentials };

type CredentialSource =
  | "oauth"
  | "client_credentials"
  | "authorization"
  | "state"
  | "env"
  | "missing";

export interface ResolvedCredentials extends ShopifyCredentials {
  /** Where each credential value came from — useful for diagnosing missing config. */
  sources: {
    storeDomain: CredentialSource;
    accessToken: CredentialSource;
  };
  /** State carries only one of clientId / clientSecret: a configuration error. */
  incompleteClientCredentials?: boolean;
}

export interface MeshRequestContext {
  authorization?: string | null;
  state?: { storeDomain?: string; clientId?: string; clientSecret?: string };
}

/** Connection state is caller-supplied JSON: only a non-blank string counts. */
function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Normalize a store domain: accepts "my-store", "my-store.myshopify.com",
 * "https://my-store.myshopify.com/" or a custom domain, returns a bare host.
 */
export function normalizeStoreDomain(input: string): string {
  let domain = input.trim().replace(/^https?:\/\//i, "");
  domain = domain.replace(/\/.*$/, "").replace(/\.$/, "");
  if (domain && !domain.includes(".")) {
    domain = `${domain}.myshopify.com`;
  }
  return domain;
}

export function resolveCredentials(
  ctx: MeshRequestContext | undefined,
): ResolvedCredentials {
  const state = ctx?.state ?? {};

  const rawAuth = ctx?.authorization
    ? ctx.authorization.replace(/^Bearer\s+/i, "").trim()
    : "";

  // 1. OAuth: the Authorization header is a sealed { shop, token } credential.
  if (rawAuth) {
    const secret = getTokenSecret();
    const sealed = secret
      ? decryptCredential<SealedCredential>(rawAuth, secret)
      : null;
    if (sealed?.shop && sealed?.token) {
      return {
        storeDomain: normalizeStoreDomain(sealed.shop),
        accessToken: sealed.token,
        sources: { storeDomain: "oauth", accessToken: "oauth" },
      };
    }
  }

  // 2. Client credentials: the app's Client ID + secret mint the token, and
  //    only when both are set. A Client secret on its own is fine next to a
  //    raw token: an older app keeps its fixed token, and its secret is stored
  //    for other readers of the connection. A Client ID on its own, or a
  //    Client secret with no raw token, is a configuration error (see
  //    assertValidCredentials).
  const clientId = text(state.clientId);
  const clientSecret = text(state.clientSecret);
  const clientCredentials =
    clientId && clientSecret ? { clientId, clientSecret } : undefined;
  const incompleteClientCredentials =
    !clientCredentials && Boolean(clientId || (clientSecret && !rawAuth));

  // 3. Legacy: raw token in the header + storeDomain from state (or env).
  //    With client credentials the domain is the connection's own or nothing:
  //    a connection's secret only ever goes to the store that connection names.
  let storeDomain: { value: string; source: CredentialSource };
  if (state.storeDomain) {
    storeDomain = { value: state.storeDomain, source: "state" };
  } else if (!clientCredentials && process.env.SHOPIFY_STORE_DOMAIN) {
    storeDomain = { value: process.env.SHOPIFY_STORE_DOMAIN, source: "env" };
  } else {
    storeDomain = { value: "", source: "missing" };
  }

  let accessToken: { value: string; source: CredentialSource };
  if (clientCredentials) {
    accessToken = { value: "", source: "client_credentials" };
  } else if (rawAuth) {
    accessToken = { value: rawAuth, source: "authorization" };
  } else if (process.env.SHOPIFY_ACCESS_TOKEN) {
    accessToken = { value: process.env.SHOPIFY_ACCESS_TOKEN, source: "env" };
  } else {
    accessToken = { value: "", source: "missing" };
  }

  return {
    storeDomain: storeDomain.value
      ? normalizeStoreDomain(storeDomain.value)
      : "",
    accessToken: accessToken.value,
    sources: {
      storeDomain: storeDomain.source,
      accessToken: accessToken.source,
    },
    ...(clientCredentials ? { clientCredentials } : {}),
    ...(incompleteClientCredentials
      ? { incompleteClientCredentials: true }
      : {}),
  };
}

export function assertValidCredentials(
  creds: ResolvedCredentials,
  toolId?: string,
): void {
  const where = toolId ? ` (tool=${toolId})` : "";
  if (creds.incompleteClientCredentials) {
    throw new Error(
      `Shopify Client ID and Client secret must be set together${where} — fill in both in the connection settings. A Client secret on its own is only accepted on a connection that has an Admin API token.`,
    );
  }
  if (creds.clientCredentials) {
    if (!creds.storeDomain) {
      throw new Error(
        `Shopify storeDomain is missing${where} — set the store domain (e.g. my-store.myshopify.com) next to the Client ID and Client secret in the connection settings.`,
      );
    }
    if (!isMyshopifyDomain(creds.storeDomain)) {
      throw new Error(
        `Shopify storeDomain must be the store's myshopify.com domain${where} when connecting with a Client ID and Client secret (e.g. my-store.myshopify.com, not a custom domain).`,
      );
    }
    return;
  }
  if (!creds.storeDomain) {
    throw new Error(
      `Shopify storeDomain is missing${where} — reconnect the MCP via OAuth, or for local dev set the SHOPIFY_STORE_DOMAIN env var (e.g. my-store.myshopify.com).`,
    );
  }
  if (!creds.accessToken) {
    throw new Error(
      `Shopify access token is missing${where} — reconnect the MCP via OAuth, or for local dev set the SHOPIFY_ACCESS_TOKEN env var.`,
    );
  }
}

export function buildGraphqlUrl(creds: ShopifyCredentials): string {
  return `https://${creds.storeDomain}/admin/api/${DEFAULT_API_VERSION}/graphql.json`;
}

interface GraphqlError {
  message: string;
  extensions?: { code?: string; [key: string]: unknown };
}

interface GraphqlResponse<T> {
  data?: T;
  errors?: GraphqlError[];
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function isThrottled(errors: GraphqlError[] | undefined): boolean {
  return Boolean(errors?.some((e) => e.extensions?.code === "THROTTLED"));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoff(attempt: number): Promise<void> {
  return sleep(
    INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt) + Math.random() * 200,
  );
}

/**
 * Execute an Admin GraphQL query with timeout + retry (429/5xx/network and
 * GraphQL THROTTLED errors). Throws a descriptive error on HTTP failure or
 * when the response carries GraphQL errors.
 */
export async function shopifyGraphql<T = unknown>(
  creds: ShopifyCredentials,
  query: string,
  variables: Record<string, unknown> = {},
  toolId?: string,
): Promise<T> {
  const url = buildGraphqlUrl(creds);
  const where = toolId ? ` [tool=${toolId}]` : "";

  const minted = creds.clientCredentials;
  let accessToken = minted
    ? await getClientCredentialsToken(creds.storeDomain, minted)
    : creds.accessToken;
  let reminted = false;

  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Shopify-Access-Token": accessToken,
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      lastError =
        err instanceof Error ? err : new Error("Shopify request failed");
      if (attempt < MAX_RETRIES) {
        await backoff(attempt);
        continue;
      }
      break;
    }

    if (!response.ok) {
      // A minted token can be replaced or revoked before its 24h are up: ask
      // for a new one, exactly once and without using up a retry. A second 401
      // is a real refusal.
      if (response.status === 401 && minted && !reminted) {
        reminted = true;
        await response.body?.cancel();
        forgetClientCredentialsToken(creds.storeDomain, minted, accessToken);
        accessToken = await getClientCredentialsToken(
          creds.storeDomain,
          minted,
        );
        attempt--;
        continue;
      }
      const bodyText = await response.text();
      const tokenHint = minted
        ? " Hint: the token minted from the Client ID and Client secret was refused — check that the app is still installed on the store and has the required read scopes."
        : " Hint: check that the Admin API access token is valid and has the required read scopes.";
      const authHint =
        response.status === 401 || response.status === 403
          ? tokenHint
          : response.status === 404
            ? " Hint: a 404 usually means the store domain is wrong (expected my-store.myshopify.com)."
            : "";
      lastError = new Error(
        `Shopify API Error: ${response.status}${where} — ${bodyText.slice(0, 500)}${authHint}`,
      );
      if (attempt < MAX_RETRIES && isRetryableStatus(response.status)) {
        await backoff(attempt);
        continue;
      }
      break;
    }

    const payload = (await response.json()) as GraphqlResponse<T>;

    if (payload.errors?.length) {
      if (isThrottled(payload.errors) && attempt < MAX_RETRIES) {
        await backoff(attempt);
        continue;
      }
      const scopeHint = payload.errors.some(
        (e) => e.extensions?.code === "ACCESS_DENIED",
      )
        ? " Hint: the access token is missing a required read scope for this resource."
        : "";
      lastError = new Error(
        `Shopify GraphQL Error${where}: ${payload.errors
          .map((e) => e.message)
          .join("; ")
          .slice(0, 800)}${scopeHint}`,
      );
      break;
    }

    if (payload.data === undefined || payload.data === null) {
      lastError = new Error(`Shopify GraphQL Error${where}: empty response`);
      break;
    }

    return payload.data;
  }

  throw lastError ?? new Error("Shopify request failed");
}

/** Shape of a flattened GraphQL connection. */
export interface Page<T> {
  items: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

interface Connection<T> {
  nodes?: T[];
  edges?: { node: T; cursor?: string }[];
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
}

/** Flatten a GraphQL connection ({nodes|edges, pageInfo}) into {items, pageInfo}. */
export function flattenConnection<T = unknown>(raw: unknown): Page<T> {
  const connection = (raw ?? {}) as Connection<T>;
  const items = connection.nodes ?? connection.edges?.map((e) => e.node) ?? [];
  return {
    items,
    pageInfo: {
      hasNextPage: connection.pageInfo?.hasNextPage ?? false,
      endCursor: connection.pageInfo?.endCursor ?? null,
    },
  };
}

/**
 * Coerce a numeric/legacy id or bare handle-safe id to a Shopify GID.
 * "123" → "gid://shopify/Product/123"; existing gid:// values pass through.
 */
export function toGid(resource: string, id: string): string {
  if (id.startsWith("gid://")) return id;
  return `gid://shopify/${resource}/${id}`;
}
