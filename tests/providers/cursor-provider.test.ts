import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../../src/lib/command-runner.js";
import { CursorUsageProvider, type CursorUsageProviderOptions } from "../../src/providers/cursor-provider.js";

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Answers the usage RPC, recording each request's Authorization header. */
function usageFetch(calls: string[] = []): typeof fetch {
  return (async (_input, init) => {
    calls.push((init?.headers as Record<string, string>).Authorization);
    return response({ billingCycleEnd: String(Date.now() + 86_400_000), planUsage: { totalPercentUsed: 5 } });
  }) as typeof fetch;
}

interface FakeKeyring extends CommandRunner {
  calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }>;
}

/**
 * A stand-in for `secret-tool` and `security`, so no test reads a real keyring.
 * `undefined` answers like an empty keyring: search exits 0 with no items.
 */
function fakeKeyring(answers: { search?: CommandResult; lookup?: CommandResult; security?: CommandResult } = {}): FakeKeyring {
  const calls: FakeKeyring["calls"] = [];
  const empty = ok("");
  return {
    calls,
    run(command, args = [], options = {}) {
      calls.push({ command, args, env: options.env });
      if (command === "security") return answers.security ?? { exitCode: 44, stdout: "", stderr: "not found" };
      return (args[0] === "search" ? answers.search : answers.lookup) ?? empty;
    },
  };
}

function ok(stdout: string): CommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}

const UNLOCKED_ITEM = "[/28]\nlabel = Cursor CLI credentials (cursor)\nsecret = {...}\ncreated = x\n";
const LOCKED_ITEM = "[/28]\nlabel = Cursor CLI credentials (cursor)\ncreated = x\n";

function linuxProvider(options: CursorUsageProviderOptions): CursorUsageProvider {
  return new CursorUsageProvider({ platform: "linux", env: {}, commandRunner: fakeKeyring(), ...options });
}

