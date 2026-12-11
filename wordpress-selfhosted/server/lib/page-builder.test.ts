import { afterEach, describe, expect, it } from "bun:test";
import { updateContentTool } from "../tools/content.ts";
import type { Env } from "../types/env.ts";
import {
  buildersFromSite,
  detectPageBuilder,
  readSiteSignals,
} from "./page-builder.ts";
import { createWpClient } from "./wp.ts";

describe("detectPageBuilder", () => {
  it("finds Elementor by its meta, page template or rendered markup", () => {
    expect(
      detectPageBuilder({ meta: { _elementor_data: '[{"id":"a1"}]' } }),
    ).toBe("elementor");
    expect(
      detectPageBuilder({ meta: { _elementor_edit_mode: "builder" } }),
    ).toBe("elementor");
    expect(detectPageBuilder({ template: "elementor_canvas" })).toBe(
      "elementor",
    );
    expect(
      detectPageBuilder({
        content: {
          raw: "<h2>Fallback</h2>",
          rendered:
            '<div data-elementor-type="wp-page" class="elementor elementor-6">',
        },
      }),
    ).toBe("elementor");
  });

  it("finds Divi by its shortcodes", () => {
    expect(
      detectPageBuilder({
        content: {
          raw: "[et_pb_section][et_pb_row]Hi[/et_pb_row][/et_pb_section]",
        },
      }),
    ).toBe("divi");
  });

  it("leaves block and classic content alone", () => {
    expect(
      detectPageBuilder({
        content: {
          raw: "<!-- wp:paragraph --><p>Hi</p><!-- /wp:paragraph -->",
        },
      }),
    ).toBeNull();
    expect(
      detectPageBuilder({
        meta: { _elementor_data: "", footnotes: "" },
        content: "<p>Hi</p>",
      }),
    ).toBeNull();
    expect(detectPageBuilder({ meta: [] })).toBeNull();
  });
});

describe("buildersFromSite", () => {
  it("reads active plugins, the theme and the homepage generator tag", () => {
    expect(
      buildersFromSite({
        plugins: [{ plugin: "elementor/elementor", status: "active" }],
      }),
    ).toEqual(["elementor"]);
    expect(
      buildersFromSite({
        plugins: [{ plugin: "elementor/elementor", status: "inactive" }],
      }),
    ).toEqual([]);
    expect(
      buildersFromSite({
        theme: { stylesheet: "divi-child", template: "Divi" },
      }),
    ).toEqual(["divi"]);
    expect(
      buildersFromSite({
        homepageHtml:
          '<meta name="generator" content="Elementor 3.30.0; features: e_font_icon_svg">',
      }),
    ).toEqual(["elementor"]);
  });
});

