import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import worker from "../main.ts";
import { tools } from "./index.ts";

const GMAIL_HOST = "gmail.googleapis.com";

const realFetch = globalThis.fetch;
let gmailAuthHeaders: string[] = [];

const base64url = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

// The runtime only decodes this token (it does not verify a signature).
const meshToken = (sub: string, connectionId: string) =>
  `${base64url({ alg: "none", typ: "JWT" })}.${base64url({ sub, connectionId })}.sig`;

const executionContext = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

async function callTool(
  toolName: string,
  accessToken: string,
  connectionId: string,
) {
  const res = await worker.fetch(
    new Request("https://gmail-mcp.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
        "x-mesh-token": meshToken(`user-${connectionId}`, connectionId),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: {} },
      }),
    }),
    {} as Parameters<typeof worker.fetch>[1],
    executionContext,
  );
  const body = await res.text();
  expect(res.status).toBe(200);
  expect(body).not.toContain('"isError":true');
}

beforeEach(() => {
  gmailAuthHeaders = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    if (url.host !== GMAIL_HOST) {
      throw new Error(`Unexpected fetch in test: ${url}`);
    }
    gmailAuthHeaders.push(
      new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : {}),
      ).get("authorization") ?? "",
    );
    return Response.json({ messages: [], threads: [], labels: [], drafts: [] });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("Gmail tools use the token of the request being served", () => {
  it("registers tool instances, not factories built from one request's env", () => {
    for (const tool of tools) {
      expect(typeof tool).toBe("object");
    }
  });

  for (const toolName of [
    "gmail_list_emails",
    "gmail_list_conversations",
    "gmail_list_labels",
    "gmail_list_drafts",
  ]) {
    it(`${toolName}: consecutive calls with different tokens each use their own`, async () => {
      await callTool(toolName, "token-user-a", "conn-a");
      await callTool(toolName, "token-user-b", "conn-b");
      await callTool(toolName, "token-user-a", "conn-a");

      expect(gmailAuthHeaders).toEqual([
        "Bearer token-user-a",
        "Bearer token-user-b",
        "Bearer token-user-a",
      ]);
    });
  }
});
