/**
 * The admin's Storefront > Multimedia gallery.
 *
 * Its items are contents of the admin CMS (`vtex.admin-cms-graphql-rc`):
 * content type `image`, builder `cms`, one variant whose `Image` data holds the
 * file's URL. The gallery decides image or video by the URL (File Manager
 * `images/` folder or not), so a video is registered the same way. Read from
 * the gallery's own bundle (media-gallery-beta.admin.vtex.com) and checked on
 * a live account on 2026-12-20. A file the File Manager holds but no content
 * names does not show there, which is why every upload registers one.
 */
import type { VTEXCredentials } from "../types/env.ts";
import { vtexIdCookieHeader } from "./vtexid-session.ts";

const PROVIDER = '@context(provider: "vtex.admin-cms-graphql-rc@1.x")';
const TIMEOUT_MS = 10_000;

export const graphqlUrl = (account: string) =>
  `https://${account}.myvtex.com/_v/private/graphql/v1?workspace=master&maxAge=short&appsEtag=remove&domain=admin`;

const CREATE = `mutation createContent($input: CreateContentInput!) {
  createContent(input: $input) ${PROVIDER} { content { id } }
}`;

const LIST = `query ($first: Int, $after: String, $filters: ContentsFiltersInput, $orderBy: ContentsOrderInput) {
  contents(first: $first, after: $after, filters: $filters, orderBy: $orderBy) ${PROVIDER} {
    totalCount
    edges { cursor node { id name createdAt contentType { id }
      variants { edges { node { configurationDataSets { name configurations { name data } } } } } } }
  }
}`;

export type MediaRegistration = "registered" | "missing_permission" | "failed";

export interface MediaItem {
  id: string;
  name: string;
  url: string;
  mimetype?: string;
  size?: number;
  createdAt?: string;
}

async function call<T>(
  account: string,
  token: string,
  query: string,
  variables: unknown,
): Promise<T> {
  const response = await fetch(graphqlUrl(account), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // VTEX IO's GraphQL reads the admin token from the cookie only; with the
      // header alone admin-cms-graphql answers 200 "No admin or user token
      // was provided".
      Cookie: vtexIdCookieHeader(token),
      VtexIdclientAutCookie: token,
      Authorization: token,
    },
    body: JSON.stringify({ query, variables }),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => null)) as {
    data?: T;
    errors?: { message?: string; extensions?: { code?: string } }[];
  } | null;
  const error = body?.errors?.[0];
  if (error || !response.ok || !body?.data) {
    const denied =
      response.status === 401 ||
      response.status === 403 ||
      error?.extensions?.code === "LACK_OF_PERMISSION" ||
      error?.extensions?.code === "FORBIDDEN";
    throw Object.assign(
      new Error(
        `Multimedia ${denied ? "refused this identity" : "call failed"} (${response.status}): ${error?.message ?? ""}`.trim(),
      ),
      { denied },
    );
  }
  return body.data;
}

/** The name the editor gave the file: Studio prefixes its keys with a UUID. */
export const displayName = (filename: string) =>
  filename.replace(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i,
    "",
  );

/** Registers a stored file in the gallery. Never throws: the file is stored either way. */
export async function registerMedia(
  creds: VTEXCredentials,
  token: string,
  file: { url: string; name: string; mimetype: string; size: number },
): Promise<{ registration: MediaRegistration; mediaId?: string }> {
  const name = displayName(file.name);
  const input = {
    contentInput: {
      contentName: name,
      contentTypeId: "image",
      builderId: "cms",
    },
    variantInput: [
      {
        variantConfigurationDataSet: [
          {
            configurationDataSetName: "Image",
            configurations: [
              {
                configurationDataName: "Image",
                data: {
                  url: file.url,
                  name,
                  mimetype: file.mimetype,
                  encoding: "",
                  extension: "",
                  alternativeText: "",
                  size: file.size,
                },
              },
            ],
          },
        ],
        variantSections: [],
      },
    ],
  };
  try {
    const data = await call<{ createContent: { content: { id: string } } }>(
      creds.accountName,
      token,
      CREATE,
      { input },
    );
    return {
      registration: "registered",
      mediaId: data.createContent.content.id,
    };
  } catch (error) {
    return {
      registration: (error as { denied?: boolean }).denied
        ? "missing_permission"
        : "failed",
    };
  }
}

type ListData = {
  contents: {
    totalCount: number;
    edges: {
      cursor: string;
      node: {
        id: string;
        name: string;
        createdAt?: string;
        contentType?: { id?: string };
        variants?: {
          edges?: {
            node?: {
              configurationDataSets?: {
                name?: string;
                configurations?: { name?: string; data?: unknown }[];
              }[];
            };
          }[];
        };
      };
    }[];
  };
};

const imageData = (node: ListData["contents"]["edges"][number]["node"]) => {
  for (const variant of node.variants?.edges ?? []) {
    for (const set of variant.node?.configurationDataSets ?? []) {
      for (const conf of set.configurations ?? []) {
        const data = conf.data as Record<string, unknown> | null | undefined;
        if (data && typeof data.url === "string") return data;
      }
    }
  }
  return null;
};

/** One page of the gallery, newest first. */
export async function listMedia(
  creds: VTEXCredentials,
  token: string,
  {
    first = 50,
    after,
    search,
  }: { first?: number; after?: string; search?: string },
): Promise<{ items: MediaItem[]; totalCount: number; nextCursor?: string }> {
  const data = await call<ListData>(creds.accountName, token, LIST, {
    first,
    after,
    filters: {
      builderId: { value: "cms" },
      ...(search ? { name: { value: search } } : {}),
    },
    orderBy: { field: "INTERACTION_IN", direction: "DESC" },
  });
  const edges = data.contents.edges ?? [];
  const items = edges.flatMap(({ node }) => {
    if (node.contentType?.id && node.contentType.id !== "image") return [];
    const d = imageData(node);
    if (!d) return [];
    return [
      {
        id: node.id,
        name: node.name,
        url: d.url as string,
        mimetype: typeof d.mimetype === "string" ? d.mimetype : undefined,
        size: typeof d.size === "number" ? d.size : undefined,
        createdAt: node.createdAt,
      },
    ];
  });
  return {
    items,
    totalCount: data.contents.totalCount,
    nextCursor: edges.length === first ? edges.at(-1)?.cursor : undefined,
  };
}
