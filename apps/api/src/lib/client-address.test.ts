import type { Request } from "express";
import { describe, expect, it } from "vitest";
import {
  normalizeIpAddress,
  parseTrustedProxies,
  resolveClientAddress,
  UNKNOWN_CLIENT
} from "./client-address.js";

function fakeRequest(
  remoteAddress: string | undefined,
  headers: Record<string, string | string[]> = {}
) {
  return { socket: { remoteAddress }, headers } as unknown as Request;
}

describe("normalizeIpAddress", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    [" 203.0.113.7 ", "203.0.113.7"],
    ["203.0.113.7:4711", "203.0.113.7"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["::FFFF:CB00:7107", "203.0.113.7"],
    ["2001:DB8:0:0:0:0:0:1", "2001:db8::1"],
    ["[2001:db8::1]", "2001:db8::1"],
    ["[2001:db8::1]:443", "2001:db8::1"],
    ['"[2001:db8::1]:443"', "2001:db8::1"],
    ["fe80::1%eth0", "fe80::1"]
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeIpAddress(input)).toBe(expected);
  });

  it.each([
    "",
    "   ",
    "unknown",
    "_hidden",
    "example.com",
    "999.1.1.1",
    "[2001:db8::1",
    "1.2.3.4:x"
  ])("rejects %j", (input) => {
    expect(normalizeIpAddress(input)).toBeUndefined();
  });
});

describe("parseTrustedProxies", () => {
  it("returns undefined when nothing is configured", () => {
    expect(parseTrustedProxies()).toBeUndefined();
    expect(parseTrustedProxies(" , ")).toBeUndefined();
  });

  it("accepts addresses, CIDR ranges and presets", () => {
    const config = parseTrustedProxies("10.1.2.3, 192.0.2.0/24, 2001:db8::/32, loopback");
    expect(config?.header).toBe("x-forwarded-for");
    expect(config?.proxies.check("10.1.2.3", "ipv4")).toBe(true);
    expect(config?.proxies.check("192.0.2.200", "ipv4")).toBe(true);
    expect(config?.proxies.check("2001:db8:ffff::1", "ipv6")).toBe(true);
    expect(config?.proxies.check("127.0.0.1", "ipv4")).toBe(true);
    expect(config?.proxies.check("::1", "ipv6")).toBe(true);
    expect(config?.proxies.check("198.51.100.1", "ipv4")).toBe(false);
  });

  it.each(["not-an-ip", "10.0.0.0/33", "2001:db8::/129", "10.0.0.0/abc", "[::1]", "10.0.0.1:80"])(
    "rejects invalid entry %j",
    (entry) => {
      expect(() => parseTrustedProxies(entry)).toThrow(/TRUSTED_PROXIES/);
    }
  );

  it("rejects more than 100 entries", () => {
    const entries = Array.from(
      { length: 101 },
      (_, index) => `10.0.${Math.floor(index / 250)}.${index % 250}`
    );
    expect(() => parseTrustedProxies(entries.join(","))).toThrow(
      "TRUSTED_PROXIES exceeds the maximum of 100 entries"
    );
  });
});