describe("CursorUsageProvider", () => {
  it("uses dashboard RPCs and normalizes Ultra usage without invoking cursor-agent", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = linuxProvider({
      readFile: () => JSON.stringify({ accessToken: "token" }),
      fetchImpl: (async (input, init) => {
        const url = String(input);
        calls.push({ url, init });
        return url.endsWith("GetCurrentPeriodUsage")
          ? response({ billingCycleStart: "1787150831000", billingCycleEnd: "1789829231000", planUsage: {
              totalPercentUsed: 1.67, autoPercentUsed: 0.04, apiPercentUsed: 1.19,
            } })
          : response({ planInfo: { planName: "Ultra", billingCycleEnd: "1789829231000" } });
      }) as typeof fetch,
    });
    expect(await provider.getUsage()).toEqual({
      service: "cursor", planType: "Ultra", windows: [
        { label: "monthly", usedPercent: 1.67, resetsAt: 1789829231000, startsAt: 1787150831000 },
        { label: "monthly-cursor-models", usedPercent: 0.04, resetsAt: 1789829231000, startsAt: 1787150831000 },
        { label: "monthly-other-models", usedPercent: 1.19, resetsAt: 1789829231000, startsAt: 1787150831000 },
      ],
    });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => (call.init?.headers as Record<string, string>).Authorization === "Bearer token")).toBe(true);
  });

  it("fails closed when auth or responses are unavailable", async () => {
    const missing = linuxProvider({ readFile: () => "{}" });
    expect((await missing.getUsage()).unavailableReason).toMatch(/no Cursor CLI access token/);
    const failed = linuxProvider({
      readFile: () => JSON.stringify({ accessToken: "token" }),
      fetchImpl: (async () => response({}, 401)) as typeof fetch,
    });
    expect((await failed.getUsage()).unavailableReason).toMatch(/returned 401/);
  });

  it("keeps usable usage when the optional plan RPC fails", async () => {
    // The plan call supplies a tier label and a fallback reset; the usage call
    // already carries the percentages and its own cycle end. A transient failure
    // of the former should not discard the latter.
    const resetsAt = Date.now() + 7 * 24 * 60 * 60 * 1000;

    const provider = linuxProvider({
      authPath: "/auth.json",
      readFile: () => JSON.stringify({ accessToken: "token" }),
      fetchImpl: (async (url: string) =>
        String(url).includes("GetPlanInfo")
          ? new Response("nope", { status: 503 })
          : new Response(
              JSON.stringify({
                billingCycleEnd: String(resetsAt),
                planUsage: { totalPercentUsed: 37 },
              }),
              { status: 200 },
            )) as unknown as typeof fetch,
    });

    const snapshot = await provider.getUsage();

    expect(snapshot.unavailableReason).toBeUndefined();
    expect(snapshot.planType).toBe("");
    expect(snapshot.windows.find((window) => window.label === "monthly")?.usedPercent).toBe(37);
  });

  it("keeps usable usage when the optional plan request rejects outright", async () => {
    // Not just an error status: a network failure or timeout rejects the promise,
    // and pairing it with the usage request meant that rejection discarded a
    // usage response that was independently sufficient.
    const resetsAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const provider = linuxProvider({
      authPath: "/auth.json",
      readFile: () => JSON.stringify({ accessToken: "token" }),
      fetchImpl: (async (url: string) => {
        if (String(url).includes("GetPlanInfo")) {
          throw new Error("ECONNRESET");
        }
        return new Response(
          JSON.stringify({
            billingCycleEnd: String(resetsAt),
            planUsage: { totalPercentUsed: 37 },
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });

    const snapshot = await provider.getUsage();

    expect(snapshot.unavailableReason).toBeUndefined();
    expect(snapshot.windows.find((window) => window.label === "monthly")?.usedPercent).toBe(37);
  });

  describe("token location", () => {
    it("reads the token from the Secret Service when auth.json only points there", async () => {
      const keyring = fakeKeyring({
        search: ok(UNLOCKED_ITEM),
        lookup: ok(JSON.stringify({ accessToken: " stored ", refreshToken: "r" })),
      });
      const calls: string[] = [];
      const provider = linuxProvider({
        commandRunner: keyring,
        readFile: () => JSON.stringify({ storedIn: "os-secret-store" }),
        fetchImpl: usageFetch(calls),
      });

      const snapshot = await provider.getUsage();

      expect(snapshot.unavailableReason).toBeUndefined();
      expect(calls).toEqual(["Bearer stored", "Bearer stored"]);
      expect(keyring.calls.map((call) => call.args)).toEqual([
        ["search", "service", "cursor-credentials", "account", "cursor-user"],
        ["lookup", "service", "cursor-credentials", "account", "cursor-user"],
      ]);
    });

    it("tries the Secret Service even when auth.json is missing", async () => {
      // The CLI treats the file's marker as informational; deleting the file does
      // not move the token, so the reader must not depend on it either.
      const keyring = fakeKeyring({
        search: ok(UNLOCKED_ITEM),
        lookup: ok(JSON.stringify({ accessToken: "stored" })),
      });
      const provider = linuxProvider({
        commandRunner: keyring,
        readFile: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
        fetchImpl: usageFetch(),
      });

      expect((await provider.getUsage()).unavailableReason).toBeUndefined();
    });

    it("prefers a token written into auth.json and leaves the keyring alone", async () => {
      const keyring = fakeKeyring();
      const provider = linuxProvider({
        commandRunner: keyring,
        readFile: () => JSON.stringify({ accessToken: "file" }),
        fetchImpl: usageFetch(),
      });

      expect((await provider.getUsage()).unavailableReason).toBeUndefined();
      expect(keyring.calls).toEqual([]);
    });

    it("never runs lookup on a locked keyring, which would prompt for a password", async () => {
      const keyring = fakeKeyring({ search: ok(LOCKED_ITEM) });
      const calls: string[] = [];
      const provider = linuxProvider({
        commandRunner: keyring,
        readFile: () => JSON.stringify({ storedIn: "os-secret-store" }),
        fetchImpl: usageFetch(calls),
      });

      expect((await provider.getUsage()).unavailableReason).toBe("Cursor CLI token is in a locked keyring");
      expect(keyring.calls.map((call) => call.args[0])).toEqual(["search"]);
      expect(calls).toEqual([]);
    });

    it("reports a signed-out CLI without asking the keyring", async () => {
      const keyring = fakeKeyring();
      const provider = linuxProvider({
        commandRunner: keyring,
        readFile: () => JSON.stringify({ signedOut: true }),
      });

      expect((await provider.getUsage()).unavailableReason).toBe("Cursor CLI is signed out");
      expect(keyring.calls).toEqual([]);
    });

    it("names the keyring failure without quoting command output", async () => {
      const provider = linuxProvider({
        readFile: () => JSON.stringify({ storedIn: "os-secret-store" }),
        commandRunner: fakeKeyring({
          search: { exitCode: 1, stdout: "secret = do-not-echo", stderr: "Cannot autolaunch D-Bus without X11 $DISPLAY\nmore" },
        }),
      });

      const reason = (await provider.getUsage()).unavailableReason;

      expect(reason).toBe(
        "Cursor CLI secret store unreadable: secret-tool search exited 1: Cannot autolaunch D-Bus without X11 $DISPLAY",
      );
      expect(reason).not.toContain("do-not-echo");
    });

    it("reports an entry that holds no access token", async () => {
      const provider = linuxProvider({
        readFile: () => JSON.stringify({ storedIn: "os-secret-store" }),
        commandRunner: fakeKeyring({
          search: ok(UNLOCKED_ITEM),
          lookup: ok(JSON.stringify({ apiKey: "k" })),
        }),
      });

      expect((await provider.getUsage()).unavailableReason).toBe("Cursor CLI secret store entry holds no access token");
    });

    it("keeps the session bus address the environment already names", async () => {
      const keyring = fakeKeyring();
      const provider = linuxProvider({
        env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/custom", XDG_RUNTIME_DIR: "/nonexistent-runtime" },
        commandRunner: keyring,
        readFile: () => "{}",
      });

      await provider.getUsage();

      expect(keyring.calls[0]?.env).toMatchObject({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/custom", LC_ALL: "C" });
    });

    it("reads the macOS Keychain entry the CLI writes and ignores auth.json", async () => {
      const keyring = fakeKeyring({ security: ok("mac-token\n") });
      let fileRead = false;
      const calls: string[] = [];
      const provider = new CursorUsageProvider({
        platform: "darwin",
        env: {},
        commandRunner: keyring,
        readFile: () => { fileRead = true; return "{}"; },
        fetchImpl: usageFetch(calls),
      });

      expect((await provider.getUsage()).unavailableReason).toBeUndefined();
      expect(keyring.calls.map((call) => [call.command, ...call.args])).toEqual([
        ["security", "find-generic-password", "-s", "cursor-access-token", "-a", "cursor-user", "-w"],
      ]);
      expect(calls[0]).toBe("Bearer mac-token");
      expect(fileRead).toBe(false);
    });
  });
});
