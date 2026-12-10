/**
 * Page builder detection.
 *
 * Elementor and Divi keep a page's layout outside the plain post content
 * (Elementor in `_elementor_data`, Divi in `et_pb_*` shortcodes that only its
 * builder can lay out). Rewriting that content through the REST API breaks the
 * page, so content edits on such pages are refused; title and excerpt are safe.
 */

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
  if (/\[et_pb_[a-z_]+/.test(content) || meta._et_pb_use_builder === "on") {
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
  if (/<meta[^>]+name="generator"[^>]+content="Elementor/i.test(html))
    found.add("elementor");
  if (/et_pb_|<meta[^>]+content="Divi/i.test(html)) found.add("divi");
  return [...found];
}
