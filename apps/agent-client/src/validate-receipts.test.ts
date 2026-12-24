import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  RECEIPT_COLLECTION_SCHEMA,
  listReceiptFiles,
  validateReceiptCollection
} from "./receipt-collection.js";
import { runValidateReceiptsCli } from "./validate-receipts.js";

function makeReceipt(overrides: Record<string, unknown> = {}) {
  return {
    schema: "query402.receipt.v1",
    generatedAt: "2026-06-30T12:00:00.000Z",
    mode: "search",
    providerId: "search.basic",
    providerName: "Basic Search",
    quotedPriceUsd: 0.01,
    traceId: "trace_123",
    resultTimestamp: "2026-06-30T12:00:00.000Z",
    payment: {
      mode: "wallet",
      status: "settled",
      evidenceKind: "settled",
      transactionHash: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      network: "stellar:testnet"
    },
    ...overrides
  };
}

function tempReceiptDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "query402-receipts-"));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, "utf8");
  }
  return dir;
}

function writeJson(dir: string, name: string, value: unknown): void {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value), "utf8");
}

function captureIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line)
    },
    stdout: () => stdout.join("\n"),
    stderr: () => stderr.join("\n")
  };
}

describe("validateReceiptCollection", () => {
  it("reports invalid JSON and missing references per file in stable order", () => {
    const dir = tempReceiptDir({
      "b-missing-ref.json": JSON.stringify(
        makeReceipt({
          traceId: "   ",
          payment: {
            ...makeReceipt().payment,
            transactionHash: null
          }
        })
      ),
      "a-invalid.json": "{ not json with private raw content secret-token",
      "c-unknown-provider.json": JSON.stringify(makeReceipt({ providerId: "" }))
    });

    const report = validateReceiptCollection({ directory: dir });

    expect(report.schema).toBe(RECEIPT_COLLECTION_SCHEMA);
    expect(report.ok).toBe(false);
    expect(report.outcomes.map((outcome) => outcome.file)).toEqual([
      "a-invalid.json",
      "b-missing-ref.json",
      "c-unknown-provider.json"
    ]);
    expect(report.outcomes[0]).toMatchObject({
      status: "invalid_json",
      ok: false,
      reason: "invalid_json"
    });
    expect(report.outcomes[1]).toMatchObject({
      status: "invalid_receipt",
      ok: false,
      reason: "missing_payment_reference"
    });
    expect(report.outcomes[2]).toMatchObject({
      status: "invalid_receipt",
      ok: false
    });
    expect(JSON.stringify(report)).not.toContain("secret-token");
  });

  it("reports duplicate payment references and keeps per-file outcomes", () => {
    const dir = tempReceiptDir({});
    const shared = makeReceipt();
    writeJson(dir, "first.json", shared);
    writeJson(dir, "second.json", shared);

    const report = validateReceiptCollection({ directory: dir });

    expect(report.ok).toBe(false);
    expect(report.outcomes[0]).toMatchObject({ file: "first.json", status: "valid", ok: true });
    expect(report.outcomes[1]).toMatchObject({
      file: "second.json",
      status: "duplicate_payment_reference",
      ok: false
    });
    expect(report.duplicatePaymentReferences).toEqual([
      {
        paymentReference: shared.payment.transactionHash,
        files: ["first.json", "second.json"]
      }
    ]);
    expect(report.totals.duplicateReferences).toBe(1);
  });

  it("handles mixed valid and invalid files", () => {
    const dir = tempReceiptDir({});
    writeJson(dir, "01-valid.json", makeReceipt());
    fs.writeFileSync(path.join(dir, "02-broken.json"), "{", "utf8");
    writeJson(
      dir,
      "03-valid-trace.json",
      makeReceipt({
        traceId: "trace_only",
        payment: { ...makeReceipt().payment, transactionHash: null }
      })
    );

    const report = validateReceiptCollection({ directory: dir });

    expect(report.ok).toBe(false);
    expect(report.totals).toMatchObject({
      discovered: 3,
      validated: 3,
      valid: 2,
      invalid: 1,
      duplicateReferences: 0
    });
    expect(report.outcomes[0].status).toBe("valid");
    expect(report.outcomes[1].status).toBe("invalid_json");
    expect(report.outcomes[2].status).toBe("valid");
  });

  it("uses a single reference time for every file", () => {
    const dir = tempReceiptDir({});
    const referenceTime = "2026-06-30T12:00:00.000Z";
    writeJson(dir, "before.json", makeReceipt());
    writeJson(
      dir,
      "after.json",
      makeReceipt({
        generatedAt: "2026-07-01T00:00:00.000Z",
        payment: {
          ...makeReceipt().payment,
          transactionHash: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
        }
      })
    );

    const report = validateReceiptCollection({ directory: dir, referenceTime });

    expect(report.referenceTime).toBe(referenceTime);
    expect(report.outcomes.map((outcome) => outcome.file)).toEqual(["after.json", "before.json"]);
    expect(report.outcomes[0]).toMatchObject({
      status: "invalid_receipt",
      reason: "future_timestamp"
    });
    expect(report.outcomes[1].status).toBe("valid");
  });

  it("omits private raw content from the report", () => {
    const dir = tempReceiptDir({});
    writeJson(
      dir,
      "receipt.json",
      makeReceipt({
        snippet: "private snippet body",
        "x-payment": "raw-secret-header-value",
        privateNote: "do-not-echo-this"
      })
    );

    const report = validateReceiptCollection({ directory: dir });
    const serialized = JSON.stringify(report);

    expect(report.ok).toBe(true);
    expect(serialized).not.toContain("private snippet body");
    expect(serialized).not.toContain("raw-secret-header-value");
    expect(serialized).not.toContain("do-not-echo-this");
    expect(serialized).not.toContain("x-payment");
  });

  it("bounds the number of files and reports truncation", () => {
    const dir = tempReceiptDir({});
    writeJson(dir, "a.json", makeReceipt());
    writeJson(
      dir,
      "b.json",
      makeReceipt({
        payment: {
          ...makeReceipt().payment,
          transactionHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        }
      })
    );
    fs.writeFileSync(path.join(dir, "ignored.txt"), "not json", "utf8");

    const listed = listReceiptFiles(dir, 10);
    expect(listed.files).toEqual(["a.json", "b.json"]);

    const report = validateReceiptCollection({ directory: dir, maxFiles: 1 });
    expect(report.truncated).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.totals.discovered).toBe(2);
    expect(report.totals.validated).toBe(1);
    expect(report.outcomes.map((outcome) => outcome.file)).toEqual(["a.json"]);
  });
});

