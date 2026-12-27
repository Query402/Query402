import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { DashboardFreshness, freshnessStatusLabel } from "./freshness.js";

interface TimerRecord {
  id: number;
  handler: () => void;
  ms: number;
  cleared: boolean;
}

function createHarness(staleAfterMs = 1000) {
  let now = 1_000;
  const timers: TimerRecord[] = [];
  let nextId = 1;

  const tracker = new DashboardFreshness({
    now: () => now,
    staleAfterMs,
    setTimeout: (handler, ms) => {
      const record: TimerRecord = { id: nextId++, handler, ms, cleared: false };
      timers.push(record);
      return record.id;
    },
    clearTimeout: (handle) => {
      const record = timers.find((timer) => timer.id === handle);
      if (record) {
        record.cleared = true;
      }
    }
  });

  return {
    tracker,
    timers,
    advance(ms: number) {
      now += ms;
    },
    fire(timer: TimerRecord) {
      timer.handler();
    }
  };
}

describe("DashboardFreshness", () => {
  test("tracks partial failures independently per source", () => {
    const { tracker } = createHarness();

    const catalogRequest = tracker.begin("catalog");
    const analyticsRequest = tracker.begin("analytics");
    tracker.succeed("catalog", catalogRequest, { providers: 7 });
    tracker.fail("analytics", analyticsRequest, new Error("analytics down"));

    const catalog = tracker.get<{ providers: number }>("catalog");
    const analytics = tracker.get("analytics");

    assert.equal(catalog.status, "ready");
    assert.deepEqual(catalog.data, { providers: 7 });
    assert.equal(catalog.isUnavailable, false);

    assert.equal(analytics.status, "unavailable");
    assert.equal(analytics.isUnavailable, true);
    assert.equal(analytics.isStale, false);
    assert.match(analytics.error ?? "", /analytics down/);
    assert.equal(freshnessStatusLabel(analytics), "unavailable");
  });

  test("ignores out-of-order responses from overlapping refreshes", () => {
    const { tracker } = createHarness();

    const older = tracker.begin("catalog");
    const newer = tracker.begin("catalog");

    assert.equal(tracker.succeed("catalog", older, { revision: "old" }), false);
    assert.equal(tracker.get("catalog").data, null);
    assert.equal(tracker.get("catalog").isLoading, true);

    assert.equal(tracker.succeed("catalog", newer, { revision: "new" }), true);
    assert.deepEqual(tracker.get("catalog").data, { revision: "new" });
    assert.equal(tracker.get("catalog").isLoading, false);
  });

  test("ignores an older failure after a newer request starts", () => {
    const { tracker } = createHarness();

    const older = tracker.begin("analytics");
    const newer = tracker.begin("analytics");

    assert.equal(tracker.fail("analytics", older, new Error("stale failure")), false);
    assert.equal(tracker.get("analytics").error, null);

    assert.equal(tracker.succeed("analytics", newer, { totalQueries: 1 }), true);
    assert.deepEqual(tracker.get("analytics").data, { totalQueries: 1 });
  });

  test("uses an exclusive stale boundary and flips on the scheduled timer", () => {
    const { tracker, advance, timers, fire } = createHarness(1000);

    const request = tracker.begin("analytics");
    tracker.succeed("analytics", request, { totalQueries: 2 });

    assert.equal(timers.length, 1);
    assert.equal(timers[0]?.ms, 1000);

    advance(999);
    assert.equal(tracker.get("analytics").isStale, false);
    assert.equal(tracker.get("analytics").status, "ready");

    advance(1);
    assert.equal(tracker.get("analytics").isStale, true);
    assert.equal(tracker.get("analytics").status, "stale");

    fire(timers[0]!);
    assert.equal(tracker.get("analytics").status, "stale");
  });

  test("a later successful observation replaces the stale timer", () => {
    const { tracker, timers } = createHarness(1000);

    const first = tracker.begin("catalog");
    tracker.succeed("catalog", first, { revision: "r1" });
    const second = tracker.begin("catalog");
    tracker.succeed("catalog", second, { revision: "r2" });

    assert.equal(timers.length, 2);
    assert.equal(timers[0]?.cleared, true);
    assert.equal(timers[1]?.cleared, false);
  });

  test("reset releases timers and ignores responses started before it", () => {
    const { tracker, timers } = createHarness(1000);

    const request = tracker.begin("catalog");
    tracker.succeed("catalog", request, { revision: "r1" });
    const inFlight = tracker.begin("analytics");

    tracker.reset();

    assert.equal(timers[0]?.cleared, true);
    assert.equal(tracker.get("catalog").data, null);
    assert.equal(tracker.get("analytics").isLoading, false);
    assert.equal(tracker.succeed("analytics", inFlight, { totalQueries: 1 }), false);
    assert.equal(tracker.get("analytics").data, null);
  });

  test("dispose releases every timer and unsubscribes listeners", () => {
    const { tracker, timers } = createHarness(1000);
    let notifications = 0;
    tracker.subscribe(() => {
      notifications += 1;
    });

    const catalog = tracker.begin("catalog");
    tracker.succeed("catalog", catalog, { revision: "r1" });
    const analytics = tracker.begin("analytics");
    tracker.succeed("analytics", analytics, { totalQueries: 1 });

    const beforeDispose = notifications;
    tracker.dispose();

    assert.equal(
      timers.every((timer) => timer.cleared),
      true
    );
    assert.equal(tracker.get("catalog").status, "idle");
    tracker.begin("catalog");
    assert.equal(notifications, beforeDispose);
  });

  test("loading is exposed separately while stale data is still visible", () => {
    const { tracker, advance } = createHarness(1000);

    const initial = tracker.begin("catalog");
    tracker.succeed("catalog", initial, { revision: "r1" });
    advance(1500);

    tracker.begin("catalog");
    const snapshot = tracker.get("catalog");

    assert.equal(snapshot.status, "loading");
    assert.equal(snapshot.isLoading, true);
    assert.equal(snapshot.isStale, true);
    assert.deepEqual(snapshot.data, { revision: "r1" });
  });
});
