import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic as defaultWriteFileAtomic } from "../lib/atomic-file.js";
import { finiteNumber, isRecord } from "../lib/values.js";
import {
  percentInRange,
  USAGE_SERVICES,
  type UsageService,
  type UsageSnapshot,
} from "../types.js";

/** Default retention window for recorded usage history: 90 days. */
export const DEFAULT_HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;
/** Wait until the oldest entry is this far past the cutoff before rewriting the file. */
const PRUNE_HYSTERESIS_MS = 24 * 60 * 60 * 1_000;
/** Enough bytes to read the first NDJSON line without loading the whole file. */
const FIRST_LINE_PEEK_BYTES = 4096;
/** Owner read/write only; history mirrors subscription usage figures. */
const HISTORY_FILE_MODE = 0o600;
const HISTORY_DIR_MODE = 0o700;
/** Canonical prefix written by `historyEntryFromSnapshot` + `JSON.stringify`. */
const CANONICAL_CAPTURED_PREFIX = "{\"capturedAt\":";

/**
 * One window inside a recorded history entry. Drops verbose per-pool `models`
 * lists so 90 days of 5–15 minute samples stay compact; the latest cache entry
 * still holds `models`.
 */
export interface UsageHistoryWindow {
  label: string;
  usedPercent: number;
  resetsAt: number;
  startsAt?: number;
}

/** One line in `<cacheDir>/history/<service>.jsonl`. */
export interface UsageHistoryEntry {
  capturedAt: number;
  service: UsageService;
  planType: string;
  windows: UsageHistoryWindow[];
  caller?: string;
  /** Available unexpired free resets at capture time, when the provider reported resets. */
  resetCount?: number;
}

export interface AppendUsageHistoryOptions {
  /** Drop entries older than `now - retentionMs`. Defaults to 90 days; `<= 0` disables pruning. */
  retentionMs?: number;
  now?: () => number;
  appendFile?: (path: string, data: string, mode: number) => void;
  readFile?: (path: string) => string;
  writeFileAtomic?: (path: string, data: string, mode?: number) => void;
}

export interface ReadServiceHistoryOptions {
  /** Include only entries with `capturedAt >= since`. */
  since?: number;
  /** Include only entries with `capturedAt <= until`. */
  until?: number;
  readFile?: (path: string) => string;
}

export interface ReadUsageHistoryOptions extends ReadServiceHistoryOptions {
  services?: readonly UsageService[];
}

/** Path of a service's append-only NDJSON usage history file. */
export function historyPath(cacheDir: string, service: UsageService): string {
  return join(cacheDir, "history", `${service}.jsonl`);
}

/**
 * Build a compact history entry from a captured snapshot, or undefined when the
 * snapshot is not a real timestamped reading.
 */
export function historyEntryFromSnapshot(
  snapshot: UsageSnapshot,
  caller?: string,
): UsageHistoryEntry | undefined {
  const capturedAt = finiteNumber(snapshot.capturedAt);
  if (capturedAt === undefined || snapshot.unavailableReason || snapshot.windows.length === 0) {
    return undefined;
  }

  const windows: UsageHistoryWindow[] = [];
  for (const window of snapshot.windows) {
    const normalized = toHistoryWindow(window);
    if (normalized) {
      windows.push(normalized);
    }
  }
  if (windows.length === 0) {
    return undefined;
  }

  let resetCount: number | undefined;
  if (snapshot.resets !== undefined) {
    let total = 0;
    for (const reset of snapshot.resets) {
      if (reset.expiresAt === undefined || reset.expiresAt > capturedAt) {
        total += Math.max(0, Math.floor(reset.remaining));
      }
    }
    resetCount = total;
  }

  const trimmedCaller = caller?.trim();
  return {
    capturedAt,
    service: snapshot.service,
    planType: snapshot.planType,
    windows,
    ...(trimmedCaller ? { caller: trimmedCaller } : {}),
    ...(resetCount === undefined ? {} : { resetCount }),
  };
}

/**
 * Append one history entry to `<cacheDir>/history/<service>.jsonl` and prune
 * entries older than `retentionMs` once the leading entry ages past the
 * hysteresis window. Best-effort: I/O failures never throw or fail a read.
 *
 * Callers writing concurrently for the same service should hold that service's
 * cache lock (as `CachingUsageProvider.recordSuccess` does).
 */
