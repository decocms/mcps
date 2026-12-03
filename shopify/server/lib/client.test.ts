import { afterEach, describe, expect, test } from "bun:test";
import {
  assertValidCredentials,
  buildGraphqlUrl,
  flattenConnection,
  normalizeStoreDomain,
  resolveCredentials,
  shopifyGraphql,
  toGid,
} from "./client.ts";
import { clearClientCredentialsTokens } from "./client-credentials.ts";
import { encryptCredential } from "./token.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearClientCredentialsTokens();
  delete process.env.SHOPIFY_STORE_DOMAIN;
  delete process.env.SHOPIFY_ACCESS_TOKEN;
  delete process.env.SHOPIFY_TOKEN_SECRET;
});

describe("normalizeStoreDomain", () => {
  test("keeps a full myshopify domain", () => {
    expect(normalizeStoreDomain("my-store.myshopify.com")).toBe(
      "my-store.myshopify.com",
    );
  });

  test("strips protocol and path", () => {
    expect(normalizeStoreDomain("https://my-store.myshopify.com/admin")).toBe(
      "my-store.myshopify.com",
    );
  });

  test("expands a bare store name", () => {
    expect(normalizeStoreDomain("my-store")).toBe("my-store.myshopify.com");
  });

  test("keeps custom domains", () => {
    expect(normalizeStoreDomain("shop.example.com")).toBe("shop.example.com");
  });
});

