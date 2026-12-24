import { readFileSync, statSync } from "node:fs";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { parseAmountToUsd } from "./challenge.js";

/**
 * Offline comparison of two saved 402 payment challenges (issue #376).
 *
 * Reads two local fixtures, validates each, and explains what changed between
 * them using public fields only (scheme, network, asset, amount, payTo,
 * resource path and provider). It never builds a signer, calls a wallet,
 * submits a payment or touches the network, and it never prints a field it
 * did not pick by name, so credentials or payment payloads that happen to be
 * in a fixture cannot reach the output.
 */

export const MAX_FIXTURE_BYTES = 64 * 1024;
export const MAX_OPTIONS = 20;

export interface ChallengeOption {
  scheme: string;
  network: string;
  asset: string;
  /** As written in the fixture. */
  amount: string;
  payTo: string;
}

export interface ParsedChallenge {
  /** Resource origin is ignored; fixtures are often saved from different hosts. */
  resource: { path: string | null; provider: string | null };
  options: ChallengeOption[];
}

export type ParseResult =
  { ok: true; challenge: ParsedChallenge } | { ok: false; errors: string[] };

const NETWORK = /^[a-z0-9-]{3,8}:[A-Za-z0-9-]{1,32}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

/** Digits with an optional fraction, leading and trailing zeros removed: "010000.0" -> "10000". */
export function canonicalAmount(amount: string): string | null {
  if (parseAmountToUsd(amount) === null) {
    return null;
  }
  const [whole, fraction = ""] = amount.trim().split(".");
  const integer = whole.replace(/^0+(?=\d)/, "");
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed.length > 0 ? `${integer}.${trimmed}` : integer;
}

function optionId(option: ChallengeOption): string {
  return [option.scheme, option.network, option.asset, option.payTo].join("|");
}

function parseResource(raw: unknown): { path: string | null; provider: string | null } {
  if (!isRecord(raw) || typeof raw.url !== "string") {
    return { path: null, provider: null };
  }
  try {
    const url = new URL(raw.url);
    const provider = url.searchParams.get("provider");
    return { path: url.pathname, provider: provider && provider.length > 0 ? provider : null };
  } catch {
    return { path: null, provider: null };
  }
}

/**
 * Parses one fixture: a JSON PaymentRequired object, or the base64 PAYMENT-REQUIRED
 * header value. Error messages name fields, never their values.
 */
export function parseChallengeFixture(input: string): ParseResult {
  if (Buffer.byteLength(input, "utf8") > MAX_FIXTURE_BYTES) {
    return { ok: false, errors: [`fixture is larger than ${MAX_FIXTURE_BYTES} bytes`] };
  }
  const trimmed = input.trim();
  let data: unknown;
  try {
    data = trimmed.startsWith("{") ? JSON.parse(trimmed) : decodePaymentRequiredHeader(trimmed);
  } catch {
    return { ok: false, errors: ["fixture is not JSON or a base64 payment-required header"] };
  }
  if (!isRecord(data)) {
    return { ok: false, errors: ["fixture must be an object"] };
  }
  if (!Array.isArray(data.accepts) || data.accepts.length === 0) {
    return { ok: false, errors: ["accepts: must be a non-empty array"] };
  }
  if (data.accepts.length > MAX_OPTIONS) {
    return { ok: false, errors: [`accepts: more than ${MAX_OPTIONS} options`] };
  }

  const errors: string[] = [];
  const options: ChallengeOption[] = [];
  const seen = new Set<string>();
  data.accepts.forEach((entry, index) => {
    const at = `accepts[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at}: must be an object`);
      return;
    }
    const scheme = text(entry.scheme, 64);
    const network = text(entry.network, 64);
    const asset = text(entry.asset, 128);
    const payTo = text(entry.payTo, 128);
    const amount = typeof entry.amount === "string" ? entry.amount : null;
    if (!scheme) errors.push(`${at}.scheme: required text`);
    if (!network || !NETWORK.test(network))
      errors.push(`${at}.network: must look like "stellar:testnet"`);
    if (!asset) errors.push(`${at}.asset: required text`);
    if (!payTo) errors.push(`${at}.payTo: required text`);
    if (amount === null || canonicalAmount(amount) === null) {
      errors.push(`${at}.amount: must be a non-negative decimal string`);
    }
    if (
      scheme &&
      network &&
      NETWORK.test(network) &&
      asset &&
      payTo &&
      amount !== null &&
      canonicalAmount(amount) !== null
    ) {
      const option = { scheme, network, asset, amount, payTo };
      const id = optionId(option);
      if (seen.has(id)) {
        errors.push(`${at}: duplicates an earlier option`);
      } else {
        seen.add(id);
        options.push(option);
      }
    }
  });

  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, challenge: { resource: parseResource(data.resource), options } };
}

