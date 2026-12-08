/**
 * Shared usage-provider interface consumed by both the meta loop and
 * `test-effectiveness`. Each provider returns a normalized snapshot of one
 * service's rate-limit windows so the budget core can reason about them
 * uniformly — as `(usedPercent, resetsAt)` pairs — regardless of whether the
 * underlying window is rolling (codex/claude) or a fixed billing cycle (grok's
 * weekly credit window).
 */

export const USAGE_SERVICES = ["codex", "claude", "grok", "cursor", "antigravity"] as const;

export type UsageService = (typeof USAGE_SERVICES)[number];

export interface UsageWindow {
  /** e.g. "5h", "weekly", "weekly-opus", "weekly-sonnet", or a model's own weekly cap such as "weekly-fable". */
  label: string;
  /** 0–100, total utilization (user + automation, unattributed). */
  usedPercent: number;
  /** Absolute epoch ms — exact date AND time the window resets. */
  resetsAt: number;
  /** Absolute epoch ms when a fixed provider window began, when reported. */
  startsAt?: number;
  /** Provider-reported models that consume this pool, when available. */
  models?: string[];
}

/**
 * A free limit reset the account holds: a vendor grant that, when the user
 * spends it in the vendor's own client, clears one or more usage windows early.
 * This package only reports them; it never spends one.
 */
export interface UsageReset {
  /** Vendor's id for the grant. */
  id: string;
  /** Vendor wording, e.g. "Full reset" or "One full limit reset (November 2026)". */
  title: string;
  /** Vendor's longer explanation, when it sends one. */
  description?: string;
  /**
   * What spending it clears, as `UsageWindow` labels where the window is one
   * this package reports ("5h", "weekly", ...), otherwise the vendor's own name
   * for the limit. Empty when the vendor does not say.
   */
  clears: string[];
  /** Resets this grant still holds; always at least 1, spent grants are omitted. */
  remaining: number;
  /** Whether the vendor says it can be spent right now. */
  usableNow: boolean;
  /** Absolute epoch ms the grant was given or became valid, when reported. */
  grantedAt?: number;
  /** Absolute epoch ms the grant expires unused, when reported. */
  expiresAt?: number;
}

/**
 * Why a retrieval failed, when the reason is one a caller acts on. Only a rate
 * limit is: the caching layer arms a backoff for it. Every other failure is fully
 * described by `unavailableReason` and leaves this undefined, so there is no
 * catch-all value to keep in sync across the providers.
 */
export type UsageUnavailableKind = "rate-limited";

export interface UsageSnapshot {
  service: UsageService;
  /** Provider-reported plan/tier identifier; "" when unavailable. */
  planType: string;
  windows: UsageWindow[];
  /**
   * Free limit resets the account holds. Absent means the provider could not
   * tell — it has no such program, or the vendor did not answer for this
   * client; an empty list means the vendor said there are none. Optional
   * metadata like `planType`: a malformed block never makes the reading
   * unavailable. A served cached reading may hold one that has since expired,
   * so a caller showing them should drop any whose `expiresAt` has passed.
   */
  resets?: UsageReset[];
  /** Present when retrieval failed; treated as a known state, never thrown. */
  unavailableReason?: string;
  /** Set only when the failure is one a caller acts on; see `UsageUnavailableKind`. */
  unavailableKind?: UsageUnavailableKind;
  /**
   * Epoch ms the reading was actually taken. Absent means "taken just now" — an
   * uncached provider returns live data, so only a caching layer sets this, and
   * only it can serve a reading older than the moment it was asked for.
   */
  capturedAt?: number;
  /**
   * Epoch ms before which the provider should not be asked again, set when a
   * service reports a rate limit. Advisory: the caching layer persists it.
   */
  retryAfter?: number;
  /**
   * Why the live refresh failed, on a reading served from cache in its place.
   * Present only when the caller opted into stale readings, and the figures are
   * real but not current — display them as such rather than as fresh.
   */
  refreshError?: string;
}

export interface UsageProvider {
  readonly service: UsageService;
  getUsage(): Promise<UsageSnapshot>;
  /**
   * Optional mtime, in epoch ms, of the credential file this provider reads.
   * The cache drops a rate-limit backoff when this is newer than the last
   * attempt: the credentials that failed have been replaced. Undefined when
   * there is no credential file or it cannot be stat-ed.
   */
  credentialRevision?(): number | undefined;
  /**
   * Mtime of a credential file this provider itself wrote during the last
   * `getUsage`. Absent when that call did not write one. The cache uses it so
   * an external rewrite during the call is not mistaken for this write.
   */
  wroteCredentialRevision?(): number | undefined;
}

/**
 * A percentage in the 0–100 range `UsageWindow.usedPercent` is declared to hold,
 * or undefined when the vendor sent something else — a missing scalar, a string,
 * or a value outside the range. It lives here rather than beside the generic
 * guards because the range is this file's contract, and a guard kept apart from
 * the declaration it enforces is how a fourth spelling of it appears.
 */
export function percentInRange(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : undefined;
}

/**
 * Classify an HTTP status. `429` is the transient rate limit the cache backs off
 * from; every other status simply makes the service unavailable for this read.
 */
export function httpFailureKind(status: number): UsageUnavailableKind | undefined {
  return status === 429 ? "rate-limited" : undefined;
}

/** Build the normalized "unavailable" snapshot every provider returns on failure. */
export function unavailableSnapshot(
  service: UsageService,
  reason: string,
  kind?: UsageUnavailableKind,
  retryAfter?: number,
): UsageSnapshot {
  return {
    service,
    planType: "",
    windows: [],
    unavailableReason: reason,
    ...(kind === undefined ? {} : { unavailableKind: kind }),
    ...(retryAfter === undefined ? {} : { retryAfter }),
  };
}
