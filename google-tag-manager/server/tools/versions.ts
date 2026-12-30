/**
 * Workspace Status & Container Version Tools
 *
 * Tools to review what a workspace would change, turn it into a container
 * version, and publish a version (or roll back to an older one).
 */

import { createPrivateTool } from "@decocms/runtime/tools";
import { z } from "zod";
import type { Env } from "../main.ts";
import { GTMClient, getAccessToken } from "../lib/gtm-client.ts";
import type { ContainerVersion } from "../lib/types.ts";

const idsSchema = {
  accountId: z.string().describe("Account ID (e.g., '12345')"),
  containerId: z.string().describe("Container ID (e.g., '67890')"),
};

const VersionSummarySchema = z.object({
  containerVersionId: z.string().optional().describe("Container version ID"),
  name: z.string().optional().describe("Version name"),
  description: z.string().optional().describe("Version notes"),
  fingerprint: z.string().optional().describe("Version fingerprint"),
  tagManagerUrl: z.string().optional().describe("Tag Manager URL"),
  tagCount: z.number().describe("Number of tags in the version"),
  triggerCount: z.number().describe("Number of triggers in the version"),
  variableCount: z.number().describe("Number of variables in the version"),
});

const summarize = (v: ContainerVersion | undefined) => ({
  containerVersionId: v?.containerVersionId,
  name: v?.name,
  description: v?.description,
  fingerprint: v?.fingerprint,
  tagManagerUrl: v?.tagManagerUrl,
  tagCount: v?.tag?.length ?? 0,
  triggerCount: v?.trigger?.length ?? 0,
  variableCount: v?.variable?.length ?? 0,
});

// ============================================================================
// Get Workspace Status Tool
// ============================================================================

// Every entity type a GTM workspace change can carry, with the field that holds
// its id (Entity resource, GTM API v2).
const ENTITY_ID_FIELDS: Record<string, string> = {
  tag: "tagId",
  trigger: "triggerId",
  variable: "variableId",
  folder: "folderId",
  client: "clientId",
  transformation: "transformationId",
  zone: "zoneId",
  customTemplate: "templateId",
  builtInVariable: "type",
  gtagConfig: "gtagConfigId",
};

export const createGetWorkspaceStatusTool = (env: Env) =>
  createPrivateTool({
    id: "get_workspace_status",
    description:
      "[read-only] Review a GTM workspace before submitting it. Returns its pending changes (every entity type: tags, triggers, variables, folders, clients, transformations, zones, custom templates, built-in variables, gtag configs; custom template changes mean template CODE changed, show them to the human), merge conflicts, and the latest vs live container version ids. The change list is relative to the version the workspace was based on, NOT to what is live: when hasUnpublishedVersions is true, publishing a version made from this workspace ALSO ships every change between the live version and the latest version (including changes undone by a rollback to an older version). Say so to the human before asking for approval.",
    inputSchema: z.object({
      ...idsSchema,
      workspaceId: z.string().describe("Workspace ID (e.g., '5')"),
    }),
    outputSchema: z.object({
      changes: z
        .array(
          z.object({
            changeStatus: z.string().optional(),
            type: z.string(),
            id: z.string().optional(),
            name: z.string().optional(),
          }),
        )
        .describe("Pending changes in the workspace"),
      mergeConflictCount: z
        .number()
        .describe(
          "Number of merge conflicts with the latest container version",
        ),
      latestVersionId: z
        .string()
        .optional()
        .describe("Latest container version id (published or not)"),
      liveVersionId: z
        .string()
        .optional()
        .describe("Currently published container version id"),
      hasUnpublishedVersions: z
        .boolean()
        .describe(
          "True when latestVersionId != liveVersionId: a publish from this workspace also ships those versions' changes",
        ),
    }),
    execute: async ({ context }) => {
      const client = new GTMClient({ accessToken: getAccessToken(env) });
      const [status, latest, live] = await Promise.all([
        client.getWorkspaceStatus(
          context.accountId,
          context.containerId,
          context.workspaceId,
        ),
        client.getLatestVersionHeader(context.accountId, context.containerId),
        client.getLiveVersion(context.accountId, context.containerId),
      ]);
      const changes = (status.workspaceChange || []).map((c) => {
        const type = Object.keys(c).find(
          (k) => k !== "changeStatus" && c[k] && typeof c[k] === "object",
        );
        const raw = type ? c[type] : undefined;
        const entity = (Array.isArray(raw) ? raw[0] : raw) as
          | Record<string, unknown>
          | undefined;
        const idField = type ? (ENTITY_ID_FIELDS[type] ?? `${type}Id`) : "";
        const id = entity?.[idField];
        const name = entity?.name;
        return {
          changeStatus: c.changeStatus,
          type: type ?? "unknown",
          id: id == null ? undefined : String(id),
          name: name == null ? undefined : String(name),
        };
      });
      const latestVersionId = latest.containerVersionId;
      const liveVersionId = live.containerVersionId;
      return {
        changes,
        mergeConflictCount: status.mergeConflict?.length ?? 0,
        latestVersionId,
        liveVersionId,
        hasUnpublishedVersions:
          !!latestVersionId && latestVersionId !== liveVersionId,
      };
    },
  });

