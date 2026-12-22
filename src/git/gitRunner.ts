import { execFile } from 'child_process';

export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

export interface GitRunOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxBuffer?: number;
  readonly executable?: string;
}

export interface GitErrorDetails {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly systemCode?: string;
}

export class GitExecutionError extends Error implements GitErrorDetails {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly systemCode?: string;

  constructor(message: string, details: GitErrorDetails) {
    super(message);
    this.name = 'GitExecutionError';
    this.cwd = details.cwd;
    this.args = details.args;
    this.exitCode = details.exitCode;
    this.stdout = details.stdout;
    this.stderr = details.stderr;
    this.timedOut = details.timedOut;
    this.cancelled = details.cancelled;
    this.systemCode = details.systemCode;
  }
}

export interface GitRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export function runGitDetailed(
  cwd: string,
  args: readonly string[],
  options: GitRunOptions = {}
): Promise<GitRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const executable = options.executable ?? 'git';
  const signal = options.signal;

  if (signal?.aborted) {
    return Promise.reject(
      new GitExecutionError('Git command was cancelled.', {
        cwd,
        args: [...args],
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        cancelled: true
      })
    );
  }

  return new Promise<GitRunResult>((resolve, reject) => {
    const controller = new AbortController();
    let timedOut = false;
    let cancelled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const onAbort = () => {
      cancelled = true;
      controller.abort();
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }

    execFile(
      executable,
      [...args],
      {
        cwd,
        encoding: 'utf8',
        maxBuffer,
        windowsHide: true,
        signal: controller.signal
      },
      (error, stdout, stderr) => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }

        const cleanStdout = (stdout ?? '').trimEnd();
        const cleanStderr = (stderr ?? '').trimEnd();

        if (!error) {
          resolve({
            stdout: cleanStdout,
            stderr: cleanStderr,
            exitCode: 0
          });
          return;
        }

        const execError = error as NodeJS.ErrnoException & {
          code?: number | string;
          killed?: boolean;
        };
        const exitCode = typeof execError.code === 'number' ? execError.code : null;
        const systemCode = !cancelled && !timedOut && typeof execError.code === 'string'
          ? execError.code
          : undefined;

        let message: string;
        if (cancelled) {
          message = 'Git command was cancelled.';
        } else if (timedOut) {
          message = `Git command timed out after ${timeoutMs}ms: git ${args[0] ?? ''}`.trim();
        } else if (systemCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(execError.message)) {
          message = execError.message || 'Git command output exceeded maxBuffer.';
        } else {
          const details = [cleanStderr.trim(), cleanStdout.trim()].filter(Boolean).join('\n');
          message = details || execError.message || 'Git command failed.';
        }

        reject(
          new GitExecutionError(message, {
            cwd,
            args: [...args],
            exitCode,
            stdout: cleanStdout,
            stderr: cleanStderr,
            timedOut,
            cancelled,
            systemCode
          })
        );
      }
    );
  });
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  options?: GitRunOptions
): Promise<string> {
  const result = await runGitDetailed(cwd, args, options);
  return result.stdout;
}
