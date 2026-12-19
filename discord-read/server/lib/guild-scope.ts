/**
 * Guild scoping for database tools.
 *
 * The tools read the shared Supabase archive, which holds the guilds of every
 * connection hosted on this pod. A connection may only see guilds its own bot
 * is a member of (optionally narrowed by its authorized guild list).
 */

import { getInstance } from "../bot-instance.ts";
import { getDiscordConfig } from "./config-cache.ts";

export interface GuildScopeDeps {
  getBotGuildIds(connectionId: string): string[];
  getAuthorizedGuilds(connectionId: string): Promise<string[] | undefined>;
}

const defaultDeps: GuildScopeDeps = {
  getBotGuildIds(connectionId) {
    const client = getInstance(connectionId)?.client;
    return client ? Array.from(client.guilds.cache.keys()) : [];
  },
  async getAuthorizedGuilds(connectionId) {
    return (await getDiscordConfig(connectionId))?.authorizedGuilds;
  },
};

/** Guild ids the connection may query. Empty when the scope is unknown. */
export async function resolveAllowedGuildIds(
  connectionId: string | undefined,
  deps: GuildScopeDeps = defaultDeps,
): Promise<string[]> {
  if (!connectionId) return [];

  const botGuilds = deps.getBotGuildIds(connectionId);
  if (botGuilds.length === 0) return [];

  const authorized = await deps.getAuthorizedGuilds(connectionId);
  if (!authorized || authorized.length === 0) return botGuilds;

  const allowed = new Set(authorized);
  return botGuilds.filter((id) => allowed.has(id));
}
