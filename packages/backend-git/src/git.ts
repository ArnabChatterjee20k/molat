// Runs the `git` command line: argument arrays only (never a shell), a small fixed environment, a deadline and an output cap.
import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { BackendError } from "@molat/backend";

export type GitFailureReason = "exit" | "not-installed" | "timeout" | "output-too-large";

/** A git command that did not succeed. `stderr` is already scrubbed of credentials in URLs. */
export class GitFailure extends Error {
  override readonly name = "GitFailure";
  readonly reason: GitFailureReason;
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly command: string;

  constructor(reason: GitFailureReason, command: string, exitCode: number | null, stderr: string) {
    super(`git ${command} failed (${reason}${exitCode === null ? "" : ` ${exitCode}`})`);
    this.reason = reason;
    this.command = command;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/** Only these variables reach git, so tokens and other secrets in the host's environment never do. */
const inheritedVariables = ["PATH", "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "SystemRoot", "SYSTEMROOT", "TMPDIR", "TEMP", "TMP"];

function gitEnvironment(extra: Readonly<Record<string, string>>): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of inheritedVariables) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  environment.LC_ALL = "C";
  environment.GIT_TERMINAL_PROMPT = "0";
  environment.GIT_OPTIONAL_LOCKS = "0";
  return { ...environment, ...extra };
}

/** Removes `user:password@` from URLs and keeps the first line, at most 200 characters. */
export function scrubbedLine(stderr: string): string {
  const firstLine = stderr.trim().split("\n", 1)[0] ?? "";
  return firstLine.replace(/\/\/[^\s/@]*@/g, "//***@").slice(0, 200);
}

export interface GitRunOptions {
  readonly cwd: string;
  /** Extra variables, such as the commit author. */
  readonly environment?: Readonly<Record<string, string>>;
  /** The most output to accept, in bytes. */
  readonly maxOutputBytes: number;
  readonly timeoutMs: number;
  readonly gitPath: string;
  /** For `check-ignore`, which takes paths and refuses the literal-pathspecs setting. Only for a path that can't start with `:`. */
  readonly allowsPathspecMagic?: boolean;
  /** Bytes written to the command's standard input. */
  readonly input?: Uint8Array;
  /** Settings for this command only, as `name=value` (passed as `git -c`). */
  readonly config?: readonly string[];
}

/** Runs `git <args>` in `options.cwd` and returns its standard output. Rejects with a `GitFailure`. */
export function runGit(args: readonly string[], options: GitRunOptions): Promise<Buffer> {
  const command = args[0] ?? "";
  const fullArgs = [
    ...(options.allowsPathspecMagic === true ? [] : ["--literal-pathspecs"]),
    "-c", `core.hooksPath=${devNull}`,
    "-c", "commit.gpgsign=false",
    "-c", "core.quotepath=off",
    "-c", "core.fsmonitor=false",
    ...(options.config ?? []).flatMap((setting) => ["-c", setting]),
    ...args,
  ];
  return new Promise((resolve, reject) => {
    const child = execFile(
      options.gitPath,
      fullArgs,
      {
        cwd: options.cwd,
        env: gitEnvironment(options.environment ?? {}),
        encoding: "buffer",
        maxBuffer: options.maxOutputBytes,
        timeout: options.timeoutMs,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(stdout);
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EACCES") reject(new GitFailure("not-installed", command, null, ""));
        else if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") reject(new GitFailure("output-too-large", command, null, ""));
        else if ((error as { killed?: boolean }).killed === true) reject(new GitFailure("timeout", command, null, ""));
        else reject(new GitFailure("exit", command, typeof code === "number" ? code : null, scrubbedLine(stderr.toString("utf8"))));
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input);
  });
}

/** What the editor needs to know about a failed git command. The message never holds environment values. */
export function backendErrorForGit(failure: GitFailure): BackendError {
  switch (failure.reason) {
    case "not-installed":
      return new BackendError("unavailable", "git is not installed, or can't be started");
    case "timeout":
      return new BackendError("unavailable", `git ${failure.command} took too long`, { retryAfterMs: 1000 });
    case "output-too-large":
      return new BackendError("too-large", `git ${failure.command} produced more output than the limit`);
    case "exit":
      break;
  }
  const stderr = failure.stderr;
  if (/index\.lock|another git process/i.test(stderr)) {
    return new BackendError("unavailable", "another git process is using the repository", { retryAfterMs: 250 });
  }
  if (/cannot lock ref|but expected/i.test(stderr)) {
    return new BackendError("unavailable", "the repository's branch changed while saving", { retryAfterMs: 250 });
  }
  if (/not a git repository/i.test(stderr)) return new BackendError("unavailable", "the workspace folder is not a Git repository");
  if (/ignored by one of your \.gitignore/i.test(stderr) || /paths are ignored/i.test(stderr)) {
    return new BackendError("forbidden", "the document's path is ignored by .gitignore");
  }
  if (/permission denied|dubious ownership|read-only file system/i.test(stderr)) {
    return new BackendError("forbidden", `git ${failure.command} was refused: ${stderr}`);
  }
  return new BackendError("unavailable", `git ${failure.command} failed with exit code ${failure.exitCode ?? "unknown"}${stderr ? `: ${stderr}` : ""}`);
}
