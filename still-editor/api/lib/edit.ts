/**
 * One edit of a garment's Still: the model edits a plain-background image of
 * the garment, and the result is composed on the brand's plate at the same
 * garment width as the current Still.
 */
import type { User } from "@decocms/runtime";
import { listVariantImages, type Piece, stillOf } from "./catalog.ts";
import { callConnectionTool } from "./connection.ts";
import {
  borderColor,
  type Box,
  checkStill,
  composeAtWidth,
  compose,
  crop,
  decodeImage,
  encodeStill,
  fitScale,
  pieceBox,
  type Pixels,
  splitRow,
  type StillCheck,
  stillBox,
} from "./image.ts";
import type { JobPhase } from "./jobs.ts";
import type { Storage } from "./storage.ts";
import { type Env, settings } from "../types/env.ts";

export type Background = "white" | "grey";

/** The garment's original generation, seeded into storage. */
export interface PieceSource {
  /** Path of the generation image (both garments) under the prefix. */
  raw: string;
  /** Which garment of the generation this piece is. */
  half: "upper" | "lower";
  background: Background;
  /** Product facts: color, fabric, shape, hardware. */
  facts?: Record<string, string>;
  /** The other garment generated with this one. */
  pairProductId?: number;
  /** Garment width (px) on the plate when the Still was created here. */
  targetWidth?: number | null;
}

/** What an edit started from: a previous version, the original generation,
 *  the live Still, or another product's Still recolored ("reference");
 *  "created" is a Still generated from the product photos. */
export type EditBase =
  | "version"
  | "original"
  | "store"
  | "reference"
  | "created";

export interface Version {
  id: string;
  productId: number;
  /** The version this one edited; null = the original Still. */
  parentId: string | null;
  base?: EditBase;
  /** The image the edit started from, composed like a Still. */
  beforePath?: string;
  prompt: string;
  model: string;
  background: Background;
  /** Garment width (px) the version was composed at: the current Still's. */
  targetWidth: number | null;
  /** Created versions: the garment generated with this one. */
  pairProductId?: number | null;
  /** Another product's Still the edit was given as an example. */
  reference?: StillReference | null;
  /** Created versions: the garment was reduced to fit the frame, so it is
   *  smaller than the pair's Still would ask for. */
  outOfPairScale?: boolean;
  check: StillCheck;
  author: { id: string; email: string; name: string | null };
  createdAt: string;
}

/** Another product's live Still, sent to the model as an example. */
export interface StillReference {
  productId: number;
  name: string;
  url: string;
}

const BACKGROUND_LINE: Record<Background, string> = {
  white: "Pure white seamless background (#FFFFFF).",
  grey: "Plain medium-light neutral grey seamless studio background (#A8A8A8), evenly lit, the same grey everywhere.",
};

const PIECE_WORDS = { top: "swim top", bottom: "swim briefs" } as const;

const PROMPT = `You are a professional e-commerce product photographer and retoucher specialized in swimwear.

REFERENCES
- Reference image 1: the current product photo of this {{piece}} on its own, FRONT view. This is the image to edit.
{{example}}- Reference images {{photos}} and later: the real {{piece}} worn by a model. Use them only to check the real garment, never copy the person.

TASK
Edit reference image 1. Apply ONLY the change requested below and keep everything else exactly as it is: the cut and coverage, proportions, fabric texture, print scale and direction, color, hardware, the FRONT view and the framing. The result is ONE {{piece}} alone, whole, symmetric and centered.

REQUESTED CHANGE
{{request}}

PRODUCT FACTS
{{facts}}

PHOTO REQUIREMENTS
- Show only the garment. No model, no body, no skin, no hair, no mannequin, no hanger, no props, no text.
- Invisible/ghost mannequin style, FRONT view.
- Lighting: broad, diffuse, soft light; very soft, low-intensity shadows. Slightly warm, without changing the fabric color.
- Background: {{background}}
- Light retouching only: keep the real fabric texture and small natural folds. Photorealistic, sharp focus, e-commerce catalog quality.`;

/** The reference Still is the image edited: its garment keeps its cut and
 *  takes this product's color and print. */
