import { getAccountSummariesTool } from "./accounts.ts";
import {
  getCustomDimensionsAndMetricsTool,
  getPropertyDetailsTool,
} from "./properties.ts";
import {
  runFunnelReportTool,
  runRealtimeReportTool,
  runReportTool,
} from "./reports.ts";
import { listGoogleAdsLinksTool } from "./ads.ts";
import { listPropertyAnnotationsTool } from "./annotations.ts";

// Read-only tools. Also re-exported to google-analytics-sa, whose service
// account token only carries analytics.readonly — keep write tools out of
// this array and register them in server/main.ts instead.
export const tools = [
  getAccountSummariesTool,
  getPropertyDetailsTool,
  getCustomDimensionsAndMetricsTool,
  runReportTool,
  runFunnelReportTool,
  runRealtimeReportTool,
  listGoogleAdsLinksTool,
  listPropertyAnnotationsTool,
];
