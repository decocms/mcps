/**
 * Hardening for the OAuth broker that `@decocms/runtime` mounts on every MCP
 * with an `oauth` config (`/authorize`, `/oauth/callback`, `/token`).
 *
 * The broker hands the MCP client a `code` that carries the upstream access
 * token, so it must only ever redirect to a callback it can vouch for, and the
 * `state`/`code` it round-trips through the browser must be tamper-proof.
 * Runtime >= 3.0.0 enforces both, but only when configured:
 *
 * - `allowedRedirectHosts`: `redirect_uri` must be https on one of these host
 *   suffixes (or http on loopback). Without it, and without a client store,
 *   the runtime rejects every `/authorize`.
 * - `stateSecret`: AES-GCM key material for `state` and `code`. Without it
 *   both stay plain base64url JSON and the code exposes the upstream token.
 *
 * Usage:
 * ```ts
 * import { oauthBrokerHardening } from "@decocms/mcps-shared/oauth-broker";
 *
 * withRuntime({
 *   oauth: { ...myOAuthConfig, ...oauthBrokerHardening() },
 * });
 * ```
 *
 * On Workers, call it lazily (per request / when building the runtime), not at
 * module scope: `process.env` is not populated at module init there.
 */

/** Studio / Mesh callback hosts that may receive the authorization code. */
export const ALLOWED_REDIRECT_HOST_SUFFIXES = ["decocms.com"] as const;

/** Env var with extra comma-separated host suffixes (self-hosted Studio). */
export const EXTRA_ALLOWED_REDIRECT_HOSTS_ENV = "EXTRA_ALLOWED_REDIRECT_HOSTS";

/** Env var with the key material that seals OAuth `state` and `code`. */
export const OAUTH_STATE_SECRET_ENV = "OAUTH_STATE_SECRET";

export const MIN_OAUTH_STATE_SECRET_LENGTH = 32;

type EnvLike = Record<string, string | undefined>;

/**
 * Normalize one EXTRA_ALLOWED_REDIRECT_HOSTS entry into a bare host suffix, or
 * `null` if it can't be trusted as one. Accepts a bare host or a full URL
 * (only the host survives). Single-label values (`com`, `localhost`) are
 * rejected: as a suffix they would open every host under them.
 */
export function normalizeRedirectHostSuffix(entry: string): string | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;

  const withScheme = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  let host: string;
  try {
    host = new URL(withScheme).hostname.toLowerCase();
  } catch {
    return null;
  }

  if (!host.includes(".")) return null;
  return host;
}

/**
 * Host suffixes accepted as the broker's downstream `redirect_uri`: the
 * built-in decocms.com plus whatever the deployment adds. Unusable entries are
 * dropped with a warning so one typo can't take OAuth down.
 */
export function resolveAllowedRedirectHosts(raw: string | undefined): string[] {
  const extras: string[] = [];
  for (const entry of (raw ?? "").split(",")) {
    if (!entry.trim()) continue;
    const host = normalizeRedirectHostSuffix(entry);
    if (!host) {
      console.warn(
        `[oauth] ignoring unusable ${EXTRA_ALLOWED_REDIRECT_HOSTS_ENV} entry: ${entry.trim()}`,
      );
      continue;
    }
    extras.push(host);
  }
  return [...new Set([...ALLOWED_REDIRECT_HOST_SUFFIXES, ...extras])];
}

/**
 * Read OAUTH_STATE_SECRET. Throws when unset or short: without it the runtime
 * silently falls back to an unsealed state and a plaintext token in `code`.
 */
export function readOAuthStateSecret(env: EnvLike = process.env): string {
  const secret = env[OAUTH_STATE_SECRET_ENV]?.trim();
  if (!secret) {
    throw new Error(
      `[oauth] ${OAUTH_STATE_SECRET_ENV} is not set. The OAuth broker refuses ` +
        `to run without it (state/code would be unsealed).\n` +
        `  kubernetes: add it to the site state secret\n` +
        `  workers:    bunx wrangler secret put ${OAUTH_STATE_SECRET_ENV}\n` +
        `  generate:   openssl rand -hex 32`,
    );
  }
  if (secret.length < MIN_OAUTH_STATE_SECRET_LENGTH) {
    throw new Error(
      `[oauth] ${OAUTH_STATE_SECRET_ENV} is too short (${secret.length} chars, ` +
        `minimum ${MIN_OAUTH_STATE_SECRET_LENGTH}). Generate one with: openssl rand -hex 32`,
    );
  }
  return secret;
}

/**
 * The `allowedRedirectHosts` + `stateSecret` pair to spread into a runtime
 * `oauth` config. Throws if OAUTH_STATE_SECRET is missing.
 */
export function oauthBrokerHardening(env: EnvLike = process.env): {
  allowedRedirectHosts: string[];
  stateSecret: string;
} {
  return {
    allowedRedirectHosts: resolveAllowedRedirectHosts(
      env[EXTRA_ALLOWED_REDIRECT_HOSTS_ENV],
    ),
    stateSecret: readOAuthStateSecret(env),
  };
}
