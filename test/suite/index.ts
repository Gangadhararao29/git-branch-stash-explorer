import * as fs from 'fs';
import * as path from 'path';
import Mocha from 'mocha';

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: 'tdd', color: true, timeout: 30000 });
  mocha.grep(/parses local|keeps stash identity|parses WIP|registers extension commands|verifies (?:branch actions|stash actions|bulk branch)|fetches and merges the context branch|opens the selected stash in one native diff editor|opens branch comparison in one native diff editor|repository grouping/);
  const testsRoot = path.resolve(__dirname, '..');
  const collectTests = (directory: string): string[] => fs.readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) { return collectTests(fullPath); }
      return entry.isFile() && entry.name.endsWith('.test.js') ? [fullPath] : [];
    });

  return new Promise((resolve, reject) => {
    collectTests(testsRoot).forEach((file) => mocha.addFile(file));
    mocha.run((failures: number) => failures ? reject(new Error(`${failures} test(s) failed.`)) : resolve());
  });
}