const RECOLOR_PROMPT = `You are a professional e-commerce product photographer and retoucher specialized in swimwear.

REFERENCES
- Reference image 1: an approved product photo of ANOTHER {{piece}}, FRONT view. This is the image to edit. Its garment has exactly the cut and construction this product needs.
- Reference images 2 and later: the real {{piece}} of this product, worn by a model. Take from them ONLY its color, print and fabric surface. Never copy the person, the pose or the cut you see on the body.

TASK
Edit reference image 1 so the garment is this product: repaint it in this product's color and print, exactly as in the model photos and the PRODUCT FACTS. Keep everything else of reference image 1 exactly as it is: the cut and coverage, proportions, seams, center detail, straps, hardware, the FRONT view and the framing. Replace its backdrop with the background below. The result is ONE {{piece}} alone, whole, symmetric and centered.

ALSO
{{request}}

PRODUCT FACTS
{{facts}}

PHOTO REQUIREMENTS
- Show only the garment. No model, no body, no skin, no hair, no mannequin, no hanger, no props, no text.
- Invisible/ghost mannequin style, FRONT view.
- Lighting: as in reference image 1, without changing this product's fabric color.
- Background: {{background}}
- Photorealistic, sharp focus, e-commerce catalog quality.`;

/** Facts about the garment's look: its shape comes from the reference. */
const RECOLOR_FACTS = ["color", "fabric"];

const EXAMPLE_LINE =
  "- Reference image 2: an approved product photo of another garment, the example for the requested change. Take from it what the request asks for. Its color and print belong to the other garment: keep this {{piece}}'s color and print, as in reference image 1 and the model photos, unless the request says otherwise.\n";

export function buildPrompt(args: {
  piece: keyof typeof PIECE_WORDS | null;
  request: string;
  facts?: Record<string, string>;
  background: Background;
  /** Reference image 2 is another garment's approved Still. */
  withExample?: boolean;
  /** Reference image 1 is another garment's Still, recolored as this one. */
  recolor?: boolean;
}): string {
  const facts = Object.entries(args.facts ?? {})
    .filter(([name]) => !args.recolor || RECOLOR_FACTS.includes(name))
    .filter(([, value]) => value?.trim())
    .map(([name, value]) => `- ${name.toUpperCase()}: ${value.trim()}`);
  const request = args.request.trim();
  const template = args.recolor
    ? RECOLOR_PROMPT.replace(
        "{{request}}",
        request || "Nothing else: only the color and print change.",
      )
    : PROMPT.replace("{{example}}", args.withExample ? EXAMPLE_LINE : "")
        .replace("{{photos}}", args.withExample ? "3" : "2")
        .replace("{{request}}", request);
  return template
    .replaceAll("{{piece}}", PIECE_WORDS[args.piece ?? "top"])
    .replace(
      "{{facts}}",
      facts.length
        ? facts.join("\n")
        : "- (none given: follow the references exactly)",
    )
    .replace("{{background}}", BACKGROUND_LINE[args.background]);
}

const isRefusal = (message: string) =>
  /moderation|safety|refus|content filter|no image/i.test(message);

const luminance = (data: Uint8ClampedArray, i: number) =>
  0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];

/**
 * A garment that is almost all one light color (off-white, cream) cannot be
 * separated from a white background, so it is generated on grey.
 */
export function isLightGarment(still: Pixels, plate: Pixels): boolean {
  let garment = 0;
  let light = 0;
  for (let i = 0; i < still.data.length; i += 4 * 3) {
    const away = Math.max(
      Math.abs(still.data[i] - plate.data[i]),
      Math.abs(still.data[i + 1] - plate.data[i + 1]),
      Math.abs(still.data[i + 2] - plate.data[i + 2]),
    );
    if (away < 24) continue;
    garment++;
    const chroma =
      Math.max(still.data[i], still.data[i + 1], still.data[i + 2]) -
      Math.min(still.data[i], still.data[i + 1], still.data[i + 2]);
    if (luminance(still.data, i) > 195 && chroma < 60) light++;
  }
  return garment > 0 && light / garment > 0.75;
}

const boxWidth = (box: Box | null) => (box ? box.x1 - box.x0 + 1 : null);

async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Image download answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** The garment of a two-garment generation. */
export async function sourceHalf(
  store: Storage,
  source: PieceSource,
): Promise<Pixels> {
  const bytes = await store.get(source.raw);
  if (!bytes) throw new Error(`Missing generation ${source.raw} in storage`);
  const raw = await decodeImage(bytes);
  const cut = splitRow(raw, borderColor(raw));
  if (cut === null) throw new Error("The original generation cannot be split");
  return source.half === "upper"
    ? crop(raw, 0, 0, raw.width, cut)
    : crop(raw, 0, cut, raw.width, raw.height - cut);
}