export function appendUsageHistory(
  cacheDir: string,
  entry: UsageHistoryEntry,
  options: AppendUsageHistoryOptions = {},
): void {
  const retentionMs = options.retentionMs ?? DEFAULT_HISTORY_RETENTION_MS;
  const now = options.now ?? Date.now;
  const appendFile = options.appendFile ?? defaultAppendFile;
  const readFile = options.readFile ?? defaultReadFile;
  const writeAtomic = options.writeFileAtomic ?? defaultWriteFileAtomic;
  const path = historyPath(cacheDir, entry.service);

  try {
    appendFile(path, `${JSON.stringify(entry)}\n`, HISTORY_FILE_MODE);
  } catch {
    return;
  }

  if (retentionMs <= 0) {
    return;
  }

  try {
    const cutoff = now() - retentionMs;
    const firstLine = options.readFile ? firstLineOf(readFile(path)) : defaultPeekFirstLine(path);
    if (firstLine === undefined) {
      return;
    }
    const oldest = parseHistoryLine(firstLine, entry.service);
    // Rewrite only when the leading line is corrupt or more than 24h past the
    // retention cutoff, so ordinary 5-minute appends stay O(1).
    if (oldest !== undefined && oldest.capturedAt >= cutoff - PRUNE_HYSTERESIS_MS) {
      return;
    }
    const payload = pruneHistoryText(readFile(path), entry.service, cutoff);
    writeAtomic(path, payload, HISTORY_FILE_MODE);
  } catch {
    // Pruning is best-effort; the new reading is already appended.
  }
}

/** Read one service's recorded usage history, sorted ascending by `capturedAt`. */
export function readServiceUsageHistory(
  cacheDir: string,
  service: UsageService,
  options: ReadServiceHistoryOptions = {},
): UsageHistoryEntry[] {
  const readFile = options.readFile ?? defaultReadFile;
  let raw: string;
  try {
    raw = readFile(historyPath(cacheDir, service));
  } catch {
    return [];
  }
  return parseHistoryText(raw, service, options.since, options.until);
}

/** Read recorded usage history for the requested services (or all known services). */
export function readUsageHistory(
  cacheDir: string,
  options: ReadUsageHistoryOptions = {},
): Partial<Record<UsageService, UsageHistoryEntry[]>> {
  const services = options.services ?? USAGE_SERVICES;
  const out: Partial<Record<UsageService, UsageHistoryEntry[]>> = {};
  for (const service of services) {
    out[service] = readServiceUsageHistory(cacheDir, service, options);
  }
  return out;
}

function parseHistoryText(
  raw: string,
  expectedService: UsageService,
  since: number | undefined,
  until: number | undefined,
): UsageHistoryEntry[] {
  const entries: UsageHistoryEntry[] = [];
  const hasRange = since !== undefined || until !== undefined;
  const allowFastTimestamp = hasRange && !raw.includes("\\u");
  let sorted = true;
  let prev = -Infinity;

  forEachLine(raw, (line) => {
    if (allowFastTimestamp) {
      const fastTs = fastCanonicalCapturedAt(line);
      if (fastTs !== undefined && ((since !== undefined && fastTs < since) || (until !== undefined && fastTs > until))) {
        return;
      }
    }
    const entry = parseHistoryLine(line, expectedService, since, until);
    if (!entry) {
      return;
    }
    if (entry.capturedAt < prev) {
      sorted = false;
    }
    prev = entry.capturedAt;
    entries.push(entry);
  });

  if (!sorted) {
    entries.sort((a, b) => a.capturedAt - b.capturedAt);
  }
  return entries;
}

/**
 * Filter and keep valid raw JSON lines at or after `cutoff` without re-serializing
 * every retained entry while holding the service cache lock.
 */
function pruneHistoryText(raw: string, expectedService: UsageService, cutoff: number): string {
  const kept: Array<{ capturedAt: number; line: string }> = [];
  const allowFastTimestamp = !raw.includes("\\u");
  let sorted = true;
  let prev = -Infinity;

  forEachLine(raw, (line) => {
    if (allowFastTimestamp) {
      const fastTs = fastCanonicalCapturedAt(line);
      if (fastTs !== undefined && fastTs < cutoff) {
        return;
      }
    }
    const capturedAt = validateHistoryLineTimestamp(line, expectedService, cutoff);
    if (capturedAt === undefined) {
      return;
    }
    if (capturedAt < prev) {
      sorted = false;
    }
    prev = capturedAt;
    kept.push({ capturedAt, line });
  });

  if (kept.length === 0) {
    return "";
  }
  if (!sorted) {
    kept.sort((a, b) => a.capturedAt - b.capturedAt);
  }
  return `${kept.map((item) => item.line).join("\n")}\n`;
}

function forEachLine(raw: string, visit: (trimmedLine: string) => void): void {
  let start = 0;
  const length = raw.length;
  while (start < length) {
    const newline = raw.indexOf("\n", start);
    const end = newline === -1 ? length : newline;
    let sliceEnd = end;
    if (sliceEnd > start && raw.charCodeAt(sliceEnd - 1) === 13) {
      sliceEnd -= 1;
    }
    if (sliceEnd > start) {
      const trimmed = raw.slice(start, sliceEnd).trim();
      if (trimmed.length > 0) {
        visit(trimmed);
      }
    }
    if (newline === -1) {
      break;
    }
    start = newline + 1;
  }
}

