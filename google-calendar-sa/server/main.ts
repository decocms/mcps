import { withRuntime } from "@decocms/runtime";
import type { Registry } from "@decocms/mcps-shared/registry";
import { serve } from "@decocms/mcps-shared/serve";

import { tools } from "google-calendar/tools";
import { GOOGLE_SCOPES } from "google-calendar/constants";
import { triggers } from "google-calendar/triggers";
import {
  isSupabaseConfigured,
  loadAllTriggerCredentials,
} from "google-calendar/supabase";
import { app as webhookRouter } from "google-calendar/router";

import { type Env, StateSchema } from "../shared/deco.gen.ts";
import { getServiceAccountAccessToken } from "@decocms/mcps-shared/google-service-account";
import { cacheConnection } from "./lib/connection-cache.ts";
import { startScheduler, stopScheduler } from "./lib/scheduler.ts";
import { saveSAConfig, loadAllSAConfigs } from "./lib/sa-config-store.ts";

export type { Env };

// Tools that fan out across all impersonated emails and merge/deduplicate results
const FAN_OUT_TOOLS = new Set([
  "list_events",
  "list_calendars",
  "get_freebusy",
  "check_upcoming_events",
  "find_available_slots",
]);

function deduplicateByEventId(results: Record<string, unknown>[]) {
  const seen = new Set<string>();
  const merged: Record<string, unknown>[] = [];
  for (const result of results) {
    const items = (result as { events?: { id?: string }[] }).events;
    if (Array.isArray(items)) {
      for (const item of items) {
        const id = item.id;
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        merged.push(item as unknown as Record<string, unknown>);
      }
    }
  }
  return merged;
}

function mergeResults(
  toolId: string,
  results: Record<string, unknown>[],
): Record<string, unknown> {
  if (results.length === 1) return results[0];

  if (toolId === "list_events" || toolId === "check_upcoming_events") {
    const deduped = deduplicateByEventId(results);
    const first = results[0];
    return {
      ...first,
      events: deduped,
      totalEvents: deduped.length,
    };
  }

  if (toolId === "list_calendars") {
    const seen = new Set<string>();
    const calendars: Record<string, unknown>[] = [];
    for (const r of results) {
      const items = (r as { calendars?: { id?: string }[] }).calendars;
      if (!Array.isArray(items)) continue;
      for (const cal of items) {
        if (cal.id && seen.has(cal.id)) continue;
        if (cal.id) seen.add(cal.id);
        calendars.push(cal as unknown as Record<string, unknown>);
      }
    }
    const first = results[0];
    return { ...first, calendars, totalCalendars: calendars.length };
  }

  if (toolId === "get_freebusy") {
    const allCalendars: Record<string, unknown>[] = [];
    for (const r of results) {
      const cals = (r as { calendars?: Record<string, unknown>[] }).calendars;
      if (Array.isArray(cals)) allCalendars.push(...cals);
    }
    return { ...results[0], calendars: allCalendars };
  }

  if (toolId === "find_available_slots") {
    const slotArrays = results.map(
      (r) =>
        ((r as { availableSlots?: { start: string; end: string }[] })
          .availableSlots ?? []) as { start: string; end: string }[],
    );
    if (slotArrays.length === 0) return { availableSlots: [], totalFound: 0 };

    let intersection = slotArrays[0];
    for (let i = 1; i < slotArrays.length; i++) {
      const next = slotArrays[i];
      const newIntersection: { start: string; end: string }[] = [];
      for (const a of intersection) {
        for (const b of next) {
          const start = a.start > b.start ? a.start : b.start;
          const end = a.end < b.end ? a.end : b.end;
          if (start < end) newIntersection.push({ start, end });
        }
      }
      intersection = newIntersection;
    }
    return {
      ...results[0],
      availableSlots: intersection,
      totalFound: intersection.length,
    };
  }

  return results[0];
}

const googleScopes = [GOOGLE_SCOPES.CALENDAR, GOOGLE_SCOPES.CALENDAR_EVENTS];

/** Clones env with a different bearer, so tools never share a mutable auth slot. */
const withToken = (env: Env, token: string): Env => ({
  ...env,
  MESH_REQUEST_CONTEXT: { ...env.MESH_REQUEST_CONTEXT, authorization: token },
});