describe("resolveCredentials", () => {
  test("opens a sealed OAuth credential from the authorization header", () => {
    process.env.SHOPIFY_TOKEN_SECRET = "unit-test-secret";
    const sealed = encryptCredential(
      { shop: "oauth-store.myshopify.com", token: "shpat_oauth" },
      "unit-test-secret",
    );
    const creds = resolveCredentials({ authorization: `Bearer ${sealed}` });
    expect(creds.storeDomain).toBe("oauth-store.myshopify.com");
    expect(creds.accessToken).toBe("shpat_oauth");
    expect(creds.sources).toEqual({
      storeDomain: "oauth",
      accessToken: "oauth",
    });
  });

  test("falls back to legacy raw token when the header isn't a sealed credential", () => {
    process.env.SHOPIFY_TOKEN_SECRET = "unit-test-secret";
    const creds = resolveCredentials({
      authorization: "Bearer shpat_legacy",
      state: { storeDomain: "legacy-store.myshopify.com" },
    });
    expect(creds.accessToken).toBe("shpat_legacy");
    expect(creds.storeDomain).toBe("legacy-store.myshopify.com");
    expect(creds.sources).toEqual({
      storeDomain: "state",
      accessToken: "authorization",
    });
  });

  test("reads token from authorization (strips Bearer) and domain from state", () => {
    const creds = resolveCredentials({
      authorization: "Bearer shpat_abc123",
      state: { storeDomain: "my-store" },
    });
    expect(creds.accessToken).toBe("shpat_abc123");
    expect(creds.storeDomain).toBe("my-store.myshopify.com");
    expect(creds.sources).toEqual({
      storeDomain: "state",
      accessToken: "authorization",
    });
  });

  test("accepts a raw token without Bearer prefix", () => {
    const creds = resolveCredentials({
      authorization: "shpat_raw",
      state: { storeDomain: "my-store.myshopify.com" },
    });
    expect(creds.accessToken).toBe("shpat_raw");
  });

  test("falls back to env vars", () => {
    process.env.SHOPIFY_STORE_DOMAIN = "env-store.myshopify.com";
    process.env.SHOPIFY_ACCESS_TOKEN = "shpat_env";
    const creds = resolveCredentials(undefined);
    expect(creds.storeDomain).toBe("env-store.myshopify.com");
    expect(creds.accessToken).toBe("shpat_env");
    expect(creds.sources).toEqual({
      storeDomain: "env",
      accessToken: "env",
    });
  });

  test("state overrides env for domain; authorization overrides env for token", () => {
    process.env.SHOPIFY_STORE_DOMAIN = "env-store.myshopify.com";
    process.env.SHOPIFY_ACCESS_TOKEN = "shpat_env";
    const creds = resolveCredentials({
      authorization: "Bearer shpat_conn",
      state: { storeDomain: "state-store.myshopify.com" },
    });
    expect(creds.storeDomain).toBe("state-store.myshopify.com");
    expect(creds.accessToken).toBe("shpat_conn");
  });

  test("handles null authorization", () => {
    const creds = resolveCredentials({
      authorization: null,
      state: { storeDomain: "my-store" },
    });
    expect(creds.accessToken).toBe("");
    expect(creds.sources.accessToken).toBe("missing");
  });

  test("uses a Client ID and Client secret from state and ignores a raw header token", () => {
    const creds = resolveCredentials({
      authorization: "Bearer shpat_static",
      state: {
        storeDomain: "example-store",
        clientId: " client-id-123 ",
        clientSecret: " shpss_unit_test_secret ",
      },
    });
    expect(creds.storeDomain).toBe("example-store.myshopify.com");
    expect(creds.accessToken).toBe("");
    expect(creds.clientCredentials).toEqual({
      clientId: "client-id-123",
      clientSecret: "shpss_unit_test_secret",
    });
    expect(creds.sources).toEqual({
      storeDomain: "state",
      accessToken: "client_credentials",
    });
    expect(creds.incompleteClientCredentials).toBeUndefined();
  });

  test("a sealed OAuth credential wins over a Client ID and Client secret in state", () => {
    process.env.SHOPIFY_TOKEN_SECRET = "unit-test-secret";
    const sealed = encryptCredential(
      { shop: "oauth-store.myshopify.com", token: "shpat_oauth" },
      "unit-test-secret",
    );
    const creds = resolveCredentials({
      authorization: `Bearer ${sealed}`,
      state: {
        storeDomain: "example-store.myshopify.com",
        clientId: "client-id-123",
        clientSecret: "shpss_unit_test_secret",
      },
    });
    expect(creds.storeDomain).toBe("oauth-store.myshopify.com");
    expect(creds.accessToken).toBe("shpat_oauth");
    expect(creds.clientCredentials).toBeUndefined();
  });

  test("keeps the raw-token path when the client fields are absent, blank or not strings", () => {
    for (const fields of [
      {},
      { clientId: "", clientSecret: "   " },
      { clientId: 123, clientSecret: null },
    ]) {
      const creds = resolveCredentials({
        authorization: "Bearer shpat_static",
        state: { storeDomain: "example-store.myshopify.com", ...fields } as {
          storeDomain: string;
        },
      });
      expect(creds.accessToken).toBe("shpat_static");
      expect(creds.sources.accessToken).toBe("authorization");
      expect(creds.clientCredentials).toBeUndefined();
      expect(creds.incompleteClientCredentials).toBeUndefined();
    }
  });

  test("a Client secret alone next to a raw token uses the raw token", () => {
    const creds = resolveCredentials({
      authorization: "Bearer shpat_static",
      state: {
        storeDomain: "example-store.myshopify.com",
        clientSecret: "shpss_unit_test_secret",
      },
    });
    expect(creds.accessToken).toBe("shpat_static");
    expect(creds.sources).toEqual({
      storeDomain: "state",
      accessToken: "authorization",
    });
    expect(creds.clientCredentials).toBeUndefined();
    expect(creds.incompleteClientCredentials).toBeUndefined();
  });

  test("flags a Client ID alone, with or without a raw token", () => {
    for (const authorization of ["Bearer shpat_static", null]) {
      const creds = resolveCredentials({
        authorization,
        state: {
          storeDomain: "example-store.myshopify.com",
          clientId: "client-id-123",
        },
      });
      expect(creds.incompleteClientCredentials).toBe(true);
      expect(creds.clientCredentials).toBeUndefined();
    }
  });

  test("flags a Client secret alone when there is no raw token", () => {
    const creds = resolveCredentials({
      state: {
        storeDomain: "example-store.myshopify.com",
        clientSecret: "shpss_unit_test_secret",
      },
    });
    expect(creds.incompleteClientCredentials).toBe(true);
    expect(creds.clientCredentials).toBeUndefined();
  });

  test("with a Client ID and Client secret the store domain only comes from state", () => {
    process.env.SHOPIFY_STORE_DOMAIN = "env-store.myshopify.com";
    const creds = resolveCredentials({
      state: {
        clientId: "client-id-123",
        clientSecret: "shpss_unit_test_secret",
      },
    });
    expect(creds.storeDomain).toBe("");
    expect(creds.sources).toEqual({
      storeDomain: "missing",
      accessToken: "client_credentials",
    });
    expect(creds.clientCredentials).toBeDefined();
  });
});

describe("assertValidCredentials", () => {
  test("throws a descriptive error when the domain is missing", () => {
    const creds = resolveCredentials({ authorization: "Bearer t" });
    expect(() =>
      assertValidCredentials(creds, "SHOPIFY_GET_SHOP_INFO"),
    ).toThrow(/storeDomain is missing.*SHOPIFY_GET_SHOP_INFO/s);
  });

  test("throws a descriptive error when the token is missing", () => {
    const creds = resolveCredentials({ state: { storeDomain: "my-store" } });
    expect(() => assertValidCredentials(creds)).toThrow(
      /access token is missing/,
    );
  });
});

