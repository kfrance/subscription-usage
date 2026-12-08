import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  appendUsageHistory,
  DEFAULT_HISTORY_RETENTION_MS,
  historyEntryFromSnapshot,
  historyPath,
  readServiceUsageHistory,
  readUsageHistory,
  type UsageHistoryEntry,
} from "../src/cache/history.js";
import type { UsageSnapshot } from "../src/types.js";

const DAY_MS = 24 * 60 * 60 * 1_000;
const T0 = Date.parse("2026-12-08T12:00:00.000Z");

function makeEntry(
  capturedAt: number,
  usedPercent: number,
  service: UsageHistoryEntry["service"] = "claude",
): UsageHistoryEntry {
  return {
    capturedAt,
    service,
    planType: "max",
    windows: [
      { label: "weekly", usedPercent, resetsAt: capturedAt + 3 * DAY_MS },
    ],
    caller: "my-claw",
  };
}

describe("historyEntryFromSnapshot", () => {
  it("strips repeated model arrays while keeping startsAt, idle windows, and unexpired reset counts", () => {
    const snapshot: UsageSnapshot = {
      service: "cursor",
      planType: "Ultra",
      capturedAt: T0,
      windows: [
        { label: "monthly", usedPercent: 34, resetsAt: T0 + 10 * DAY_MS, startsAt: T0 - 20 * DAY_MS },
        {
          label: "monthly-cursor-models",
          usedPercent: 31.7,
          resetsAt: T0 + 10 * DAY_MS,
          startsAt: T0 - 20 * DAY_MS,
          models: ["composer-2.5", "vega"],
        },
        { label: "5h", usedPercent: 0, resetsAt: 0 },
      ],
      resets: [
        { id: "1", title: "Full", clears: ["weekly"], remaining: 2, usableNow: true, expiresAt: T0 + DAY_MS },
        { id: "2", title: "Expired", clears: ["weekly"], remaining: 5, usableNow: true, expiresAt: T0 - 1 },
        { id: "3", title: "No expiry", clears: ["weekly"], remaining: 1, usableNow: true },
      ],
    };

    expect(historyEntryFromSnapshot(snapshot, "  meta-loop budget ")).toEqual({
      capturedAt: T0,
      service: "cursor",
      planType: "Ultra",
      caller: "meta-loop budget",
      resetCount: 3,
      windows: [
        { label: "monthly", usedPercent: 34, resetsAt: T0 + 10 * DAY_MS, startsAt: T0 - 20 * DAY_MS },
        { label: "monthly-cursor-models", usedPercent: 31.7, resetsAt: T0 + 10 * DAY_MS, startsAt: T0 - 20 * DAY_MS },
        { label: "5h", usedPercent: 0, resetsAt: 0 },
      ],
    });
  });

  it("returns undefined for unavailable, uncaptured, or empty snapshots", () => {
    expect(historyEntryFromSnapshot({ service: "claude", planType: "", windows: [{ label: "weekly", usedPercent: 1, resetsAt: T0 + 1 }] })).toBeUndefined();
    expect(historyEntryFromSnapshot({ service: "claude", planType: "", windows: [], capturedAt: T0 })).toBeUndefined();
    expect(historyEntryFromSnapshot({ service: "claude", planType: "", windows: [{ label: "weekly", usedPercent: 1, resetsAt: T0 + 1 }], capturedAt: T0, unavailableReason: "boom" })).toBeUndefined();
  });
});

