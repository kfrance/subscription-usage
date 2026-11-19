import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { percentInRange, httpFailureKind, unavailableSnapshot, type UsageProvider, type UsageSnapshot, type UsageWindow } from "../types.js";
import { ShellCommandRunner, type CommandRunner } from "../lib/command-runner.js";
import { describeError, isRecord } from "../lib/values.js";

const DEFAULT_API_BASE = "https://api2.cursor.sh";
const DEFAULT_TIMEOUT_MS = 10_000;
/** Keyring commands answer locally; anything slower is a hung D-Bus call. */
const SECRET_STORE_TIMEOUT_MS = 5_000;

/**
 * Where the Cursor CLI keeps its credentials, named the way the CLI names them.
 *
 * The CLI derives every location from one credential domain, `cursor`: the
 * `auth.json` directory, and the OS secret-store entries `<domain>-credentials`
 * (Linux Secret Service, one JSON blob) and `<domain>-access-token` (macOS
 * Keychain, one secret per field), both under the account `<domain>-user`.
 */
const CLI_DOMAIN = "cursor";
const SECRET_SERVICE_ATTRIBUTES = [
  "service", `${CLI_DOMAIN}-credentials`,
  "account", `${CLI_DOMAIN}-user`,
];
const KEYCHAIN_SERVICE = `${CLI_DOMAIN}-access-token`;
const KEYCHAIN_ACCOUNT = `${CLI_DOMAIN}-user`;

type TokenResult = { token: string } | { reason: string };

interface CursorUsagePayload {
  billingCycleStart?: unknown;
  billingCycleEnd?: unknown;
  autoBucketModels?: unknown;
  planUsage?: {
    totalPercentUsed?: unknown;
    /** Cursor dashboard label: Cursor Models. */
    autoPercentUsed?: unknown;
    /** Cursor dashboard label: Other Models. */
    apiPercentUsed?: unknown;
  };
}

interface CursorPlanPayload {
  planInfo?: { planName?: unknown; billingCycleEnd?: unknown };
}

export interface CursorUsageProviderOptions {
  authPath?: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
  readFile?: (path: string) => string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Runs `secret-tool` or `security`; tests inject one so no real keyring is read. */
  commandRunner?: CommandRunner;
  /** Defaults to `process.platform`; selects Keychain on macOS, the file and Secret Service elsewhere. */
  platform?: NodeJS.Platform;
}

/**
 * Cursor exposes usage through the same dashboard RPC used by interactive
 * `/usage`; there is no headless usage command. This provider therefore follows
 * the Codex/Grok pattern: it reads harness-managed credentials and calls the
 * provider protocol directly. It never launches or scrapes `cursor-agent`.
 *
 * The CLI has no command that hands out its token, so this reads the token
 * where the CLI reads it, in the CLI's own order (see `resolveAccessToken`).
 * Since late 2026 the CLI moves the token out of `auth.json` into the OS secret
 * store whenever one is reachable, and leaves `{"storedIn":"os-secret-store"}`
 * in the file. A reader of the file alone sees no token at all.
 *
 * The token is only ever read. The CLI refreshes and rewrites it; this does not.
 */
export class CursorUsageProvider implements UsageProvider {
  readonly service = "cursor" as const;
  private readonly authPath: string;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly readFile: (path: string) => string;
  private readonly timeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly commandRunner: CommandRunner;
  private readonly platform: NodeJS.Platform;

  constructor(options: CursorUsageProviderOptions = {}) {
    const env = options.env ?? process.env;
    const configHome = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
    this.authPath = options.authPath ?? join(configHome, CLI_DOMAIN, "auth.json");
    this.apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.readFile = options.readFile ?? ((path) => readFileSync(path, "utf8"));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.env = env;
    this.commandRunner = options.commandRunner ?? new ShellCommandRunner();
    this.platform = options.platform ?? process.platform;
  }

