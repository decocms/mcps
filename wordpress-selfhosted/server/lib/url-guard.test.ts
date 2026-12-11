import { describe, expect, it } from "bun:test";
import {
  assertSafeUrl,
  assertSafeUrlShape,
  isPrivateAddress,
  normalizeSiteUrl,
  UnsafeUrlError,
} from "./url-guard.ts";

const resolvesTo =
  (...addresses: string[]) =>
  async () =>
    addresses;

describe("assertSafeUrlShape", () => {
  it("accepts public https URLs", () => {
    expect(assertSafeUrlShape("https://example.com").hostname).toBe(
      "example.com",
    );
    expect(assertSafeUrlShape("https://example.com:443/blog").pathname).toBe(
      "/blog",
    );
    expect(assertSafeUrlShape("https://loja.com.br/").hostname).toBe(
      "loja.com.br",
    );
  });

  it("refuses http and other schemes", () => {
    for (const url of [
      "http://example.com",
      "ftp://example.com",
      "file:///etc/passwd",
      "javascript:alert(1)",
    ]) {
      expect(() => assertSafeUrlShape(url)).toThrow(UnsafeUrlError);
    }
  });

  it("refuses credentials in the URL and non-default ports", () => {
    expect(() => assertSafeUrlShape("https://user:pw@example.com")).toThrow(
      /username or password/,
    );
    expect(() => assertSafeUrlShape("https://example.com:8443")).toThrow(
      /default HTTPS port/,
    );
  });

  it("refuses loopback, private, link-local and local names", () => {
    for (const url of [
      "https://localhost",
      "https://app.localhost",
      "https://printer.local",
      "https://db.internal",
      "https://intranet",
      "https://127.0.0.1",
      "https://10.1.2.3",
      "https://172.16.0.1",
      "https://192.168.1.10",
      "https://169.254.169.254",
      "https://100.64.0.1",
      "https://0.0.0.0",
      "https://[::1]",
      "https://[fd00::1]",
      "https://[fe80::1]",
      "https://[::ffff:127.0.0.1]",
    ]) {
      expect(() => assertSafeUrlShape(url)).toThrow(/private or local host/);
    }
  });

  it("refuses garbage", () => {
    expect(() => assertSafeUrlShape("not a url")).toThrow(/not a valid URL/);
  });
});

describe("isPrivateAddress", () => {
  it("tells public from private addresses", () => {
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    expect(isPrivateAddress("172.32.0.1")).toBe(false);
    expect(isPrivateAddress("2606:4700::1111")).toBe(false);
    expect(isPrivateAddress("172.31.255.255")).toBe(true);
    expect(isPrivateAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isPrivateAddress("64:ff9b::169.254.169.254")).toBe(true);
    expect(isPrivateAddress("not-an-ip")).toBe(true);
  });
});

describe("IPv6 addresses that embed an IPv4 address", () => {
  it("judges the embedded address in hex form, as URLs and DNS give it", () => {
    for (const ip of [
      "::7f00:1", // ::127.0.0.1, IPv4-compatible
      "::ffff:a9fe:a9fe", // ::ffff:169.254.169.254, mapped
      "::ffff:0:a00:1", // ::ffff:0:10.0.0.1, translated
      "64:ff9b::7f00:1", // NAT64 of 127.0.0.1
      "64:ff9b::a9fe:a9fe", // NAT64 of 169.254.169.254
      "64:ff9b:1::a00:1", // local-use NAT64
      "2002:7f00:1::", // 6to4 of 127.0.0.1
      "2002:c0a8:101::1", // 6to4 of 192.168.1.1
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
  });

  it("lets public embedded addresses through", () => {
    expect(isPrivateAddress("64:ff9b::808:808")).toBe(false);
    expect(isPrivateAddress("2002:808:808::1")).toBe(false);
    expect(isPrivateAddress("::ffff:808:808")).toBe(false);
  });

  it("blocks site-local, Teredo and documentation ranges", () => {
    expect(isPrivateAddress("fec0::1")).toBe(true);
    expect(isPrivateAddress("2001::1")).toBe(true);
    expect(isPrivateAddress("2001:db8::1")).toBe(true);
  });

  it("refuses such URLs, which the URL parser rewrites to hex", () => {
    for (const url of [
      "https://[64:ff9b::127.0.0.1]",
      "https://[::127.0.0.1]",
      "https://[2002:a9fe:a9fe::]",
      "https://[fec0::1]",
    ]) {
      expect(() => assertSafeUrlShape(url)).toThrow(/private or local host/);
    }
  });
});

describe("assertSafeUrl", () => {
  it("accepts a name that resolves only to public addresses", async () => {
    const url = await assertSafeUrl(
      "https://example.com",
      "siteUrl",
      resolvesTo("93.184.216.34"),
    );
    expect(url.hostname).toBe("example.com");
  });

  it("refuses a public name that resolves to a private address (DNS rebinding to metadata)", async () => {
    await expect(
      assertSafeUrl(
        "https://evil.example",
        "siteUrl",
        resolvesTo("93.184.216.34", "169.254.169.254"),
      ),
    ).rejects.toThrow(/resolves to a private address/);
  });

  it("refuses a name that does not resolve", async () => {
    await expect(
      assertSafeUrl("https://nope.example", "siteUrl", async () => {
        throw new Error("ENOTFOUND");
      }),
    ).rejects.toThrow(/does not resolve/);
  });
});

describe("normalizeSiteUrl", () => {
  it("strips trailing slashes, query, hash and pasted admin paths", () => {
    expect(normalizeSiteUrl("https://example.com/")).toBe(
      "https://example.com",
    );
    expect(normalizeSiteUrl("https://Example.com/blog/?x=1#y")).toBe(
      "https://example.com/blog",
    );
    expect(normalizeSiteUrl("https://example.com/wp-admin/")).toBe(
      "https://example.com",
    );
    expect(normalizeSiteUrl("https://example.com/blog/wp-json/wp/v2")).toBe(
      "https://example.com/blog",
    );
  });

  it("refuses http site addresses", () => {
    expect(() => normalizeSiteUrl("http://example.com")).toThrow(/https/);
  });
});