describe("validate-receipts CLI", () => {
  it("prints JSON, returns exit code 0 for valid files and writes no transcript", () => {
    const dir = tempReceiptDir({});
    writeJson(dir, "valid.json", makeReceipt());
    const before = fs.readdirSync(dir).sort();
    const capture = captureIo();

    const code = runValidateReceiptsCli([dir, "--json"], capture.io);

    expect(code).toBe(0);
    const report = JSON.parse(capture.stdout());
    expect(report.schema).toBe(RECEIPT_COLLECTION_SCHEMA);
    expect(report.ok).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(before);
    expect(fs.existsSync(path.join(dir, "agent-receipts.jsonl"))).toBe(false);
  });

  it("returns exit code 1 for mixed valid and invalid files in JSON mode", () => {
    const dir = tempReceiptDir({});
    writeJson(dir, "good.json", makeReceipt());
    fs.writeFileSync(path.join(dir, "bad.json"), "{ broken", "utf8");
    const capture = captureIo();

    const code = runValidateReceiptsCli([dir, "--json"], capture.io);

    expect(code).toBe(1);
    const report = JSON.parse(capture.stdout());
    expect(report.ok).toBe(false);
    expect(report.outcomes.map((outcome: { status: string }) => outcome.status)).toEqual([
      "invalid_json",
      "valid"
    ]);
  });

  it("prints a human summary without --json", () => {
    const dir = tempReceiptDir({});
    const shared = makeReceipt();
    writeJson(dir, "one.json", shared);
    writeJson(dir, "two.json", shared);
    const capture = captureIo();

    const code = runValidateReceiptsCli([dir], capture.io);

    expect(code).toBe(1);
    expect(capture.stdout()).toContain("FAILED");
    expect(capture.stdout()).toContain("Duplicate payment reference");
    expect(capture.stdout()).toContain("one.json, two.json");
  });

  it("supports --limit and fails when files are truncated", () => {
    const dir = tempReceiptDir({});
    writeJson(dir, "a.json", makeReceipt());
    writeJson(
      dir,
      "b.json",
      makeReceipt({
        payment: {
          ...makeReceipt().payment,
          transactionHash: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
        }
      })
    );
    const capture = captureIo();

    const code = runValidateReceiptsCli([dir, "--json", "--limit", "1"], capture.io);

    expect(code).toBe(1);
    expect(JSON.parse(capture.stdout()).truncated).toBe(true);
  });

  it("rejects missing directories and invalid options", () => {
    const missing = captureIo();
    expect(runValidateReceiptsCli([], missing.io)).toBe(1);
    expect(runValidateReceiptsCli(["/definitely/not/a/dir"], missing.io)).toBe(1);
    expect(runValidateReceiptsCli(["/tmp", "--limit", "0"], missing.io)).toBe(1);
  });
});
