import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  OTHER_WALLET,
  TEST_WALLET,
  applySponsorshipTestEnv,
  readGlobalBudgetSpent,
  readWalletBudgetSpent,
  resetSponsorshipStore
} from "../../test/sponsorship-test-helpers.js";

const TTL_SECONDS = 300;

async function statusOf(nonce: string): Promise<string | undefined> {
  const { getSponsorshipDb } = await import("./store.js");
  const row = getSponsorshipDb()
    .prepare(`SELECT status FROM sponsorship_reservations WHERE nonce = ?`)
    .get(nonce) as { status: string } | undefined;
  return row?.status;
}

async function setExpiry(nonce: string, expiresAt: Date): Promise<void> {
  const { getSponsorshipDb } = await import("./store.js");
  getSponsorshipDb()
    .prepare(`UPDATE sponsorship_reservations SET expires_at = ? WHERE nonce = ?`)
    .run(expiresAt.toISOString(), nonce);
}

async function reserve(
  wallet: string,
  amountUsd: number
): Promise<{ nonce: string; grantId: string }> {
  const { checkAndReserveBudget } = await import("./budget.js");
  const nonce = randomUUID();
  const grantId = randomUUID();
  checkAndReserveBudget({ wallet, amountUsd, nonce, grantId });
  return { nonce, grantId };
}

