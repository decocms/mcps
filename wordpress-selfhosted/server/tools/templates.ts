/**
 * Block theme templates (Site Editor). On block themes the home page, the
 * header and the footer are often templates, not pages.
 */
import { z } from "zod";
import { createWpTool } from "../lib/tool.ts";

interface WpTemplate {
  id: string;
  slug?: string;
  theme?: string;
  type?: string;
  source?: string;
  title?: { raw?: string; rendered?: string } | string;
  description?: string;
  content?: { raw?: string } | string;
  modified?: string;
}

const templateTitle = (template: WpTemplate) =>
  typeof template.title === "string"
    ? template.title
    : (template.title?.raw ?? template.title?.rendered ?? "");

const kind = z
  .enum(["template", "template-part"])
  .default("template")
  .describe(
    '"template" for whole-page templates (home, single, page…), "template-part" for header/footer',
  );

const routeFor = (type: "template" | "template-part") =>
  type === "template" ? "/wp/v2/templates" : "/wp/v2/template-parts";

export const listTemplatesTool = createWpTool({
  id: "WORDPRESS_LIST_TEMPLATES",
  description:
    "List the block theme's templates (or template parts such as header and footer). Only block themes have them; on a block theme the home page is usually the 'front-page', 'home' or 'index' template. Read-only: editing templates is not supported.",
  inputSchema: z.object({ kind }),
  handler: async (input, client) => {
    const { data } = await client.request<WpTemplate[]>(routeFor(input.kind), {
      query: {
        context: "edit",
        _fields: "id,slug,theme,type,source,title,description,modified",
      },
    });
    return {
      items: data.map((template) => ({
        id: template.id,
        slug: template.slug ?? null,
        title: templateTitle(template),
        description: template.description ?? null,
        source: template.source ?? null,
        modified: template.modified ?? null,
      })),
      note:
        data.length === 0
          ? "No templates: the active theme is probably a classic (non-block) theme, so pages and the Customizer define the layout."
          : undefined,
    };
  },
});

export const getTemplateTool = createWpTool({
  id: "WORDPRESS_GET_TEMPLATE",
  description:
    'Read one block theme template or template part by id (e.g. "twentytwentyfive//home"), including its raw block markup.',
  inputSchema: z.object({
    kind,
    id: z
      .string()
      .regex(/^[^/\s?#]+\/\/[^/\s?#]+$/, 'Use the template id "theme//slug"')
      .describe('Template id, "theme//slug"'),
  }),
  handler: async (input, client) => {
    const { data } = await client.request<WpTemplate>(
      `${routeFor(input.kind)}/${input.id}`,
      {
        query: { context: "edit" },
      },
    );
    return {
      id: data.id,
      slug: data.slug ?? null,
      title: templateTitle(data),
      description: data.description ?? null,
      source: data.source ?? null,
      modified: data.modified ?? null,
      content:
        typeof data.content === "string"
          ? data.content
          : (data.content?.raw ?? null),
    };
  },
});

export const templateTools = [listTemplatesTool, getTemplateTool];
