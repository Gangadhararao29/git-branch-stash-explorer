const fs = require('fs');
const { execFileSync } = require('child_process');

const repoRoot = process.cwd();
const packageJsonPath = `${repoRoot}/package.json`;
const packageLockPath = `${repoRoot}/package-lock.json`;
const changelogPath = `${repoRoot}/CHANGELOG.md`;
const notesPath = `${repoRoot}/release-notes.md`;

function readJson(path) {
  return JSON.parse(fs.readFileSync(path, 'utf8'));
}

function git(args, options = {}) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: options.capture === false ? 'inherit' : ['ignore', 'pipe', 'pipe']
  }).trim();
}

function parseSemver(tag) {
  const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), tag };
}

function compareSemver(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function bumpVersion(version, releaseType) {
  if (!['patch', 'minor', 'major'].includes(releaseType)) {
    throw new Error(`Invalid release type: ${releaseType}`);
  }
  if (releaseType === 'major') return `${version.major + 1}.0.0`;
  if (releaseType === 'minor') return `${version.major}.${version.minor + 1}.0`;
  return `${version.major}.${version.minor}.${version.patch + 1}`;
}

function writeOutput(key, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) fs.appendFileSync(outputFile, `${key}=${value}\n`);
  else process.stdout.write(`${key}=${value}\n`);
}

function ghApiGenerateNotes(tag, previousTag, target) {
  const args = ['api', '--method', 'POST', `repos/${process.env.GITHUB_REPOSITORY}/releases/generate-notes`,
    '-f', `tag_name=${tag}`, '-f', `target_commitish=${target}`];
  if (previousTag) args.push('-f', `previous_tag_name=${previousTag}`);
  const result = execFileSync('gh', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(result).body || '';
}

function isAutomationLine(line) {
  return /\[skip ci\]|chore\(release\)|automated build|automated release/i.test(line);
}

function categorizeNotes(generatedBody) {
  const bullets = generatedBody
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /^[-*]\s+/.test(line))
    .map(line => line.replace(/^[-*]\s+/, '').trim())
    .filter(line => line && !isAutomationLine(line));

  const categories = [
    ['Added', new Set(['add', 'added', 'feature', 'support', 'introduce', 'implement', 'create', 'new'])],
    ['Fixed', new Set(['fix', 'fixed', 'bug', 'resolve', 'resolved', 'correct', 'patch'])],
    ['Improved', new Set(['improve', 'improved', 'update', 'updated', 'enhance', 'refactor', 'performance', 'optimize', 'chore', 'document', 'docs'])]
  ];
  const grouped = new Map(categories.map(([name]) => [name, []]));

  for (const bullet of bullets) {
    const lower = bullet.toLowerCase();
    let matched = 'Improved';
    for (const [name, words] of categories) {
      if ([...words].some(word => lower.includes(word))) {
        matched = name;
        break;
      }
    }
    grouped.get(matched).push(bullet);
  }

  const sections = [];
  for (const [name] of categories) {
    const items = grouped.get(name);
    if (items.length) {
      sections.push(`### ${name}\n\n${items.map(item => `- ${item}`).join('\n')}`);
    }
  }
  if (!sections.length) {
    sections.push('### Improved\n\n- Repository updates and maintenance improvements.');
  }
  return sections.join('\n\n');
}

function updatePackageVersions(version) {
  const packageJson = readJson(packageJsonPath);
  packageJson.version = version;
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);

  const packageLock = readJson(packageLockPath);
  packageLock.version = version;
  if (packageLock.packages && packageLock.packages['']) {
    packageLock.packages[''].version = version;
  }
  fs.writeFileSync(packageLockPath, `${JSON.stringify(packageLock, null, 2)}\n`);
}

function updateChangelog(version, notes, tag) {
  const date = new Date().toISOString().slice(0, 10);
  const existing = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, 'utf8') : '# Changelog\n\n';
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`^## \\[?${escapedTag}\\]?\\b`, 'm').test(existing)) return;

  const repository = process.env.GITHUB_REPOSITORY;
  const releaseLink = repository ? `https://github.com/${repository}/releases/tag/${tag}` : '';
  const heading = releaseLink
    ? `## [${tag}](${releaseLink}) - ${date}`
    : `## ${tag} - ${date}`;
  const block = `${heading}\n\n${notes}\n`;
  if (existing.startsWith('# Changelog')) {
    const historical = existing.replace(/^# Changelog\s*/, '').trimStart();
    fs.writeFileSync(changelogPath, `# Changelog\n\n${block}${historical ? `\n${historical}` : ''}`);
  } else {
    fs.writeFileSync(changelogPath, `# Changelog\n\n${block}${existing.trimEnd() ? `\n${existing}` : ''}`);
  }
}