// deno-lint-ignore no-explicit-any
const onChangeHandler = async (_env: Env, config: any) => {
  try {
    const state = config?.state;
    const connectionId =
      config?.connectionId ?? _env.MESH_REQUEST_CONTEXT?.connectionId;
    const json = state?.SERVICE_ACCOUNT_JSON;
    const emails = (state?.IMPERSONATE_EMAILS ?? [])
      .map((e: string) => e.trim())
      .filter(Boolean);
    const leadMinutes = state?.LEAD_MINUTES ?? 10;

    if (!connectionId || !json || emails.length === 0) {
      return;
    }

    const saConfig = {
      connectionId,
      serviceAccountJson: json,
      impersonateEmails: emails,
      leadMinutes,
    };
    cacheConnection(saConfig);
    saveSAConfig(saConfig).catch((err) =>
      console.error("[onChange] Failed to persist SA config:", err),
    );
  } catch (error) {
    console.error(
      "[onChange] Error caching connection:",
      error instanceof Error ? error.message : String(error),
    );
  }
};

const runtime = withRuntime<Env, typeof StateSchema, Registry>({
  configuration: {
    onChange: onChangeHandler,
    scopes: ["EVENT_BUS::*"],
    state: StateSchema,
  },
  events: {
    handlers: {
      SELF: {
        events: ["google-calendar.*"],
        handler: async ({ events }) => {
          for (const event of events) {
            console.log(`[SELF] Event: ${event.type}`);
          }
          return { success: true };
        },
      },
    },
  },
  tools: (env: Env) => [
    // Calendar tools wrapped with SA auth + fan-out
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...(tools as any[]).map((createTool: (env: any) => any) => {
      const tool = createTool(env);
      const shouldFanOut = FAN_OUT_TOOLS.has(tool.id);

      return {
        ...tool,
        // The runtime keeps the tools it built for the first request, so
        // `env` above belongs to that request. Read the service account
        // config from the request being served.
        // deno-lint-ignore no-explicit-any
        execute: async (args: any) => {
          const requestEnv = args.runtimeContext.env as Env;
          const state = requestEnv.MESH_REQUEST_CONTEXT?.state;
          const json = state?.SERVICE_ACCOUNT_JSON;
          const emails = (state?.IMPERSONATE_EMAILS ?? [])
            .map((e: string) => e.trim())
            .filter(Boolean);

          if (!json || emails.length === 0) {
            throw new Error(
              "Service account not configured. Please fill in SERVICE_ACCOUNT_JSON and IMPERSONATE_EMAILS in the MCP settings.",
            );
          }

          // One tool instance per impersonated user, each with its own token.
          // Mutating a shared MESH_REQUEST_CONTEXT.authorization would let
          // parallel branches read each other's token.
          const runAs = async (email: string) => {
            const token = await getServiceAccountAccessToken(
              json,
              googleScopes,
              email,
            );
            return createTool(withToken(requestEnv, token)).execute(args);
          };

          if (!shouldFanOut || emails.length === 1) {
            return runAs(emails[0]);
          }

          const results = await Promise.all(emails.map(runAs));

          return mergeResults(tool.id, results);
        },
      };
    }),
    // Trigger tools (TRIGGER_CONFIGURE / TRIGGER_UNCONFIGURE) — no SA auth needed
    ...triggers.tools(),
  ],
});

// Bootstrap from Supabase: trigger credentials + SA connection configs.
// This lets the scheduler start scanning immediately after pod restart,
// without waiting for onChange to fire per-connection.
if (isSupabaseConfigured()) {
  try {
    const [allCreds, allConfigs] = await Promise.all([
      loadAllTriggerCredentials(),
      loadAllSAConfigs(),
    ]);
    for (const config of allConfigs) {
      cacheConnection(config);
    }
    console.log(
      `[BOOTSTRAP] Loaded ${allCreds.length} trigger credential(s), ${allConfigs.length} SA config(s)`,
    );
  } catch (error) {
    console.error("[BOOTSTRAP] Failed to load from Supabase:", error);
  }
} else {
  console.warn(
    "[BOOTSTRAP] Supabase not configured — triggers and scheduler will not persist. " +
      "Set SUPABASE_URL / SUPABASE_ANON_KEY.",
  );
}

// Start the background scheduler for upcoming-meeting notifications.
// Runs every 5 minutes, scanning all cached connections' calendars.
setImmediate(() => startScheduler(5 * 60 * 1000));

// Graceful shutdown (Discord pattern)
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`[Shutdown] Received ${signal}`);
    stopScheduler();
    process.exit(0);
  });
}

// Webhook routes (/health, /calendar/events/:connectionId) handled by Hono
// router. A 404 means "not a webhook route" — fall through to /mcp.
serve(async (req, env, ctx) => {
  const webhookResponse = await webhookRouter.fetch(req, env, ctx);
  if (webhookResponse.status !== 404) {
    return webhookResponse;
  }
  return runtime.fetch(req, env, ctx);
});