describe("assertValidCredentials with a Client ID and Client secret", () => {
  const PAIR = {
    clientId: "client-id-123",
    clientSecret: "shpss_unit_test_secret",
  };

  test("accepts the pair with a myshopify.com domain and no access token", () => {
    const creds = resolveCredentials({
      state: { storeDomain: "example-store.myshopify.com", ...PAIR },
    });
    expect(() => assertValidCredentials(creds)).not.toThrow();
  });

  test("rejects a Client ID alone, even when a raw token is present", () => {
    const creds = resolveCredentials({
      authorization: "Bearer shpat_static",
      state: {
        storeDomain: "example-store.myshopify.com",
        clientId: PAIR.clientId,
      },
    });
    expect(() =>
      assertValidCredentials(creds, "SHOPIFY_GET_SHOP_INFO"),
    ).toThrow(/must be set together.*SHOPIFY_GET_SHOP_INFO/s);
  });

  test("rejects a Client secret alone when there is no raw token", () => {
    const creds = resolveCredentials({
      state: {
        storeDomain: "example-store.myshopify.com",
        clientSecret: PAIR.clientSecret,
      },
    });
    expect(() => assertValidCredentials(creds)).toThrow(
      /must be set together.*only accepted on a connection that has an Admin API token/s,
    );
  });

  test("accepts a Client secret alone next to a raw token", () => {
    const creds = resolveCredentials({
      authorization: "Bearer shpat_static",
      state: {
        storeDomain: "example-store.myshopify.com",
        clientSecret: PAIR.clientSecret,
      },
    });
    expect(() => assertValidCredentials(creds)).not.toThrow();
  });

  test("does not take the store domain from the environment", async () => {
    process.env.SHOPIFY_STORE_DOMAIN = "env-store.myshopify.com";
    const { calls } = mockFetch(() => Response.json({ data: { ok: true } }));
    const creds = resolveCredentials({ state: { ...PAIR } });
    expect(() =>
      assertValidCredentials(creds, "SHOPIFY_GET_SHOP_INFO"),
    ).toThrow(
      /storeDomain is missing.*SHOPIFY_GET_SHOP_INFO.*next to the Client ID and Client secret/s,
    );
    // Even past the assertion, nothing is sent anywhere.
    await expect(shopifyGraphql(creds, "{ ok }")).rejects.toThrow(
      /myshopify\.com domain/,
    );
    expect(calls).toHaveLength(0);
  });

  test("needs a store domain", () => {
    const creds = resolveCredentials({ state: { ...PAIR } });
    expect(() => assertValidCredentials(creds)).toThrow(
      /storeDomain is missing.*next to the Client ID and Client secret/s,
    );
  });

  test("needs the myshopify.com domain, not a custom one", () => {
    const creds = resolveCredentials({
      state: { storeDomain: "shop.example.com", ...PAIR },
    });
    expect(() => assertValidCredentials(creds)).toThrow(
      /must be the store's myshopify\.com domain/,
    );
  });

  test("never names the secret in its errors", () => {
    for (const state of [
      { ...PAIR },
      { storeDomain: "shop.example.com", ...PAIR },
      {
        storeDomain: "example-store.myshopify.com",
        clientSecret: PAIR.clientSecret,
      },
    ]) {
      let message = "";
      try {
        assertValidCredentials(resolveCredentials({ state }));
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(PAIR.clientSecret);
    }
  });
});

describe("buildGraphqlUrl", () => {
  test("builds the versioned admin endpoint", () => {
    expect(
      buildGraphqlUrl({
        storeDomain: "my-store.myshopify.com",
        accessToken: "t",
      }),
    ).toBe("https://my-store.myshopify.com/admin/api/2026-07/graphql.json");
  });
});

describe("toGid", () => {
  test("wraps numeric ids", () => {
    expect(toGid("Product", "123")).toBe("gid://shopify/Product/123");
  });

  test("passes through existing gids", () => {
    expect(toGid("Product", "gid://shopify/Product/123")).toBe(
      "gid://shopify/Product/123",
    );
  });
});

describe("flattenConnection", () => {
  test("flattens nodes", () => {
    const page = flattenConnection({
      nodes: [{ id: 1 }],
      pageInfo: { hasNextPage: true, endCursor: "abc" },
    });
    expect(page.items).toEqual([{ id: 1 }]);
    expect(page.pageInfo).toEqual({ hasNextPage: true, endCursor: "abc" });
  });

  test("flattens edges", () => {
    const page = flattenConnection({ edges: [{ node: { id: 2 } }] });
    expect(page.items).toEqual([{ id: 2 }]);
    expect(page.pageInfo).toEqual({ hasNextPage: false, endCursor: null });
  });

  test("tolerates null", () => {
    expect(flattenConnection(null).items).toEqual([]);
  });
});

const CREDS = {
  storeDomain: "my-store.myshopify.com",
  accessToken: "shpat_test",
};

function mockFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { calls };
}

