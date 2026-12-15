import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  try {
    const result = await execFileAsync('git', [...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true
    });
    return result.stdout.trimEnd();
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error
      ? String(error.stderr).trim()
      : '';
    const stdout = error && typeof error === 'object' && 'stdout' in error
      ? String(error.stdout).trim()
      : '';
    const details = [stderr, stdout].filter(Boolean).join('\n');
    throw new Error(details || (error instanceof Error ? error.message : String(error)));
  }
}
