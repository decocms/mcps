import { beforeEach, describe, expect, mock, test } from "bun:test";

type Call = [string, ...unknown[]];

interface Recorded {
  table: string;
  calls: Call[];
}

const recorded: Recorded[] = [];
const upserts: unknown[] = [];

function makeBuilder(table: string) {
  const rec: Recorded = { table, calls: [] };
  recorded.push(rec);
  const result = { data: [], error: null, count: 0 };
  const builder: any = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === "then") {
          return (resolve: (v: unknown) => void) => resolve(result);
        }
        if (prop === "single") {
          return async () => ({ data: null, error: null });
        }
        if (prop === "upsert") {
          return async (row: unknown) => {
            upserts.push(row);
            return { error: null };
          };
        }
        return (...args: unknown[]) => {
          rec.calls.push([prop, ...args]);
          return builder;
        };
      },
    },
  );
  return builder;
}

const fakeClient = { from: (table: string) => makeBuilder(table) };

const botGuilds: Record<string, string[]> = {};
let authorizedGuilds: string[] | undefined;

mock.module("../lib/supabase-client.ts", () => ({
  getSupabaseClient: () => fakeClient,
}));
mock.module("../discord/handlers/messageHandler.ts", () => ({
  invalidateChannelContextCache: () => {},
}));
mock.module("../discord/client.ts", () => ({
  invalidateAutoRespondCache: () => {},
}));
mock.module("../bot-instance.ts", () => ({
  getInstance: (connectionId: string) =>
    botGuilds[connectionId]
      ? {
          client: {
            guilds: {
              cache: new Map(botGuilds[connectionId].map((id) => [id, {}])),
            },
          },
        }
      : undefined,
}));
mock.module("../lib/config-cache.ts", () => ({
  getDiscordConfig: async () => ({ authorizedGuilds }),
}));

const {
  createQueryMessagesTool,
  createQueryGuildsTool,
  createMessageStatsTool,
  createQueryChannelContextsTool,
  createSetChannelAutoRespondTool,
} = await import("./database.ts");

function envFor(connectionId?: string) {
  return {
    MESH_REQUEST_CONTEXT: { connectionId, ensureAuthenticated: () => {} },
  } as any;
}

async function run(tool: any, connectionId: string | undefined, context: any) {
  return tool.execute({
    context,
    runtimeContext: { env: envFor(connectionId) },
  });
}

function inFilters(table: string): unknown[][] {
  return recorded
    .filter((r) => r.table === table)
    .flatMap((r) =>
      r.calls.filter((c) => c[0] === "in").map((c) => c.slice(1)),
    );
}

beforeEach(() => {
  recorded.length = 0;
  upserts.length = 0;
  authorizedGuilds = undefined;
  for (const key of Object.keys(botGuilds)) delete botGuilds[key];
  botGuilds["conn-a"] = ["guild-a1", "guild-a2"];
  botGuilds["conn-b"] = ["guild-b1"];
});

describe("discord-read database tools are scoped to the connection's guilds", () => {
  test("query messages without guildId is limited to the bot's guilds", async () => {
    const tool = createQueryMessagesTool(envFor("conn-a")) as any;
    const out = await run(tool, "conn-a", { limit: 50, offset: 0 });
    expect(out.success).toBe(true);
    expect(inFilters("discord_message")).toEqual([
      ["guild_id", ["guild-a1", "guild-a2"]],
    ]);
  });

  test("query messages for another connection's guild is refused", async () => {
    const tool = createQueryMessagesTool(envFor("conn-a")) as any;
    const out = await run(tool, "conn-a", {
      guildId: "guild-b1",
      limit: 50,
      offset: 0,
    });
    expect(out.success).toBe(false);
    expect(recorded).toHaveLength(0);
  });

  test("authorized guild list narrows the scope", async () => {
    authorizedGuilds = ["guild-a2", "guild-b1"];
    const tool = createQueryMessagesTool(envFor("conn-a")) as any;
    await run(tool, "conn-a", { limit: 50, offset: 0 });
    expect(inFilters("discord_message")).toEqual([["guild_id", ["guild-a2"]]]);
  });

  test("no resolvable connection or bot fails closed", async () => {
    const tool = createQueryMessagesTool(envFor()) as any;
    for (const connectionId of [undefined, "unknown-conn"]) {
      const out = await run(tool, connectionId, { limit: 50, offset: 0 });
      expect(out.success).toBe(false);
      expect(out.messages).toEqual([]);
    }
    expect(recorded).toHaveLength(0);
  });

  test("guild listing is limited to the bot's guilds", async () => {
    const tool = createQueryGuildsTool(envFor("conn-b")) as any;
    const out = await run(tool, "conn-b", {});
    expect(out.success).toBe(true);
    expect(inFilters("guilds")).toEqual([["id", ["guild-b1"]]]);
  });

  test("message stats scope every count query", async () => {
    const tool = createMessageStatsTool(envFor("conn-b")) as any;
    const out = await run(tool, "conn-b", {});
    expect(out.success).toBe(true);
    const scoped = inFilters("discord_message");
    expect(scoped).toHaveLength(4);
    for (const filter of scoped) {
      expect(filter).toEqual(["guild_id", ["guild-b1"]]);
    }
  });

  test("message stats for a foreign guild is refused", async () => {
    const tool = createMessageStatsTool(envFor("conn-b")) as any;
    const out = await run(tool, "conn-b", { guildId: "guild-a1" });
    expect(out.success).toBe(false);
    expect(recorded).toHaveLength(0);
  });

  test("channel contexts for a foreign guild are refused", async () => {
    const tool = createQueryChannelContextsTool(envFor("conn-b")) as any;
    const out = await run(tool, "conn-b", { guildId: "guild-a1" });
    expect(out.success).toBe(false);
    expect(recorded).toHaveLength(0);
  });

  test("channel contexts for an own guild are returned", async () => {
    const tool = createQueryChannelContextsTool(envFor("conn-b")) as any;
    const out = await run(tool, "conn-b", { guildId: "guild-b1" });
    expect(out.success).toBe(true);
  });

  test("auto-respond cannot be changed on a foreign guild", async () => {
    const tool = createSetChannelAutoRespondTool(envFor("conn-b")) as any;
    const out = await run(tool, "conn-b", {
      guildId: "guild-a1",
      channelId: "chan",
      autoRespond: true,
      systemPrompt: "x",
      createdById: "u",
      createdByUsername: "u",
    });
    expect(out.success).toBe(false);
    expect(upserts).toHaveLength(0);
  });

  test("auto-respond can be changed on an own guild", async () => {
    const tool = createSetChannelAutoRespondTool(envFor("conn-b")) as any;
    const out = await run(tool, "conn-b", {
      guildId: "guild-b1",
      channelId: "chan",
      autoRespond: true,
      systemPrompt: "x",
      createdById: "u",
      createdByUsername: "u",
    });
    expect(out.success).toBe(true);
    expect(upserts).toHaveLength(1);
  });
});
