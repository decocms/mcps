import { describe, expect, it } from "bun:test";
import type { Env } from "../types/env.ts";
import {
  basicAuthHeader,
  createWpClient,
  getCredentials,
  toWordPressError,
  WordPressError,
} from "./wp.ts";

const publicDns = async () => ["93.184.216.34"];

const credentials = {
  siteUrl: "https://example.com",
  username: "editor",
  applicationPassword: "abcdABCD1234efghEFGH5678",
};

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(...responses: Array<() => Response>) {
  const calls: Call[] = [];
  const fn = (async (url: URL | string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return next();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const json =
  (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json; charset=UTF-8",
        ...headers,
      },
    });

describe("credentials", () => {
  it("builds HTTP Basic auth from username and application password", () => {
    expect(basicAuthHeader("editor", "abcd")).toBe(
      `Basic ${btoa("editor:abcd")}`,
    );
    expect(basicAuthHeader("josé", "pw")).toBe(
      `Basic ${Buffer.from("josé:pw").toString("base64")}`,
    );
  });

  it("reads the connection state and drops the spaces WordPress shows in passwords", () => {
    const env = {
      MESH_REQUEST_CONTEXT: {
        state: {
          siteUrl: "https://example.com/",
          username: " editor ",
          applicationPassword: "abcd ABCD 1234 efgh EFGH 5678",
        },
      },
    } as unknown as Env;
    expect(getCredentials(env)).toEqual(credentials);
  });

  it("names the missing fields", () => {
    const env = {
      MESH_REQUEST_CONTEXT: { state: { siteUrl: "https://example.com" } },
    } as unknown as Env;
    expect(() => getCredentials(env)).toThrow(/username, applicationPassword/);
  });

  it("refuses an http site address before any request", () => {
    const env = {
      MESH_REQUEST_CONTEXT: {
        state: { ...credentials, siteUrl: "http://example.com" },
      },
    } as unknown as Env;
    expect(() => getCredentials(env)).toThrow(/https/);
  });
});

describe("createWpClient", () => {
  it("sends Basic auth to <site>/wp-json and never follows redirects", async () => {
    const { fn, calls } = fakeFetch(
      json([{ id: 1 }], 200, { "x-wp-total": "1" }),
    );
    const client = createWpClient(credentials, fn, publicDns);
    const { data, headers } = await client.request("/wp/v2/pages", {
      query: { context: "edit", search: undefined },
    });
    expect(data).toEqual([{ id: 1 }]);
    expect(headers.get("x-wp-total")).toBe("1");
    expect(calls[0].url).toBe(
      "https://example.com/wp-json/wp/v2/pages?context=edit",
    );
    expect(
      (calls[0].init.headers as Record<string, string>).Authorization,
    ).toBe(
      basicAuthHeader(credentials.username, credentials.applicationPassword),
    );
    expect(calls[0].init.redirect).toBe("manual");
  });

  it("falls back to ?rest_route= when /wp-json is not routed", async () => {
    const { fn, calls } = fakeFetch(
      () =>
        new Response("<html>Not found</html>", {
          status: 404,
          headers: { "content-type": "text/html" },
        }),
      json({ id: 2 }),
    );
    const client = createWpClient(credentials, fn, publicDns);
    await client.request("/wp/v2/pages/2", { query: { context: "edit" } });
    expect(calls[1].url).toBe(
      "https://example.com/?rest_route=%2Fwp%2Fv2%2Fpages%2F2&context=edit",
    );
  });

  it("reports a redirect instead of sending the credentials elsewhere", async () => {
    const { fn, calls } = fakeFetch(
      () =>
        new Response(null, {
          status: 301,
          headers: { location: "https://www.example.com/wp-json/" },
        }),
    );
    const client = createWpClient(credentials, fn, publicDns);
    await expect(client.request("/")).rejects.toThrow(
      /redirected to https:\/\/www\.example\.com/,
    );
    expect(calls).toHaveLength(1);
  });

  it("refuses a site whose name resolves to a private address, without calling it", async () => {
    const { fn, calls } = fakeFetch(json({}));
    const client = createWpClient(credentials, fn, async () => ["127.0.0.1"]);
    await expect(client.request("/")).rejects.toThrow(/private address/);
    expect(calls).toHaveLength(0);
  });

  it("explains a 401 caused by application passwords being turned off", async () => {
    const { fn } = fakeFetch(
      json(
        {
          code: "rest_not_logged_in",
          message: "You are not currently logged in.",
          data: { status: 401 },
        },
        401,
      ),
      json({ name: "Site", authentication: [] }),
    );
    const client = createWpClient(credentials, fn, publicDns);
    const error = await client.request("/wp/v2/users/me").catch((e) => e);
    expect(error).toBeInstanceOf(WordPressError);
    expect(error.code).toBe("application_passwords_disabled");
    expect(error.message).toContain("You are not currently logged in.");
    expect(error.message).toContain("Application passwords are turned off");
  });

  it("keeps a 401 as a credentials problem when application passwords are on", async () => {
    const { fn } = fakeFetch(
      json(
        {
          code: "rest_not_logged_in",
          message: "You are not currently logged in.",
          data: { status: 401 },
        },
        401,
      ),
      json({
        name: "Site",
        authentication: { "application-passwords": { endpoints: {} } },
      }),
    );
    const client = createWpClient(credentials, fn, publicDns);
    const error = await client.request("/wp/v2/users/me").catch((e) => e);
    expect(error.code).toBe("rest_not_logged_in");
    expect(error.message).toContain("wrong or was revoked");
  });
});

describe("toWordPressError", () => {
  const html = "text/html; charset=UTF-8";
  const wpJson = "application/json; charset=UTF-8";
  const body = (code: string, message: string) =>
    JSON.stringify({ code, message, data: {} });

  it("keeps WordPress's code and message and adds a one-line hint", () => {
    const error = toWordPressError(
      403,
      body("rest_forbidden", "Sorry, you are not allowed to do that."),
      wpJson,
    );
    expect(error.message).toBe(
      "WordPress HTTP 403 rest_forbidden: Sorry, you are not allowed to do that. Hint: This WordPress user lacks the capability for this action. Use an account with the right role (site settings need an Administrator).",
    );
  });

  it("maps the usual failures to their hints", () => {
    expect(
      toWordPressError(403, body("rest_cannot_edit", "x"), wpJson).message,
    ).toContain("lacks the capability");
    expect(
      toWordPressError(401, body("incorrect_password", "x"), wpJson).message,
    ).toContain("Reconnect the site");
    expect(
      toWordPressError(401, body("application_passwords_disabled", "x"), wpJson)
        .message,
    ).toContain("Application passwords are turned off");
    expect(
      toWordPressError(403, body("rest_disabled", "x"), wpJson).message,
    ).toContain("security plugin");
    expect(
      toWordPressError(401, body("rest_login_required", "x"), wpJson).message,
    ).toContain("security plugin");
    expect(
      toWordPressError(404, body("rest_no_route", "x"), wpJson).message,
    ).toContain("route does not exist");
    expect(
      toWordPressError(
        404,
        body("rest_post_invalid_id", "Invalid post ID."),
        wpJson,
      ).message,
    ).toContain("list the items first");
  });

  it("strips HTML from a firewall page and trims long messages", () => {
    const error = toWordPressError(
      403,
      `<html><body><h1>Access denied</h1>${"x".repeat(1000)}</body></html>`,
      html,
    );
    expect(error.message.startsWith("WordPress HTTP 403: Access denied")).toBe(
      true,
    );
    expect(error.message).toContain("firewall");
    expect(error.message.length).toBeLessThan(600);
  });
});