describe("shopifyGraphql", () => {
  test("sends the access token header to the versioned endpoint", async () => {
    const { calls } = mockFetch(() =>
      Response.json({ data: { shop: { name: "Test" } } }),
    );
    const data = await shopifyGraphql<{ shop: { name: string } }>(
      CREDS,
      "{ shop { name } }",
    );
    expect(data.shop.name).toBe("Test");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://my-store.myshopify.com/admin/api/2026-07/graphql.json",
    );
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["X-Shopify-Access-Token"]).toBe("shpat_test");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.query).toBe("{ shop { name } }");
  });

  test("throws with a scope hint on ACCESS_DENIED", async () => {
    mockFetch(() =>
      Response.json({
        errors: [
          {
            message: "Access denied for products",
            extensions: { code: "ACCESS_DENIED" },
          },
        ],
      }),
    );
    expect(shopifyGraphql(CREDS, "{ products { id } }")).rejects.toThrow(
      /Access denied.*missing a required read scope/s,
    );
  });

  test("retries THROTTLED errors and succeeds", async () => {
    let attempt = 0;
    const { calls } = mockFetch(() => {
      attempt++;
      if (attempt === 1) {
        return Response.json({
          errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
        });
      }
      return Response.json({ data: { ok: true } });
    });
    const data = await shopifyGraphql<{ ok: boolean }>(CREDS, "{ ok }");
    expect(data.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("retries 5xx responses", async () => {
    let attempt = 0;
    const { calls } = mockFetch(() => {
      attempt++;
      if (attempt === 1) {
        return new Response("upstream error", { status: 502 });
      }
      return Response.json({ data: { ok: true } });
    });
    const data = await shopifyGraphql<{ ok: boolean }>(CREDS, "{ ok }");
    expect(data.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("does not retry 401 and includes an auth hint", async () => {
    const { calls } = mockFetch(
      () => new Response("Invalid API key or access token", { status: 401 }),
    );
    expect(shopifyGraphql(CREDS, "{ shop { name } }")).rejects.toThrow(
      /401.*check that the Admin API access token/s,
    );
    await Bun.sleep(10);
    expect(calls).toHaveLength(1);
  });
});

const MINTED = {
  storeDomain: "example-store.myshopify.com",
  accessToken: "",
  clientCredentials: {
    clientId: "client-id-123",
    clientSecret: "shpss_unit_test_secret",
  },
};

/** Routes the token endpoint and the GraphQL endpoint to separate handlers. */
function mockShopify(handlers: {
  grant: (n: number) => Response;
  graphql: (n: number, token: string) => Response;
}): { grants: number; tokens: string[] } {
  const seen = { grants: 0, tokens: [] as string[] };
  mockFetch((url, init) => {
    if (url.endsWith("/admin/oauth/access_token")) {
      return handlers.grant(++seen.grants);
    }
    const headers = init.headers as Record<string, string>;
    seen.tokens.push(headers["X-Shopify-Access-Token"]);
    return handlers.graphql(seen.tokens.length, seen.tokens.at(-1) ?? "");
  });
  return seen;
}

const granted = (n: number) =>
  Response.json({
    access_token: `minted-${n}`,
    scope: "read_orders",
    expires_in: 86399,
  });

describe("shopifyGraphql with a Client ID and Client secret", () => {
  test("mints a token, sends it, and reuses it on the next call", async () => {
    const seen = mockShopify({
      grant: granted,
      graphql: () => Response.json({ data: { ok: true } }),
    });
    await shopifyGraphql(MINTED, "{ ok }");
    await shopifyGraphql(MINTED, "{ ok }");
    expect(seen.grants).toBe(1);
    expect(seen.tokens).toEqual(["minted-1", "minted-1"]);
  });

  test("on a 401 mints again once and retries with the new token", async () => {
    const seen = mockShopify({
      grant: granted,
      graphql: (n) =>
        n === 1
          ? new Response("Invalid API key or access token", { status: 401 })
          : Response.json({ data: { ok: true } }),
    });
    const data = await shopifyGraphql<{ ok: boolean }>(MINTED, "{ ok }");
    expect(data.ok).toBe(true);
    expect(seen.grants).toBe(2);
    expect(seen.tokens).toEqual(["minted-1", "minted-2"]);

    // The replacement is what later calls use.
    await shopifyGraphql(MINTED, "{ ok }");
    expect(seen.grants).toBe(2);
    expect(seen.tokens).toEqual(["minted-1", "minted-2", "minted-2"]);
  });

  test("a second 401 fails without minting a third time", async () => {
    const seen = mockShopify({
      grant: granted,
      graphql: () =>
        new Response("Invalid API key or access token", { status: 401 }),
    });
    const error: Error = await shopifyGraphql(
      MINTED,
      "{ ok }",
      {},
      "SHOPIFY_X",
    ).then(
      () => new Error("expected the query to fail"),
      (e) => e,
    );
    expect(error.message).toMatch(
      /401.*SHOPIFY_X.*token minted from the Client ID and Client secret was refused/s,
    );
    expect(error.message).not.toContain("shpss_unit_test_secret");
    expect(seen.grants).toBe(2);
    expect(seen.tokens).toEqual(["minted-1", "minted-2"]);
  });

  test("minting again does not use up the 5xx retries", async () => {
    const seen = mockShopify({
      grant: granted,
      graphql: (n) =>
        n === 1
          ? new Response("Invalid API key or access token", { status: 401 })
          : n === 2
            ? new Response("upstream error", { status: 502 })
            : Response.json({ data: { ok: true } }),
    });
    const data = await shopifyGraphql<{ ok: boolean }>(MINTED, "{ ok }");
    expect(data.ok).toBe(true);
    expect(seen.grants).toBe(2);
    expect(seen.tokens).toEqual(["minted-1", "minted-2", "minted-2"]);
  });

  test("a refused grant is the error, and no query is sent", async () => {
    const seen = mockShopify({
      grant: () =>
        new Response('{"error":"shop_not_permitted"}', { status: 400 }),
      graphql: () => Response.json({ data: { ok: true } }),
    });
    const error: Error = await shopifyGraphql(MINTED, "{ ok }").then(
      () => new Error("expected the query to fail"),
      (e) => e,
    );
    expect(error.message).toMatch(
      /shop_not_permitted.*same Shopify organization/s,
    );
    expect(error.message).not.toContain("shpss_unit_test_secret");
    expect(seen.tokens).toEqual([]);
  });

  test("several 401s at once share one new token and all calls succeed", async () => {
    let grants = 0;
    const tokens: string[] = [];
    mockFetch(async (url, init) => {
      if (url.endsWith("/admin/oauth/access_token")) {
        const n = ++grants;
        await Bun.sleep(5);
        return granted(n);
      }
      const headers = init.headers as Record<string, string>;
      const token = headers["X-Shopify-Access-Token"];
      tokens.push(token);
      // Refusals come back at slightly different moments.
      await Bun.sleep(1 + (tokens.length % 3));
      return token === "minted-1"
        ? new Response("Invalid API key or access token", { status: 401 })
        : Response.json({ data: { ok: true } });
    });

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        shopifyGraphql<{ ok: boolean }>(MINTED, "{ ok }"),
      ),
    );
    expect(results).toEqual(Array.from({ length: 5 }, () => ({ ok: true })));
    // One token to start with and one replacement, however many calls were refused.
    expect(grants).toBe(2);
    expect(tokens.filter((t) => t === "minted-1")).toHaveLength(5);
    expect(tokens.filter((t) => t === "minted-2")).toHaveLength(5);
  });

  test("a Client secret alone next to a raw token sends the raw token and never mints", async () => {
    const seen = mockShopify({
      grant: granted,
      graphql: () => Response.json({ data: { ok: true } }),
    });
    const creds = resolveCredentials({
      authorization: "Bearer shpat_static",
      state: {
        storeDomain: "example-store.myshopify.com",
        clientSecret: "shpss_unit_test_secret",
      },
    });
    assertValidCredentials(creds);
    await shopifyGraphql(creds, "{ ok }");
    expect(seen.grants).toBe(0);
    expect(seen.tokens).toEqual(["shpat_static"]);
  });

  test("a raw token is still sent as is and a 401 is not retried", async () => {
    const seen = mockShopify({
      grant: granted,
      graphql: () =>
        new Response("Invalid API key or access token", { status: 401 }),
    });
    await expect(shopifyGraphql(CREDS, "{ ok }")).rejects.toThrow(
      /401.*check that the Admin API access token/s,
    );
    expect(seen.grants).toBe(0);
    expect(seen.tokens).toEqual(["shpat_test"]);
  });
});