export type OptionField = "scheme" | "network" | "asset" | "amount" | "payTo";

export interface FieldChange<F extends string = OptionField> {
  field: F;
  from: string | null;
  to: string | null;
}

export interface OptionDifference {
  kind: "added" | "removed" | "changed";
  /** `scheme|network|asset|payTo` of the option: the left one when there is one, else the right one. */
  id: string;
  changes: FieldChange[];
}

export interface ChallengeDiff {
  identical: boolean;
  resource: FieldChange<"path" | "provider">[];
  options: OptionDifference[];
  /** Options present on both sides with the same identity and the same amount value. */
  unchanged: number;
  /** Options whose amount is written differently but means the same value; not differences. */
  equivalentAmounts: string[];
  /** True when the same options appear in a different order; not a difference. */
  reordered: boolean;
}

function changedFields(left: ChallengeOption, right: ChallengeOption): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const field of ["scheme", "network", "asset", "payTo"] as const) {
    if (left[field] !== right[field]) {
      changes.push({ field, from: left[field], to: right[field] });
    }
  }
  if (canonicalAmount(left.amount) !== canonicalAmount(right.amount)) {
    changes.push({ field: "amount", from: left.amount, to: right.amount });
  }
  return changes;
}

/** Compares two parsed challenges by the logical identity of their options, not their position. */
export function diffChallenges(left: ParsedChallenge, right: ParsedChallenge): ChallengeDiff {
  const rightById = new Map(right.options.map((option) => [optionId(option), option]));
  const matched = new Set<string>();
  const options: OptionDifference[] = [];
  const equivalentAmounts: string[] = [];
  let unchanged = 0;

  const leftOnly: ChallengeOption[] = [];
  for (const option of left.options) {
    const other = rightById.get(optionId(option));
    if (!other) {
      leftOnly.push(option);
      continue;
    }
    matched.add(optionId(option));
    const changes = changedFields(option, other);
    if (changes.length > 0) {
      options.push({ kind: "changed", id: optionId(option), changes });
    } else {
      unchanged += 1;
      if (option.amount !== other.amount) equivalentAmounts.push(optionId(option));
    }
  }
  const rightOnly = right.options.filter((option) => !matched.has(optionId(option)));

  // An option that lost its identity because network or asset changed is one change, not a
  // removal plus an addition, but only when the pairing is unambiguous (same scheme and payTo).
  const pairKey = (option: ChallengeOption) => `${option.scheme}|${option.payTo}`;
  const count = (list: ChallengeOption[], key: string) =>
    list.filter((o) => pairKey(o) === key).length;
  const paired = new Set<ChallengeOption>();
  for (const option of leftOnly) {
    const key = pairKey(option);
    if (count(leftOnly, key) === 1 && count(rightOnly, key) === 1) {
      const other = rightOnly.find((candidate) => pairKey(candidate) === key)!;
      paired.add(option);
      paired.add(other);
      options.push({
        kind: "changed",
        id: optionId(option),
        changes: changedFields(option, other)
      });
    }
  }
  for (const option of leftOnly) {
    if (!paired.has(option)) options.push({ kind: "removed", id: optionId(option), changes: [] });
  }
  for (const option of rightOnly) {
    if (!paired.has(option)) options.push({ kind: "added", id: optionId(option), changes: [] });
  }
  options.sort((a, b) => a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind));
  equivalentAmounts.sort();

  const resource: ChallengeDiff["resource"] = [];
  for (const field of ["path", "provider"] as const) {
    if (left.resource[field] !== right.resource[field]) {
      resource.push({ field, from: left.resource[field], to: right.resource[field] });
    }
  }

  const leftOrder = left.options.map(optionId).filter((id) => matched.has(id));
  const rightOrder = right.options.map(optionId).filter((id) => matched.has(id));
  return {
    identical: options.length === 0 && resource.length === 0,
    resource,
    options,
    unchanged,
    equivalentAmounts,
    reordered: leftOrder.join(",") !== rightOrder.join(",")
  };
}

