'use strict';

/**
 * A deploy or rollback must never delete what users uploaded. Runs the real rsync and
 * photo-restore steps of the deploy script on a throwaway folder.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const deploy = fs.readFileSync(path.join(root, 'scripts/remote-deploy-api.sh'), 'utf8');
const rollbackFile = path.join(root, '.github/workflows/rollback-api.yml');

// ── every sync with --delete keeps the upload folders ──
const syncs = (text) => text.match(/rsync -az --delete[\s\S]*?"\$LIVE_PATH\/"/g) || [];
const all = [...syncs(deploy), ...(fs.existsSync(rollbackFile) ? syncs(fs.readFileSync(rollbackFile, 'utf8')) : [])];
assert.ok(syncs(deploy).length === 2, 'deploy script: release sync and rollback sync found');
for (const s of all) {
  for (const dir of ['uploads', 'private_uploads', 'Public']) {
    assert.ok(s.includes(`--exclude="${dir}"`), `a sync with --delete does not keep ${dir}/`);
  }
}

if (spawnSync('rsync', ['--version']).error) {
  console.log('deployKeepsUploads.test.js passed (no rsync here: folder run skipped)');
  process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-uploads-'));
try {
  const live = path.join(tmp, 'live');
  const release = path.join(tmp, 'release');
  const deployRoot = path.join(tmp, 'deploy');
  const put = (p, text) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };
  const photo = (base, name) => path.join(base, 'private_uploads/support', name);
  const run = (code) => execFileSync('bash', ['-euo', 'pipefail', '-c', code], {
    env: { ...process.env, LIVE_PATH: live, RELEASE_PATH: release, DEPLOY_ROOT: deployRoot },
    encoding: 'utf8',
  });

  // ── the release sync keeps ticket photos and still removes old code ──
  put(photo(live, 'now.jpg'), 'now');
  put(path.join(live, 'old-code.js'), 'old');
  put(path.join(release, 'laundary.js'), 'new');
  run(syncs(deploy)[1]);
  assert.strictEqual(fs.readFileSync(photo(live, 'now.jpg'), 'utf8'), 'now', 'ticket photo survives the deploy');
  assert.ok(!fs.existsSync(path.join(live, 'old-code.js')), 'old code is still removed');
  assert.ok(fs.existsSync(path.join(live, 'laundary.js')), 'new code is in place');

  // ── photos lost earlier come back from the backups, once, without overwriting ──
  const backup = (name, files) => {
    const src = path.join(tmp, `src-${name}`);
    put(path.join(src, 'laundary.js'), 'x');
    for (const [f, text] of Object.entries(files)) put(photo(src, f), text);
    fs.mkdirSync(path.join(deployRoot, 'backups'), { recursive: true });
    execFileSync('tar', ['-czf', path.join(deployRoot, 'backups', `file-before-${name}.tar.gz`), '-C', src, '.']);
  };
  backup('a', { 'lost-a.jpg': 'a', 'now.jpg': 'old copy' });
  backup('b', { 'lost-b.jpg': 'b' });
  backup('c', {});
  const restore = deploy.match(/restore_support_photos_once\(\) \{[\s\S]*?\n\}\nrestore_support_photos_once \|\| true/)[0];
  run(restore);
  assert.strictEqual(fs.readFileSync(photo(live, 'lost-a.jpg'), 'utf8'), 'a');
  assert.strictEqual(fs.readFileSync(photo(live, 'lost-b.jpg'), 'utf8'), 'b');
  assert.strictEqual(fs.readFileSync(photo(live, 'now.jpg'), 'utf8'), 'now', 'a live photo is not overwritten');
  fs.unlinkSync(photo(live, 'lost-a.jpg'));
  run(restore);
  assert.ok(!fs.existsSync(photo(live, 'lost-a.jpg')), 'the restore runs one time only');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('deployKeepsUploads.test.js passed');