describe("WORDPRESS_UPDATE_CONTENT and page builders", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // An IP literal keeps DNS out of the test; the guard still checks it is public.
  const SITE = "https://93.184.216.34";
  const env = {
    MESH_REQUEST_CONTEXT: {
      state: {
        siteUrl: SITE,
        username: "admin",
        applicationPassword: "abcd abcd abcd abcd abcd abcd",
      },
      ensureAuthenticated: () => ({ id: "user" }),
    },
  } as unknown as Env;

  const elementorPage = {
    id: 6,
    type: "page",
    status: "publish",
    title: { raw: "Landing" },
    content: {
      raw: "<h2>Fallback</h2>",
      rendered: '<div data-elementor-type="wp-page">',
    },
    meta: { _elementor_data: '[{"id":"a1"}]' },
  };

  /** A plain page as Elementor older than 2025 shows it: no Elementor meta at all. */
  const plainPage = {
    id: 2,
    type: "page",
    status: "publish",
    title: { raw: "About" },
    content: { raw: "<p>About us</p>", rendered: "<p>About us</p>" },
    meta: { footnotes: "" },
  };

  const forbidden = () =>
    Response.json(
      { code: "rest_cannot_view_plugins", message: "Sorry." },
      { status: 403 },
    );
  const elementorActive = () =>
    Response.json([{ plugin: "elementor/elementor", status: "active" }]);
  const noBuilders = () =>
    Response.json([{ plugin: "akismet/akismet", status: "active" }]);
  const homepage = (html: string) => () =>
    new Response(html, { headers: { "content-type": "text/html" } });
  const unreachable = () => new Response("down", { status: 503 });

  function mockSite(
    page: Record<string, unknown>,
    site: {
      plugins: () => Response;
      homepage: () => Response;
      themes?: () => Response;
    },
  ) {
    const writes: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (url: URL | string, init: RequestInit = {}) => {
      const href = String(url);
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body));
        writes.push({ url: href, body });
        return Response.json({ ...page, title: { raw: body.title ?? "x" } });
      }
      if (href.includes("/wp/v2/plugins")) return site.plugins();
      if (href.includes("/wp/v2/themes"))
        return site.themes
          ? site.themes()
          : Response.json([{ stylesheet: "twentytwentyfive" }]);
      if (href === `${SITE}/wp-json/`)
        return Response.json({
          authentication: { "application-passwords": {} },
        });
      if (href === `${SITE}/`) return site.homepage();
      return Response.json(page);
    }) as unknown as typeof fetch;
    return writes;
  }

  const run = (input: Record<string, unknown>) =>
    updateContentTool(env).execute({
      context: input,
      runtimeContext: { env },
    } as never);

  const plainSite = { plugins: noBuilders, homepage: homepage("<html>") };

  it("refuses a content edit on an Elementor page and writes nothing", async () => {
    const writes = mockSite(elementorPage, plainSite);
    await expect(
      run({ type: "page", id: 6, content: "<p>New</p>" }),
    ).rejects.toThrow(/Page 6 is built with Elementor.*title or excerpt/);
    expect(writes).toHaveLength(0);
  });

  it("refuses when Elementor is active but too old to expose its meta", async () => {
    const writes = mockSite(plainPage, {
      plugins: elementorActive,
      homepage: homepage("<html>"),
    });
    await expect(
      run({ type: "page", id: 2, content: "<p>New</p>" }),
    ).rejects.toThrow(/Elementor is active on this site.*Page 2/);
    expect(writes).toHaveLength(0);
  });

  it("refuses for a user who cannot list plugins when the homepage shows Elementor", async () => {
    const writes = mockSite(plainPage, {
      plugins: forbidden,
      homepage: homepage(
        '<meta name="generator" content="Elementor 3.20.0; features: a">',
      ),
    });
    await expect(
      run({ type: "page", id: 2, content: "<p>New</p>" }),
    ).rejects.toThrow(/Elementor is active/);
    expect(writes).toHaveLength(0);
  });

  it("refuses for a user who cannot list plugins when the homepage loads Elementor without a generator tag", async () => {
    for (const html of [
      "<link rel='stylesheet' href='https://x.com/wp-content/plugins/elementor/assets/css/frontend.min.css'>",
      '<div data-elementor-type="header" data-elementor-id="12">',
    ]) {
      const writes = mockSite(plainPage, {
        plugins: forbidden,
        homepage: homepage(html),
      });
      await expect(
        run({ type: "page", id: 2, content: "<p>New</p>" }),
      ).rejects.toThrow(/Elementor is active/);
      expect(writes).toHaveLength(0);
    }
  });

  it("does not let a failing themes route block an edit", async () => {
    const writes = mockSite(plainPage, {
      ...plainSite,
      themes: () =>
        Response.json(
          { code: "internal_server_error", message: "boom" },
          { status: 500 },
        ),
    });
    await run({ type: "page", id: 2, content: "<p>New</p>" });
    expect(writes).toHaveLength(1);
  });

  it("refuses when neither plugins nor the homepage can be read", async () => {
    const writes = mockSite(plainPage, {
      plugins: forbidden,
      homepage: unreachable,
    });
    await expect(
      run({ type: "page", id: 2, content: "<p>New</p>" }),
    ).rejects.toThrow(/Cannot tell whether Page 2/);
    expect(writes).toHaveLength(0);
  });

  it("edits a plain page when the current Elementor marks it as not built with it", async () => {
    const writes = mockSite(
      { ...plainPage, meta: { _elementor_edit_mode: "", _elementor_data: "" } },
      { plugins: elementorActive, homepage: homepage("<html>") },
    );
    await run({ type: "page", id: 2, content: "<p>New</p>" });
    expect(writes).toEqual([
      {
        url: `${SITE}/wp-json/wp/v2/pages/2?context=edit`,
        body: { content: "<p>New</p>" },
      },
    ]);
  });

  it("edits a page on a site without page builders", async () => {
    const writes = mockSite(plainPage, plainSite);
    await run({ type: "page", id: 2, content: "<p>New</p>" });
    expect(writes).toHaveLength(1);
  });

  it("still allows the title and excerpt on a builder page", async () => {
    const writes = mockSite(elementorPage, plainSite);
    const result = (await run({
      type: "page",
      id: 6,
      title: "New title",
      excerpt: "Summary",
    })) as { title: string };
    expect(result.title).toBe("New title");
    expect(writes).toEqual([
      {
        url: `${SITE}/wp-json/wp/v2/pages/6?context=edit`,
        body: { title: "New title", excerpt: "Summary" },
      },
    ]);
  });

  it("never sends a status it was not given", async () => {
    const writes = mockSite(elementorPage, plainSite);
    await run({ type: "page", id: 6, title: "Only the title" });
    expect(writes[0].body).not.toHaveProperty("status");
  });

  it("cannot publish: only draft and pending are accepted", () => {
    const schema = updateContentTool(env).inputSchema;
    const parse = (status: string) =>
      schema.safeParse({ type: "page", id: 2, status }).success;
    expect(parse("publish")).toBe(false);
    expect(parse("private")).toBe(false);
    expect(parse("future")).toBe(false);
    expect(parse("draft")).toBe(true);
    expect(parse("pending")).toBe(true);
  });
});

describe("site checks never reach an internal host", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("checks the address before the homepage and REST lookups go out", async () => {
    const fetched: string[] = [];
    const spy = (async (url: URL | string) => {
      fetched.push(String(url));
      return new Response("<html>");
    }) as unknown as typeof fetch;
    globalThis.fetch = spy;
    const client = createWpClient(
      {
        siteUrl: "https://intranet.example.com",
        username: "admin",
        applicationPassword: "abcd",
      },
      spy,
      async () => ["10.0.0.5"],
    );
    // As WORDPRESS_UPDATE_CONTENT runs them: the page and the site, in parallel.
    const results = await Promise.allSettled([
      client.request("/wp/v2/pages/2", { query: { context: "edit" } }),
      readSiteSignals(client),
    ]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect(String((result as PromiseRejectedResult).reason)).toMatch(
        /private address/,
      );
    }
    expect(fetched).toEqual([]);
  });
});