  async getUsage(): Promise<UsageSnapshot> {
    const resolved = this.resolveAccessToken();
    if ("reason" in resolved) {
      return unavailableSnapshot("cursor", resolved.reason);
    }
    const accessToken = resolved.token;

    try {
      // The plan request is optional all the way down, including its rejection.
      // Leaving it in a bare Promise.all meant a network error or timeout there
      // rejected the pair and discarded a usage response that was independently
      // sufficient, which is the opposite of treating it as optional.
      // Both requests start together, but the usage body is read as soon as it
      // arrives rather than after the plan request settles. Each call carries its
      // own AbortSignal.timeout, so waiting on a stalled plan request could burn
      // the usage request's timeout too and make `response.json()` reject on a
      // response that had already arrived intact.
      const usagePromise = this.call("GetCurrentPeriodUsage", accessToken);
      const planPromise = this.call("GetPlanInfo", accessToken).then(
        (response) => response,
        () => undefined,
      );

      const usageResponse = await usagePromise;
      if (!usageResponse.ok) {
        return unavailableSnapshot(
          "cursor",
          `Cursor usage RPC returned ${usageResponse.status}`,
          httpFailureKind(usageResponse.status),
        );
      }
      const usage = await readJson<CursorUsagePayload>(usageResponse, "usage");

      // The plan call supplies the tier label and a fallback reset instant, both
      // optional: `planType` is documented as "" when unavailable, and the usage
      // payload normally carries its own `billingCycleEnd`. If the usage payload
      // also lacks a reset, normalization reports the snapshot unavailable.
      const planResponse = await planPromise;
      const plan = planResponse?.ok
        ? await readJson<CursorPlanPayload>(planResponse, "plan").catch(() => ({}))
        : {};
      return normalizeCursorUsage(usage, plan);
    } catch (error) {
      return unavailableSnapshot("cursor", `Cursor usage request failed: ${describeError(error)}`);
    }
  }

  /**
   * The CLI's own lookup order. On macOS the Keychain is the only store. Elsewhere
   * a token written into `auth.json` wins, a `signedOut` marker there means no
   * token anywhere, and otherwise the Secret Service entry holds it.
   *
   * The secret store is tried whether or not the file says `storedIn`, because
   * the CLI does the same: the marker is informational, and a deleted or
   * rewritten `auth.json` does not move the token.
   */
  private resolveAccessToken(): TokenResult {
    if (this.platform === "darwin") {
      return this.tokenFromKeychain();
    }
    const file = this.readAuthFile();
    const inline = tokenIn(file);
    if (inline) return { token: inline };
    if (file?.signedOut === true) return { reason: "Cursor CLI is signed out" };
    return this.tokenFromSecretService();
  }

  private readAuthFile(): Record<string, unknown> | undefined {
    try {
      return parseRecord(this.readFile(this.authPath));
    } catch {
      return undefined;
    }
  }