export async function loadPlate(store: Storage): Promise<Pixels> {
  const bytes = await store.get("assets/plate.png");
  if (!bytes) {
    throw new Error(
      "The backdrop plate is missing: upload it to <prefix>/assets/plate.png",
    );
  }
  return decodeImage(bytes);
}

export async function runEdit(args: {
  env: Env;
  store: Storage;
  piece: Piece;
  versionId: string;
  parentId: string | null;
  request: string;
  model: string;
  reference?: StillReference | null;
  /** Edit the reference Still, in this product's color and print. */
  recolor?: boolean;
  user: User;
  onPhase?: (phase: JobPhase) => Promise<void>;
}): Promise<Version> {
  const { env, store, piece, versionId, parentId } = args;
  const base = `pieces/${piece.productId}`;
  const plate = await loadPlate(store);
  const source = await store.getJson<PieceSource>(`${base}/source.json`);

  // The current Still sets the garment width the edit is composed at.
  const images = await listVariantImages(env, piece.mainVariantId);
  const current = stillOf(images, settings(env).STILL_ORDER);
  const currentPixels = current?.url
    ? await decodeImage(await fetchBytes(current.url))
    : null;
  // A Still created here and not published yet has no live Still: its own
  // width, kept on the version and on the source, stands in.
  let targetWidth = currentPixels
    ? boxWidth(stillBox(currentPixels, plate))
    : null;

  // The image the model edits: the reference Still to recolor, the previous
  // version's model output, the original generation, or (no generation
  // stored) the live Still.
  let background: Background;
  let editUrl: string;
  let editBase: EditBase;
  let before: Uint8Array | null;
  const recolorFrom = args.recolor ? args.reference : null;
  if (recolorFrom) {
    // This product's color decides the background, not the reference's.
    targetWidth ??= source?.targetWidth ?? null;
    background =
      source?.background ??
      (currentPixels && isLightGarment(currentPixels, plate)
        ? "grey"
        : "white");
    editUrl = recolorFrom.url;
    editBase = "reference";
    before = await encodeStill(
      await decodeImage(await fetchBytes(recolorFrom.url)),
    );
  } else if (parentId) {
    const parent = await store.getJson<Version>(
      `${base}/versions/${parentId}.json`,
    );
    if (!parent) throw new Error(`Version ${parentId} was not found`);
    targetWidth ??= parent.targetWidth;
    background = parent.background;
    editUrl = await store.getUrl(`${base}/versions/${parentId}-model`);
    editBase = "version";
    before = await store.get(`${base}/versions/${parentId}.jpg`);
  } else if (source) {
    targetWidth ??= source.targetWidth ?? null;
    background = source.background;
    const half = await sourceHalf(store, source);
    await store.put(
      `${base}/versions/${versionId}-base.jpg`,
      await encodeStill(half),
      "image/jpeg",
    );
    editUrl = await store.getUrl(`${base}/versions/${versionId}-base.jpg`);
    editBase = "original";
    before = await encodeStill(await onPlate(half, plate, targetWidth));
  } else if (current?.url && currentPixels) {
    background = isLightGarment(currentPixels, plate) ? "grey" : "white";
    editUrl = current.url;
    editBase = "store";
    before = await encodeStill(currentPixels);
  } else {
    throw new Error("This product has no Still and no stored generation");
  }
  const beforePath = `${base}/versions/${versionId}-before.jpg`;
  if (before) await store.put(beforePath, before, "image/jpeg");

  const prompt = buildPrompt({
    piece: piece.type,
    request: args.request,
    facts: source?.facts,
    background,
    withExample: Boolean(args.reference),
    recolor: Boolean(recolorFrom),
  });
  await args.onPhase?.("generating");
  const output = await generateImage(env, {
    model: args.model,
    prompt,
    references: [
      editUrl,
      ...(args.reference && !recolorFrom ? [args.reference.url] : []),
      ...piece.photos.slice(0, 2),
    ],
    shape: "4:5",
  });
  await args.onPhase?.("composing");
  await keepGenerated(
    env,
    store,
    output,
    `${base}/versions/${versionId}-model`,
  );

  const still = await composeVersion(store, plate, {
    productId: piece.productId,
    id: versionId,
    targetWidth,
  });
  await store.put(
    `${base}/versions/${versionId}.jpg`,
    await encodeStill(still),
    "image/jpeg",
  );
  const version: Version = {
    id: versionId,
    productId: piece.productId,
    parentId: recolorFrom ? null : parentId,
    prompt: args.request.trim(),
    model: args.model,
    base: editBase,
    ...(args.reference ? { reference: args.reference } : {}),
    ...(before ? { beforePath } : {}),
    background,
    targetWidth,
    check: checkStill(still),
    author: {
      id: args.user.id,
      email: args.user.email,
      name: args.user.user_metadata?.full_name ?? null,
    },
    createdAt: new Date().toISOString(),
  };
  await store.putJson(`${base}/versions/${versionId}.json`, version);
  return version;
}

