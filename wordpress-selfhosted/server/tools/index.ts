/**
 * All WordPress tools (core REST API, wp/v2).
 */
import { contentTools } from "./content.ts";
import { mediaTools } from "./media.ts";
import { siteTools } from "./site.ts";
import { templateTools } from "./templates.ts";

export const tools = [
  ...siteTools,
  ...contentTools,
  ...mediaTools,
  ...templateTools,
];
