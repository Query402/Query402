import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import {
  MAX_FIXTURE_BYTES,
  MAX_OPTIONS,
  canonicalAmount,
  compareFixtureFiles,
  compareFixtureTexts,
  exitCodeFor,
  formatJson,
  formatText,
  parseChallengeFixture,
  type CompareResult
} from "./challenge-diff.js";

const PAY_TO = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

function option(overrides: Record<string, unknown> = {}) {
  return {
    scheme: "exact",
    network: "stellar:testnet",
    asset: USDC,
    amount: "10000",
    payTo: PAY_TO,
    maxTimeoutSeconds: 60,
    extra: {},
    ...overrides
  };
}

function fixture(
  accepts: unknown[],
  url = "http://localhost:3001/x402/search?provider=search.basic&q=one"
) {
  return JSON.stringify({
    x402Version: 2,
    resource: { url, mimeType: "application/json" },
    accepts
  });
}

function compare(left: string, right: string): CompareResult {
  return compareFixtureTexts(left, right);
}

function diffOf(result: CompareResult) {
  if (result.status === "invalid") throw new Error("expected a valid comparison");
  return result.diff;
}

const base = option();
const mainnet = option({
  network: "stellar:pubnet",
  asset: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75"
});

describe("reordered options", () => {
  it("treats the same options in another order as equivalent and says so", () => {
    const result = compare(fixture([base, mainnet]), fixture([mainnet, base]));
    expect(result.status).toBe("identical");
    expect(diffOf(result)).toMatchObject({
      identical: true,
      reordered: true,
      unchanged: 2,
      options: []
    });
    expect(exitCodeFor(result)).toBe(0);
  });

  it("does not flag order when it is the same", () => {
    expect(diffOf(compare(fixture([base, mainnet]), fixture([base, mainnet]))).reordered).toBe(
      false
    );
  });
});

describe("added and removed networks", () => {
  it("reports an added network option by its identity and keeps the shared one unchanged", () => {
    const result = compare(fixture([base]), fixture([base, mainnet]));
    const diff = diffOf(result);

    expect(result.status).toBe("different");
    expect(exitCodeFor(result)).toBe(1);
    expect(diff.unchanged).toBe(1);
    expect(diff.options).toEqual([
      { kind: "added", id: `exact|stellar:pubnet|${mainnet.asset}|${PAY_TO}`, changes: [] }
    ]);
  });

  it("reports a removed option", () => {
    const diff = diffOf(compare(fixture([base, mainnet]), fixture([base])));
    expect(diff.options.map((o) => o.kind)).toEqual(["removed"]);
  });
});

describe("a changed field on one option", () => {
  it("explains an amount change with both values", () => {
    const diff = diffOf(compare(fixture([base]), fixture([option({ amount: "20000" })])));
    expect(diff.options).toEqual([
      {
        kind: "changed",
        id: `exact|stellar:testnet|${USDC}|${PAY_TO}`,
        changes: [{ field: "amount", from: "10000", to: "20000" }]
      }
    ]);
  });

  it("reports a changed network as one change, not a removal plus an addition", () => {
    const diff = diffOf(compare(fixture([base]), fixture([option({ network: "stellar:pubnet" })])));
    expect(diff.options).toHaveLength(1);
    expect(diff.options[0]).toMatchObject({
      kind: "changed",
      changes: [{ field: "network", from: "stellar:testnet", to: "stellar:pubnet" }]
    });
  });

  it("reports a changed asset and a changed amount together", () => {
    const diff = diffOf(
      compare(fixture([base]), fixture([option({ asset: "OTHERASSET", amount: "5" })]))
    );
    expect(diff.options[0].changes.map((c) => c.field)).toEqual(["asset", "amount"]);
  });

  it("falls back to removed + added when the pairing is ambiguous", () => {
    const left = fixture([
      option({ network: "stellar:testnet" }),
      option({ network: "stellar:futurenet" })
    ]);
    const right = fixture([
      option({ network: "stellar:pubnet" }),
      option({ network: "stellar:other" })
    ]);
    expect(
      diffOf(compare(left, right))
        .options.map((o) => o.kind)
        .sort()
    ).toEqual(["added", "added", "removed", "removed"]);
  });

  it("reports a changed resource path or provider", () => {
    const diff = diffOf(
      compare(
        fixture([base], "http://a.example/x402/search?provider=search.basic"),
        fixture([base], "http://b.example/x402/news?provider=news.fast")
      )
    );
    expect(diff.resource).toEqual([
      { field: "path", from: "/x402/search", to: "/x402/news" },
      { field: "provider", from: "search.basic", to: "news.fast" }
    ]);
  });

  it("ignores the host and unrelated query parameters of the resource", () => {
    const result = compare(
      fixture([base], "http://a.example/x402/search?provider=search.basic&q=alpha"),
      fixture([base], "https://b.example:8443/x402/search?q=beta&provider=search.basic")
    );
    expect(result.status).toBe("identical");
  });
});