function releaseExistsAndPublished(tag) {
  try {
    const output = execFileSync('gh', ['release', 'view', tag, '--json', 'isDraft'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const result = JSON.parse(output);
    return result.isDraft === false;
  } catch {
    return false;
  }
}

function prepare(releaseType) {
  git(['fetch', '--tags', '--force', '--prune']);

  const sha = process.env.GITHUB_SHA || git(['rev-parse', 'HEAD']);
  const headTags = git(['tag', '--points-at', sha])
    .split(/\r?\n/)
    .map(tag => tag.trim())
    .filter(Boolean);
  const exactSemverHeadTag = headTags.map(parseSemver).find(Boolean);

  let version;
  let previousTag = null;
  let existingTag = false;
  let shouldCommit = true;

  if (exactSemverHeadTag) {
    existingTag = true;
    shouldCommit = false;
    version = `${exactSemverHeadTag.major}.${exactSemverHeadTag.minor}.${exactSemverHeadTag.patch}`;
  } else {
    const subject = git(['show', '-s', '--format=%s', sha]);
    const metadataMatch = /^chore\(release\): (v\d+\.\d+\.\d+) \[skip ci\]$/.exec(subject);
    if (metadataMatch) {
      existingTag = false;
      shouldCommit = false;
      version = metadataMatch[1].slice(1);
    } else {
      const allTags = git(['tag', '--list']).split(/\r?\n/).map(tag => tag.trim()).filter(Boolean);
      const semverTags = allTags.map(parseSemver).filter(Boolean);
      if (semverTags.length) {
        const latest = semverTags.sort(compareSemver).at(-1);
        previousTag = latest.tag;
        version = bumpVersion(latest, releaseType);
      } else {
        const baseline = readJson(packageJsonPath).version;
        const baselineSemver = parseSemver(`v${baseline}`);
        if (!baselineSemver) throw new Error(`package.json has invalid baseline version: ${baseline}`);
        version = bumpVersion(baselineSemver, releaseType);
      }
    }
  }

  const tag = `v${version}`;
  if (!exactSemverHeadTag && git(['tag', '--list', tag]).trim()) {
    throw new Error(`Refusing to overwrite existing tag ${tag}`);
  }

  updatePackageVersions(version);
  if (exactSemverHeadTag) {
    previousTag = git(['for-each-ref', '--sort=-v:refname', '--format=%(refname:short)', 'refs/tags'])
      .split(/\r?\n/)
      .map(parseSemver)
      .filter(Boolean)
      .filter(item => item.tag !== tag)
      .sort(compareSemver)
      .at(-1)?.tag || null;
  }

  const generatedBody = ghApiGenerateNotes(tag, previousTag, exactSemverHeadTag ? tag : sha);
  const notes = categorizeNotes(generatedBody);
  fs.writeFileSync(notesPath, `${notes}\n`);
  updateChangelog(version, notes, tag);

  const skipRelease = exactSemverHeadTag ? releaseExistsAndPublished(tag) : false;
  writeOutput('version', version);
  writeOutput('tag', tag);
  writeOutput('existing_tag', existingTag ? 'true' : 'false');
  writeOutput('should_commit', shouldCommit ? 'true' : 'false');
  writeOutput('skip_release', skipRelease ? 'true' : 'false');
}

function runSelfTests() {
  const base = { major: 0, minor: 1, patch: 0 };
  const cases = [
    ['patch', '0.1.1'],
    ['minor', '0.2.0'],
    ['major', '1.0.0']
  ];
  for (const [type, expected] of cases) {
    const actual = bumpVersion(base, type);
    if (actual !== expected) throw new Error(`${type}: expected ${expected}, got ${actual}`);
  }
  if (parseSemver('release-1')) throw new Error('Non-semantic tag was accepted');
  if (!parseSemver('v1.2.3')) throw new Error('Valid semantic tag was rejected');
  process.stdout.write('Release versioning self-tests passed.\n');
}

if (process.argv.includes('--self-test')) {
  runSelfTests();
} else {
  const releaseTypeIndex = process.argv.indexOf('--release-type');
  prepare(releaseTypeIndex >= 0 ? process.argv[releaseTypeIndex + 1] : 'patch');
}
