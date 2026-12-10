/**
 * Site-level tools: what the site is, and its title and tagline.
 */
import { z } from "zod";
import { buildersFromSite, pageBuilderName } from "../lib/page-builder.ts";
import { createWpTool } from "../lib/tool.ts";
import { WordPressError, type WpClient } from "../lib/wp.ts";

interface RestIndex {
  name?: string;
  description?: string;
  url?: string;
  home?: string;
  show_on_front?: string;
  page_on_front?: number;
  page_for_posts?: number;
  namespaces?: string[];
  authentication?: Record<string, unknown>;
}

interface Theme {
  stylesheet?: string;
  template?: string;
  name?: { rendered?: string } | string;
  version?: string;
  is_block_theme?: boolean;
}

/** Runs an optional lookup; a permission error just means "not visible to this user". */
async function optional<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof WordPressError &&
      [401, 403, 404].includes(error.status)
    )
      return null;
    throw error;
  }
}

/** The public homepage, for the WordPress version and builder markers in its HTML. */
async function homepageHtml(client: WpClient): Promise<string> {
  try {
    const response = await fetch(`${client.siteUrl}/`, {
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return "";
    return (await response.text()).slice(0, 500_000);
  } catch {
    return "";
  }
}

export const getSiteInfoTool = createWpTool({
  id: "WORDPRESS_GET_SITE_INFO",
  description:
    "Get the WordPress site's title, tagline, address, version (when the site exposes it), the connected user's role, whether application passwords are enabled, the active theme (and whether it is a block theme, where the home page is often a template instead of a page), what the front page shows, and any detected page builder (Elementor, Divi). Call this first.",
  inputSchema: z.object({}),
  handler: async (_input, client) => {
    const index = (await client.request<RestIndex>("/")).data;
    const me = (
      await client.request<{
        id: number;
        name?: string;
        slug?: string;
        roles?: string[];
        capabilities?: Record<string, boolean>;
      }>("/wp/v2/users/me", { query: { context: "edit" } })
    ).data;
    const themes = await optional(
      async () =>
        (
          await client.request<Theme[]>("/wp/v2/themes", {
            query: { status: "active" },
          })
        ).data,
    );
    const theme = themes?.[0] ?? null;
    const plugins = await optional(
      async () =>
        (
          await client.request<
            Array<{ plugin?: string; status?: string; name?: string }>
          >("/wp/v2/plugins")
        ).data,
    );
    const html = await homepageHtml(client);
    const version = html.match(
      /<meta[^>]+name="generator"[^>]+content="WordPress ([\d.]+)"/i,
    )?.[1];
    const builders = buildersFromSite({
      plugins: plugins ?? undefined,
      theme,
      homepageHtml: html,
    });

    return {
      title: index.name ?? null,
      tagline: index.description ?? null,
      url: index.home ?? index.url ?? client.siteUrl,
      wordpressVersion: version ?? null,
      applicationPasswordsEnabled: Boolean(
        index.authentication?.["application-passwords"],
      ),
      user: {
        id: me.id,
        name: me.name ?? null,
        username: me.slug ?? null,
        roles: me.roles ?? [],
        canEditSiteSettings: Boolean(me.capabilities?.manage_options),
        canEditTemplates: Boolean(me.capabilities?.edit_theme_options),
      },
      frontPage: {
        shows: index.show_on_front ?? null,
        pageId: index.page_on_front || null,
        postsPageId: index.page_for_posts || null,
      },
      theme: theme
        ? {
            stylesheet: theme.stylesheet ?? null,
            name:
              typeof theme.name === "string"
                ? theme.name
                : (theme.name?.rendered ?? null),
            version: theme.version ?? null,
            isBlockTheme: theme.is_block_theme ?? null,
          }
        : null,
      pageBuilders: builders.map(pageBuilderName),
      activePlugins:
        plugins
          ?.filter((plugin) => plugin.status === "active")
          .map((plugin) => plugin.name ?? plugin.plugin) ?? null,
    };
  },
});

export const updateSiteIdentityTool = createWpTool({
  id: "WORDPRESS_UPDATE_SITE_IDENTITY",
  description:
    "Change the site title and/or tagline (Settings → General). Needs an Administrator account; editors get a clear error. Changes are live immediately.",
  inputSchema: z.object({
    title: z.string().min(1).optional().describe("New site title"),
    tagline: z
      .string()
      .optional()
      .describe("New tagline (site description); empty string clears it"),
  }),
  annotations: { readOnlyHint: false, idempotentHint: true },
  handler: async (input, client) => {
    if (input.title === undefined && input.tagline === undefined) {
      throw new Error("Pass a title, a tagline, or both.");
    }
    // Editors get 403 rest_forbidden here; the error hint names the Administrator role.
    const { data } = await client.request<{
      title?: string;
      description?: string;
    }>("/wp/v2/settings", {
      method: "POST",
      json: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.tagline !== undefined ? { description: input.tagline } : {}),
      },
    });
    return { title: data.title ?? null, tagline: data.description ?? null };
  },
});

export const siteTools = [getSiteInfoTool, updateSiteIdentityTool];
