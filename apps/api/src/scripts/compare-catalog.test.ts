import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EXIT_DIFFERENT,
  EXIT_IDENTICAL,
  EXIT_INVALID_INPUT,
  runCatalogCompareCli,
  type CatalogCompareIo
} from "./compare-catalog.js";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(scriptDir, "../..");
const scriptPath = path.join(scriptDir, "compare-catalog.ts");
const fixturesDir = path.join(apiRoot, "tests/fixtures/catalog-snapshot");
const baselineFixture = path.join(fixturesDir, "baseline.json");
const candidateFixture = path.join(fixturesDir, "candidate.json");

interface Captured {
  stdout: string;
  stderr: string;
}

function captureIo(): { io: CatalogCompareIo; captured: Captured } {
  const captured: Captured = { stdout: "", stderr: "" };
  return {
    captured,
    io: {
      stdout: (text) => {
        captured.stdout += text;
      },
      stderr: (text) => {
        captured.stderr += text;
      }
    }
  };
}

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "catalog-compare-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function writeSnapshot(name: string, contents: unknown): string {
  const filePath = path.join(workDir, name);
  writeFileSync(filePath, typeof contents === "string" ? contents : JSON.stringify(contents));
  return filePath;
}

function runCli(argv: string[]): { status: number; captured: Captured } {
  const { io, captured } = captureIo();
  const status = runCatalogCompareCli(argv, io);
  return { status, captured };
}

function runProcess(argv: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", scriptPath, ...argv], {
    cwd: apiRoot,
    encoding: "utf8"
  });
}

describe("compare-catalog CLI", () => {
  it("exits 1 and prints deterministic JSON plus a summary for different snapshots", () => {
    const first = runCli([baselineFixture, candidateFixture, "--format", "both"]);
    const second = runCli([baselineFixture, candidateFixture, "--format", "both"]);

    expect(first.status).toBe(EXIT_DIFFERENT);
    expect(first.captured.stdout).toBe(second.captured.stdout);
    expect(first.captured.stderr).toBe("");

    const jsonStart = first.captured.stdout.indexOf("{");
    expect(jsonStart).toBeGreaterThan(0);

    const payload = JSON.parse(first.captured.stdout.slice(jsonStart));
    expect(payload.schemaVersion).toBe(1);
    expect(payload.summary).toMatchObject({
      added: 1,
      removed: 1,
      modeChanges: 1,
      priceChanges: 1,
      displayChanges: 1
    });
    expect(payload.priceChanges[0]).toMatchObject({
      id: "search.basic",
      deltaUnits: 1,
      deltaLabel: "+$0.000001"
    });

    expect(first.captured.stdout).toContain("Catalog snapshot comparison");
    expect(first.captured.stdout).toContain("~ news.fast: news -> search");
    expect(first.captured.stdout).toContain('~ search.pro name: "Pro Search" -> "Pro Search v2"');
  });

  it("exits 0 for identical snapshots and still emits deterministic output", () => {
    const result = runCli([baselineFixture, baselineFixture, "--format", "json"]);

    expect(result.status).toBe(EXIT_IDENTICAL);
    const payload = JSON.parse(result.captured.stdout);
    expect(payload.changed).toBe(false);
    expect(payload.added).toEqual([]);
    expect(payload.removed).toEqual([]);
  });

  it("ignores provider ordering in the input files", () => {
    const baseline = JSON.parse(readFileSync(baselineFixture, "utf8"));
    const reversedPath = writeSnapshot("reversed.json", {
      providers: [...baseline.providers].reverse()
    });

    const result = runCli([reversedPath, reversedPath, "--format", "json"]);

    expect(result.status).toBe(EXIT_IDENTICAL);
    expect(JSON.parse(result.captured.stdout).changed).toBe(false);
  });

  it("exits 2 for unreadable files", () => {
    const result = runCli([path.join(workDir, "missing.json"), baselineFixture]);

    expect(result.status).toBe(EXIT_INVALID_INPUT);
    expect(result.captured.stderr).toContain("invalid input");
    expect(result.captured.stdout).toBe("");
  });

  it("exits 2 for malformed JSON", () => {
    const broken = writeSnapshot("broken.json", "{ not json");
    const result = runCli([broken, baselineFixture]);

    expect(result.status).toBe(EXIT_INVALID_INPUT);
    expect(result.captured.stderr).toContain("is not valid JSON");
  });

  it("exits 2 for duplicate provider ids in either snapshot", () => {
    const duplicate = writeSnapshot("duplicate.json", {
      providers: [
        { id: "search.basic", category: "search", priceUsd: 0.01 },
        { id: "search.basic", category: "search", priceUsd: 0.02 }
      ]
    });

    const result = runCli([baselineFixture, duplicate]);

    expect(result.status).toBe(EXIT_INVALID_INPUT);
    expect(result.captured.stderr).toContain('duplicate provider id "search.basic"');
  });

  it("exits 2 for snapshots that violate catalog pricing rules", () => {
    const zeroPrice = writeSnapshot("zero.json", {
      providers: [{ id: "search.basic", category: "search", priceUsd: 0 }]
    });

    const result = runCli([zeroPrice, baselineFixture]);

    expect(result.status).toBe(EXIT_INVALID_INPUT);
    expect(result.captured.stderr).toContain(
      "zero-priced providers cannot build an x402 challenge"
    );
  });

  it("exits 2 for bad arguments and prints usage on --help", () => {
    expect(runCli([baselineFixture]).status).toBe(EXIT_INVALID_INPUT);
    expect(runCli(["--format", "yaml", baselineFixture, candidateFixture]).status).toBe(
      EXIT_INVALID_INPUT
    );
    expect(runCli(["--nope", baselineFixture, candidateFixture]).status).toBe(EXIT_INVALID_INPUT);

    const help = runCli(["--help"]);
    expect(help.status).toBe(EXIT_IDENTICAL);
    expect(help.captured.stdout).toContain("Usage: compare-catalog");
    expect(help.captured.stdout).toContain("Exit codes:");
  });

  it("returns the documented exit status from a real process", () => {
    const different = runProcess([baselineFixture, candidateFixture, "--format", "json"]);
    expect(different.status).toBe(EXIT_DIFFERENT);
    expect(JSON.parse(different.stdout).changed).toBe(true);

    const identical = runProcess([baselineFixture, baselineFixture, "--format", "json"]);
    expect(identical.status).toBe(EXIT_IDENTICAL);

    const broken = writeSnapshot("process-broken.json", "{ nope");
    const invalid = runProcess([broken, baselineFixture]);
    expect(invalid.status).toBe(EXIT_INVALID_INPUT);
    expect(invalid.stderr).toContain("invalid input");
  });
});
