import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

function findCachedVsCodeExecutable(): string | undefined {
  if (process.env.VSCODE_EXECUTABLE_PATH && fs.existsSync(process.env.VSCODE_EXECUTABLE_PATH)) {
    return process.env.VSCODE_EXECUTABLE_PATH;
  }
  const cacheDir = path.resolve(__dirname, '../../.vscode-test');
  if (!fs.existsSync(cacheDir)) {
    return undefined;
  }
  for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('vscode-')) {
      continue;
    }
    const candidate = path.join(cacheDir, entry.name, process.platform === 'win32' ? 'Code.exe' : 'code');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  delete process.env.ELECTRON_RUN_AS_NODE;
  const extensionDevelopmentPath = path.resolve(__dirname, '../..');
  const extensionTestsPath = path.resolve(__dirname, './suite/index');
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'git-branch-stash-explorer-host-'));
  const vscodeExecutablePath = findCachedVsCodeExecutable();
  try {
    await runTests({
      extensionDevelopmentPath,
      extensionTestsPath,
      vscodeExecutablePath,
      extensionTestsEnv: { GIT_BRANCH_STASH_TEST_ROOT: testRoot }
    });
  } finally {
    fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
