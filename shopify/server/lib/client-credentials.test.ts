import { afterEach, describe, expect, test } from "bun:test";
import {
  clearClientCredentialsTokens,
  forgetClientCredentialsToken,
  getClientCredentialsToken,
  isMyshopifyDomain,
} from "./client-credentials.ts";

const originalFetch = globalThis.fetch;

const SHOP = "example-store.myshopify.com";
const APP = {
  clientId: "client-id-123",
  clientSecret: "shpss_unit_test_secret",
};
const DAY_S = 86_399;
const RENEW_EARLY_MS = 5 * 60_000;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearClientCredentialsTokens();
});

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

function grant(token: string, expiresIn: number | undefined = DAY_S): Response {
  return Response.json({
    access_token: token,
    scope: "read_orders",
    ...(expiresIn === undefined ? {} : { expires_in: expiresIn }),
  });
}

describe("isMyshopifyDomain", () => {
  test("accepts a store's myshopify.com domain", () => {
    expect(isMyshopifyDomain("example-store.myshopify.com")).toBe(true);
  });

  test("rejects custom domains and look-alikes", () => {
    expect(isMyshopifyDomain("shop.example.com")).toBe(false);
    expect(isMyshopifyDomain("example-store.myshopify.com.example.com")).toBe(
      false,
    );
    expect(isMyshopifyDomain("-store.myshopify.com")).toBe(false);
    expect(isMyshopifyDomain("")).toBe(false);
  });
});

