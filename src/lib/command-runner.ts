import { execFile, spawnSync } from "node:child_process";

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  run(command: string, args?: string[], options?: CommandOptions): CommandResult;
}

export class ShellCommandRunner implements CommandRunner {
  run(command: string, args: string[] = [], options: CommandOptions = {}): CommandResult {
    const result = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      input: options.input,
      encoding: "utf8",
      killSignal: "SIGKILL",
      timeout: options.timeoutMs,
    });

    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? result.error?.message ?? "",
    };
  }
}

/** The same contract without blocking the caller's event loop, for a command that takes seconds. */
export interface AsyncCommandRunner {
  run(command: string, args?: string[], options?: Omit<CommandOptions, "input">): Promise<CommandResult>;
}

export class ShellAsyncCommandRunner implements AsyncCommandRunner {
  run(command: string, args: string[] = [], options: Omit<CommandOptions, "input"> = {}): Promise<CommandResult> {
    return new Promise((resolve) => {
      execFile(command, args, {
        cwd: options.cwd,
        env: options.env,
        encoding: "utf8",
        killSignal: "SIGKILL",
        timeout: options.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        const code = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : error ? 1 : 0;
        resolve({ exitCode: code, stdout: stdout ?? "", stderr: stderr || error?.message || "" });
      });
    });
  }
}
