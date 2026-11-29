/**
 * Regression: the OAuth broker this worker serves (/authorize,
 * /oauth/callback, /token from @decocms/runtime) used to take any
 * redirect_uri, carry it in unsigned base64 state, and send the code (which
 * holds the upstream token) wherever that state pointed.
 */
import { beforeAll, describe, expect, it } from "bun:test";

const ORIGIN = "https://graph-mcp.decocms.com";
const STUDIO_CB = "https://studio.decocms.com/oauth/callback";

let fetchWorker: (req: Request) => Promise<Response>;

beforeAll(async () => {
  process.env.OAUTH_STATE_SECRET = "t".repeat(64);
  process.env.MICROSOFT_CLIENT_ID = "test-client";
  process.env.MICROSOFT_CLIENT_SECRET = "test-secret";
  const worker = (await import("../server/main.ts")).default;
  fetchWorker = (req) => worker.fetch(req, {} as never, {} as never);
});

const authorize = (redirectUri: string) =>
  fetchWorker(
    new Request(
      `${ORIGIN}/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: "mesh",
        state: "client-state",
        redirect_uri: redirectUri,
      })}`,
    ),
  );

describe("Microsoft Teams OAuth broker", () => {
  it("rejects an attacker redirect_uri without redirecting", async () => {
    const res = await authorize("https://attacker.example/cb");
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("rejects a look-alike host", async () => {
    const res = await authorize("https://decocms.com.attacker.example/cb");
    expect(res.status).toBe(400);
  });

  it("accepts the Studio callback and seals the state", async () => {
    const res = await authorize(STUDIO_CB);
    expect(res.status).toBe(302);
    const upstream = new URL(res.headers.get("location")!);
    expect(upstream.host).toBe("login.microsoftonline.com");
    const state = upstream.searchParams.get("state")!;
    expect(state.startsWith("v1.")).toBe(true);
    expect(state).not.toContain(STUDIO_CB);
  });

  it("does not follow a forged unsigned state on /oauth/callback", async () => {
    const forged = btoa(
      JSON.stringify({ redirectUri: "https://attacker.example/cb" }),
    );
    const res = await fetchWorker(
      new Request(
        `${ORIGIN}/oauth/callback?error=access_denied&state=${forged}`,
      ),
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("rejects an unsealed code at /token", async () => {
    const forged = btoa(JSON.stringify({ accessToken: "x", tokenType: "B" }));
    const res = await fetchWorker(
      new Request(`${ORIGIN}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: forged,
        }),
      }),
    );
    expect(res.status).toBe(400);
  });
});
