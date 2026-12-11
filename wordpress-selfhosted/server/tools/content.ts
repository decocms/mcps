/**
 * Pages and posts: list, read, create drafts, update, publish.
 *
 * Nothing here publishes on its own: new content is always a draft, an update
 * keeps the current status unless one is passed, and publishing is its own
 * tool.
 */
import { z } from "zod";
import {
  contentEditRefusal,
  detectPageBuilder,
  pageBuilderName,
  readSiteSignals,
} from "../lib/page-builder.ts";
import { contentType, createWpTool, routeFor } from "../lib/tool.ts";
import type { WpClient } from "../lib/wp.ts";

interface WpContent {
  id: number;
  type?: string;
  slug?: string;
  status?: string;
  link?: string;
  modified?: string;
  parent?: number;
  template?: string;
  featured_media?: number;
  title?: { raw?: string; rendered?: string };
  content?: { raw?: string; rendered?: string };
  excerpt?: { raw?: string; rendered?: string };
  meta?: Record<string, unknown> | unknown[];
}

const title = (item: WpContent) =>
  item.title?.raw ?? item.title?.rendered ?? "";

function summary(item: WpContent) {
  return {
    id: item.id,
    type: item.type ?? null,
    title: title(item),
    status: item.status ?? null,
    link: item.link ?? null,
    modified: item.modified ?? null,
  };
}

async function fetchItem(client: WpClient, type: "page" | "post", id: number) {
  return (
    await client.request<WpContent>(`${routeFor(type)}/${id}`, {
      query: { context: "edit" },
    })
  ).data;
}

const statusFilter = z
  .enum(["any", "publish", "draft", "pending", "private", "future"])
  .default("any")
  .describe('Filter by status; "any" (default) includes drafts');

export const listContentTool = createWpTool({
  id: "WORDPRESS_LIST_CONTENT",
  description:
    "List or search pages or posts. Returns id, title, status, link and last-modified date, newest first, with the total count. Use the id with WORDPRESS_GET_CONTENT.",
  inputSchema: z.object({
    type: contentType,
    search: z
      .string()
      .optional()
      .describe("Text to search for in title and content"),
    status: statusFilter,
    perPage: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(20)
      .describe("Items per page (max 100)"),
    page: z.number().int().min(1).default(1).describe("Page number, from 1"),
  }),
  handler: async (input, client) => {
    const { data, headers } = await client.request<WpContent[]>(
      routeFor(input.type),
      {
        query: {
          context: "edit",
          search: input.search,
          status: input.status,
          per_page: input.perPage,
          page: input.page,
          orderby: input.search ? undefined : "modified",
          _fields: "id,type,title,status,link,modified",
        },
      },
    );
    // Some caches and security plugins drop these headers: null means unknown.
    const header = (name: string) => {
      const value = headers.get(name);
      return value !== null && /^\d+$/.test(value.trim())
        ? Number(value)
        : null;
    };
    return {
      items: data.map(summary),
      total: header("x-wp-total"),
      totalPages: header("x-wp-totalpages"),
    };
  },
});

export const getContentTool = createWpTool({
  id: "WORDPRESS_GET_CONTENT",
  description:
    "Read one page or post: raw content (the block markup you edit), rendered HTML, excerpt, status, template, meta, and the page builder that owns it, if any. When pageBuilder is set, only the title and excerpt may be changed.",
  inputSchema: z.object({
    type: contentType,
    id: z.number().int().describe("Page or post id"),
  }),
  handler: async (input, client) => {
    const item = await fetchItem(client, input.type, input.id);
    const builder = detectPageBuilder(item);
    return {
      ...summary(item),
      slug: item.slug ?? null,
      parent: item.parent ?? null,
      template: item.template ?? null,
      featuredMedia: item.featured_media ?? null,
      excerpt: item.excerpt?.raw ?? null,
      content: {
        raw: item.content?.raw ?? null,
        rendered: item.content?.rendered ?? null,
      },
      meta: item.meta ?? null,
      pageBuilder: builder ? pageBuilderName(builder) : null,
    };
  },
});

