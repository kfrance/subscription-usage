import { tmpdir } from "node:os";
import { ShellAsyncCommandRunner, type AsyncCommandRunner } from "../lib/command-runner.js";
import { describeError, isRecord } from "../lib/values.js";
import { unavailableSnapshot, type UsageProvider, type UsageSnapshot, type UsageWindow } from "../types.js";

/**
 * Antigravity (Google's `agy` CLI) reports quota through its own `/quota` command. In print mode with JSON
 * output it answers without running a model turn or creating a conversation:
 *
 *   agy -p /quota --output-format json
 *   → { status: "SUCCESS", command: { name: "usage", data: { groups: [{ name, description, buckets: [
 *       { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.94, reset_time: "…Z" }, … ] }] } } }
 *
 * Asking the CLI keeps its Google sign-in (held in the OS keyring) inside the CLI: this provider never reads
 * or refreshes a token. Models are grouped, and each group has a weekly and a five-hour limit. The Gemini
 * group, which agy uses by default, gives the plain `weekly` and `5h` windows; every other group's windows
 * carry its pool, as in `weekly-3p` for the Claude and GPT models or `weekly-gemini-argon-wtu`.
 */

/** The command runs a local CLI that answers in a few seconds; this stops a hung one. */
const QUOTA_TIMEOUT_MS = 30_000;
/** The pool whose windows are the plain `weekly` and `5h`. */
const PRIMARY_POOL = "gemini";
const MODELS_PREFIX = /^Models within this group:\s*/;

export interface AntigravityUsageProviderOptions {
  /** The `agy` binary. Defaults to `agy` on PATH. */
  agyCommand?: string;
  /** Injectable runner; defaults to a non-blocking `execFile`. */
  commandRunner?: AsyncCommandRunner;
  env?: NodeJS.ProcessEnv;
  /** Where the command runs. Defaults to the temp folder, since it reads no project. */
  cwd?: string;
  timeoutMs?: number;
}

export class AntigravityUsageProvider implements UsageProvider {
  readonly service = "antigravity" as const;
  private readonly agyCommand: string;
  private readonly commandRunner: AsyncCommandRunner;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string;
  private readonly timeoutMs: number;

  constructor(options: AntigravityUsageProviderOptions = {}) {
    this.agyCommand = options.agyCommand ?? "agy";
    this.commandRunner = options.commandRunner ?? new ShellAsyncCommandRunner();
    this.env = options.env ?? process.env;
    this.cwd = options.cwd ?? tmpdir();
    this.timeoutMs = options.timeoutMs ?? QUOTA_TIMEOUT_MS;
  }

  async getUsage(): Promise<UsageSnapshot> {
    const printTimeout = `${Math.max(1, Math.floor(this.timeoutMs / 1000) - 5)}s`;
    // --log-file /dev/null: each run would otherwise leave a new log in agy's own log folder.
    const args = ["-p", "/quota", "--output-format", "json", "--print-timeout", printTimeout, "--log-file", "/dev/null"];
    let result;
    try {
      result = await this.commandRunner.run(this.agyCommand, args, { cwd: this.cwd, env: this.env, timeoutMs: this.timeoutMs });
    } catch (error) {
      return unavailableSnapshot("antigravity", `agy quota failed: ${describeError(error)}`);
    }
    if (result.exitCode !== 0) {
      return unavailableSnapshot("antigravity", `agy quota exited ${result.exitCode}: ${firstLine(result.stderr) || "no output"}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      return unavailableSnapshot("antigravity", "agy quota did not print JSON");
    }
    return normalizeAntigravityQuota(parsed);
  }
}

/** The snapshot for one `agy -p /quota --output-format json` answer. */
export function normalizeAntigravityQuota(answer: unknown): UsageSnapshot {
  if (!isRecord(answer)) return unavailableSnapshot("antigravity", "agy quota answer is not an object");
  if (answer.status !== "SUCCESS") {
    return unavailableSnapshot("antigravity", `agy quota status ${typeof answer.status === "string" ? answer.status : "missing"}`);
  }
  const data = isRecord(answer.command) && answer.command.name === "usage" && isRecord(answer.command.data) ? answer.command.data : null;
  const groups = data && Array.isArray(data.groups) ? data.groups : null;
  if (!groups) return unavailableSnapshot("antigravity", "agy quota answer has no usage groups");
  const windows: UsageWindow[] = [];
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
    const models = groupModels(group.description);
    for (const bucket of group.buckets) {
      const window = bucketWindow(bucket, models);
      if (window) windows.push(window);
    }
  }
  if (!windows.length) return unavailableSnapshot("antigravity", "agy quota answer has no readable limits");
  return { service: "antigravity", planType: "", windows };
}

function bucketWindow(bucket: unknown, models: string[] | undefined): UsageWindow | null {
  if (!isRecord(bucket)) return null;
  const { id, window, remaining_fraction: remaining, reset_time: reset } = bucket;
  if (typeof id !== "string" || (window !== "weekly" && window !== "5h")) return null;
  if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) return null;
  const resetsAt = typeof reset === "string" ? Date.parse(reset) : Number.NaN;
  if (Number.isNaN(resetsAt)) return null;
  // The bucket id is the pool and the window: "gemini-weekly", "3p-5h".
  const pool = id.endsWith(`-${window}`) ? id.slice(0, -window.length - 1) : id;
  return {
    label: pool === PRIMARY_POOL ? window : `${window}-${pool}`,
    usedPercent: Math.round((1 - remaining) * 10_000) / 100,
    resetsAt,
    ...(models ? { models } : {}),
  };
}

/** "Models within this group: Gemini 4 Neon, Gemini 3.8 Flash" → the names. Other descriptions name none. */
function groupModels(description: unknown): string[] | undefined {
  if (typeof description !== "string" || !MODELS_PREFIX.test(description)) return undefined;
  const names = description.replace(MODELS_PREFIX, "").split(",").map((name) => name.trim()).filter(Boolean);
  return names.length ? names : undefined;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 200) ?? "";
}