/** Output shapes: a single garment (4:5) or a top over a bottom (2:3). */
const SIZES = {
  "4:5": "1536x1920",
  "2:3": "1536x2304",
} as const;

/**
 * One image from Studio's generate_image on the org's OpenRouter key, with one
 * retry when the model refuses (OpenAI's filter is erratic on swimwear).
 */
export async function generateImage(
  env: Env,
  args: {
    model: string;
    prompt: string;
    references: string[];
    shape: keyof typeof SIZES;
  },
): Promise<{ uri: string; mediaType: string }> {
  const request = {
    // The org's own OpenRouter key, whatever its image tier is set to.
    provider: "openrouter",
    model: args.model,
    prompt: args.prompt,
    referenceImages: args.references.map((uri) => ({ uri })),
    ...(args.model.startsWith("openai/")
      ? { size: SIZES[args.shape], quality: "high", moderation: "low" }
      : { aspectRatio: args.shape }),
  };
  let generated: {
    model: string;
    images: { uri: string; mediaType: string }[];
  };
  for (let attempt = 0; ; attempt++) {
    try {
      // Image models take up to ~80 s, past the binding's 60 s default.
      generated = (await callConnectionTool(
        env,
        "SELF",
        "generate_image",
        request,
        280_000,
      )) as typeof generated;
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= 1 || !isRefusal(message)) throw error;
    }
  }
  // A Studio without model choice ignores `model` and runs the tier's.
  if (generated.model !== args.model) {
    throw new Error(
      `Studio ran ${generated.model} instead of ${args.model}: it does not support choosing the image model yet`,
    );
  }
  const output = generated.images[0];
  if (!output) throw new Error("The image model returned no image");
  return output;
}

/**
 * Studio stores what generate_image returns in its own storage; the version
 * keeps a copy next to its other files and Studio's is removed.
 */
export async function keepGenerated(
  env: Env,
  store: Storage,
  image: { uri: string; mediaType: string },
  path: string,
): Promise<void> {
  const key = image.uri.replace(/^studio-storage:\/\//, "");
  const { url } = (await callConnectionTool(env, "SELF", "GET_PRESIGNED_URL", {
    key,
    expiresIn: 300,
  })) as { url: string };
  const res = await fetch(url);
  if (!res.ok)
    throw new Error(`Reading the generated image: HTTP ${res.status}`);
  await store.put(
    path,
    new Uint8Array(await res.arrayBuffer()),
    image.mediaType,
  );
  await callConnectionTool(env, "SELF", "DELETE_OBJECT", { key });
}

/**
 * The version's Still: its model output on the plate at the target garment
 * width, times `sizeFactor` (the size control in the editor).
 */
export async function composeVersion(
  store: Storage,
  plate: Pixels,
  version: Pick<Version, "productId" | "id" | "targetWidth">,
  sizeFactor = 1,
): Promise<Pixels> {
  const output = await store.get(
    `pieces/${version.productId}/versions/${version.id}-model`,
  );
  if (!output) throw new Error("The model output was not stored");
  return onPlate(
    await decodeImage(output),
    plate,
    version.targetWidth,
    sizeFactor,
  );
}

/** A garment on a plain background, on the plate at `targetWidth` (or fitted). */
function onPlate(
  image: Pixels,
  plate: Pixels,
  targetWidth: number | null,
  sizeFactor = 1,
): Promise<Pixels> {
  const bg = borderColor(image);
  if (targetWidth) {
    return composeAtWidth(image, bg, plate, targetWidth, sizeFactor);
  }
  const box = pieceBox(image, bg);
  if (!box) throw new Error("No garment found in the image");
  return compose(image, bg, plate, fitScale(box) * sizeFactor);
}

/** Every file of a version: record, Still, model output and edit inputs. */
export async function removeVersion(
  store: Storage,
  productId: number,
  versionId: string,
): Promise<void> {
  const folder = `pieces/${productId}/versions/`;
  const files = (await store.list(folder)).filter((path) => {
    const name = path.slice(folder.length);
    return name.startsWith(`${versionId}.`) || name.startsWith(`${versionId}-`);
  });
  await Promise.all(files.map((path) => store.remove(path)));
}
