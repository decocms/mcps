export const GOOGLE_ANALYTICS_DATA_API =
  "https://analyticsdata.googleapis.com/v1beta";

export const GOOGLE_ANALYTICS_ADMIN_API =
  "https://analyticsadmin.googleapis.com/v1beta";

export const GOOGLE_ANALYTICS_ADMIN_ALPHA_API =
  "https://analyticsadmin.googleapis.com/v1alpha";

export const GOOGLE_SCOPES = {
  ANALYTICS_READONLY: "https://www.googleapis.com/auth/analytics.readonly",
  // Needed only by create-custom-dimension (Admin API customDimensions.create).
  ANALYTICS_EDIT: "https://www.googleapis.com/auth/analytics.edit",
} as const;
