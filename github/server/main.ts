/**
 * GitHub MCP Server — Cloudflare Workers entrypoint
 *
 * OAuth proxy that exposes the full GitHub MCP toolset (30+ tools)
 * through GitHub App OAuth authentication.
 *
 * Secrets come from wrangler (exposed via process.env under nodejs_compat)
 * and are read lazily per-request because they aren't populated at module
 * init time on Workers.
 */

import type { Registry } from "@decocms/mcps-shared/registry";
import { withRuntime } from "@decocms/runtime";
import {
  exchangeCodeForToken,
  refreshAccessToken,
} from "./lib/github-client.ts";
import {
  ensureInstallationMappings,
  getInstallationStore,
} from "./lib/installation-map.ts";
import { handleProxiedRequest } from "./lib/mcp-proxy.ts";
import {
  handleRepoGrantRevokeRequest,
  handleRepoGrantTokenRequest,
} from "./lib/repo-grant.ts";
import { setRepoGrantKV } from "./lib/repo-grant-store.ts";
import {
  EXTRA_ALLOWED_REDIRECT_HOSTS_VAR,
  REPO_GRANT_REVOKE_PATH,
  REPO_GRANT_TOKEN_PATH,
  resolveAllowedRedirectHosts,
} from "./constants.ts";
import { setTriggerKV } from "./lib/trigger-store.ts";
import { getTools } from "./tools/index.ts";
import { type Env, StateSchema } from "./types/env.ts";
import { handleGitHubWebhook } from "./webhook.ts";

type Runtime = ReturnType<
  typeof withRuntime<Env, typeof StateSchema, Registry>
>;

const REQUESTED_SCOPES = "repo read:org read:user";

/**
 * Key material that seals the OAuth `state` and the authorization `code`.
 *
 * Unset, the runtime falls back to plain base64url JSON and the code carries
 * the GitHub access token in the clear, so this throws rather than silently
 * downgrading. Set it with `bunx wrangler secret put OAUTH_STATE_SECRET`
 * before deploying a build that reads it.
 *
 * Read per-call for the same reason as the credentials below.
 */
function getStateSecret(): string {
  const stateSecret = process.env.OAUTH_STATE_SECRET || "";
  if (!stateSecret) {
    throw new Error(
      "OAuth state secret not configured. " +
        "Set the OAUTH_STATE_SECRET environment variable.",
    );
  }
  return stateSecret;
}

/**
 * Lazily read OAuth credentials — on Workers, process.env isn't populated
 * at module-init time, so we must resolve per-call.
 */
function getOAuthCredentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env.GITHUB_CLIENT_ID || "";
  const clientSecret = process.env.GITHUB_CLIENT_SECRET || "";
  if (!clientId || !clientSecret) {
    throw new Error(
      "GitHub OAuth credentials not configured. " +
        "Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET environment variables.",
    );
  }
  return { clientId, clientSecret };
}

let runtimePromise: Promise<Runtime> | null = null;

