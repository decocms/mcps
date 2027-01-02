import { messageTools } from "./messages.ts";
import { chatTools } from "./chats.ts";
import { meetingTools } from "./meetings.ts";
import { eventTools } from "./events.ts";
import { subscriptionTools } from "./subscriptions.ts";
import { perRequestTool } from "../lib/per-request-tool.ts";
import { triggers } from "../lib/trigger-store.ts";

// Every tool factory reads the caller's token / connection from its `env`.
// Wrap them so `execute` rebuilds the tool from the request being served
// (see lib/per-request-tool.ts) instead of the env of the first request.
const perRequest = (factories: Parameters<typeof perRequestTool>[0][]) =>
  factories.map(perRequestTool);

export const tools = [
  // Channel tools (SEND_MESSAGE, LIST_TEAMS, etc.)
  ...perRequest(messageTools),
  // Chat tools (SEND_CHAT_MESSAGE, GET_USER_BY_EMAIL, etc.)
  ...perRequest(chatTools),
  // Meeting tools (CREATE_MEETING, RESCHEDULE_MEETING, ACCEPT/DECLINE, etc.)
  ...perRequest(meetingTools),
  // Webhook subscription lifecycle (agent-driven)
  ...perRequest(subscriptionTools),
  // Event diagnostics (GET_RECENT_EVENTS, CLEAR_RECENT_EVENTS)
  ...perRequest(eventTools),
  // Trigger tools (register/unregister teams.message.received)
  () => triggers.tools(),
];
