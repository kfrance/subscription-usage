import {
  getCodexRateLimits,
  type CodexRateLimitOptions,
  type CodexRateLimitResetCredit,
  type CodexRateLimitResult,
} from "./codex-rate-limit.js";
import { unavailableSnapshot, type UsageProvider, type UsageReset, type UsageSnapshot } from "../types.js";
import { describeError } from "../lib/values.js";

export interface CodexUsageProviderOptions {
  codexCommand: string;
  /** Injectable for tests; defaults to the real `codex app-server` client. */
  getRateLimits?: (options: CodexRateLimitOptions) => Promise<CodexRateLimitResult>;
}

/**
 * Wraps the raw codex rate-limit client (`account/rateLimits/read`) as a
 * normalized usage provider. Codex now labels windows by duration and may
 * return only a weekly window; legacy two-window payloads are still normalized
 * by the raw reader. Reset times are epoch SECONDS, so they are scaled to the
 * epoch-MS contract `UsageWindow.resetsAt` requires.
 */
/** Epoch seconds → epoch ms for the `UsageWindow.resetsAt` contract. */
const SECONDS_TO_MS = 1000;
export class CodexUsageProvider implements UsageProvider {
  readonly service = "codex" as const;

  constructor(private readonly options: CodexUsageProviderOptions) {}

  async getUsage(): Promise<UsageSnapshot> {
    const fetchRateLimits = this.options.getRateLimits ?? getCodexRateLimits;
    // Providers in this package never throw; every failure is a snapshot. The
    // probe normally reports its own failures, but it can still reject — `spawn`
    // throws synchronously for an invalid command, and an injected probe may
    // reject for any reason — and an exception escaping here would break that
    // contract for anyone using the provider directly rather than through the
    // cache.
    let result: Awaited<ReturnType<typeof fetchRateLimits>>;
    try {
      result = await fetchRateLimits({ codexCommand: this.options.codexCommand });
    } catch (error) {
      return unavailableSnapshot("codex", `codex usage probe failed: ${describeError(error)}`);
    }
    const { snapshot, unavailableReason } = result;
    if (!snapshot) {
      return unavailableSnapshot("codex", unavailableReason ?? "codex usage unavailable");
    }
    const windows = snapshot.windows.map((window) => ({
      label: window.label,
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt * SECONDS_TO_MS,
    }));
    const windowLabels = windows.map((window) => window.label);
    return {
      service: "codex",
      planType: snapshot.planType,
      windows,
      ...(snapshot.resets === undefined
        ? {}
        : { resets: snapshot.resets.map((credit) => toUsageReset(credit, windowLabels)) }),
    };
  }
}

/** Codex's reset type for a credit that clears every codex rate-limit window. */
const RESET_ALL_CODEX_WINDOWS = "codexRateLimits";

/**
 * One codex credit is one reset. A `codexRateLimits` credit clears every window
 * codex reports, so it names the windows in this reading; any other type is
 * passed through as codex's own name for what it clears. Codex has no "not
 * usable yet" state for an available credit.
 */
function toUsageReset(credit: CodexRateLimitResetCredit, windowLabels: string[]): UsageReset {
  return {
    id: credit.id,
    title: credit.title,
    ...(credit.description === undefined ? {} : { description: credit.description }),
    clears: credit.resetType === RESET_ALL_CODEX_WINDOWS ? [...windowLabels] : [credit.resetType],
    remaining: 1,
    usableNow: true,
    ...(credit.grantedAt === undefined ? {} : { grantedAt: credit.grantedAt * SECONDS_TO_MS }),
    ...(credit.expiresAt === undefined ? {} : { expiresAt: credit.expiresAt * SECONDS_TO_MS }),
  };
}