async function getRuntime(): Promise<Runtime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const tools = await getTools();

      return withRuntime<Env, typeof StateSchema, Registry>({
        oauth: {
          mode: "PKCE",
          authorizationServer: "https://github.com",
          allowedRedirectHosts: resolveAllowedRedirectHosts(
            process.env[EXTRA_ALLOWED_REDIRECT_HOSTS_VAR],
          ),
          stateSecret: getStateSecret(),

          authorizationUrl: (callbackUrl) => {
            const clientId = process.env.GITHUB_CLIENT_ID || "";
            const callbackUrlObj = new URL(callbackUrl);
            const state = callbackUrlObj.searchParams.get("state");

            // Remove state from redirect_uri — pass it as a separate param
            callbackUrlObj.searchParams.delete("state");
            const redirectUri = callbackUrlObj.toString();

            const url = new URL("https://github.com/login/oauth/authorize");
            url.searchParams.set("client_id", clientId);
            url.searchParams.set("redirect_uri", redirectUri);
            url.searchParams.set("scope", REQUESTED_SCOPES);

            if (state) {
              url.searchParams.set("state", state);
            }

            return url.toString();
          },

          exchangeCode: async ({ code, redirect_uri }) => {
            const { clientId, clientSecret } = getOAuthCredentials();

            const tokenResponse = await exchangeCodeForToken(
              code,
              clientId,
              clientSecret,
              redirect_uri,
            );

            return {
              access_token: tokenResponse.access_token,
              token_type: tokenResponse.token_type,
              expires_in: tokenResponse.expires_in,
              refresh_token: tokenResponse.refresh_token,
              refresh_token_expires_in: tokenResponse.refresh_token_expires_in,
              // GitHub App user-to-server tokens don't echo `scope` — fall
              // back to the scopes we requested so the mesh can store /
              // display them per RFC 6749 §5.1.
              scope: tokenResponse.scope || REQUESTED_SCOPES,
            };
          },

          refreshToken: async (refreshToken) => {
            const { clientId, clientSecret } = getOAuthCredentials();

            const tokenResponse = await refreshAccessToken(
              refreshToken,
              clientId,
              clientSecret,
            );

            return {
              access_token: tokenResponse.access_token,
              token_type: tokenResponse.token_type,
              expires_in: tokenResponse.expires_in,
              refresh_token: tokenResponse.refresh_token,
              refresh_token_expires_in: tokenResponse.refresh_token_expires_in,
              scope: tokenResponse.scope || REQUESTED_SCOPES,
            };
          },
        },

        configuration: {
          onChange: async (env) => {
            const token = env.MESH_REQUEST_CONTEXT?.authorization;
            const connectionId = env.MESH_REQUEST_CONTEXT?.connectionId;
            if (token && connectionId) {
              const store = getInstallationStore(env.INSTALLATIONS);
              await ensureInstallationMappings(token, connectionId, store);
            }
          },
          state: StateSchema,
        },

        tools,
        prompts: [],
      });
    })().catch((err) => {
      // Reset on failure so the next request can retry (e.g. transient
      // GitHub App auth or upstream discovery failure).
      runtimePromise = null;
      throw err;
    });
  }
  return runtimePromise;
}

// Per-isolate latch so the missing-REPO_GRANTS warning logs at most once per
// cold start instead of on every request.
let warnedMissingRepoGrants = false;

/**
 * Intercept webhook and MCP resource requests before they reach runtime.fetch.
 * The Deco runtime doesn't support resources natively, so we proxy them upstream.
 */
async function handle(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // Make the KV binding visible to the trigger store's module-level
  // storage for this request.
  setTriggerKV(env.INSTALLATIONS);

  // Make the REPO_GRANTS KV binding visible to the grant store's module-level
  // singleton for this request (used by the MINT_REPO_TOKEN tool).
  setRepoGrantKV(env.REPO_GRANTS);
  if (!env.REPO_GRANTS && !warnedMissingRepoGrants) {
    warnedMissingRepoGrants = true;
    console.warn(
      "[repo-grant] REPO_GRANTS KV binding is not configured; synthetic " +
        "refresh grants will not persist and token refresh will fail. Add the " +
        "REPO_GRANTS namespace in wrangler.jsonc.",
    );
  }

  const url = new URL(req.url);

  // GitHub webhook endpoint (unauthenticated — signature-verified instead)
  if (req.method === "POST" && url.pathname === "/webhooks/github") {
    return handleGitHubWebhook(req, env, ctx);
  }

  // Synthetic repo-grant OAuth endpoints (unauthenticated — the opaque refresh
  // token is the credential). Namespaced under /repo-grant/* to stay clear of
  // the runtime's /oauth/* routes.
  if (req.method === "POST" && url.pathname === REPO_GRANT_TOKEN_PATH) {
    return handleRepoGrantTokenRequest(req, env);
  }
  if (req.method === "POST" && url.pathname === REPO_GRANT_REVOKE_PATH) {
    return handleRepoGrantRevokeRequest(req, env);
  }

  // Proxy MCP resource requests to upstream
  const authHeader = req.headers.get("authorization");
  const token = authHeader?.startsWith("Bearer ")
    ? authHeader.slice(7)
    : undefined;

  if (token && req.method === "POST" && url.pathname === "/mcp") {
    const upstreamUrl = "https://api.githubcopilot.com/mcp/";
    const proxied = await handleProxiedRequest(req.clone(), upstreamUrl, token);
    if (proxied) return proxied;
  }

  const runtime = await getRuntime();
  return runtime.fetch(
    req,
    env,
    ctx as unknown as Parameters<Runtime["fetch"]>[2],
  );
}

export default {
  fetch: handle,
};