describe("sponsorship reservation reconciliation", () => {
  let dbPath: string;

  afterEach(async () => {
    await resetSponsorshipStore(dbPath);
  });

  it("records a tracked reservation with an expiry based on the grant TTL", async () => {
    dbPath = applySponsorshipTestEnv({ SPONSORSHIP_GRANT_TTL_SECONDS: String(TTL_SECONDS) });
    const { getSponsorshipDb } = await import("./store.js");
    const { nonce } = await reserve(TEST_WALLET, 0.01);

    const row = getSponsorshipDb()
      .prepare(
        `SELECT status, reserved_at, expires_at FROM sponsorship_reservations WHERE nonce = ?`
      )
      .get(nonce) as { status: string; reserved_at: string; expires_at: string };

    expect(row.status).toBe("reserved");
    expect(new Date(row.expires_at).getTime() - new Date(row.reserved_at).getTime()).toBe(
      TTL_SECONDS * 1000
    );
  });

  it("dry run reports abandoned reservations without changing budgets", async () => {
    dbPath = applySponsorshipTestEnv();
    const { reconcileExpiredReservations } = await import("./reconcile.js");
    const abandoned = await reserve(TEST_WALLET, 0.02);
    const later = new Date(Date.now() + (TTL_SECONDS + 1) * 1000);

    const report = reconcileExpiredReservations({ now: later });

    expect(report.mode).toBe("dry-run");
    expect(report.freedCount).toBe(1);
    expect(report.freed[0]?.nonce).toBe(abandoned.nonce);
    expect(report.freedAmountUsd).toBeCloseTo(0.02, 6);
    expect(await statusOf(abandoned.nonce)).toBe("reserved");
    expect(await readWalletBudgetSpent(TEST_WALLET)).toBeCloseTo(0.02, 6);
    expect(await readGlobalBudgetSpent()).toBeCloseTo(0.02, 6);
  });

  it("apply frees abandoned reservations and preserves confirmed and active charges", async () => {
    dbPath = applySponsorshipTestEnv();
    const { commitBudget } = await import("./budget.js");
    const { reconcileExpiredReservations } = await import("./reconcile.js");

    const abandoned = await reserve(TEST_WALLET, 0.02);
    const confirmed = await reserve(TEST_WALLET, 0.03);
    commitBudget({ nonce: confirmed.nonce });
    const active = await reserve(OTHER_WALLET, 0.04);

    const later = new Date(Date.now() + (TTL_SECONDS + 1) * 1000);
    await setExpiry(active.nonce, new Date(later.getTime() + 60_000));

    const report = reconcileExpiredReservations({ apply: true, now: later });

    expect(report.mode).toBe("apply");
    expect(report.freed.map((item) => item.nonce)).toEqual([abandoned.nonce]);
    expect(report.preservedConfirmed).toBe(1);
    expect(report.preservedActive).toBe(1);
    expect(await statusOf(abandoned.nonce)).toBe("expired");
    expect(await statusOf(confirmed.nonce)).toBe("confirmed");
    expect(await statusOf(active.nonce)).toBe("reserved");
    expect(await readWalletBudgetSpent(TEST_WALLET)).toBeCloseTo(0.03, 6);
    expect(await readWalletBudgetSpent(OTHER_WALLET)).toBeCloseTo(0.04, 6);
    expect(await readGlobalBudgetSpent()).toBeCloseTo(0.07, 6);
  });

  it("treats a reservation expiring exactly at now as expired and keeps one expiring later", async () => {
    dbPath = applySponsorshipTestEnv();
    const { reconcileExpiredReservations } = await import("./reconcile.js");
    const boundary = await reserve(TEST_WALLET, 0.01);
    const justActive = await reserve(OTHER_WALLET, 0.01);
    const now = new Date(Date.now() + 60_000);
    await setExpiry(boundary.nonce, now);
    await setExpiry(justActive.nonce, new Date(now.getTime() + 1));

    const report = reconcileExpiredReservations({ apply: true, now });

    expect(report.freed.map((item) => item.nonce)).toEqual([boundary.nonce]);
    expect(await statusOf(boundary.nonce)).toBe("expired");
    expect(await statusOf(justActive.nonce)).toBe("reserved");
    expect(await readGlobalBudgetSpent()).toBeCloseTo(0.01, 6);
  });

  it("is idempotent across repeated apply runs", async () => {
    dbPath = applySponsorshipTestEnv();
    const { reconcileExpiredReservations } = await import("./reconcile.js");
    const abandoned = await reserve(TEST_WALLET, 0.05);
    const later = new Date(Date.now() + (TTL_SECONDS + 1) * 1000);

    const first = reconcileExpiredReservations({ apply: true, now: later });
    const second = reconcileExpiredReservations({ apply: true, now: later });
    const third = reconcileExpiredReservations({ apply: true, now: new Date(later.getTime() + 1) });

    expect(first.freedCount).toBe(1);
    expect(second.freedCount).toBe(0);
    expect(third.freedCount).toBe(0);
    expect(await statusOf(abandoned.nonce)).toBe("expired");
    expect(await readWalletBudgetSpent(TEST_WALLET)).toBeCloseTo(0, 6);
    expect(await readGlobalBudgetSpent()).toBeCloseTo(0, 6);
  });

  it("preserves a settlement that confirms before reconciliation runs", async () => {
    dbPath = applySponsorshipTestEnv();
    const { commitBudget } = await import("./budget.js");
    const { reconcileExpiredReservations } = await import("./reconcile.js");
    const settled = await reserve(TEST_WALLET, 0.02);
    const later = new Date(Date.now() + (TTL_SECONDS + 1) * 1000);

    // Concurrent settlement wins the race and confirms first.
    commitBudget({ grantId: settled.grantId });
    const report = reconcileExpiredReservations({ apply: true, now: later });

    expect(report.freedCount).toBe(0);
    expect(await statusOf(settled.nonce)).toBe("confirmed");
    expect(await readGlobalBudgetSpent()).toBeCloseTo(0.02, 6);
  });

  it("re-applies the charge when a settlement confirms after reconciliation expired it", async () => {
    dbPath = applySponsorshipTestEnv();
    const { commitBudget } = await import("./budget.js");
    const { reconcileExpiredReservations } = await import("./reconcile.js");
    const slow = await reserve(TEST_WALLET, 0.02);
    const later = new Date(Date.now() + (TTL_SECONDS + 1) * 1000);

    reconcileExpiredReservations({ apply: true, now: later });
    expect(await readGlobalBudgetSpent()).toBeCloseTo(0, 6);

    commitBudget({ nonce: slow.nonce });
    commitBudget({ nonce: slow.nonce });

    expect(await statusOf(slow.nonce)).toBe("confirmed");
    expect(await readWalletBudgetSpent(TEST_WALLET)).toBeCloseTo(0.02, 6);
    expect(await readGlobalBudgetSpent()).toBeCloseTo(0.02, 6);
  });

  it("does not credit the budget twice when a failed run releases an expired reservation", async () => {
    dbPath = applySponsorshipTestEnv();
    const { releaseBudget } = await import("./budget.js");
    const { reconcileExpiredReservations } = await import("./reconcile.js");
    const failed = await reserve(TEST_WALLET, 0.02);
    const other = await reserve(TEST_WALLET, 0.01);
    const later = new Date(Date.now() + (TTL_SECONDS + 1) * 1000);
    await setExpiry(other.nonce, new Date(later.getTime() + 60_000));

    reconcileExpiredReservations({ apply: true, now: later });
    releaseBudget(TEST_WALLET, 0.02, { nonce: failed.nonce });

    expect(await statusOf(failed.nonce)).toBe("expired");
    expect(await readWalletBudgetSpent(TEST_WALLET)).toBeCloseTo(0.01, 6);
    expect(await readGlobalBudgetSpent()).toBeCloseTo(0.01, 6);
  });

  it("releases the exact reservation referenced by nonce", async () => {
    dbPath = applySponsorshipTestEnv();
    const { releaseBudget } = await import("./budget.js");
    const first = await reserve(TEST_WALLET, 0.01);
    const second = await reserve(TEST_WALLET, 0.01);

    releaseBudget(TEST_WALLET, 0.01, { nonce: second.nonce });

    expect(await statusOf(first.nonce)).toBe("reserved");
    expect(await statusOf(second.nonce)).toBe("released");
    expect(await readGlobalBudgetSpent()).toBeCloseTo(0.01, 6);
  });

  it("marks legacy releases and confirms so they are not reconciled later", async () => {
    dbPath = applySponsorshipTestEnv();
    const { releaseBudget, commitBudget } = await import("./budget.js");
    const { reconcileExpiredReservations } = await import("./reconcile.js");
    const released = await reserve(TEST_WALLET, 0.01);
    releaseBudget(TEST_WALLET, 0.01);
    const confirmed = await reserve(TEST_WALLET, 0.02);
    commitBudget();

    const later = new Date(Date.now() + (TTL_SECONDS + 1) * 1000);
    const report = reconcileExpiredReservations({ apply: true, now: later });

    expect(await statusOf(released.nonce)).toBe("released");
    expect(await statusOf(confirmed.nonce)).toBe("confirmed");
    expect(report.freedCount).toBe(0);
    expect(await readGlobalBudgetSpent()).toBeCloseTo(0.02, 6);
  });

  it("credits the window the reservation was charged to across a day boundary", async () => {
    dbPath = applySponsorshipTestEnv();
    const { getSponsorshipDb } = await import("./store.js");
    const { reconcileExpiredReservations } = await import("./reconcile.js");
    const abandoned = await reserve(TEST_WALLET, 0.02);
    const db = getSponsorshipDb();
    db.prepare(
      `UPDATE sponsorship_reservations SET window_start = '2000-01-01' WHERE nonce = ?`
    ).run(abandoned.nonce);
    db.prepare(
      `INSERT INTO sponsorship_budgets (scope, wallet, spent_usd, window_start) VALUES ('wallet', ?, 0.02, '2000-01-01'), ('global', NULL, 0.02, '2000-01-01')`
    ).run(TEST_WALLET);
    db.prepare(
      `UPDATE sponsorship_budgets SET spent_usd = 0 WHERE window_start <> '2000-01-01'`
    ).run();

    const later = new Date(Date.now() + (TTL_SECONDS + 1) * 1000);
    const report = reconcileExpiredReservations({ apply: true, now: later });

    const old = db
      .prepare(
        `SELECT spent_usd FROM sponsorship_budgets WHERE scope = 'global' AND window_start = '2000-01-01'`
      )
      .get() as { spent_usd: number };
    expect(report.freedCount).toBe(1);
    expect(old.spent_usd).toBeCloseTo(0, 6);
  });
});

describe("reconcile-sponsorship CLI arguments", () => {
  it("defaults to dry run and parses --apply, --now and --json", async () => {
    const { parseArgs } = await import("../../scripts/reconcile-sponsorship.js");
    expect(parseArgs([]).apply).toBe(false);
    expect(parseArgs(["--apply"]).apply).toBe(true);
    expect(parseArgs(["--apply", "--dry-run"]).apply).toBe(false);
    expect(parseArgs(["--json"]).json).toBe(true);
    expect(parseArgs(["--now", "2026-12-23T00:00:00.000Z"]).now?.toISOString()).toBe(
      "2026-12-23T00:00:00.000Z"
    );
    expect(() => parseArgs(["--now", "nope"])).toThrow();
    expect(() => parseArgs(["--bogus"])).toThrow();
  });
});
