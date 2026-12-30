import { z } from "zod";
import { createPrivateTool } from "@decocms/runtime/tools";
import type { Env } from "../../shared/deco.gen.ts";
import { GaClient } from "../lib/ga-client.ts";
import { resolveProperty } from "../lib/env.ts";
import {
  PropertyResponseSchema,
  CustomDimensionsAndMetricsResponseSchema,
  CustomDimensionSchema,
  CreateCustomDimensionResponseSchema,
} from "../lib/schemas.ts";

const propertySchema = z

  .string()

  .optional()

  .describe(
    "GA4 Property identifier — 'properties/1234567' or just '1234567'. Falls back to the default propertyId configured for this integration when omitted.",
  );

export const getPropertyDetailsTool = (env: Env) =>
  createPrivateTool({
    id: "get-property-details",
    description:
      "Returns metadata and configuration details about a GA4 property.",
    inputSchema: z.object({ property: propertySchema }),
    outputSchema: PropertyResponseSchema,
    execute: async ({ context: args }) => {
      const client = GaClient.fromEnv(env);
      try {
        const result = await client.getProperty(
          resolveProperty(env, args.property),
        );
        return PropertyResponseSchema.parse({ response: result });
      } catch (error) {
        throw new Error(
          `Failed to retrieve property details: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  });

export const getCustomDimensionsAndMetricsTool = (env: Env) =>
  createPrivateTool({
    id: "get-custom-dimensions-and-metrics",
    description:
      "Retrieves the custom dimensions and custom metrics configured for a GA4 property.",
    inputSchema: z.object({ property: propertySchema }),
    outputSchema: CustomDimensionsAndMetricsResponseSchema,
    execute: async ({ context: args }) => {
      const client = GaClient.fromEnv(env);
      try {
        const property = resolveProperty(env, args.property);
        // Both calls are independent — run in parallel to halve latency.
        const [dimensions, metrics] = await Promise.all([
          client.listCustomDimensions(property),
          client.listCustomMetrics(property),
        ]);

        return CustomDimensionsAndMetricsResponseSchema.parse({
          dimensions,
          metrics,
        });
      } catch (error) {
        throw new Error(
          `Failed to retrieve custom dimensions/metrics: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  });

export const createCustomDimensionTool = (env: Env) =>
  createPrivateTool({
    id: "create-custom-dimension",
    description:
      "Creates a custom dimension on a GA4 property (e.g. a USER-scoped dimension for an A/B test user property). Idempotent: if a dimension with the same parameterName and scope already exists, returns it with created=false instead of failing. Requires the connection to be authorized with the analytics.edit scope (reconnect if it was authorized before this tool existed).",
    inputSchema: z.object({
      property: propertySchema,
      parameterName: z
        .string()
        .regex(
          /^[A-Za-z][A-Za-z0-9_]*$/,
          "Must start with a letter and contain only letters, digits and underscores.",
        )
        .max(40)
        .describe(
          "Event parameter or user property name, exactly as sent by the site (e.g. 'exp_minicart_recomendados'). USER scope allows at most 24 characters.",
        ),
      displayName: z
        .string()
        .max(82)
        .regex(
          /^[A-Za-z][A-Za-z0-9_ ]*$/,
          "Must start with a letter and contain only letters, digits, spaces and underscores.",
        )
        .describe(
          "Name shown in the GA4 UI and reports (letters, digits, spaces and underscores; e.g. 'Teste AB Minicart').",
        ),
      scope: z
        .enum(["EVENT", "USER", "ITEM"])
        .describe(
          "EVENT for event parameters, USER for user properties, ITEM for item parameters.",
        ),
      description: z.string().max(150).optional(),
      disallowAdsPersonalization: z
        .boolean()
        .optional()
        .describe("Only valid for USER scope."),
    }),
    outputSchema: CreateCustomDimensionResponseSchema,
    execute: async ({ context: args }) => {
      const client = GaClient.fromEnv(env);
      try {
        if (args.scope === "USER" && args.parameterName.length > 24) {
          throw new Error(
            "USER-scoped parameterName must have at most 24 characters.",
          );
        }
        if (args.scope !== "USER" && args.disallowAdsPersonalization != null) {
          throw new Error(
            "disallowAdsPersonalization is only valid for USER scope.",
          );
        }
        const property = resolveProperty(env, args.property);
        const existing = (await client.listCustomDimensions(property)) as {
          customDimensions?: Array<{ parameterName?: string; scope?: string }>;
        };
        const found = existing.customDimensions?.find(
          (d) =>
            d.parameterName === args.parameterName && d.scope === args.scope,
        );
        if (found) {
          return CreateCustomDimensionResponseSchema.parse({
            created: false,
            dimension: found,
          });
        }
        const created = await client.createCustomDimension(property, {
          parameterName: args.parameterName,
          displayName: args.displayName,
          scope: args.scope,
          ...(args.description ? { description: args.description } : {}),
          ...(args.disallowAdsPersonalization != null
            ? { disallowAdsPersonalization: args.disallowAdsPersonalization }
            : {}),
        });
        return CreateCustomDimensionResponseSchema.parse({
          created: true,
          dimension: CustomDimensionSchema.parse(created),
        });
      } catch (error) {
        throw new Error(
          `Failed to create custom dimension: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  });
