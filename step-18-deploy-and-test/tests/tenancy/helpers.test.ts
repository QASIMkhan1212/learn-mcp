import { describe, expect, it } from "vitest";
import { envelopeOf, parseEnvelope, tenantKey, tenantObjectName } from "../../src/tenant";
import { DEDICATED_BINDINGS, isDedicatedBinding } from "../../src/tiers";

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey({ orgId: "acme_1" }, "settings")).toBe("org:acme_1:settings");
    expect(tenantKey({ orgId: "acme_1" }, "user", "u-7", "draft")).toBe("org:acme_1:user:u-7:draft");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey({ orgId: "acme_1" }, "settings")).not.toBe(tenantKey({ orgId: "acme_2" }, "settings"));
  });

  it("refuses a part that could smuggle in another company's prefix or another key", () => {
    for (const bad of ["org:other:settings", "a:b", "", " ", "../x", "a/b", "x\n"]) {
      expect(() => tenantKey({ orgId: "acme_1" }, bad)).toThrow();
    }
  });

  it("refuses a company id that is empty or contains separators", () => {
    for (const orgId of ["", "a:b", "a b", "org:x"]) expect(() => tenantKey({ orgId }, "settings")).toThrow();
  });

  it("needs at least one part", () => {
    expect(() => tenantKey({ orgId: "acme_1" })).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names per-user state org:<orgId>:user:<userId> and company-wide state org:<orgId>", () => {
    expect(tenantObjectName({ orgId: "acme_1", userId: "u7" })).toBe("org:acme_1:user:u7");
    expect(tenantObjectName({ orgId: "acme_1", userId: "u7" }, "company")).toBe("org:acme_1");
  });

  it("never lets two users or two companies share a name", () => {
    expect(tenantObjectName({ orgId: "a", userId: "u1" })).not.toBe(tenantObjectName({ orgId: "a", userId: "u2" }));
    expect(tenantObjectName({ orgId: "a", userId: "u1" })).not.toBe(tenantObjectName({ orgId: "b", userId: "u1" }));
    // "org:a" + ":user:u1" cannot be forged by a company called "a:user:u1".
    expect(() => tenantObjectName({ orgId: "a:user:u1", userId: "u" })).toThrow();
  });
});

describe("tenant envelope", () => {
  const ctx = { orgId: "acme_1", userId: "u7", requestId: "req-1" };

  it("carries the company, user and request, and survives a round trip", () => {
    expect(parseEnvelope(JSON.parse(JSON.stringify(envelopeOf(ctx))))).toEqual(ctx);
  });

  it("refuses a message with no company, no user or garbage in them", () => {
    for (const bad of [null, {}, { userId: "u", requestId: "r" }, { orgId: "a", requestId: "r" }, { orgId: "a:b", userId: "u", requestId: "r" }, { orgId: "a", userId: "u", requestId: "" }]) {
      expect(() => parseEnvelope(bad)).toThrow("no valid tenant envelope");
    }
  });

  it("drops anything extra, so a stray field cannot ride along", () => {
    expect(parseEnvelope({ ...ctx, role: "admin" })).toEqual(ctx);
  });
});

describe("dedicated bindings", () => {
  it("accepts only the listed binding names", () => {
    for (const name of DEDICATED_BINDINGS) expect(isDedicatedBinding(name)).toBe(true);
    for (const bad of ["HYPERDRIVE", "DB", "CONFIG", "", null, undefined, 5, "HYPERDRIVE_ENTERPRISE "]) expect(isDedicatedBinding(bad)).toBe(false);
  });
});