// ============================================================================
// Create Version From Workspace Tool
// ============================================================================

export const createCreateWorkspaceVersionTool = (env: Env) =>
  createPrivateTool({
    id: "create_workspace_version",
    description:
      "[writes, not live] Create a container version from a workspace (GTM 'Submit' without publishing). Call get_workspace_status first. Google then replaces the workspace with a new one (see newWorkspaceId). The version is NOT live until publish_version is called. Fails with compilerError or mergeConflict when the workspace is not publishable: fix it first.",
    inputSchema: z.object({
      ...idsSchema,
      workspaceId: z.string().describe("Workspace ID (e.g., '5')"),
      name: z.string().describe("Version name"),
      notes: z.string().optional().describe("Version notes"),
    }),
    outputSchema: z.object({
      version: VersionSummarySchema.optional().describe("Created version"),
      compilerError: z.boolean().describe("True if the workspace has errors"),
      mergeConflict: z
        .boolean()
        .describe("True if the workspace conflicts with the latest version"),
      syncError: z.boolean().describe("True if the workspace sync failed"),
      newWorkspaceId: z
        .string()
        .optional()
        .describe("ID of the workspace that replaces the submitted one"),
    }),
    execute: async ({ context }) => {
      const client = new GTMClient({ accessToken: getAccessToken(env) });
      const res = await client.createVersionFromWorkspace(
        context.accountId,
        context.containerId,
        context.workspaceId,
        {
          name: context.name,
          ...(context.notes ? { notes: context.notes } : {}),
        },
      );
      return {
        version: res.containerVersion
          ? summarize(res.containerVersion)
          : undefined,
        compilerError: res.compilerError ?? false,
        mergeConflict: res.syncStatus?.mergeConflict ?? false,
        syncError: res.syncStatus?.syncError ?? false,
        newWorkspaceId: res.newWorkspacePath?.split("/").pop(),
      };
    },
  });

// ============================================================================
// Get Live Version Tool
// ============================================================================

export const createGetLiveVersionTool = (env: Env) =>
  createPrivateTool({
    id: "get_live_version",
    description:
      "[read-only] Get the currently published (live) container version. Note its containerVersionId before publishing: publishing it again is the rollback. After a rollback the newer version is still the latest one, so the next workspace submit carries its changes again unless they are removed from the workspace.",
    inputSchema: z.object(idsSchema),
    outputSchema: z.object({ version: VersionSummarySchema }),
    execute: async ({ context }) => {
      const client = new GTMClient({ accessToken: getAccessToken(env) });
      const live = await client.getLiveVersion(
        context.accountId,
        context.containerId,
      );
      return { version: summarize(live) };
    },
  });

// ============================================================================
// Publish Version Tool
// ============================================================================

export const createPublishVersionTool = (env: Env) =>
  createPrivateTool({
    id: "publish_version",
    description:
      "[DESTRUCTIVE: changes production] Publish a container version: it goes live on every site using the container. Only call it when a human approved this exact containerVersionId. To roll back, publish the previous live version ID (from get_live_version before publishing). The fingerprint only guards against the version itself being edited, not against someone else publishing meanwhile: re-check get_live_version right before publishing.",
    inputSchema: z.object({
      ...idsSchema,
      containerVersionId: z
        .string()
        .describe("Container version ID to publish (e.g., '42')"),
      fingerprint: z
        .string()
        .optional()
        .describe(
          "Version fingerprint. When set, the publish fails if the version changed since it was read.",
        ),
    }),
    outputSchema: z.object({
      version: VersionSummarySchema.optional().describe("Published version"),
      compilerError: z.boolean().describe("True if the version has errors"),
    }),
    execute: async ({ context }) => {
      const client = new GTMClient({ accessToken: getAccessToken(env) });
      const res = await client.publishVersion(
        context.accountId,
        context.containerId,
        context.containerVersionId,
        context.fingerprint,
      );
      return {
        version: res.containerVersion
          ? summarize(res.containerVersion)
          : undefined,
        compilerError: res.compilerError ?? false,
      };
    },
  });

export const versionTools = [
  createGetWorkspaceStatusTool,
  createCreateWorkspaceVersionTool,
  createGetLiveVersionTool,
  createPublishVersionTool,
];
