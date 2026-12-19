import { describe, expect, it } from "bun:test";
import {
  MIN_OAUTH_STATE_SECRET_LENGTH,
  normalizeRedirectHostSuffix,
  oauthBrokerHardening,
  readOAuthStateSecret,
  resolveAllowedRedirectHosts,
} from "./oauth-broker.ts";

const SECRET = "s".repeat(64);
const env = { OAUTH_STATE_SECRET: SECRET };

describe("readOAuthStateSecret", () => {
  it("returns the configured secret", () => {
    expect(readOAuthStateSecret(env)).toBe(SECRET);
  });

  it("throws when unset: the broker must not run unsealed", () => {
    expect(() => readOAuthStateSecret({})).toThrow(
      /OAUTH_STATE_SECRET is not set/,
    );
  });

  it("rejects a short secret", () => {
    const short = "x".repeat(MIN_OAUTH_STATE_SECRET_LENGTH - 1);
    expect(() => readOAuthStateSecret({ OAUTH_STATE_SECRET: short })).toThrow(
      /too short/,
    );
  });
});

describe("resolveAllowedRedirectHosts", () => {
  it("defaults to decocms.com", () => {
    expect(resolveAllowedRedirectHosts(undefined)).toEqual(["decocms.com"]);
  });

  it("adds extra hosts, keeping only the host of a pasted URL", () => {
    expect(
      resolveAllowedRedirectHosts(
        "studio.example.com, https://mesh.example.org/oauth/callback",
      ),
    ).toEqual(["decocms.com", "studio.example.com", "mesh.example.org"]);
  });

  it("drops single-label suffixes that would open a whole TLD", () => {
    expect(normalizeRedirectHostSuffix("com")).toBeNull();
    expect(normalizeRedirectHostSuffix("localhost")).toBeNull();
    expect(resolveAllowedRedirectHosts("com,localhost")).toEqual([
      "decocms.com",
    ]);
  });
});

describe("oauthBrokerHardening", () => {
  it("returns both settings the runtime needs to fail closed", () => {
    expect(oauthBrokerHardening(env)).toEqual({
      allowedRedirectHosts: ["decocms.com"],
      stateSecret: SECRET,
    });
  });

  it("throws without OAUTH_STATE_SECRET", () => {
    expect(() => oauthBrokerHardening({})).toThrow(/OAUTH_STATE_SECRET/);
  });
});