  /**
   * Read the Secret Service entry without ever prompting.
   *
   * `secret-tool lookup` on a locked keyring asks the desktop to unlock it, which
   * would put a password window in front of the owner on every refresh. `search`
   * never unlocks: it lists a locked item without its `secret =` line. So search
   * first, the way the CLI does, and look up only an item that is already open.
   */
  private tokenFromSecretService(): TokenResult {
    const env = secretServiceEnv(this.env);
    const search = this.runSecretCommand("secret-tool", ["search", ...SECRET_SERVICE_ATTRIBUTES], {
      ...env,
      LC_ALL: "C",
    });
    if (search.exitCode !== 0) {
      return { reason: `Cursor CLI secret store unreadable: ${commandFailure("secret-tool search", search)}` };
    }
    if (!/^\[/m.test(search.stdout)) {
      return { reason: "no Cursor CLI access token found" };
    }
    if (!/^secret = /m.test(search.stdout)) {
      return { reason: "Cursor CLI token is in a locked keyring" };
    }
    const lookup = this.runSecretCommand("secret-tool", ["lookup", ...SECRET_SERVICE_ATTRIBUTES], env);
    if (lookup.exitCode !== 0) {
      return { reason: `Cursor CLI secret store unreadable: ${commandFailure("secret-tool lookup", lookup)}` };
    }
    const token = tokenIn(parseRecord(lookup.stdout));
    return token ? { token } : { reason: "Cursor CLI secret store entry holds no access token" };
  }

  private tokenFromKeychain(): TokenResult {
    const result = this.runSecretCommand(
      "security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
      this.env,
    );
    const token = result.exitCode === 0 ? result.stdout.trim() : "";
    return token ? { token } : { reason: "no Cursor CLI access token found" };
  }

  private runSecretCommand(command: string, args: string[], env: NodeJS.ProcessEnv) {
    return this.commandRunner.run(command, args, { env, timeoutMs: SECRET_STORE_TIMEOUT_MS });
  }

  private call(method: "GetCurrentPeriodUsage" | "GetPlanInfo", accessToken: string): Promise<Response> {
    return this.fetchImpl(`${this.apiBase}/aiserver.v1.DashboardService/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
      },
      body: "{}",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }
}

export function normalizeCursorUsage(
  usage: CursorUsagePayload,
  plan: CursorPlanPayload,
): UsageSnapshot {
  const reset = epochMillis(usage.billingCycleEnd) ?? epochMillis(plan.planInfo?.billingCycleEnd);
  const start = epochMillis(usage.billingCycleStart);
  const total = percentInRange(usage.planUsage?.totalPercentUsed);
  if (reset === undefined || total === undefined) {
    return unavailableSnapshot("cursor", "Cursor usage response malformed");
  }

  const cycle = { resetsAt: reset, ...(start === undefined ? {} : { startsAt: start }) };
  const windows: UsageWindow[] = [{ label: "monthly", usedPercent: total, ...cycle }];
  const auto = percentInRange(usage.planUsage?.autoPercentUsed);
  const api = percentInRange(usage.planUsage?.apiPercentUsed);
  const cursorModels = stringArray(usage.autoBucketModels);
  if (auto !== undefined) {
    windows.push({
      label: "monthly-cursor-models",
      usedPercent: auto,
      ...cycle,
      ...(cursorModels === undefined ? {} : { models: cursorModels }),
    });
  }
  if (api !== undefined) windows.push({ label: "monthly-other-models", usedPercent: api, ...cycle });

  return {
    service: "cursor",
    planType: typeof plan.planInfo?.planName === "string" ? plan.planInfo.planName : "",
    windows,
  };
}

async function readJson<T>(response: Response, label: string): Promise<T> {
  try {
    return await response.json() as T;
  } catch (error) {
    throw new Error(`Cursor ${label} RPC response was not JSON: ${describeError(error)}`, {
      cause: error,
    });
  }
}

function tokenIn(record: Record<string, unknown> | undefined): string | undefined {
  const value = record?.accessToken;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseRecord(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The session bus address, recovered from `XDG_RUNTIME_DIR/bus` when the
 * environment lacks it, as the CLI does. A worker started from cron or a
 * stripped-down service environment otherwise cannot reach the keyring at all.
 */
function secretServiceEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.DBUS_SESSION_BUS_ADDRESS || !env.XDG_RUNTIME_DIR) return env;
  const socket = join(env.XDG_RUNTIME_DIR, "bus");
  try {
    return statSync(socket).isSocket() ? { ...env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${socket}` } : env;
  } catch {
    return env;
  }
}

/** Why a keyring command failed: its exit code and first stderr line. Stdout is never quoted; it may hold the secret. */
function commandFailure(label: string, result: { exitCode: number; stderr: string }): string {
  const detail = result.stderr.trim().split(/\r?\n/u, 1)[0]?.slice(0, 160);
  return `${label} exited ${result.exitCode}${detail ? `: ${detail}` : ""}`;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    return undefined;
  }
  return [...new Set(value.map((entry) => (entry as string).trim()))];
}

function epochMillis(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