/**
 * Fast-path timestamp extraction for lines serialized by `appendUsageHistory`
 * (`{"capturedAt":1796746373101,...}`). Returns undefined for any non-canonical
 * shape or duplicate key so the caller falls back to full `JSON.parse`.
 */
function fastCanonicalCapturedAt(line: string): number | undefined {
  if (!line.startsWith(CANONICAL_CAPTURED_PREFIX)) {
    return undefined;
  }
  const start = CANONICAL_CAPTURED_PREFIX.length;
  let i = start;
  while (i < line.length) {
    const code = line.charCodeAt(i);
    if (code < 48 || code > 57) {
      break;
    }
    i += 1;
  }
  if (i === start || i >= line.length) {
    return undefined;
  }
  const delimiter = line.charCodeAt(i);
  if (delimiter !== 44 && delimiter !== 125) { // ',' or '}'
    return undefined;
  }
  if (line.indexOf("\"capturedAt\"", i) !== -1) {
    return undefined;
  }
  const ts = Number(line.slice(start, i));
  return Number.isSafeInteger(ts) && ts > 0 ? ts : undefined;
}

function validateHistoryLineTimestamp(
  line: string,
  expectedService: UsageService,
  since: number,
): number | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.service !== expectedService) {
    return undefined;
  }
  const capturedAt = finiteNumber(parsed.capturedAt);
  if (capturedAt === undefined || capturedAt <= 0 || capturedAt < since || !Array.isArray(parsed.windows) || parsed.windows.length === 0) {
    return undefined;
  }
  for (const rawWindow of parsed.windows) {
    if (!toHistoryWindow(rawWindow)) {
      return undefined;
    }
  }
  return capturedAt;
}

function parseHistoryLine(
  line: string,
  expectedService: UsageService,
  since?: number,
  until?: number,
): UsageHistoryEntry | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.service !== expectedService) {
    return undefined;
  }
  const capturedAt = finiteNumber(parsed.capturedAt);
  if (capturedAt === undefined || capturedAt <= 0 || !Array.isArray(parsed.windows)) {
    return undefined;
  }
  if ((since !== undefined && capturedAt < since) || (until !== undefined && capturedAt > until)) {
    return undefined;
  }

  const windows: UsageHistoryWindow[] = [];
  for (const rawWindow of parsed.windows) {
    const normalized = toHistoryWindow(rawWindow);
    if (!normalized) {
      return undefined;
    }
    windows.push(normalized);
  }
  if (windows.length === 0) {
    return undefined;
  }

  const planType = typeof parsed.planType === "string" ? parsed.planType : "";
  const caller = typeof parsed.caller === "string" && parsed.caller.trim() ? parsed.caller.trim() : undefined;
  const resetCount =
    typeof parsed.resetCount === "number" && Number.isInteger(parsed.resetCount) && parsed.resetCount >= 0
      ? parsed.resetCount
      : undefined;

  return {
    capturedAt,
    service: expectedService,
    planType,
    windows,
    ...(caller === undefined ? {} : { caller }),
    ...(resetCount === undefined ? {} : { resetCount }),
  };
}

function toHistoryWindow(value: unknown): UsageHistoryWindow | undefined {
  if (!isRecord(value) || typeof value.label !== "string" || !value.label) {
    return undefined;
  }
  const usedPercent = percentInRange(value.usedPercent);
  const resetsAt = finiteNumber(value.resetsAt);
  if (usedPercent === undefined || resetsAt === undefined || resetsAt < 0) {
    return undefined;
  }
  const startsAt = finiteNumber(value.startsAt);
  return {
    label: value.label,
    usedPercent,
    resetsAt,
    ...(startsAt !== undefined && startsAt > 0 ? { startsAt } : {}),
  };
}

function defaultAppendFile(path: string, data: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: HISTORY_DIR_MODE });
  appendFileSync(path, data, { mode });
}

function defaultReadFile(path: string): string {
  return readFileSync(path, "utf8");
}

function firstLineOf(text: string): string | undefined {
  const newline = text.indexOf("\n");
  const line = (newline === -1 ? text : text.slice(0, newline)).trim();
  return line || undefined;
}

function defaultPeekFirstLine(path: string): string | undefined {
  const fd = openSync(path, "r");
  try {
    const chunks: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const buffer = Buffer.allocUnsafe(FIRST_LINE_PEEK_BYTES);
      const bytesRead = readSync(fd, buffer, 0, buffer.length, offset);
      if (bytesRead === 0) {
        break;
      }
      const slice = buffer.subarray(0, bytesRead);
      const newline = slice.indexOf(0x0a);
      if (newline !== -1) {
        chunks.push(slice.subarray(0, newline));
        break;
      }
      chunks.push(slice);
      offset += bytesRead;
    }
    if (chunks.length === 0) {
      return undefined;
    }
    const line = Buffer.concat(chunks).toString("utf8").trim();
    return line || undefined;
  } finally {
    closeSync(fd);
  }
}
