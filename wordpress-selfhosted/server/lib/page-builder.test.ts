import { afterEach, describe, expect, it } from "bun:test";
import { updateContentTool } from "../tools/content.ts";
import type { Env } from "../types/env.ts";
import { buildersFromSite, detectPageBuilder } from "./page-builder.ts";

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

describe("WORDPRESS_UPDATE_CONTENT on a page builder page", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // An IP literal keeps DNS out of the test; the guard still checks it is public.
  const env = {
    MESH_REQUEST_CONTEXT: {
      state: {
        siteUrl: "https://93.184.216.34",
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

  function mockSite() {
    const writes: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body));
        writes.push({ url: String(url), body });
        return Response.json({
          ...elementorPage,
          title: { raw: body.title ?? "Landing" },
        });
      }
      return Response.json(elementorPage);
    }) as unknown as typeof fetch;
    return writes;
  }

  const run = (input: Record<string, unknown>) =>
    updateContentTool(env).execute({
      context: input,
      runtimeContext: { env },
    } as never);

  it("refuses a content edit and writes nothing", async () => {
    const writes = mockSite();
    await expect(
      run({ type: "page", id: 6, content: "<p>New</p>" }),
    ).rejects.toThrow(/Page 6 is built with Elementor.*title or excerpt/);
    expect(writes).toHaveLength(0);
  });

  it("still allows the title and excerpt", async () => {
    const writes = mockSite();
    const result = (await run({
      type: "page",
      id: 6,
      title: "New title",
      excerpt: "Summary",
    })) as { title: string };
    expect(result.title).toBe("New title");
    expect(writes).toEqual([
      {
        url: "https://93.184.216.34/wp-json/wp/v2/pages/6?context=edit",
        body: { title: "New title", excerpt: "Summary" },
      },
    ]);
  });

  it("never sends a status it was not given", async () => {
    const writes = mockSite();
    await run({ type: "page", id: 6, title: "Only the title" });
    expect(writes[0].body).not.toHaveProperty("status");
  });
});
