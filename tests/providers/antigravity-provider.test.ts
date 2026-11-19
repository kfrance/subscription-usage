import { describe, expect, it, vi } from "vitest";
import { AntigravityUsageProvider, normalizeAntigravityQuota } from "../../src/providers/antigravity-provider.js";
import type { AsyncCommandRunner, CommandResult } from "../../src/lib/command-runner.js";

/** The shape `agy -p /quota --output-format json` printed with agy 1.5.12. */
function quotaAnswer(overrides: Record<string, unknown> = {}) {
  return {
    conversation_id: "",
    status: "SUCCESS",
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        description: "Within each group, models share a weekly limit and a 5-hour limit.",
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Gemini 3.8 Flash",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9436941146850586, reset_time: "2026-11-26T01:09:14Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9265968203544617, reset_time: "2026-11-19T22:54:31Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, GPT-OSS 120B",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "2026-11-26T19:26:17Z" },
              { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "2026-11-20T00:26:17Z" },
            ],
          },
          {
            name: "Gemini 4 Argon",
            description: "For paid Pro plans, Argon quota is separate.",
            buckets: [{ id: "gemini-argon-wtu-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-11-26T19:26:17Z" }],
          },
        ],
      },
    },
    ...overrides,
  };
}

function runner(result: Partial<CommandResult>): AsyncCommandRunner & { run: ReturnType<typeof vi.fn> } {
  return { run: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", ...result })) };
}

describe("AntigravityUsageProvider", () => {
  it("asks agy's own quota command, without a model turn or a log file, and reads every group's limits", async () => {
    const commandRunner = runner({ stdout: JSON.stringify(quotaAnswer()) });
    const provider = new AntigravityUsageProvider({ agyCommand: "/opt/agy", commandRunner, cwd: "/tmp/x", env: { HOME: "/home/u" }, timeoutMs: 20_000 });
    const snapshot = await provider.getUsage();
    expect(commandRunner.run).toHaveBeenCalledWith(
      "/opt/agy",
      ["-p", "/quota", "--output-format", "json", "--print-timeout", "15s", "--log-file", "/dev/null"],
      { cwd: "/tmp/x", env: { HOME: "/home/u" }, timeoutMs: 20_000 },
    );
    expect(snapshot).toEqual({
      service: "antigravity",
      planType: "",
      windows: [
        { label: "weekly", usedPercent: 5.63, resetsAt: Date.parse("2026-11-26T01:09:14Z"), models: ["Gemini 4 Neon", "Gemini 4 Hydrogen", "Gemini 3.8 Flash"] },
        { label: "5h", usedPercent: 7.34, resetsAt: Date.parse("2026-11-19T22:54:31Z"), models: ["Gemini 4 Neon", "Gemini 4 Hydrogen", "Gemini 3.8 Flash"] },
        { label: "weekly-3p", usedPercent: 0, resetsAt: Date.parse("2026-11-26T19:26:17Z"), models: ["Claude Opus 5.5", "GPT-OSS 120B"] },
        { label: "5h-3p", usedPercent: 0, resetsAt: Date.parse("2026-11-20T00:26:17Z"), models: ["Claude Opus 5.5", "GPT-OSS 120B"] },
        { label: "weekly-gemini-argon-wtu", usedPercent: 50, resetsAt: Date.parse("2026-11-26T19:26:17Z") },
      ],
    });
  });

  it("is unavailable, without throwing, when agy is missing, fails, or prints something else", async () => {
    const missing = new AntigravityUsageProvider({ commandRunner: runner({ exitCode: 127, stderr: "spawn agy ENOENT" }) });
    expect(await missing.getUsage()).toMatchObject({ service: "antigravity", windows: [], unavailableReason: "agy quota exited 127: spawn agy ENOENT" });
    const thrown = new AntigravityUsageProvider({ commandRunner: { run: async () => { throw new Error("boom"); } } });
    expect((await thrown.getUsage()).unavailableReason).toBe("agy quota failed: boom");
    const garbled = new AntigravityUsageProvider({ commandRunner: runner({ stdout: "Please sign in" }) });
    expect((await garbled.getUsage()).unavailableReason).toBe("agy quota did not print JSON");
  });

  it("is unavailable when the answer is not a successful usage reading", () => {
    expect(normalizeAntigravityQuota(quotaAnswer({ status: "ERROR" })).unavailableReason).toBe("agy quota status ERROR");
    expect(normalizeAntigravityQuota(quotaAnswer({ command: { name: "help", data: {} } })).unavailableReason).toBe("agy quota answer has no usage groups");
    expect(normalizeAntigravityQuota([]).unavailableReason).toBe("agy quota answer is not an object");
  });

  it("skips limits it cannot read and keeps the rest", () => {
    const answer = quotaAnswer();
    const [gemini] = answer.command.data.groups;
    gemini.buckets = [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 1.5, reset_time: "2026-11-26T01:09:14Z" },
      { id: "gemini-5h", window: "5h", remaining_fraction: 0.25, reset_time: "soon" },
      { id: "gemini-daily", window: "daily", remaining_fraction: 0.5, reset_time: "2026-11-26T01:09:14Z" },
    ] as typeof gemini.buckets;
    answer.command.data.groups = [gemini];
    expect(normalizeAntigravityQuota(answer).unavailableReason).toBe("agy quota answer has no readable limits");
  });
});