describe("getClientCredentialsToken", () => {
  test("posts the grant to the store, form-encoded and without a scope", async () => {
    const { calls } = mockFetch(() => grant("minted-1"));
    const token = await getClientCredentialsToken(SHOP, APP);
    expect(token).toBe("minted-1");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://example-store.myshopify.com/admin/oauth/access_token",
    );
    expect(calls[0].init.method).toBe("POST");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const body = new URLSearchParams(String(calls[0].init.body));
    expect(Object.fromEntries(body)).toEqual({
      grant_type: "client_credentials",
      client_id: "client-id-123",
      client_secret: "shpss_unit_test_secret",
    });
  });

  test("never sends the secret to a host that is not a myshopify.com store", async () => {
    const { calls } = mockFetch(() => grant("minted-1"));
    for (const host of ["shop.example.com", "localhost", ""]) {
      await expect(getClientCredentialsToken(host, APP)).rejects.toThrow(
        /myshopify\.com domain/,
      );
    }
    expect(calls).toHaveLength(0);
  });

  test("reuses the token until five minutes before it expires, then asks again", async () => {
    let minted = 0;
    const { calls } = mockFetch(() => grant(`minted-${++minted}`));
    let clock = 1_000_000;
    const now = () => clock;

    expect(await getClientCredentialsToken(SHOP, APP, now)).toBe("minted-1");
    clock += DAY_S * 1000 - RENEW_EARLY_MS - 1;
    expect(await getClientCredentialsToken(SHOP, APP, now)).toBe("minted-1");
    expect(calls).toHaveLength(1);

    clock += 1;
    expect(await getClientCredentialsToken(SHOP, APP, now)).toBe("minted-2");
    expect(calls).toHaveLength(2);
  });

  test("assumes 24h when the response has no expires_in", async () => {
    let minted = 0;
    const { calls } = mockFetch(() => grant(`minted-${++minted}`, undefined));
    let clock = 0;
    const now = () => clock;

    await getClientCredentialsToken(SHOP, APP, now);
    clock += DAY_S * 1000 - RENEW_EARLY_MS - 1;
    expect(await getClientCredentialsToken(SHOP, APP, now)).toBe("minted-1");
    expect(calls).toHaveLength(1);
  });

  test("calls that arrive during a request share it", async () => {
    const { calls } = mockFetch(async () => {
      await Bun.sleep(5);
      return grant("minted-1");
    });
    const tokens = await Promise.all([
      getClientCredentialsToken(SHOP, APP),
      getClientCredentialsToken(SHOP, APP),
      getClientCredentialsToken(SHOP, APP),
    ]);
    expect(tokens).toEqual(["minted-1", "minted-1", "minted-1"]);
    expect(calls).toHaveLength(1);
  });

  test("keeps stores and apps apart", async () => {
    let minted = 0;
    const { calls } = mockFetch(() => grant(`minted-${++minted}`));
    expect(await getClientCredentialsToken(SHOP, APP)).toBe("minted-1");
    expect(
      await getClientCredentialsToken("other-store.myshopify.com", APP),
    ).toBe("minted-2");
    expect(
      await getClientCredentialsToken(SHOP, { ...APP, clientId: "other-app" }),
    ).toBe("minted-3");
    expect(calls).toHaveLength(3);
  });

  test("a wrong secret never gets the token cached for the right one", async () => {
    const { calls } = mockFetch((_url, init) => {
      const secret = new URLSearchParams(String(init.body)).get(
        "client_secret",
      );
      return secret === APP.clientSecret
        ? grant("minted-1")
        : new Response('{"error":"invalid_client"}', { status: 401 });
    });
    await getClientCredentialsToken(SHOP, APP);
    await expect(
      getClientCredentialsToken(SHOP, { ...APP, clientSecret: "guess" }),
    ).rejects.toThrow(/401/);
    expect(calls).toHaveLength(2);
  });

  test("does not cache a failed grant", async () => {
    let attempt = 0;
    const { calls } = mockFetch(() =>
      ++attempt === 1
        ? new Response('{"error":"invalid_client"}', { status: 401 })
        : grant("minted-1"),
    );
    await expect(getClientCredentialsToken(SHOP, APP)).rejects.toThrow(/401/);
    expect(await getClientCredentialsToken(SHOP, APP)).toBe("minted-1");
    expect(calls).toHaveLength(2);
  });

  test("retries a 5xx and then succeeds", async () => {
    let attempt = 0;
    const { calls } = mockFetch(() =>
      ++attempt === 1
        ? new Response("upstream error", { status: 502 })
        : grant("minted-1"),
    );
    expect(await getClientCredentialsToken(SHOP, APP)).toBe("minted-1");
    expect(calls).toHaveLength(2);
  });

  test("explains shop_not_permitted and does not retry it", async () => {
    const { calls } = mockFetch(
      () =>
        new Response(
          '{"error":"shop_not_permitted","error_description":"Client credentials cannot be performed on this shop."}',
          { status: 400 },
        ),
    );
    await expect(getClientCredentialsToken(SHOP, APP)).rejects.toThrow(
      /400.*shop_not_permitted.*same Shopify organization.*installed on the store/s,
    );
    expect(calls).toHaveLength(1);
  });

  test("points at the app's credentials when Shopify refuses them", async () => {
    mockFetch(
      () => new Response('{"error":"invalid_client"}', { status: 401 }),
    );
    await expect(getClientCredentialsToken(SHOP, APP)).rejects.toThrow(
      /401.*check the Client ID and Client secret/s,
    );
  });

  test("fails when the response carries no access token", async () => {
    mockFetch(() => Response.json({ scope: "read_orders" }));
    await expect(getClientCredentialsToken(SHOP, APP)).rejects.toThrow(
      /no access token/,
    );
  });

  test("never puts the secret in an error, even when the response echoes it", async () => {
    mockFetch(
      () =>
        new Response(
          `${"x".repeat(290)}client_secret=${APP.clientSecret} was rejected`,
          { status: 400 },
        ),
    );
    const error = await getClientCredentialsToken(SHOP, APP).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toContain(APP.clientSecret);
    expect(error.message).not.toContain("shpss_");
  });

  test("reports a request that never completed by its kind, not its detail", async () => {
    const { calls } = mockFetch(() => {
      throw new TypeError(
        `connect failed for body client_secret=${APP.clientSecret}`,
      );
    });
    const error = await getClientCredentialsToken(SHOP, APP).catch((e) => e);
    expect(error.message).toBe(
      "Shopify client credentials grant failed: the token request did not complete (TypeError).",
    );
    expect(error.message).not.toContain(APP.clientSecret);
    // The first try plus MAX_RETRIES.
    expect(calls).toHaveLength(4);
  }, 15_000);
});

describe("forgetClientCredentialsToken", () => {
  test("drops the refused token so the next call asks again", async () => {
    let minted = 0;
    const { calls } = mockFetch(() => grant(`minted-${++minted}`));
    await getClientCredentialsToken(SHOP, APP);
    forgetClientCredentialsToken(SHOP, APP, "minted-1");
    expect(await getClientCredentialsToken(SHOP, APP)).toBe("minted-2");
    expect(calls).toHaveLength(2);
  });

  test("keeps a token that already replaced the refused one", async () => {
    let minted = 0;
    const { calls } = mockFetch(() => grant(`minted-${++minted}`));
    await getClientCredentialsToken(SHOP, APP);
    forgetClientCredentialsToken(SHOP, APP, "an-older-token");
    expect(await getClientCredentialsToken(SHOP, APP)).toBe("minted-1");
    expect(calls).toHaveLength(1);
  });
});
