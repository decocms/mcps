/**
 * Page builder detection.
 *
 * Elementor and Divi keep a page's layout outside the plain post content
 * (Elementor in `_elementor_data`, Divi in `et_pb_*` shortcodes that only its
 * builder can lay out). Rewriting that content through the REST API breaks the
 * page, so content edits on such pages are refused; title and excerpt are safe.
 */
import { readTextLimited } from "./body.ts";
import { WordPressError, type WpClient } from "./wp.ts";

export type PageBuilder = "elementor" | "divi";

export interface ContentLike {
  content?: { raw?: string; rendered?: string } | string;
  meta?: Record<string, unknown> | unknown[];
  template?: string;
}

const NAMES: Record<PageBuilder, string> = {
  elementor: "Elementor",
  divi: "Divi",
};

/** Which builder, if any, owns this page or post's layout. */
export function detectPageBuilder(item: ContentLike): PageBuilder | null {
  const meta = item.meta && !Array.isArray(item.meta) ? item.meta : {};
  const content =
    typeof item.content === "string"
      ? item.content
      : `${item.content?.raw ?? ""}\n${item.content?.rendered ?? ""}`;

  const elementorData = meta._elementor_data;
  if (
    (typeof elementorData === "string" && elementorData.length > 2) ||
    meta._elementor_edit_mode === "builder" ||
    (item.template ?? "").startsWith("elementor_") ||
    /data-elementor-type=|class="[^"]*\belementor elementor-\d+/.test(content)
  ) {
    return "elementor";
  }
  if (
    /\[et_pb_[a-z_]+|<!-- wp:divi\//.test(content) ||
    meta._et_pb_use_builder === "on"
  ) {
    return "divi";
  }
  return null;
}

export function pageBuilderName(builder: PageBuilder): string {
  return NAMES[builder];
}

/** The refusal for a content edit on a builder page. */
export function pageBuilderRefusal(
  builder: PageBuilder,
  type: "page" | "post",
  id: number,
): string {
  const name = NAMES[builder];
  return `${type === "page" ? "Page" : "Post"} ${id} is built with ${name}. Rewriting it through WordPress would break the ${name} layout, so content edits are refused. You can still change its title or excerpt (and SEO fields in the SEO plugin); layout and text changes need to be made in ${name}'s editor.`;
}

/** Builders named by active plugins (from /wp/v2/plugins) or the theme. */
export function buildersFromSite(input: {
  plugins?: Array<{ plugin?: string; status?: string }>;
  theme?: { stylesheet?: string; template?: string } | null;
  homepageHtml?: string;
}): PageBuilder[] {
  const found = new Set<PageBuilder>();
  for (const plugin of input.plugins ?? []) {
    if (plugin.status !== "active") continue;
    const slug = (plugin.plugin ?? "").split("/")[0].toLowerCase();
    if (slug === "elementor" || slug === "elementor-pro")
      found.add("elementor");
    if (slug === "divi-builder") found.add("divi");
  }
  const themeNames = [input.theme?.stylesheet, input.theme?.template].map(
    (name) => (name ?? "").toLowerCase(),
  );
  if (themeNames.some((name) => name === "divi" || name === "extra"))
    found.add("divi");
  const html = input.homepageHtml ?? "";
  // The generator tag can be turned off; the builder's markup and assets
  // (wp-content/plugins/elementor or elementor-pro) still give it away.
  if (
    /<meta[^>]+name="generator"[^>]+content="Elementor|data-elementor-type=|\/plugins\/elementor(-pro)?\//i.test(
      html,
    )
  )
    found.add("elementor");
  if (/et_pb_|<meta[^>]+content="Divi/i.test(html)) found.add("divi");
  return [...found];
}

export interface SiteSignals {
  /** Installed plugins, or null when this user cannot list them (non-admins). */
  plugins: Array<{ plugin?: string; status?: string; name?: string }> | null;
  theme: {
    stylesheet?: string;
    template?: string;
    name?: { rendered?: string } | string;
    version?: string;
    is_block_theme?: boolean;
  } | null;
  /** Start of the public homepage HTML, or null when it could not be read. */
  homepageHtml: string | null;
}

/** Runs an optional lookup; a permission error just means "not visible to this user". */
export async function optional<T>(run: () => Promise<T>): Promise<T | null> {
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

const HOMEPAGE_BYTES = 1024 * 1024;

/** The start of the public homepage: generator tags and builder markers live there. */
async function homepageHtml(client: WpClient): Promise<string | null> {
  // Outside the try: an unsafe site URL must fail the call, not read as "no homepage".
  await client.assertSafe();
  try {
    const response = await client.fetchPage("/");
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    return await readTextLimited(response, HOMEPAGE_BYTES, { truncate: true });
  } catch {
    return null;
  }
}

/** What the site says about its plugins, theme and homepage. */
export async function readSiteSignals(client: WpClient): Promise<SiteSignals> {
  // Before any request: nothing may reach the site until its address is checked.
  await client.assertSafe();
  const [plugins, themes, html] = await Promise.all([
    optional(
      async () =>
        (await client.request<SiteSignals["plugins"]>("/wp/v2/plugins")).data,
    ),
    // The theme only names Divi; a failing themes route (500s happen) must not
    // block an edit, so any WordPress error here just means "unknown theme".
    client
      .request<Array<NonNullable<SiteSignals["theme"]>>>("/wp/v2/themes", {
        query: { status: "active" },
      })
      .then(({ data }) => data)
      .catch((error) => {
        if (error instanceof WordPressError) return null;
        throw error;
      }),
    homepageHtml(client),
  ]);
  return {
    plugins: Array.isArray(plugins) ? plugins : null,
    theme: Array.isArray(themes) ? (themes[0] ?? null) : null,
    homepageHtml: html,
  };
}

/**
 * The refusal for a content edit on this item, or null when it is safe.
 *
 * Fails closed: Elementor only exposes its meta (`_elementor_data`,
 * `_elementor_edit_mode`) in the REST API since early 2025, so with Elementor
 * active and none of its meta on the item, the page may still be an Elementor
 * page. With no plugin list and no homepage to look at there is no way to
 * tell, and the edit is refused too.
 */
export function contentEditRefusal(
  item: ContentLike,
  site: SiteSignals,
  type: "page" | "post",
  id: number,
): string | null {
  const own = detectPageBuilder(item);
  if (own) return pageBuilderRefusal(own, type, id);
  const label = `${type === "page" ? "Page" : "Post"} ${id}`;
  const keep = "The title and excerpt can still be changed.";
  if (site.plugins === null && site.homepageHtml === null) {
    return `Cannot tell whether ${label} is managed by a page builder (Elementor, Divi): this user cannot list plugins and the homepage could not be read. Content edits are refused so a builder layout is not broken. ${keep} Reconnecting with an Administrator account lets this check run.`;
  }
  const active = buildersFromSite({
    plugins: site.plugins ?? undefined,
    theme: site.theme,
    homepageHtml: site.homepageHtml ?? undefined,
  });
  const meta = item.meta && !Array.isArray(item.meta) ? item.meta : {};
  if (active.includes("elementor") && !("_elementor_edit_mode" in meta)) {
    return `Elementor is active on this site, but this version does not say through the REST API which pages it manages (updating Elementor fixes that), so ${label} may be an Elementor page. Content edits are refused so its layout is not broken. ${keep}`;
  }
  return null;
}
