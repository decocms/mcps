import { describe, expect, test } from "bun:test";
import {
  carriesClientCredentials,
  stateFromToken,
  withClientCredentialsAccess,
} from "./client-credentials-access.ts";

const PAIR = {
  storeDomain: "example-store.myshopify.com",
  clientId: "client-id-123",
  clientSecret: "shpss_unit_test_secret",
};

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

/** A token shaped like the one the mesh sends: the state sits under `metadata`. */
function tokenFor(payload: unknown): string {
  return `${b64({ alg: "none" })}.${b64(payload)}.signature`;
}

function request(
  headers: Record<string, string>,
  init: { method?: string; path?: string } = {},
): Request {
  const method = init.method ?? "POST";
  return new Request(`https://mcp.example.com${init.path ?? "/mcp"}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(method === "POST"
      ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }
      : {}),
  });
}

const withState = (state: unknown) => ({
  "x-mesh-token": tokenFor({ sub: "user", metadata: { state } }),
});

describe("stateFromToken", () => {
  test("reads the state under metadata", () => {
    expect(stateFromToken(tokenFor({ metadata: { state: PAIR } }))).toEqual(
      PAIR,
    );
  });

  test("prefers a top-level state, like the runtime", () => {
    const token = tokenFor({
      state: { storeDomain: "top-level.myshopify.com" },
      metadata: { state: PAIR },
    });
    expect(stateFromToken(token)).toEqual({
      storeDomain: "top-level.myshopify.com",
    });
  });

  test("gives no state for anything it cannot read", () => {
    for (const token of [
      null,
      "",
      "not-a-token",
      `${b64({ alg: "none" })}.${b64({ metadata: { state: PAIR } })}`,
      `a.${b64({ metadata: { state: PAIR } })}.c.d.e`,
      "a..c",
      "a.%%%.c",
      `a.${Buffer.from("not json").toString("base64url")}.c`,
      tokenFor([PAIR]),
      tokenFor("a string"),
      tokenFor({ metadata: "nope" }),
      tokenFor({ metadata: { state: [PAIR] } }),
      tokenFor({ state: "nope" }),
    ]) {
      expect(stateFromToken(token)).toEqual({});
    }
  });
});

describe("carriesClientCredentials", () => {
  test("is true with a store domain, a Client ID and a Client secret", () => {
    expect(carriesClientCredentials(request(withState(PAIR)))).toBe(true);
  });

  test("accepts a bare store name, as the tools do", () => {
    expect(
      carriesClientCredentials(
        request(withState({ ...PAIR, storeDomain: "example-store" })),
      ),
    ).toBe(true);
  });

  test("is false when any of the three is missing, blank or not a string", () => {
    for (const state of [
      {},
      { storeDomain: PAIR.storeDomain },
      { storeDomain: PAIR.storeDomain, clientId: PAIR.clientId },
      { storeDomain: PAIR.storeDomain, clientSecret: PAIR.clientSecret },
      { clientId: PAIR.clientId, clientSecret: PAIR.clientSecret },
      { ...PAIR, clientSecret: "   " },
      { ...PAIR, clientId: "" },
      { ...PAIR, storeDomain: "" },
      { ...PAIR, clientId: 123 },
      { ...PAIR, clientSecret: { value: "x" } },
      { ...PAIR, storeDomain: ["example-store.myshopify.com"] },
    ]) {
      expect(carriesClientCredentials(request(withState(state)))).toBe(false);
    }
  });

  test("is false for a store domain that is not a myshopify.com one", () => {
    for (const storeDomain of [
      "shop.example.com",
      "example-store.myshopify.com.example.com",
      "127.0.0.1",
    ]) {
      expect(
        carriesClientCredentials(request(withState({ ...PAIR, storeDomain }))),
      ).toBe(false);
    }
  });

  test("is false without the header the runtime reads the state from", () => {
    expect(carriesClientCredentials(request({}))).toBe(false);
    expect(
      carriesClientCredentials(
        request({
          "x-studio-token": tokenFor({ metadata: { state: PAIR } }),
        }),
      ),
    ).toBe(false);
  });
});

describe("withClientCredentialsAccess", () => {
  test("adds the placeholder to a /mcp call that carries client credentials", async () => {
    const original = request(withState(PAIR));
    const passed = withClientCredentialsAccess(original);
    expect(passed).not.toBe(original);
    expect(passed.headers.get("Authorization")).toBe(
      "Bearer client-credentials",
    );
    expect(passed.headers.get("x-mesh-token")).toBe(
      original.headers.get("x-mesh-token"),
    );
    expect(passed.method).toBe("POST");
    expect(passed.url).toBe("https://mcp.example.com/mcp");
    expect(await passed.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    });
  });

  test("never puts the secret in the header it adds", () => {
    const passed = withClientCredentialsAccess(request(withState(PAIR)));
    expect(passed.headers.get("Authorization")).not.toContain(
      PAIR.clientSecret,
    );
    expect(passed.headers.get("Authorization")).not.toContain(PAIR.clientId);
  });

  test("leaves a request alone when its state has no client credentials", () => {
    for (const headers of [
      {},
      withState({}),
      withState({ storeDomain: PAIR.storeDomain }),
      withState({ storeDomain: PAIR.storeDomain, clientId: PAIR.clientId }),
      withState({ ...PAIR, storeDomain: "shop.example.com" }),
    ]) {
      const original = request(headers);
      expect(withClientCredentialsAccess(original)).toBe(original);
    }
  });

  test("leaves an Authorization header that is already there", () => {
    const original = request({
      ...withState(PAIR),
      Authorization: "Bearer shpat_static",
    });
    const passed = withClientCredentialsAccess(original);
    expect(passed).toBe(original);
    expect(passed.headers.get("Authorization")).toBe("Bearer shpat_static");
  });

  test("leaves other methods and other paths alone", () => {
    for (const init of [
      { method: "GET" },
      { path: "/mcp/other" },
      { path: "/oauth/custom" },
      { path: "/token" },
      { path: "/" },
    ]) {
      const original = request(withState(PAIR), init);
      expect(withClientCredentialsAccess(original)).toBe(original);
    }
  });
});
