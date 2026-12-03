import { afterEach, describe, expect, test } from "bun:test";
import { handleRequest } from "./app.ts";
import { clearClientCredentialsTokens } from "./lib/client-credentials.ts";
import type { Env } from "./types/env.ts";

/**
 * These go through the real runtime, the way a mesh proxy reaches the MCP:
 * JSON-RPC over POST /mcp, with the connection state in the mesh token.
 */

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearClientCredentialsTokens();
});

const PAIR = {
  storeDomain: "example-store.myshopify.com",
  clientId: "client-id-123",
  clientSecret: "shpss_unit_test_secret",
};

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

const withState = (state: unknown): Record<string, string> => ({
  "x-mesh-token": `${b64({ alg: "none" })}.${b64({
    sub: "user",
    metadata: { state },
  })}.signature`,
});

function rpc(
  method: string,
  params: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return handleRequest(
    new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {} as Env,
  );
}

const INITIALIZE = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "unit-test", version: "1.0.0" },
};

const SHOP_INFO = { name: "SHOPIFY_GET_SHOP_INFO", arguments: {} };

/** The JSON-RPC message of a response, whether it came as JSON or as an event stream. */
async function message(res: Response): Promise<{
  result?: {
    isError?: boolean;
    content?: { text?: string }[];
    tools?: unknown[];
    serverInfo?: unknown;
  };
  error?: { message?: string };
}> {
  const body = await res.text();
  const data = body
    .split("\n")
    .find((line) => line.startsWith("data: "))
    ?.slice("data: ".length);
  return JSON.parse(data ?? body);
}

/** Stands in for Shopify: the token endpoint and the Admin GraphQL endpoint. */
function mockShopify(handlers: {
  grant?: (body: URLSearchParams) => Response;
  graphql?: (token: string) => Response;
}): { grants: { url: string; body: URLSearchParams }[]; tokens: string[] } {
  const seen = {
    grants: [] as { url: string; body: URLSearchParams }[],
    tokens: [] as string[],
  };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/admin/oauth/access_token")) {
      const body = new URLSearchParams(String(init?.body));
      seen.grants.push({ url, body });
      return (
        handlers.grant?.(body) ??
        Response.json({
          access_token: "minted-1",
          scope: "read_orders",
          expires_in: 86399,
        })
      );
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const token = headers["X-Shopify-Access-Token"];
    seen.tokens.push(token);
    return (
      handlers.graphql?.(token) ??
      Response.json({ data: { shop: { name: "Example Store" } } })
    );
  }) as typeof fetch;
  return seen;
}

describe("a request with no token and no client credentials", () => {
  test("still meets the OAuth challenge on initialize", async () => {
    const res = await rpc("initialize", INITIALIZE);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(
      "/.well-known/oauth-protected-resource",
    );
    expect((await message(res)).error?.message).toBe(
      "Unauthorized: Authentication required",
    );
  });

  test("is challenged whatever part of the client credentials its state has", async () => {
    for (const state of [
      {},
      { storeDomain: PAIR.storeDomain },
      { storeDomain: PAIR.storeDomain, clientId: PAIR.clientId },
      { storeDomain: PAIR.storeDomain, clientSecret: PAIR.clientSecret },
      { clientId: PAIR.clientId, clientSecret: PAIR.clientSecret },
      { ...PAIR, storeDomain: "shop.example.com" },
    ]) {
      const res = await rpc("initialize", INITIALIZE, withState(state));
      expect(res.status).toBe(401);
    }
  });

  test("never reaches a tool", async () => {
    const seen = mockShopify({});
    for (const headers of [
      {},
      withState({ storeDomain: PAIR.storeDomain }),
      withState({ storeDomain: PAIR.storeDomain, clientId: PAIR.clientId }),
    ]) {
      const res = await rpc("tools/call", SHOP_INFO, headers);
      expect(res.status).toBe(401);
    }
    expect(seen.grants).toHaveLength(0);
    expect(seen.tokens).toHaveLength(0);
  });
});

describe("a request whose state carries a Client ID, Client secret and store domain", () => {
  test("initializes without an Authorization header", async () => {
    const res = await rpc("initialize", INITIALIZE, withState(PAIR));
    expect(res.status).toBe(200);
    expect((await message(res)).result?.serverInfo).toBeDefined();
  });

  test("lists the tools", async () => {
    const res = await rpc("tools/list", {}, withState(PAIR));
    expect(res.status).toBe(200);
    expect((await message(res)).result?.tools?.length).toBeGreaterThan(0);
  });

  test("calls a tool with a token minted for the store in its state", async () => {
    const seen = mockShopify({});
    const res = await rpc("tools/call", SHOP_INFO, withState(PAIR));
    expect(res.status).toBe(200);
    const { result } = await message(res);
    expect(result?.isError).toBeFalsy();
    expect(result?.content?.[0]?.text).toContain("Example Store");

    expect(seen.grants).toHaveLength(1);
    expect(seen.grants[0].url).toBe(
      "https://example-store.myshopify.com/admin/oauth/access_token",
    );
    expect(Object.fromEntries(seen.grants[0].body)).toEqual({
      grant_type: "client_credentials",
      client_id: PAIR.clientId,
      client_secret: PAIR.clientSecret,
    });
    // The minted token goes to Shopify, never the placeholder.
    expect(seen.tokens).toEqual(["minted-1"]);
  });

  test("gets a tool error, not an OAuth challenge, when Shopify refuses the pair", async () => {
    const seen = mockShopify({
      grant: () => new Response('{"error":"invalid_client"}', { status: 401 }),
    });
    const res = await rpc("tools/call", SHOP_INFO, withState(PAIR));
    expect(res.status).toBe(200);
    const { result } = await message(res);
    expect(result?.isError).toBe(true);
    const text = JSON.stringify(result);
    expect(text).toContain("client credentials grant failed");
    expect(text).not.toContain(PAIR.clientSecret);
    expect(seen.tokens).toHaveLength(0);
  });
});

describe("a request that already has an Authorization header", () => {
  test("is handled as before: the raw token is what reaches Shopify", async () => {
    const seen = mockShopify({});
    const res = await rpc("tools/call", SHOP_INFO, {
      ...withState({ storeDomain: PAIR.storeDomain }),
      Authorization: "Bearer shpat_static",
    });
    expect(res.status).toBe(200);
    expect((await message(res)).result?.isError).toBeFalsy();
    expect(seen.grants).toHaveLength(0);
    expect(seen.tokens).toEqual(["shpat_static"]);
  });
});
