/**
 * WordPress core REST client (wp/v2) for one connection.
 *
 * Authenticates with an application password as HTTP Basic auth. Redirects
 * are never followed: a redirect would either drop the credentials or hand
 * them to another host, so it is reported instead, with the address to use.
 */
import type { Env } from "../types/env.ts";
import { readTextLimited } from "./body.ts";
import { assertSafeUrl, normalizeSiteUrl } from "./url-guard.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_MESSAGE = 300;

export interface WpCredentials {
  siteUrl: string;
  username: string;
  applicationPassword: string;
}

export function getCredentials(env: Env): WpCredentials {
  const state = env.MESH_REQUEST_CONTEXT?.state;
  const missing = (
    ["siteUrl", "username", "applicationPassword"] as const
  ).filter((key) => !state?.[key]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `WordPress connection is missing ${missing.join(", ")}. Reconnect the site so it stores the site URL, username and application password.`,
    );
  }
  return {
    siteUrl: normalizeSiteUrl(state.siteUrl),
    username: state.username.trim(),
    // WordPress shows application passwords in groups of four; spaces are ignored.
    applicationPassword: state.applicationPassword.replace(/\s+/g, ""),
  };
}

export function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf-8").toString("base64")}`;
}

/** A WordPress REST error, with WordPress's own code and message kept. */
export class WordPressError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "WordPressError";
  }
}

function hintFor(status: number, code: string, isJson: boolean): string {
  if (
    code === "application_passwords_disabled" ||
    code === "application_passwords_disabled_for_user"
  ) {
    return "Application passwords are turned off on this site (a security plugin, a filter, or the site not being served over HTTPS). Turn them back on, then reconnect.";
  }
  if (
    code === "incorrect_password" ||
    code === "invalid_username" ||
    code === "invalid_email"
  ) {
    return "WordPress rejected the username or application password; it may have been revoked. Reconnect the site to create a new one.";
  }
  if (
    code === "rest_disabled" ||
    code === "rest_login_required" ||
    code === "rest_cannot_access" ||
    code === "rest_api_disabled"
  ) {
    return "The REST API is disabled or restricted by a security plugin. Allow REST API access for this user in that plugin.";
  }
  if (
    code === "rest_not_logged_in" ||
    (status === 401 && code.startsWith("rest_"))
  ) {
    return "WordPress did not accept the credentials: the application password is wrong or was revoked (reconnect the site), or the server or a proxy strips the Authorization header.";
  }
  if (
    status === 403 &&
    (code.startsWith("rest_cannot") || code.startsWith("rest_forbidden"))
  ) {
    return "This WordPress user lacks the capability for this action. Use an account with the right role (site settings need an Administrator).";
  }
  if (code === "rest_no_route") {
    return "This REST route does not exist on this site (older WordPress, or the route is disabled).";
  }
  if (code === "rest_post_invalid_id" || code === "rest_template_not_found") {
    return "Nothing with this id exists; list the items first to get a valid id.";
  }
  if (!isJson) {
    return "The site did not answer with WordPress JSON: a firewall, CDN challenge or security plugin may be blocking /wp-json, or the site URL is wrong.";
  }
  return "";
}

function trim(text: string, max = MAX_ERROR_MESSAGE): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Builds the error for a failed WordPress response, keeping its text. */
export function toWordPressError(
  status: number,
  body: string,
  contentType: string,
): WordPressError {
  let code = "";
  let message = "";
  const isJson = contentType.includes("json");
  if (isJson) {
    try {
      const parsed = JSON.parse(body) as { code?: unknown; message?: unknown };
      code = typeof parsed.code === "string" ? parsed.code : "";
      message = typeof parsed.message === "string" ? parsed.message : "";
    } catch {
      // fall through to the raw body
    }
  }
  if (!message) message = isJson ? body : body.replace(/<[^>]+>/g, " ");
  const hint = hintFor(status, code, isJson && !!code);
  const text = `WordPress HTTP ${status}${code ? ` ${code}` : ""}: ${trim(message) || "(empty response)"}${hint ? ` Hint: ${hint}` : ""}`;
  return new WordPressError(text, status, code);
}

export interface WpResponse<T> {
  data: T;
  headers: Headers;
}

