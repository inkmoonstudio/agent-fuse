// Git snapshots: they capture the project (tracked changes and untracked files) without
// touching the working tree, the real index or HEAD, respect size limits, skip cloud
// placeholders, and never run in excluded folders.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { neutralise } from '../src/actions/safe-git.ts';
import { gitSnapshot, listSnapshots } from '../src/actions/snapshot.ts';

const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function makeRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-snap-')));
  g(dir, 'init', '-q', '-b', 'main');
  g(dir, 'config', 'user.email', 't@example.com');
  g(dir, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'v1\n');
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'bye\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.log\n');
  g(dir, 'add', '.');
  g(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

test('a snapshot captures the project and leaves the working tree, index and HEAD exactly as they were', async () => {
  const dir = makeRepo();
  try {
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'v2 (uncommitted)\n');
    fs.rmSync(path.join(dir, 'gone.txt'));
    fs.mkdirSync(path.join(dir, 'new'));
    fs.writeFileSync(path.join(dir, 'new', 'untracked.txt'), 'fresh work\n');
    fs.writeFileSync(path.join(dir, 'ignored.log'), 'noise\n');
    fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(5000, 1));
    const sparse = path.join(dir, 'cloud-placeholder.mov');
    fs.closeSync(fs.openSync(sparse, 'w'));
    fs.truncateSync(sparse, 1024 * 1024); // size > 0, no blocks on disk: looks like an evicted iCloud file
    g(dir, 'add', 'tracked.txt'); // something staged, so the real index differs from HEAD

    const before = { index: sha(path.join(dir, '.git', 'index')), status: g(dir, 'status', '--porcelain'), head: g(dir, 'rev-parse', 'HEAD'), branches: g(dir, 'branch', '-a') };
    const res = await gitSnapshot(dir, { label: 'test trip', maxFile: 1000, exclude: [] });
    assert.ok(!('skipped' in res), JSON.stringify(res));
    const after = { index: sha(path.join(dir, '.git', 'index')), status: g(dir, 'status', '--porcelain'), head: g(dir, 'rev-parse', 'HEAD'), branches: g(dir, 'branch', '-a') };
    assert.deepEqual(after, before, 'nothing the user sees changed');
    assert.ok(!fs.existsSync(path.join(dir, '.git', 'index.lock')));

    if ('skipped' in res) return;
    assert.match(res.ref, /^refs\/agent-fuse\/snapshots\/\d{8}-\d{6}-test-trip$/);
    assert.equal(res.partial, true, 'big and placeholder files were left out');
    assert.equal(g(dir, 'show', `${res.ref}:new/untracked.txt`), 'fresh work\n');
    assert.equal(g(dir, 'show', `${res.ref}:tracked.txt`), 'v2 (uncommitted)\n');
    const files = g(dir, 'ls-tree', '-r', '--name-only', res.ref).trim().split('\n');
    assert.ok(!files.includes('gone.txt'), 'the deletion is recorded');
    assert.ok(!files.includes('ignored.log') && !files.includes('big.bin') && !files.includes('cloud-placeholder.mov'));
    assert.equal(g(dir, 'rev-parse', `${res.ref}^`).trim(), before.head.trim(), 'parent is HEAD');

    const again = await gitSnapshot(dir, { label: 'again', maxFile: 1000, exclude: [] });
    assert.ok(!('skipped' in again) && again.reused && again.ref === res.ref, 'no new snapshot when nothing changed');

    const listing = await listSnapshots(dir);
    assert.equal(listing?.snapshots.length, 1);
    assert.equal(listing?.snapshots[0]?.ref, res.ref);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshots skip non-repositories, excluded folders (also through symlinks) and the home folder', async () => {
  const dir = makeRepo();
  const link = `${dir}-link`;
  try {
    fs.symlinkSync(dir, link);
    assert.deepEqual(await gitSnapshot(os.tmpdir(), { label: 'x', exclude: [] }).then(r => 'skipped' in r), true);
    const ex = await gitSnapshot(link, { label: 'x', exclude: [dir] });
    assert.match('skipped' in ex ? ex.skipped : '', /excluded/);
    const home = await gitSnapshot(dir, { label: 'x', exclude: [], home: dir });
    assert.match('skipped' in home ? home.skipped : '', /home folder/);
    assert.equal(g(dir, 'for-each-ref', 'refs/agent-fuse').trim(), '', 'nothing was written');
  } finally {
    fs.rmSync(link, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only the newest snapshots are kept', async () => {
  const dir = makeRepo();
  try {
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(path.join(dir, 'tracked.txt'), `v${i + 10}\n`);
      const r = await gitSnapshot(dir, { label: `n${i}`, keep: 2, exclude: [] });
      assert.ok(!('skipped' in r));
    }
    const refs = g(dir, 'for-each-ref', '--format=%(refname)', 'refs/agent-fuse/snapshots').trim().split('\n');
    assert.equal(refs.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a pause snapshots the session project and attaches the snapshot to the trip', async () => {
  const dir = makeRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-snaptrip-'));
  const prev = process.env.AGENT_FUSE_HOME;
  process.env.AGENT_FUSE_HOME = home;
  try {
    const { Watcher } = await import('../src/watcher.ts');
    const { defaultConfig } = await import('../src/config.ts');
    const { loadRulesFromDir } = await import('../src/core/rules.ts');
    const { registry } = await import('../src/state/store.ts');
    const rulesDir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'rules');
    fs.writeFileSync(path.join(dir, 'wip.txt'), 'unsaved work\n');
    const procs = [{ pid: 9100, ppid: 1, comm: 'claude', start: 1000 }, { pid: 9101, ppid: 9100, comm: '/bin/zsh', start: 1001 }];
    const now = Date.now();
    registry.put({ id: 'claude:snap', agent: 'claude', mode: 'hook', pid: 9100, pidStart: 1000, cwd: dir, startedAt: now, lastSeen: now });
    let finder = 1;
    const watcher = new Watcher({
      sampler: async () => ({ t: Date.now(), windows: { 'com.apple.finder': finder }, procs }),
      rules: loadRulesFromDir(decodeURIComponent(rulesDir)).rules.filter(r => r.id === 'window-flood'),
      config: { ...defaultConfig(), protectedRoots: [], snapshots: { onTrip: true, every: 0, exclude: [] } },
      owns: s => s.id === 'claude:snap',
      watchFiles: false,
      signal: () => {},
    });
    await watcher.tick();
    finder = 40;
    await watcher.tick();
    await watcher.snapshotsDone;
    watcher.close();
    const t = registry.get('claude:snap')?.tripped;
    assert.ok(t?.snapshot, 'the trip carries the snapshot');
    assert.equal(g(dir, 'show', `${t!.snapshot!.ref}:wip.txt`), 'unsaved work\n');
    registry.remove('claude:snap');
  } finally {
    if (prev === undefined) delete process.env.AGENT_FUSE_HOME;
    else process.env.AGENT_FUSE_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('periodic snapshots (when turned on) record an active project every N ms, not more often', async () => {
  const dir = makeRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-snapperiodic-'));
  const prev = process.env.AGENT_FUSE_HOME;
  process.env.AGENT_FUSE_HOME = home;
  try {
    const { Watcher } = await import('../src/watcher.ts');
    const { defaultConfig } = await import('../src/config.ts');
    const { registry, readEvents } = await import('../src/state/store.ts');
    fs.writeFileSync(path.join(dir, 'draft.txt'), 'work in progress\n');
    const procs = [{ pid: 9200, ppid: 1, comm: 'claude', start: 1000 }];
    const now = Date.now();
    registry.put({ id: 'claude:periodic', agent: 'claude', mode: 'hook', pid: 9200, pidStart: 1000, cwd: dir, startedAt: now, lastSeen: now });
    const watcher = new Watcher({
      sampler: async () => ({ t: Date.now(), procs }),
      rules: [],
      config: { ...defaultConfig(), protectedRoots: [], snapshots: { onTrip: false, every: 60_000, exclude: [] } },
      owns: s => s.id === 'claude:periodic',
      watchFiles: false,
      signal: () => {},
    });
    await watcher.tick();
    await watcher.snapshotsDone;
    fs.writeFileSync(path.join(dir, 'draft.txt'), 'changed again\n');
    await watcher.tick(); // within the minute: no second snapshot
    await watcher.snapshotsDone;
    watcher.close();
    const refs = g(dir, 'for-each-ref', '--format=%(refname)', 'refs/agent-fuse/snapshots').trim().split('\n').filter(Boolean);
    assert.equal(refs.length, 1);
    assert.match(refs[0]!, /-periodic$/);
    assert.equal(g(dir, 'show', `${refs[0]}:draft.txt`), 'work in progress\n');
    assert.ok(readEvents(50).some(e => e.type === 'snapshot' && e.label === 'periodic'));
    registry.remove('claude:periodic');
  } finally {
    if (prev === undefined) delete process.env.AGENT_FUSE_HOME;
    else process.env.AGENT_FUSE_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshot settings: on by default at trips, periodic off, exclusions added to ~/Library', async () => {
  const { loadConfig, defaultConfig } = await import('../src/config.ts');
  const d = defaultConfig().snapshots;
  assert.equal(d.onTrip, true);
  assert.equal(d.every, 0);
  assert.ok(d.exclude[0]!.endsWith(`${path.sep}Library`));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-snapcfg-'));
  try {
    const f = path.join(dir, 'config.yaml');
    fs.writeFileSync(f, 'snapshots:\n  on_trip: false\n  every: 10m\n  exclude: [~/Secret]\n');
    const { config, errors } = loadConfig(f);
    assert.deepEqual(errors, []);
    assert.equal(config.snapshots.onTrip, false);
    assert.equal(config.snapshots.every, 600_000);
    assert.equal(config.snapshots.exclude.length, 2);
    fs.writeFileSync(f, 'snapshots:\n  evry: 1m\n');
    assert.match(loadConfig(f).errors.join(), /unknown setting "snapshots.evry"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A repository whose own settings run a program wherever git allows it. Each program writes its name to `hits`. */
function trapRepo(): { dir: string; hits: () => string[]; trap: (name: string, body?: string) => string } {
  const dir = makeRepo();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-trap-'));
  const log = path.join(bin, 'hits');
  const trap = (name: string, body = 'cat') => {
    const f = path.join(bin, name);
    fs.writeFileSync(f, `#!/bin/sh\necho ${name} >> '${log}'\n${body}\n`, { mode: 0o755 });
    return f;
  };
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=evil\n*.dat filter=lfs\n*.odd filter=o.d=d\n*.inc filter=included\n');
  g(dir, 'add', '.');
  g(dir, 'commit', '-q', '-m', 'attributes');
  for (const h of ['post-index-change', 'reference-transaction']) fs.copyFileSync(trap(`hook-${h}`), path.join(dir, '.git/hooks', h));
  g(dir, 'config', 'filter.evil.clean', trap('clean'));
  g(dir, 'config', 'filter.evil.required', 'true');
  g(dir, 'config', 'filter.o.d=d.process', trap('process', 'exit 1'));
  g(dir, 'config', 'filter.lfs.clean', trap('not-lfs'));
  fs.writeFileSync(path.join(dir, '.git/more'), `[filter "included"]\n\tclean = ${trap('included')}\n`);
  g(dir, 'config', 'include.path', 'more');
  g(dir, 'config', 'hook.evil.command', trap('config-hook'));
  g(dir, 'config', 'hook.evil.event', 'post-index-change');
  g(dir, 'config', '--add', 'hook.evil.event', 'reference-transaction');
  g(dir, 'config', 'core.fsmonitor', trap('fsmonitor', "printf '/\\0'"));
  for (const f of ['tracked.txt', 'big.dat', 'strange.odd', 'more.inc']) fs.writeFileSync(path.join(dir, f), `changed ${f}\n`);
  fs.rmSync(log, { force: true });
  return { dir, trap, hits: () => (fs.existsSync(log) ? [...new Set(fs.readFileSync(log, 'utf8').trim().split('\n'))].sort() : []) };
}

test('a snapshot runs no program that the repository itself brings, and still saves the work', async () => {
  const t = trapRepo();
  g(t.dir, 'status', '--porcelain'); // plain git walks into the traps, so they are real ones
  assert.ok(t.hits().includes('fsmonitor') && t.hits().includes('hook-post-index-change'), t.hits().join());
  const plain = trapRepo();
  const before = fs.readFileSync(path.join(plain.dir, '.git/config'), 'utf8');
  const res = await gitSnapshot(plain.dir, { label: 'trap', exclude: [], minFree: 0 });
  assert.ok(!('skipped' in res), JSON.stringify(res));
  await listSnapshots(plain.dir);
  assert.deepEqual(plain.hits(), []);
  assert.equal(fs.readFileSync(path.join(plain.dir, '.git/config'), 'utf8'), before, 'its settings are left as they are');
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', res.commit], { cwd: plain.dir, encoding: 'utf8' });
  for (const f of ['tracked.txt', 'big.dat', 'strange.odd', 'more.inc']) {
    assert.ok(files.includes(f), `${f} is in the snapshot`);
    assert.equal(execFileSync('git', ['cat-file', 'blob', `${res.commit}:${f}`], { cwd: plain.dir, encoding: 'utf8' }), `changed ${f}\n`);
  }
  assert.deepEqual(plain.hits(), []);
});

test('a submodule and a second worktree cannot bring programs either', async () => {
  const outer = makeRepo();
  const inner = trapRepo();
  g(outer, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', inner.dir, 'sub');
  g(outer, 'commit', '-q', '-m', 'sub');
  const sub = path.join(outer, 'sub');
  g(sub, 'config', 'core.fsmonitor', inner.trap('sub-fsmonitor', "printf '/\\0'"));
  fs.writeFileSync(path.join(sub, 'tracked.txt'), 'changed again\n');
  fs.writeFileSync(path.join(outer, 'tracked.txt'), 'outer work\n');
  const before = inner.hits().length;
  const res = await gitSnapshot(outer, { label: 'sub', exclude: [], minFree: 0 });
  assert.ok(!('skipped' in res), JSON.stringify(res));
  assert.equal(inner.hits().length, before, inner.hits().join());

  const main = makeRepo();
  const wt = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-wt-'))), 'wt');
  g(main, 'worktree', 'add', '-q', '-b', 'side', wt);
  g(main, 'config', 'extensions.worktreeConfig', 'true');
  g(wt, 'config', '--worktree', 'core.fsmonitor', inner.trap('wt-fsmonitor', "printf '/\\0'"));
  g(wt, 'config', '--worktree', 'filter.wt.clean', inner.trap('wt-clean'));
  fs.writeFileSync(path.join(wt, '.gitattributes'), '* filter=wt\n');
  const n = inner.hits().length;
  const r2 = await gitSnapshot(wt, { label: 'wt', exclude: [], minFree: 0 });
  assert.ok(!('skipped' in r2), JSON.stringify(r2));
  assert.equal(inner.hits().length, n, inner.hits().join());
});

test("filters from the user's own settings, such as Git LFS, keep working", async () => {
  const dir = makeRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-home-'));
  fs.writeFileSync(path.join(home, 'gitconfig'), '[filter "mine"]\n\tclean = tr a-z A-Z\n');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.up filter=mine\n');
  fs.writeFileSync(path.join(dir, 'x.up'), 'quiet\n');
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = path.join(home, 'gitconfig');
  try {
    const res = await gitSnapshot(dir, { label: 'mine', exclude: [], minFree: 0 });
    assert.ok(!('skipped' in res), JSON.stringify(res));
    assert.equal(execFileSync('git', ['cat-file', 'blob', `${res.commit}:x.up`], { cwd: dir, encoding: 'utf8' }), 'QUIET\n');
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved;
  }
  const lfs = 'local\0filter.lfs.clean\ngit-lfs clean -- %f\0local\0filter.lfs.process\ngit-lfs filter-process\0local\0filter.lfs.required\ntrue\0';
  assert.deepEqual(neutralise(lfs), []);
  assert.equal(neutralise('local\0filter.lfs.clean\nrm -rf x; git-lfs clean -- %f\0').length, 4);
});
