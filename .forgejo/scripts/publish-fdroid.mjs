// Add the production APK that publish-android-update.mjs just published to
// FUTO's F-Droid repo (https://app.futo.org/fdroid/repo), next to Grayjay,
// FUTO Keyboard, FUTO Voice and FUTO Notes.
//
// That repo is gitlab.futo.org/fdroid/repo-v2: one apps/<Name>/index.yml per
// app, listing APK URLs with their sha256 and version code. A push to its
// master downloads each APK, checks the sha256 and rebuilds the signed
// F-Droid index. So this script only upserts one `apks:` entry, keyed by
// version code, and pushes. It creates apps/Harbor/index.yml if it is not
// there yet.
//
// The entry points at the immutable harbor-v<version>-<code>.apk, never
// harbor-latest.apk: F-Droid checks each URL's sha256 on every rebuild, and
// keeps the last `keep-latest` versions.
//
// Reads latest.json (written by publish-android-update.mjs in the same job).
// Env: FDROID_DEPLOY_KEY, a base64-encoded SSH private key (one line, so it
// can be masked) whose public half is a write deploy key on fdroid/repo-v2.
// No npm dependencies: runs from a bare checkout.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const FDROID_REPO = 'git@gitlab.futo.org:fdroid/repo-v2.git';
const INDEX_PATH = 'apps/Harbor/index.yml';
const PUSH_ATTEMPTS = 3;
// gitlab.futo.org's host key, pinned so a push can't go anywhere else.
const KNOWN_HOSTS =
  'gitlab.futo.org ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOC19F4dx6RhNQdOet2j7ip9LVTLjBBiD4HRFoKzZg4x\n';

const NEW_INDEX = `app-id: 'org.futo.polycentric'
metadata:
  name: 'Harbor'
  summary: 'Distributed social network: publish to several servers at once'
  website: 'https://harbor.social/'
  issue-tracker: 'https://code.futo.org/harbor/harbor/issues'
  source-code: 'https://code.futo.org/harbor/harbor'
keep-latest: 3
recommended-version: latest
apks:
`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function git(args, options = {}) {
  const result = spawnSync('git', args, { encoding: 'utf8', ...options });
  if (result.status !== 0 && !options.allowFailure) {
    fail(`git ${args.join(' ')} failed:\n${result.stdout}${result.stderr}`);
  }
  return result;
}

// Upsert the entry for `entry.versionCode` into the `apks:` list, newest
// first. Line-based, so the file's comments and formatting survive.
function upsertApk(text, entry) {
  const lines = text.replace(/\n+$/, '').split('\n');
  const apksAt = lines.findIndex((line) => /^apks:\s*$/.test(line));
  if (apksAt === -1) throw new Error(`no top-level apks: key in ${INDEX_PATH}`);

  const head = lines.slice(0, apksAt + 1);
  const body = lines.slice(apksAt + 1);

  const firstItem = body.find((line) => line.trimStart().startsWith('- '));
  const itemIndent = firstItem
    ? firstItem.slice(0, firstItem.length - firstItem.trimStart().length)
    : '  ';
  const childIndent = `${itemIndent}  `;

  // Each entry keeps the comment lines above it. The list ends at the first
  // line indented less than its items.
  const entries = [];
  let pending = [];
  let end = body.length;
  for (const [i, line] of body.entries()) {
    if (line.startsWith(`${itemIndent}- `)) {
      entries.push([...pending, line]);
      pending = [];
    } else if (line.trim() === '' || line.trimStart().startsWith('#')) {
      pending.push(line);
    } else if (entries.length > 0 && line.startsWith(childIndent)) {
      entries.at(-1).push(...pending, line);
      pending = [];
    } else {
      end = i;
      break;
    }
  }
  const trailer = [...pending, ...body.slice(end)];

  const versionCodeOf = (block) => {
    for (const line of block) {
      const match = line.match(/^\s*(?:- )?version-code:\s*(\d+)/);
      if (match) return Number(match[1]);
    }
    return null;
  };

  const block = [
    `${itemIndent}- url: ${entry.url}`,
    `${childIndent}sha256sum: ${entry.sha256}`,
    `${childIndent}date: ${entry.date}`,
    `${childIndent}version-code: ${entry.versionCode}`,
  ];
  const existing = entries.findIndex(
    (b) => versionCodeOf(b) === entry.versionCode,
  );
  if (existing === -1) {
    entries.unshift(block);
  } else {
    // Keep the comment lines above the entry being replaced.
    const old = entries[existing];
    const itemAt = old.findIndex((l) => l.startsWith(`${itemIndent}- `));
    entries[existing] = [...old.slice(0, itemAt), ...block];
  }

  return {
    action: existing === -1 ? 'added' : 'updated',
    text: `${[...head, ...entries.flat(), ...trailer].join('\n')}\n`,
  };
}

