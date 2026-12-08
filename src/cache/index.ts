/**
 * A shared, on-disk cache for usage readings.
 *
 * The store owns the file format, the per-service lock, the rate-limit backoff,
 * and atomic writes. It owns no policy: how old a reading may be, and whether a
 * stale one beats none, is decided by the `Freshness` function each caller
 * supplies.
 */
export {
  CachingUsageProvider,
  capturedAfterFreshness,
  defaultCacheDir,
  invalidateCachedReading,
  maxAgeFreshness,
  type CachingUsageProviderOptions,
  type CallLogEntry,
  type Freshness,
  type FreshnessDecision,
  type InvalidateOptions,
} from "./store.js";
export {
  appendUsageHistory,
  DEFAULT_HISTORY_RETENTION_MS,
  historyEntryFromSnapshot,
  historyPath,
  readServiceUsageHistory,
  readUsageHistory,
  type AppendUsageHistoryOptions,
  type ReadServiceHistoryOptions,
  type ReadUsageHistoryOptions,
  type UsageHistoryEntry,
  type UsageHistoryWindow,
} from "./history.js";