describe("appendUsageHistory and readUsageHistory", () => {
  it("appends per-service NDJSON with 0600 permissions, filters ranges, skips corrupt lines, and sorts ascending", () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-history-"));
    try {
      appendUsageHistory(dir, makeEntry(T0 - 2 * DAY_MS, 25, "claude"), { now: () => T0 });
      appendUsageHistory(dir, makeEntry(T0 - DAY_MS, 50, "claude"), { now: () => T0 });
      appendUsageHistory(dir, makeEntry(T0, 75, "claude"), { now: () => T0 });
      appendUsageHistory(dir, makeEntry(T0, 40, "codex"), { now: () => T0 });

      const claudeFile = historyPath(dir, "claude");
      expect(statSync(claudeFile).mode & 0o777).toBe(0o600);

      // Inject an out-of-order line, a malformed line, and a wrong-service line.
      const existing = readFileSync(claudeFile, "utf8");
      writeFileSync(
        claudeFile,
        `${existing}not json\n${JSON.stringify(makeEntry(T0 - 3 * DAY_MS, 10, "claude"))}\n${JSON.stringify(makeEntry(T0, 99, "grok"))}\n`,
      );

      const allClaude = readServiceUsageHistory(dir, "claude");
      expect(allClaude.map((e) => [e.capturedAt, e.windows[0]?.usedPercent])).toEqual([
        [T0 - 3 * DAY_MS, 10],
        [T0 - 2 * DAY_MS, 25],
        [T0 - DAY_MS, 50],
        [T0, 75],
      ]);

      const filtered = readServiceUsageHistory(dir, "claude", {
        since: T0 - 2 * DAY_MS,
        until: T0 - DAY_MS,
      });
      expect(filtered.map((e) => e.windows[0]?.usedPercent)).toEqual([25, 50]);

      const multi = readUsageHistory(dir, { services: ["claude", "codex", "grok"], since: T0 - DAY_MS });
      expect(multi.claude?.map((e) => e.windows[0]?.usedPercent)).toEqual([50, 75]);
      expect(multi.codex?.map((e) => e.windows[0]?.usedPercent)).toEqual([40]);
      expect(multi.grok).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prunes entries older than retentionMs once past hysteresis and rewrites atomically", () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-history-prune-"));
    try {
      const oldBeyondHysteresis = T0 - DEFAULT_HISTORY_RETENTION_MS - 2 * DAY_MS;
      const oldWithinCutoff = T0 - DEFAULT_HISTORY_RETENTION_MS - 2 * 60 * 60 * 1_000;
      const recent = T0 - 5 * DAY_MS;

      appendUsageHistory(dir, makeEntry(oldBeyondHysteresis, 11), { now: () => oldBeyondHysteresis });
      appendUsageHistory(dir, makeEntry(oldWithinCutoff, 22), { now: () => oldWithinCutoff });
      appendUsageHistory(dir, makeEntry(recent, 33), { now: () => recent });

      // Appending at T0 triggers prune because the leading entry is >91 days old.
      appendUsageHistory(dir, makeEntry(T0, 44), { now: () => T0 });

      const after = readServiceUsageHistory(dir, "claude");
      expect(after.map((e) => [e.capturedAt, e.windows[0]?.usedPercent])).toEqual([
        [recent, 33],
        [T0, 44],
      ]);
      expect(statSync(historyPath(dir, "claude")).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not rewrite on every write while the oldest entry is inside hysteresis", () => {
    const files = new Map<string, string>();
    let rewrites = 0;
    const path = historyPath("/cache", "claude");
    const entryOld = makeEntry(T0 - DEFAULT_HISTORY_RETENTION_MS - 1_000, 10);
    files.set(path, `${JSON.stringify(entryOld)}\n`);

    appendUsageHistory("/cache", makeEntry(T0, 20), {
      now: () => T0,
      appendFile: (p, data) => {
        files.set(p, (files.get(p) ?? "") + data);
      },
      readFile: (p) => files.get(p) ?? "",
      writeFileAtomic: (p, data) => {
        rewrites += 1;
        files.set(p, data);
      },
    });

    expect(rewrites).toBe(0);
    expect(readServiceUsageHistory("/cache", "claude", { readFile: (p) => files.get(p) ?? "" })).toHaveLength(2);
  });

  it("cleans up a corrupt leading line during prune and skips pruning when retentionMs is 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-history-corrupt-"));
    try {
      mkdirSync(join(dir, "history"), { recursive: true });
      writeFileSync(historyPath(dir, "claude"), "corrupt-first-line\n");

      appendUsageHistory(dir, makeEntry(T0 - 200 * DAY_MS, 5), { now: () => T0, retentionMs: 0 });
      expect(readFileSync(historyPath(dir, "claude"), "utf8")).toContain("corrupt-first-line");

      appendUsageHistory(dir, makeEntry(T0, 50), { now: () => T0 });
      expect(readFileSync(historyPath(dir, "claude"), "utf8")).not.toContain("corrupt-first-line");
      expect(readServiceUsageHistory(dir, "claude").map((e) => e.windows[0]?.usedPercent)).toEqual([50]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still prunes when the leading history entry exceeds the 4 KB peek chunk", () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-history-large-first-"));
    try {
      const expiredAt = T0 - DEFAULT_HISTORY_RETENTION_MS - 2 * DAY_MS;
      const oversizedOld: UsageHistoryEntry = {
        ...makeEntry(expiredAt, 15),
        planType: "p".repeat(5_000),
      };
      appendUsageHistory(dir, oversizedOld, { now: () => expiredAt });
      appendUsageHistory(dir, makeEntry(T0, 62), { now: () => T0 });

      const after = readServiceUsageHistory(dir, "claude");
      expect(after.map((e) => [e.capturedAt, e.windows[0]?.usedPercent])).toEqual([[T0, 62]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never throws when history directory or file is unwritable", () => {
    expect(() =>
      appendUsageHistory("/cache", makeEntry(T0, 10), {
        appendFile: () => {
          throw new Error("EACCES");
        },
      }),
    ).not.toThrow();
    expect(readServiceUsageHistory("/missing", "claude", {
      readFile: () => {
        throw new Error("ENOENT");
      },
    })).toEqual([]);
  });
});
