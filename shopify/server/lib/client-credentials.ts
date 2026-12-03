/**
 * Client credentials grant — the Admin API token of a custom app that belongs
 * to the same Shopify organization as the store.
 *
 * Apps created in the Dev Dashboard have no token to copy: the app's Client ID
 * and Client secret trade for a 24h access token, with no refresh token (ask
 * again for a new one). Shopify only grants it when the app and the store are
 * in the same organization and the app is installed on the store.
 * See https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/client-credentials-grant
 *
 * The token is kept in this process's memory only — never persisted, never
 * logged — and renewed shortly before it expires.
 */
import { createHash } from "node:crypto";
import {
  INITIAL_RETRY_DELAY_MS,
  MAX_RETRIES,
  REQUEST_TIMEOUT_MS,
} from "../constants.ts";

export interface ClientCredentials {
  clientId: string;
  clientSecret: string;
}

/** A token this close to its expiry is replaced instead of used. */
const RENEW_BEFORE_EXPIRY_MS = 5 * 60_000;
/** Shopify documents `expires_in` as always 86399; used if it is ever absent. */
const DEFAULT_EXPIRES_IN_S = 86_399;
const MAX_CACHED_TOKENS = 500;

/** `my-store.myshopify.com` — the only host the grant is sent to. */
const SHOP_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;

interface CachedToken {
  token: string;
  expiresAt: number;
}

const cache = new Map<string, CachedToken>();
const inflight = new Map<string, Promise<string>>();

export function isMyshopifyDomain(domain: string): boolean {
  return SHOP_DOMAIN_RE.test(domain);
}

/**
 * The secret is part of the key: connection state is caller-supplied, so a
 * store domain and Client ID alone must never reach a token minted with
 * someone else's secret.
 */
function cacheKey(shop: string, credentials: ClientCredentials): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        shop.toLowerCase(),
        credentials.clientId,
        credentials.clientSecret,
      ]),
    )
    .digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hintFor(status: number, body: string): string {
  if (body.includes("shop_not_permitted")) {
    return " Hint: the app and the store must belong to the same Shopify organization, and the app must be installed on the store.";
  }
  if (status === 400 || status === 401) {
    return " Hint: check the Client ID and Client secret of the app (Dev Dashboard › app › Settings).";
  }
  if (status === 404) {
    return " Hint: a 404 usually means the store domain is wrong (expected my-store.myshopify.com).";
  }
  return "";
}

async function mint(
  shop: string,
  credentials: ClientCredentials,
): Promise<{ token: string; expiresInS: number }> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let response: Response;
    try {
      response = await fetch(`https://${shop}/admin/oauth/access_token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
        }).toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // The request carries the secret: report the kind of failure, never its detail.
      const kind = err instanceof Error ? err.name : "Error";
      lastError = new Error(
        `Shopify client credentials grant failed: the token request did not complete (${kind}).`,
      );
      if (attempt < MAX_RETRIES) {
        await sleep(INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt));
        continue;
      }
      break;
    }

    if (!response.ok) {
      // Redact before cutting, so a cut can't leave half of the secret behind.
      const body = (await response.text())
        .replaceAll(credentials.clientSecret, "[redacted]")
        .slice(0, 300);
      lastError = new Error(
        `Shopify client credentials grant failed: ${response.status} — ${body}${hintFor(response.status, body)}`,
      );
      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < MAX_RETRIES) {
        await sleep(INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt));
        continue;
      }
      break;
    }

    const payload = (await response.json().catch(() => null)) as {
      access_token?: unknown;
      expires_in?: unknown;
    } | null;
    if (typeof payload?.access_token !== "string" || !payload.access_token) {
      lastError = new Error(
        "Shopify client credentials grant failed: the response carried no access token.",
      );
      break;
    }
    const expiresInS = Number(payload.expires_in);
    return {
      token: payload.access_token,
      expiresInS: expiresInS > 0 ? expiresInS : DEFAULT_EXPIRES_IN_S,
    };
  }
  throw lastError ?? new Error("Shopify client credentials grant failed");
}

/** Oldest first: a Map keeps insertion order, and a renewal re-inserts. */
function remember(key: string, entry: CachedToken, now: number): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size <= MAX_CACHED_TOKENS) return;
  for (const [k, v] of cache) {
    if (v.expiresAt <= now) cache.delete(k);
  }
  for (const k of cache.keys()) {
    if (cache.size <= MAX_CACHED_TOKENS) break;
    cache.delete(k);
  }
}

/**
 * The app's Admin API token for `shop`: the cached one while it has more than
 * five minutes left, otherwise a new one. Calls that arrive while a token is
 * being requested share that request.
 */
export async function getClientCredentialsToken(
  shop: string,
  credentials: ClientCredentials,
  now: () => number = Date.now,
): Promise<string> {
  // The request carries the secret: it only ever goes to a Shopify store host.
  if (!isMyshopifyDomain(shop)) {
    throw new Error(
      "Shopify client credentials grant needs the store's myshopify.com domain (e.g. my-store.myshopify.com).",
    );
  }
  const key = cacheKey(shop, credentials);
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now()) return hit.token;

  const pending = inflight.get(key);
  if (pending) return pending;

  const request = mint(shop, credentials)
    .then(({ token, expiresInS }) => {
      remember(
        key,
        {
          token,
          expiresAt: now() + expiresInS * 1000 - RENEW_BEFORE_EXPIRY_MS,
        },
        now(),
      );
      return token;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, request);
  return request;
}

/**
 * Forget `token` after Shopify refused it. Only that token: a call that was
 * refused late must not throw away the replacement another call already got.
 */
export function forgetClientCredentialsToken(
  shop: string,
  credentials: ClientCredentials,
  token: string,
): void {
  const key = cacheKey(shop, credentials);
  if (cache.get(key)?.token === token) cache.delete(key);
}

/** Test hook: start from an empty cache. */
export function clearClientCredentialsTokens(): void {
  cache.clear();
  inflight.clear();
}