describe("equivalent amounts", () => {
  it.each([
    ["10000", "010000"],
    ["10000", "10000.0"],
    ["10000", "00010000.000"],
    ["0", "000"]
  ])("%s and %s are the same value, so not a difference", (a, b) => {
    const result = compare(fixture([option({ amount: a })]), fixture([option({ amount: b })]));
    const diff = diffOf(result);
    expect(result.status).toBe("identical");
    expect(diff.equivalentAmounts).toHaveLength(1);
    expect(formatText(result)).toContain("equivalent amounts written differently: 1");
  });

  it("canonicalAmount keeps real differences and rejects non-amounts", () => {
    expect(canonicalAmount("10000")).not.toBe(canonicalAmount("10001"));
    expect(canonicalAmount("1.50")).toBe("1.5");
    for (const bad of ["", "abc", "-1", "1e3", "1.", ".5", "1,5", " "])
      expect(canonicalAmount(bad)).toBeNull();
  });
});

describe("rejected fixtures are invalid, not different", () => {
  const cases: [string, string, RegExp][] = [
    ["not json", "{not json", /not JSON or a base64/],
    ["an array", "[]", /JSON or a base64|object/],
    ["no accepts", JSON.stringify({ x402Version: 2 }), /accepts: must be a non-empty array/],
    ["empty accepts", fixture([]), /accepts: must be a non-empty array/],
    [
      "accepts not an array",
      JSON.stringify({ accepts: base }),
      /accepts: must be a non-empty array/
    ],
    [
      "too many options",
      fixture(Array.from({ length: MAX_OPTIONS + 1 }, (_, i) => option({ payTo: `P${i}` }))),
      /more than 20 options/
    ],
    ["bad amount", fixture([option({ amount: "ten" })]), /accepts\[0\]\.amount/],
    ["numeric amount", fixture([option({ amount: 10000 })]), /accepts\[0\]\.amount/],
    ["negative amount", fixture([option({ amount: "-5" })]), /accepts\[0\]\.amount/],
    ["bad network", fixture([option({ network: "testnet" })]), /accepts\[0\]\.network/],
    ["missing asset", fixture([option({ asset: undefined })]), /accepts\[0\]\.asset/],
    ["missing payTo", fixture([option({ payTo: "" })]), /accepts\[0\]\.payTo/],
    ["option not an object", fixture(["x"]), /accepts\[0\]: must be an object/],
    ["duplicate option", fixture([base, base]), /accepts\[1\]: duplicates/],
    ["oversize", "x".repeat(MAX_FIXTURE_BYTES + 1), /larger than/]
  ];

  it.each(cases)("%s", (_name, text, message) => {
    const parsed = parseChallengeFixture(text);
    expect(parsed.ok).toBe(false);
    expect((parsed as { errors: string[] }).errors.join("\n")).toMatch(message);

    const result = compare(text, fixture([base]));
    expect(result.status).toBe("invalid");
    expect(exitCodeFor(result)).toBe(2);
    expect((result as { inputs: { label: string }[] }).inputs[0].label).toBe("left");
  });

  it("names which side is invalid, or both", () => {
    const both = compare("{", "{") as { inputs: { label: string }[] };
    expect(both.inputs.map((i) => i.label)).toEqual(["left", "right"]);
    const right = compare(fixture([base]), "{") as { inputs: { label: string }[] };
    expect(right.inputs.map((i) => i.label)).toEqual(["right"]);
  });

  it("lists every problem in a fixture, by field path only", () => {
    const parsed = parseChallengeFixture(
      fixture([option({ amount: "no", network: "bad", asset: "" })])
    ) as { errors: string[] };
    expect(parsed.errors).toHaveLength(3);
    expect(parsed.errors.join("\n")).not.toContain("no\n");
  });
});