const editableStatus = z
  .enum(["draft", "pending"])
  .optional()
  .describe(
    "Move to draft or pending review. Leave unset to keep the current status. To publish, use WORDPRESS_PUBLISH_CONTENT.",
  );

export const updateContentTool = createWpTool({
  id: "WORDPRESS_UPDATE_CONTENT",
  description:
    "Update a page or post's title, content or excerpt, or move it back to draft or pending. Fields left out are unchanged, and the status stays as it is unless passed; this tool never publishes (use WORDPRESS_PUBLISH_CONTENT). Editing a page that is already published changes the live site at once. Content edits are refused on pages built with Elementor or Divi, and when the site cannot be checked for them (title and excerpt still work).",
  inputSchema: z.object({
    type: contentType,
    id: z.number().int().describe("Page or post id"),
    title: z.string().optional().describe("New title"),
    content: z
      .string()
      .optional()
      .describe(
        "New full content (block markup or HTML); replaces the existing content",
      ),
    excerpt: z.string().optional().describe("New excerpt"),
    status: editableStatus,
  }),
  annotations: { readOnlyHint: false, idempotentHint: true },
  handler: async (input, client) => {
    const fields = {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.content !== undefined ? { content: input.content } : {}),
      ...(input.excerpt !== undefined ? { excerpt: input.excerpt } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    };
    if (Object.keys(fields).length === 0) {
      throw new Error(
        "Nothing to update: pass title, content, excerpt or status.",
      );
    }
    if (input.content !== undefined) {
      const [item, site] = await Promise.all([
        fetchItem(client, input.type, input.id),
        readSiteSignals(client),
      ]);
      const refusal = contentEditRefusal(item, site, input.type, input.id);
      if (refusal) throw new Error(refusal);
    }
    const { data } = await client.request<WpContent>(
      `${routeFor(input.type)}/${input.id}`,
      {
        method: "POST",
        query: { context: "edit" },
        json: fields,
      },
    );
    return summary(data);
  },
});

export const publishContentTool = createWpTool({
  id: "WORDPRESS_PUBLISH_CONTENT",
  description:
    "Publish a page or post (status → publish), making it live. Only call this when the user asked to publish.",
  inputSchema: z.object({
    type: contentType,
    id: z.number().int().describe("Page or post id"),
  }),
  annotations: { readOnlyHint: false, idempotentHint: true },
  handler: async (input, client) => {
    const { data } = await client.request<WpContent>(
      `${routeFor(input.type)}/${input.id}`,
      {
        method: "POST",
        query: { context: "edit" },
        json: { status: "publish" },
      },
    );
    return summary(data);
  },
});

export const createDraftTool = createWpTool({
  id: "WORDPRESS_CREATE_DRAFT",
  description:
    "Create a new page or post as a draft (never published by this tool). Returns its id and preview link; publish it with WORDPRESS_PUBLISH_CONTENT when the user asks.",
  inputSchema: z.object({
    type: contentType,
    title: z.string().min(1).describe("Title"),
    content: z.string().optional().describe("Content (block markup or HTML)"),
    excerpt: z.string().optional().describe("Excerpt"),
    slug: z
      .string()
      .optional()
      .describe("URL slug; WordPress derives one from the title when unset"),
    parent: z.number().int().optional().describe("Parent page id (pages only)"),
  }),
  annotations: { readOnlyHint: false },
  handler: async (input, client) => {
    const { data } = await client.request<WpContent>(routeFor(input.type), {
      method: "POST",
      query: { context: "edit" },
      json: {
        status: "draft",
        title: input.title,
        content: input.content,
        excerpt: input.excerpt,
        slug: input.slug,
        ...(input.type === "page" && input.parent !== undefined
          ? { parent: input.parent }
          : {}),
      },
    });
    return summary(data);
  },
});

export const contentTools = [
  listContentTool,
  getContentTool,
  updateContentTool,
  publishContentTool,
  createDraftTool,
];
