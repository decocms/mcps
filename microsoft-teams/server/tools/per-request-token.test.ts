import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import worker from "../main.ts";
import { tools } from "./index.ts";

const GRAPH_HOST = "graph.microsoft.com";

const realFetch = globalThis.fetch;
let graphAuthHeaders: string[] = [];

const base64url = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

// The runtime only decodes this token (it does not verify a signature).
const meshToken = (sub: string, connectionId: string) =>
  `${base64url({ alg: "none", typ: "JWT" })}.${base64url({ sub, connectionId })}.sig`;

const executionContext = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

/** One tools/call through the worker; returns the Graph tokens it used. */
async function callTool(
  toolName: string,
  accessToken: string,
  connectionId: string,
) {
  graphAuthHeaders = [];
  const res = await worker.fetch(
    new Request("https://teams-mcp.test/mcp", {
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
    // A fresh env per request, as each request gets its own context.
    {} as Parameters<typeof worker.fetch>[1],
    executionContext,
  );
  await res.text();
  expect(res.status).toBe(200);
  return [...graphAuthHeaders];
}

beforeEach(() => {
  graphAuthHeaders = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    if (url.host !== GRAPH_HOST) {
      throw new Error(`Unexpected fetch in test: ${url}`);
    }
    graphAuthHeaders.push(
      new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : {}),
      ).get("authorization") ?? "",
    );
    return Response.json({ value: [] });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("Teams tools use the token of the request being served", () => {
  it("registers a tool for every definition", () => {
    expect(tools.length).toBeGreaterThan(0);
  });

  for (const toolName of ["LIST_CHATS", "LIST_TEAMS"]) {
    it(`${toolName}: consecutive calls with different tokens each use their own`, async () => {
      const a1 = await callTool(toolName, "token-user-a", "conn-a");
      const b = await callTool(toolName, "token-user-b", "conn-b");
      const a2 = await callTool(toolName, "token-user-a", "conn-a");

      expect(a1.length).toBeGreaterThan(0);
      expect(new Set(a1)).toEqual(new Set(["Bearer token-user-a"]));
      expect(new Set(b)).toEqual(new Set(["Bearer token-user-b"]));
      expect(new Set(a2)).toEqual(new Set(["Bearer token-user-a"]));
    });
  }
});