describe("base64 header fixtures", () => {
  it("reads a PAYMENT-REQUIRED header value as well as JSON", () => {
    const header = encodePaymentRequiredHeader({
      x402Version: 2,
      resource: {
        url: "http://localhost:3001/x402/search?provider=search.basic",
        description: "d",
        mimeType: "application/json"
      },
      accepts: [base]
    } as never);
    expect(compare(header, fixture([base])).status).toBe("identical");
  });
});

describe("output", () => {
  const left = fixture([base, mainnet]);
  const right = fixture([
    option({ amount: "20000" }),
    option({ network: "stellar:futurenet", asset: "F" })
  ]);

  it("is byte-stable for the same inputs, in text and JSON", () => {
    expect(formatJson(compare(left, right))).toBe(formatJson(compare(left, right)));
    expect(formatText(compare(left, right))).toBe(formatText(compare(left, right)));
    expect(JSON.parse(formatJson(compare(left, right))).status).toBe("different");
  });

  it("does not depend on option order in either fixture", () => {
    expect(formatJson(compare(left, right))).toBe(
      formatJson(compare(fixture([mainnet, base]), right))
    );
  });

  it("text output explains each change in public fields", () => {
    expect(formatText(compare(fixture([base]), fixture([option({ amount: "20000" })])))).toBe(
      [
        "challenges differ",
        `  changed option exact|stellar:testnet|${USDC}|${PAY_TO}`,
        "    amount: 10000 -> 20000",
        "  unchanged options: 0",
        ""
      ].join("\n")
    );
  });

  it("never prints fields outside the public set, even when a fixture carries credentials", () => {
    const secret = "SECRET-SIGNATURE-VALUE";
    const leaky = (amount: string) =>
      JSON.stringify({
        x402Version: 2,
        resource: {
          url: `http://localhost:3001/x402/search?provider=search.basic&token=${secret}`,
          description: secret
        },
        payload: { signature: secret },
        authorization: `Bearer ${secret}`,
        accepts: [option({ amount, extra: { signature: secret, privateKey: secret } })]
      });
    for (const result of [compare(leaky("1"), leaky("2")), compare(leaky("1"), leaky("1"))]) {
      expect(formatText(result)).not.toContain(secret);
      expect(formatJson(result)).not.toContain(secret);
    }
  });

  it("does not echo values from an invalid fixture", () => {
    const text = formatText(
      compare(fixture([option({ amount: "SECRET-VALUE" })]), fixture([base]))
    );
    expect(text).not.toContain("SECRET-VALUE");
    expect(text).toContain("accepts[0].amount");
  });
});

describe("no wallet, signing or network", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("network used");
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("compares without calling fetch", () => {
    expect(compare(fixture([base]), fixture([mainnet])).status).toBe("different");
  });
});

describe("files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "q402-diff-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("compares two local files", () => {
    writeFileSync(join(dir, "a.json"), fixture([base]));
    writeFileSync(join(dir, "b.json"), fixture([option({ amount: "20000" })]));
    expect(compareFixtureFiles(join(dir, "a.json"), join(dir, "b.json")).status).toBe("different");
  });

  it("refuses URLs, missing files, directories and oversize files as invalid input", () => {
    writeFileSync(join(dir, "ok.json"), fixture([base]));
    writeFileSync(join(dir, "big.json"), "x".repeat(MAX_FIXTURE_BYTES + 1));
    mkdirSync(join(dir, "sub"));
    const ok = join(dir, "ok.json");
    for (const [path, message] of [
      ["https://example.com/a.json", /only local files/],
      [join(dir, "missing.json"), /cannot be read/],
      [join(dir, "sub"), /not a regular file/],
      [join(dir, "big.json"), /larger than/]
    ] as [string, RegExp][]) {
      const result = compareFixtureFiles(path, ok);
      expect(result.status).toBe("invalid");
      expect(JSON.stringify(result)).toMatch(message);
      expect(exitCodeFor(result)).toBe(2);
    }
  });
});