describe("resolveClientAddress", () => {
  describe("without trusted proxies (default)", () => {
    it("ignores X-Forwarded-For", () => {
      const req = fakeRequest("198.51.100.20", { "x-forwarded-for": "203.0.113.99" });
      expect(resolveClientAddress(req)).toBe("198.51.100.20");
    });

    it("ignores Forwarded", () => {
      const req = fakeRequest("198.51.100.20", { forwarded: "for=203.0.113.99" });
      expect(resolveClientAddress(req)).toBe("198.51.100.20");
    });

    it("normalizes the socket peer", () => {
      expect(resolveClientAddress(fakeRequest("::ffff:198.51.100.20"))).toBe("198.51.100.20");
    });

    it("falls back to a fixed key when the peer is unknown", () => {
      expect(resolveClientAddress(fakeRequest(undefined))).toBe(UNKNOWN_CLIENT);
    });
  });

  describe("with trusted proxies", () => {
    const trusted = parseTrustedProxies("10.0.0.0/8");

    it("ignores forwarding headers from an untrusted peer", () => {
      const req = fakeRequest("198.51.100.20", { "x-forwarded-for": "203.0.113.99" });
      expect(resolveClientAddress(req, trusted)).toBe("198.51.100.20");
    });

    it("uses the address appended by a trusted proxy", () => {
      const req = fakeRequest("10.0.0.5", { "x-forwarded-for": "203.0.113.7" });
      expect(resolveClientAddress(req, trusted)).toBe("203.0.113.7");
    });

    it("matches an IPv4-mapped peer against an IPv4 range", () => {
      const req = fakeRequest("::ffff:10.0.0.5", { "x-forwarded-for": "203.0.113.7" });
      expect(resolveClientAddress(req, trusted)).toBe("203.0.113.7");
    });

    it("does not let a client prepend a spoofed address", () => {
      // The client sent "X-Forwarded-For: 1.2.3.4"; the trusted proxy appended the real peer.
      const req = fakeRequest("10.0.0.5", { "x-forwarded-for": "1.2.3.4, 203.0.113.7" });
      expect(resolveClientAddress(req, trusted)).toBe("203.0.113.7");
    });

    it("walks through a chain of trusted proxies", () => {
      const req = fakeRequest("10.0.0.5", {
        "x-forwarded-for": "1.2.3.4, 203.0.113.7, 10.9.9.9"
      });
      expect(resolveClientAddress(req, trusted)).toBe("203.0.113.7");
    });

    it("joins repeated X-Forwarded-For headers in order", () => {
      const req = fakeRequest("10.0.0.5", { "x-forwarded-for": ["1.2.3.4", "203.0.113.7"] });
      expect(resolveClientAddress(req, trusted)).toBe("203.0.113.7");
    });

    it("stops at the last trusted hop when a hop is malformed", () => {
      const req = fakeRequest("10.0.0.5", { "x-forwarded-for": "203.0.113.7, garbage" });
      expect(resolveClientAddress(req, trusted)).toBe("10.0.0.5");
    });

    it("uses the peer when a trusted proxy sends no forwarding header", () => {
      expect(resolveClientAddress(fakeRequest("10.0.0.5"), trusted)).toBe("10.0.0.5");
    });

    it("normalizes the selected forwarded address", () => {
      const req = fakeRequest("10.0.0.5", { "x-forwarded-for": "::FFFF:203.0.113.7" });
      expect(resolveClientAddress(req, trusted)).toBe("203.0.113.7");
    });

    it("reads only the configured header", () => {
      const req = fakeRequest("10.0.0.5", { forwarded: "for=1.2.3.4" });
      expect(resolveClientAddress(req, trusted)).toBe("10.0.0.5");
    });
  });

  describe("with the RFC 7239 Forwarded header", () => {
    const trusted = parseTrustedProxies("10.0.0.0/8", "forwarded");

    it("reads the for= parameter, including quoted IPv6 with a port", () => {
      const req = fakeRequest("10.0.0.5", {
        forwarded: 'for=1.2.3.4, for="[2001:DB8::7]:4711";proto=https;by=10.0.0.5'
      });
      expect(resolveClientAddress(req, trusted)).toBe("2001:db8::7");
    });

    it("ignores X-Forwarded-For when Forwarded is selected", () => {
      const req = fakeRequest("10.0.0.5", {
        "x-forwarded-for": "1.2.3.4",
        forwarded: "for=203.0.113.7"
      });
      expect(resolveClientAddress(req, trusted)).toBe("203.0.113.7");
    });

    it("stops at obfuscated node identifiers", () => {
      const req = fakeRequest("10.0.0.5", { forwarded: "for=_hidden" });
      expect(resolveClientAddress(req, trusted)).toBe("10.0.0.5");
    });
  });
});
