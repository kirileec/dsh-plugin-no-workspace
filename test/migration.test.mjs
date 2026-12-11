import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  apply,
  migrateDirectoryContents,
  migrateStandaloneDirectories,
  readMigrationState,
  writeMigrationState,
  resolveDshHome,
  stateFilePath,
  sameDirectory,
} from '../lib/index.js';

const tmp = (name) => mkdtempSync(join(tmpdir(), `nws-${name}-`));

test('migrateDirectoryContents moves files and directories', async () => {
  const from = tmp('from');
  const to = tmp('to');
  try {
    writeFileSync(join(from, 'notes.txt'), 'hello');
    mkdirSync(join(from, 'sub'));
    writeFileSync(join(from, 'sub', 'inner.txt'), 'inner');
    writeFileSync(join(from, '.hidden'), 'dot');

    const result = await migrateDirectoryContents(from, to);
    assert.deepEqual(result.moved.sort(), ['.hidden', 'notes.txt', 'sub']);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.errors, []);
    assert.equal(readFileSync(join(to, 'notes.txt'), 'utf8'), 'hello');
    assert.equal(readFileSync(join(to, 'sub', 'inner.txt'), 'utf8'), 'inner');
    assert.equal(readFileSync(join(to, '.hidden'), 'utf8'), 'dot');
    // The source directory itself survives.
    assert.ok(existsSync(from));
    assert.deepEqual(readdirSync(from), []);
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test('migrateDirectoryContents never overwrites conflicting entries', async () => {
  const from = tmp('from');
  const to = tmp('to');
  try {
    writeFileSync(join(from, 'same.txt'), 'old value');
    writeFileSync(join(from, 'other.txt'), 'only in old');
    writeFileSync(join(to, 'same.txt'), 'new value');

    const result = await migrateDirectoryContents(from, to);
    assert.deepEqual(result.moved, ['other.txt']);
    assert.deepEqual(result.skipped, ['same.txt']);
    assert.deepEqual(result.errors, []);
    assert.equal(readFileSync(join(to, 'same.txt'), 'utf8'), 'new value');
    assert.equal(readFileSync(join(from, 'same.txt'), 'utf8'), 'old value');
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test('migrateDirectoryContents falls back to copy on cross-volume rename', async () => {
  const from = tmp('from');
  const to = tmp('to');
  try {
    writeFileSync(join(from, 'file.txt'), 'payload');
    mkdirSync(join(from, 'dir'));
    writeFileSync(join(from, 'dir', 'nested.txt'), 'nested');

    const exdev = Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    const result = await migrateDirectoryContents(from, to, {
      rename: async () => { throw exdev; },
    });
    assert.deepEqual(result.moved.sort(), ['dir', 'file.txt']);
    assert.deepEqual(result.errors, []);
    assert.equal(readFileSync(join(to, 'file.txt'), 'utf8'), 'payload');
    assert.equal(readFileSync(join(to, 'dir', 'nested.txt'), 'utf8'), 'nested');
    assert.ok(!existsSync(join(from, 'file.txt')));
    assert.ok(!existsSync(join(from, 'dir')));
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test('migrateDirectoryContents collects per-entry failures', async () => {
  const from = tmp('from');
  const to = tmp('to');
  try {
    writeFileSync(join(from, 'good.txt'), 'x');
    writeFileSync(join(from, 'bad.txt'), 'y');
    let attempts = 0;
    const result = await migrateDirectoryContents(from, to, {
      rename: async (source, target) => {
        attempts += 1;
        if (source.endsWith('bad.txt')) throw new Error('locked');
        const { rename } = await import('node:fs/promises');
        await rename(source, target);
      },
    });
    assert.deepEqual(result.moved, ['good.txt']);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].entry, 'bad.txt');
    assert.match(result.errors[0].message, /locked/);
    assert.equal(attempts, 2);
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test('migrateStandaloneDirectories reports a missing or non-directory source', async () => {
  const to = tmp('to');
  try {
    const missing = await migrateStandaloneDirectories(join(to, 'gone'), to);
    assert.equal(missing.note, 'previous directory does not exist');

    const filePath = join(to, 'a-file');
    writeFileSync(filePath, 'x');
    const notDir = await migrateStandaloneDirectories(filePath, to);
    assert.equal(notDir.note, 'previous directory is not a directory');
  } finally {
    rmSync(to, { recursive: true, force: true });
  }
});

test('migrateStandaloneDirectories reports an empty source', async () => {
  const to = tmp('to');
  const from = tmp('from');
  try {
    const report = await migrateStandaloneDirectories(from, to);
    assert.ok(Array.isArray(report.moved));
    assert.equal(report.errors.length, 0);
    assert.equal(report.note, 'previous directory was empty');
  } finally {
    rmSync(to, { recursive: true, force: true });
    rmSync(from, { recursive: true, force: true });
  }
});

test('state read and write round-trip', async () => {
  const dir = tmp('state');
  try {
    const statePath = join(dir, 'nested', 'state.json');
    assert.equal(await readMigrationState(statePath), null);

    const state = { lastDirectory: 'C:\\somewhere', lastMigration: { from: 'a', to: 'b' }, updatedAt: 'now' };
    await writeMigrationState(statePath, state);
    assert.deepEqual(await readMigrationState(statePath), state);

    writeFileSync(statePath, '{ corrupt');
    assert.equal(await readMigrationState(statePath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDshHome prefers DSH_HOME and falls back to the home folder', () => {
  assert.equal(resolveDshHome({ DSH_HOME: 'E:\\custom-home' }, 'C:\\Users\\x'), 'E:\\custom-home');
  assert.equal(resolveDshHome({ DSH_HOME: '  ' }, 'C:\\Users\\x'), 'C:\\Users\\x\\.dsh');
  assert.equal(resolveDshHome({}, 'C:\\Users\\x'), 'C:\\Users\\x\\.dsh');
});

test('stateFilePath sits under the DSH home storages folder', () => {
  const path = stateFilePath({ DSH_HOME: 'E:\\custom-home' });
  assert.ok(path.endsWith(join('storages', 'dsh-plugin-no-workspace', 'state.json')));
  assert.ok(path.startsWith('E:\\custom-home'));
});

test('sameDirectory ignores case and separators on Windows, exactness elsewhere', () => {
  assert.ok(sameDirectory('C:\\Users\\X\\Docs', 'c:/users/x/docs/', 'win32'));
  assert.ok(!sameDirectory('C:\\Users\\X\\Docs', 'C:\\Users\\Y\\Docs', 'win32'));
  assert.ok(sameDirectory('/home/x/docs', '/home/x/./docs/', 'linux'));
  assert.ok(!sameDirectory('/Home/x', '/home/x', 'linux'));
});

// ---------------------------------------------------------------------------
// End-to-end: a changed configured directory migrates on the next creation.
// ---------------------------------------------------------------------------

async function createMigrationHarness(config, initialState) {
  const dshHome = tmp('dsh-home');
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  const statePath = join(dshHome, 'storages', 'dsh-plugin-no-workspace', 'state.json');

  let routeHandler = null;
  const created = [];
  const ctx = {
    webServer: {
      register({ handler }) {
        routeHandler = handler;
      },
    },
    sessions: {
      create: async (id, opts) => {
        created.push(opts?.meta);
        return { id };
      },
    },
    get(key) {
      return this[key];
    },
    effect(fn) {
      fn();
    },
  };

  // The plugin reads the state file when apply runs, so an initial state
  // must be written before the plugin loads.
  if (initialState !== undefined) {
    await writeMigrationState(statePath, initialState);
  }
  apply(ctx, config);

  const server = http.createServer((req, res) => routeHandler(req, res));
  return {
    dshHome,
    created,
    async start() {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
      });
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      rmSync(dshHome, { recursive: true, force: true });
    },
    statePath,
  };
}

test('a changed configured directory migrates its contents on the next creation', async () => {
  const oldDir = tmp('old-dir');
  const newDir = tmp('new-dir');
  writeFileSync(join(oldDir, 'keep-me.txt'), 'precious');
  mkdirSync(join(oldDir, 'project'));
  writeFileSync(join(oldDir, 'project', 'code.txt'), 'code');

  // Pretend the plugin last used the old directory.
  const harness = await createMigrationHarness({ directory: newDir }, { lastDirectory: oldDir });
  try {
    const baseUrl = await harness.start();

    const res = await fetch(`${baseUrl}/no-workspace/create`, { method: 'POST' });
    assert.equal(res.status, 200);

    // The session runs in the new directory.
    assert.equal(harness.created[0].cwd, newDir);
    // The old contents moved over, directories included.
    assert.equal(readFileSync(join(newDir, 'keep-me.txt'), 'utf8'), 'precious');
    assert.equal(readFileSync(join(newDir, 'project', 'code.txt'), 'utf8'), 'code');
    // The old directory survives, now empty.
    assert.ok(existsSync(oldDir));
    assert.deepEqual(readdirSync(oldDir), []);
    // The state records the new directory and the migration report.
    const state = await readMigrationState(harness.statePath);
    assert.equal(state.lastDirectory, newDir);
    assert.deepEqual(state.lastMigration.moved.sort(), ['keep-me.txt', 'project']);
    assert.equal(state.lastMigration.from, oldDir);
    assert.equal(state.lastMigration.to, newDir);
  } finally {
    await harness.close();
    rmSync(oldDir, { recursive: true, force: true });
    rmSync(newDir, { recursive: true, force: true });
  }
});

test('the first creation records state without migrating', async () => {
  const dir = tmp('first-dir');
  const harness = await createMigrationHarness({ directory: dir });
  try {
    const baseUrl = await harness.start();
    const res = await fetch(`${baseUrl}/no-workspace/create`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(harness.created[0].cwd, dir);
    const state = await readMigrationState(harness.statePath);
    assert.equal(state.lastDirectory, dir);
    assert.equal(state.lastMigration, undefined);
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unchanged directory produces no migration report', async () => {
  const dir = tmp('same-dir');
  writeFileSync(join(dir, 'stay.txt'), 'x');
  const harness = await createMigrationHarness({ directory: dir }, { lastDirectory: dir });
  try {
    const baseUrl = await harness.start();
    const res = await fetch(`${baseUrl}/no-workspace/create`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(harness.created[0].cwd, dir);
    assert.equal(readFileSync(join(dir, 'stay.txt'), 'utf8'), 'x');
    const state = await readMigrationState(harness.statePath);
    assert.equal(state.lastDirectory, dir);
    assert.equal(state.lastMigration, undefined);
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a broken previous directory does not block session creation', async () => {
  const newDir = tmp('broken-new');
  // lastDirectory points at a regular file: migration must report, not fail.
  const blocker = tmp('blocker');
  writeFileSync(join(blocker, 'a-file'), 'x');
  const harness = await createMigrationHarness(
    { directory: newDir },
    { lastDirectory: join(blocker, 'a-file') },
  );
  try {
    const baseUrl = await harness.start();

    const res = await fetch(`${baseUrl}/no-workspace/create`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(harness.created[0].cwd, newDir);
    const state = await readMigrationState(harness.statePath);
    assert.equal(state.lastDirectory, newDir);
    assert.equal(state.lastMigration.note, 'previous directory is not a directory');
    rmSync(blocker, { recursive: true, force: true });
  } finally {
    await harness.close();
    rmSync(newDir, { recursive: true, force: true });
  }
});

test('the status endpoint reports directory and migration state', async () => {
  const dir = tmp('status-dir');
  const harness = await createMigrationHarness({ directory: dir });
  try {
    const baseUrl = await harness.start();
    const res = await fetch(`${baseUrl}/no-workspace/status`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.directory.configured, dir);
    assert.equal(json.directory.defaultFolder, 'DSH_NO_WORKSPACE');
    assert.ok(json.migration.statePath.endsWith('state.json'));
  } finally {
    await harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});