function main() {
  const manifest = JSON.parse(readFileSync('latest.json', 'utf8'));
  if (manifest.channel !== 'production') {
    fail(`F-Droid gets production APKs only, got channel ${manifest.channel}`);
  }
  const { url, sha256, versionName, versionCode, publishedAt } = manifest;
  if (
    !url ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    !Number.isInteger(versionCode)
  ) {
    fail(
      `latest.json is missing url, sha256 or versionCode: ${JSON.stringify(manifest)}`,
    );
  }
  const entry = { url, sha256, versionCode, date: publishedAt.slice(0, 10) };

  const key = process.env.FDROID_DEPLOY_KEY;
  if (!key) fail('missing required env var FDROID_DEPLOY_KEY');

  const work = mkdtempSync(join(tmpdir(), 'fdroid-'));
  try {
    const keyFile = join(work, 'id');
    // OpenSSH rejects a key file without a final newline.
    const keyText = Buffer.from(key, 'base64').toString('utf8');
    writeFileSync(keyFile, keyText.endsWith('\n') ? keyText : `${keyText}\n`, {
      mode: 0o600,
    });
    const knownHosts = join(work, 'known_hosts');
    writeFileSync(knownHosts, KNOWN_HOSTS);
    const env = {
      ...process.env,
      GIT_SSH_COMMAND:
        `ssh -i ${keyFile} -o IdentitiesOnly=yes ` +
        `-o StrictHostKeyChecking=yes -o UserKnownHostsFile=${knownHosts}`,
    };

    // Another app's pipeline can push between our clone and our push, so
    // start over from a fresh clone when the push is rejected.
    for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt++) {
      const repo = join(work, `repo-${attempt}`);
      git(['clone', '--depth', '1', FDROID_REPO, repo], { env });

      const indexFile = join(repo, INDEX_PATH);
      const before = existsSync(indexFile)
        ? readFileSync(indexFile, 'utf8')
        : NEW_INDEX;
      const { action, text } = upsertApk(before, entry);
      if (text === before) {
        console.log(`${INDEX_PATH} already lists version code ${versionCode}`);
        return;
      }
      mkdirSync(dirname(indexFile), { recursive: true });
      writeFileSync(indexFile, text);

      const message = `Harbor: ${action} version-code ${versionCode} (${versionName})`;
      git(['add', INDEX_PATH], { cwd: repo });
      git(
        [
          '-c',
          'user.name=Harbor CI',
          '-c',
          'user.email=harbor@noreply.code.futo.org',
          'commit',
          '-m',
          message,
        ],
        { cwd: repo },
      );
      const push = git(['push', 'origin', 'HEAD'], {
        cwd: repo,
        env,
        allowFailure: true,
      });
      if (push.status === 0) {
        console.log(`pushed to fdroid/repo-v2: ${message}`);
        return;
      }
      console.error(`push attempt ${attempt} failed:\n${push.stderr}`);
    }
    fail(`could not push to fdroid/repo-v2 after ${PUSH_ATTEMPTS} attempts`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main();