// ---------------------------------------------------------------------------------------------
// Reading files and formatting
// ---------------------------------------------------------------------------------------------

export type CompareResult =
  | { status: "identical" | "different"; diff: ChallengeDiff }
  | { status: "invalid"; inputs: { label: "left" | "right"; errors: string[] }[] };

/** Reads a local fixture file. Refuses URLs, directories and files over the size bound. */
export function readFixtureFile(
  path: string
): { ok: true; text: string } | { ok: false; errors: string[] } {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
    return { ok: false, errors: ["only local files are read, not URLs"] };
  }
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return { ok: false, errors: ["not a regular file"] };
    if (stats.size > MAX_FIXTURE_BYTES)
      return { ok: false, errors: [`fixture is larger than ${MAX_FIXTURE_BYTES} bytes`] };
    return { ok: true, text: readFileSync(path, "utf8") };
  } catch {
    return { ok: false, errors: ["file cannot be read"] };
  }
}

export function compareFixtureTexts(leftText: string, rightText: string): CompareResult {
  const left = parseChallengeFixture(leftText);
  const right = parseChallengeFixture(rightText);
  if (!left.ok || !right.ok) {
    const inputs: { label: "left" | "right"; errors: string[] }[] = [];
    if (!left.ok) inputs.push({ label: "left", errors: left.errors });
    if (!right.ok) inputs.push({ label: "right", errors: right.errors });
    return { status: "invalid", inputs };
  }
  const diff = diffChallenges(left.challenge, right.challenge);
  return { status: diff.identical ? "identical" : "different", diff };
}

export function compareFixtureFiles(leftPath: string, rightPath: string): CompareResult {
  const read = [readFixtureFile(leftPath), readFixtureFile(rightPath)] as const;
  const bad = read
    .map((result, index) => ({
      label: (index === 0 ? "left" : "right") as "left" | "right",
      result
    }))
    .filter((entry) => !entry.result.ok);
  if (bad.length > 0) {
    return {
      status: "invalid",
      inputs: bad.map((entry) => ({
        label: entry.label,
        errors: (entry.result as { errors: string[] }).errors
      }))
    };
  }
  return compareFixtureTexts(
    (read[0] as { text: string }).text,
    (read[1] as { text: string }).text
  );
}

/** 0: same, 1: valid but different, 2: an input is invalid. */
export function exitCodeFor(result: CompareResult): number {
  return result.status === "identical" ? 0 : result.status === "different" ? 1 : 2;
}

export function formatJson(result: CompareResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

function show(value: string | null): string {
  return value === null ? "(none)" : value;
}

export function formatText(result: CompareResult): string {
  if (result.status === "invalid") {
    const lines = ["invalid input"];
    for (const input of result.inputs) {
      for (const error of input.errors) lines.push(`  ${input.label}: ${error}`);
    }
    return `${lines.join("\n")}\n`;
  }
  const { diff } = result;
  const lines = [diff.identical ? "challenges are equivalent" : "challenges differ"];
  for (const change of diff.resource) {
    lines.push(`  resource ${change.field}: ${show(change.from)} -> ${show(change.to)}`);
  }
  for (const option of diff.options) {
    if (option.kind === "changed") {
      lines.push(`  changed option ${option.id}`);
      for (const change of option.changes) {
        lines.push(`    ${change.field}: ${show(change.from)} -> ${show(change.to)}`);
      }
    } else {
      lines.push(`  ${option.kind} option ${option.id}`);
    }
  }
  lines.push(`  unchanged options: ${diff.unchanged}`);
  if (diff.equivalentAmounts.length > 0) {
    lines.push(`  equivalent amounts written differently: ${diff.equivalentAmounts.length}`);
  }
  if (diff.reordered) lines.push("  option order differs (not a change)");
  return `${lines.join("\n")}\n`;
}