export interface RequestOptions {
  method?: "GET" | "POST" | "DELETE";
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  body?: Uint8Array | string;
  headers?: Record<string, string>;
}

export interface WpClient {
  siteUrl: string;
  /** Throws unless the site is a public HTTPS host (DNS checked once per client). */
  assertSafe(): Promise<void>;
  /** GET a public page of the site (no credentials), after {@link assertSafe}. */
  fetchPage(path: string): Promise<Response>;
  /** `route` is relative to /wp-json, e.g. "/wp/v2/pages". */
  request<T = unknown>(
    route: string,
    options?: RequestOptions,
  ): Promise<WpResponse<T>>;
}

export function createWpClient(
  credentials: WpCredentials,
  fetchImpl: typeof fetch = fetch,
  resolve?: (host: string) => Promise<string[]>,
): WpClient {
  const auth = basicAuthHeader(
    credentials.username,
    credentials.applicationPassword,
  );
  let checked: Promise<URL> | null = null;

  const buildUrl = (
    route: string,
    query: RequestOptions["query"],
    plain: boolean,
  ) => {
    const url = plain
      ? new URL(`${credentials.siteUrl}/`)
      : new URL(`${credentials.siteUrl}/wp-json${route}`);
    if (plain) url.searchParams.set("rest_route", route);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== "")
        url.searchParams.set(key, String(value));
    }
    return url;
  };

  const send = async (url: URL, options: RequestOptions) => {
    const headers: Record<string, string> = {
      Authorization: auth,
      Accept: "application/json",
      ...options.headers,
    };
    let body = options.body;
    if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.json);
    }
    return fetchImpl(url, {
      method: options.method ?? "GET",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  };

  // Every request of this client, REST or not, goes through this first.
  const assertSafe = async () => {
    checked ??= assertSafeUrl(credentials.siteUrl, "siteUrl", resolve);
    try {
      await checked;
    } catch (error) {
      checked = null;
      throw error;
    }
  };

  const call = async <T>(
    route: string,
    options: RequestOptions,
  ): Promise<WpResponse<T>> => {
    await assertSafe();

    let response = await send(buildUrl(route, options.query, false), options);
    // Sites without pretty permalinks have no /wp-json path; WordPress
    // serves the same API at ?rest_route=.
    if (
      response.status === 404 &&
      !(response.headers.get("content-type") ?? "").includes("json")
    ) {
      await response.body?.cancel().catch(() => {});
      response = await send(buildUrl(route, options.query, true), options);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location") ?? "(no location)";
      throw new WordPressError(
        `WordPress HTTP ${response.status}: the site redirected to ${trim(location, 200)}. Hint: the site address changed (www, https or a new domain); reconnect with the final address.`,
        response.status,
        "redirect",
      );
    }

    // Capped: a compressed response can decode to far more than it says.
    const text = await readTextLimited(response);
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.ok) {
      throw toWordPressError(response.status, text, contentType);
    }
    try {
      return {
        data: (text ? JSON.parse(text) : null) as T,
        headers: response.headers,
      };
    } catch {
      throw toWordPressError(response.status, text, contentType);
    }
  };

  return {
    siteUrl: credentials.siteUrl,
    assertSafe,
    async fetchPage(path: string) {
      await assertSafe();
      return fetchImpl(`${credentials.siteUrl}${path}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    },
    async request<T>(route: string, options: RequestOptions = {}) {
      try {
        return await call<T>(route, options);
      } catch (error) {
        // With application passwords turned off WordPress silently treats the
        // request as anonymous, so the error says nothing useful. The REST
        // index tells whether they are available.
        if (
          !(error instanceof WordPressError) ||
          ![400, 401, 403].includes(error.status) ||
          route === "/"
        ) {
          throw error;
        }
        const index = await call<{ authentication?: Record<string, unknown> }>(
          "/",
          {},
        ).catch(() => null);
        if (!index || index.data?.authentication?.["application-passwords"])
          throw error;
        throw new WordPressError(
          `${error.message.replace(/ Hint: .*$/, "")} Hint: ${hintFor(0, "application_passwords_disabled", true)}`,
          error.status,
          "application_passwords_disabled",
        );
      }
    },
  };
}

export function clientFromEnv(env: Env): WpClient {
  return createWpClient(getCredentials(env));
}
