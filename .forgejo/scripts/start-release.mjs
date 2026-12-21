// Starts the release of RELEASE_VERSION, from wherever it is run:
// - cuts its `release/v<major>.<minor>` branch from develop, unless the line
//   has one (a patch release), which deploys it to staging;
// - opens the release pull request into that branch
//   (`release-notes/v<version>`), with the version's section on top of
//   RELEASE_NOTES.md (for the people using Harbor, to be edited there) and of
//   CHANGELOG.md (its pull requests). Merging it tags the version
//   (release-tag.mjs).
//
//   node start-release.mjs [--dry-run]
//
// While the pull request is open, a run brings it up to its release branch
// and rewrites its changelog; the notes are only ever written once. Without
// RELEASE_VERSION, on a push to a release branch, that is all it does, for
// the release open on that branch. Run on a full checkout with the tags.
// Env: what forgejo-helpers.mjs and release-notes.mjs need, GITHUB_REPOSITORY,
// GITHUB_REF_NAME, RELEASE_VERSION.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { releaseChangelog } from './developer-changelog.mjs';
import {
  api,
  commitAsBot,
  ensurePullRequest,
  git,
  gitAsBot,
  remoteOf,
} from './forgejo-helpers.mjs';

const DEVELOP = 'develop';
const NOTES_FILE = 'RELEASE_NOTES.md';
const CHANGELOG_FILE = 'CHANGELOG.md';
const HEAD_PREFIX = 'release-notes/v';

const dryRun = process.argv.includes('--dry-run');
const repo = process.env.GITHUB_REPOSITORY;
const remote = remoteOf(repo);

async function openPullRequests() {
  const pulls = [];
  for (let page = 1; ; page++) {
    const batch = await api(
      `/repos/${repo}/pulls?state=open&limit=50&page=${page}`,
    );
    if (batch.length === 0) return pulls;
    pulls.push(...batch);
  }
}
const pulls = dryRun ? [] : await openPullRequests();

// The version asked for, else the one whose pull request is open on the
// pushed release branch.
const version =
  process.env.RELEASE_VERSION ||
  pulls
    .find(
      (p) =>
        p.base.ref === process.env.GITHUB_REF_NAME &&
        p.head.ref.startsWith(HEAD_PREFIX),
    )
    ?.head.ref.slice(HEAD_PREFIX.length);
if (!version) {
  console.log(`No release is open on ${process.env.GITHUB_REF_NAME}`);
  process.exit(0);
}
const line = version.match(/^(\d+\.\d+)\.\d+$/)?.[1];
if (!line) throw new Error(`"${version}" is not a version such as 2.30.0`);
if (git('.', 'tag', '-l', `v${version}`).trim() !== '') {
  throw new Error(`v${version} is released already`);
}
const base = `release/v${line}`;
const head = `${HEAD_PREFIX}${version}`;

// What the release is made of: the line's branch, else develop as it is now.
const exists = gitAsBot('.', 'ls-remote', '--heads', remote, base) !== '';
gitAsBot('.', 'fetch', remote, exists ? base : DEVELOP);
git('.', 'checkout', '--detach', 'FETCH_HEAD');
const commit = git('.', 'rev-parse', 'HEAD').trim();
if (!exists && !dryRun) {
  gitAsBot('.', 'push', remote, `HEAD:refs/heads/${base}`);
  console.log(`Cut ${base} from ${DEVELOP}`);
}

const sectionsOf = (file) => readFileSync(file, 'utf8').split(/^(?=## )/m);
const isOf = (section) => section.startsWith(`## ${version} `);
// The file with the version's section on top, in place of one it has.
function writeSection(file, section) {
  const [header, ...sections] = sectionsOf(file);
  const others = sections.filter((s) => !isOf(s));
  writeFileSync(
    file,
    `${[header, section, ...others].map((s) => s.trimEnd()).join('\n\n')}\n`,
  );
}

const open = pulls.some((p) => p.base.ref === base && p.head.ref === head);
if (open) {
  const bot = await api('/user');
  gitAsBot('.', 'fetch', remote, head);
  git('.', 'checkout', '--detach', 'FETCH_HEAD');
  git(
    '.',
    '-c',
    `user.name=${bot.login}`,
    '-c',
    `user.email=${bot.email}`,
    'merge',
    '--no-edit',
    commit,
  );
}

function generatedNotes() {
  const file = path.join(
    mkdtempSync(path.join(tmpdir(), 'notes-')),
    'notes.md',
  );
  execFileSync('node', ['.forgejo/scripts/release-notes.mjs', file], {
    env: { ...process.env, RELEASE_VERSION: version, GITHUB_SHA: commit },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return readFileSync(file, 'utf8').trim();
}
// As written in the open pull request, edits included.
const notes = sectionsOf(NOTES_FILE).find(isOf)?.trim() ?? generatedNotes();
const changes = releaseChangelog(version, commit);
// Dated like the notes.
const changelog = `${notes.match(/^## .*$/m)[0]}\n\n${changes}`;

console.log(`${notes}\n\n${changelog}`);
if (dryRun) process.exit(0);

writeSection(NOTES_FILE, notes);
writeSection(CHANGELOG_FILE, changelog);
const title = `Release v${version}`;
if (git('.', 'status', '--porcelain', NOTES_FILE, CHANGELOG_FILE) !== '') {
  await commitAsBot(
    '.',
    [NOTES_FILE, CHANGELOG_FILE],
    open ? `Changelog of v${version}` : title,
  );
}
// A branch left by a closed pull request is replaced.
gitAsBot(
  '.',
  'push',
  ...(open ? [] : ['--force']),
  remote,
  `HEAD:refs/heads/${head}`,
);
if (open) process.exit(0);

await ensurePullRequest({
  repo,
  base,
  head,
  title,
  body: `${notes}

---
Merging this into \`${base}\` tags \`v${version}\`, which builds the production apps, submits them to the stores and publishes the packages. Until then, edit the \`${version}\` section of \`${NOTES_FILE}\` on this branch to change the notes; \`${CHANGELOG_FILE}\` follows the release branch.
`,
});
