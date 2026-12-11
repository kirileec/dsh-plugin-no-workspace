import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateDirectory,
  systemDocumentsDirectory,
  resolveStandaloneDirectory,
  createStandaloneSession,
  Config,
} from '../lib/index.js';

const POSIX = process.platform !== 'win32';
const absolute = (name) => join(tmpdir(), name);

function fakeRun(results) {
  const calls = [];
  const run = async (command, args, timeoutMs) => {
    calls.push({ command, args, timeoutMs });
    const result = results[command];
    if (result instanceof Error) throw result;
    return result;
  };
  return { run, calls };
}

test('Config declares a directory field with an empty default', () => {
  assert.ok(Config);
  const validated = Config({});
  const field = validated.directory;
  const value = field && typeof field.get === 'function' ? field.get() : field;
  assert.equal(value, '');
});

test('validateDirectory accepts absolute paths and rejects relative ones', () => {
  assert.equal(validateDirectory('/home/user/Documents', 'linux'), '/home/user/Documents');
  assert.equal(validateDirectory('C:\\Users\\user\\Documents', 'win32'), 'C:\\Users\\user\\Documents');
  assert.throws(() => validateDirectory('./relative', 'linux'), /fully qualified/);
  assert.throws(() => validateDirectory('Documents', 'linux'), /fully qualified/);
  assert.throws(() => validateDirectory('\\', 'win32'), /fully qualified/);
  assert.throws(() => validateDirectory('/', 'win32'), /fully qualified/);
  if (POSIX) {
    assert.throws(() => validateDirectory('C:\\Users', 'linux'), /fully qualified/);
  }
});

test('systemDocumentsDirectory uses the platform lookup', async () => {
  const win = fakeRun({ 'powershell.exe': 'C:\\Users\\user\\Documents\r\n' });
  assert.equal(
    await systemDocumentsDirectory(1000, 'win32', win.run),
    'C:\\Users\\user\\Documents'
  );
  assert.equal(win.calls.length, 1);
  assert.equal(win.calls[0].command, 'powershell.exe');
  assert.match(win.calls[0].args.join(' '), /MyDocuments/);

  const mac = fakeRun({ osascript: '/Users/user/Documents\n' });
  assert.equal(await systemDocumentsDirectory(1000, 'darwin', mac.run), '/Users/user/Documents');
  assert.equal(mac.calls[0].command, 'osascript');

  const linux = fakeRun({ 'xdg-user-dir': '/home/user/Documents\n' });
  assert.equal(await systemDocumentsDirectory(1000, 'linux', linux.run), '/home/user/Documents');
  assert.deepEqual(linux.calls[0].args, ['DOCUMENTS']);
});

test('systemDocumentsDirectory rejects empty, home, and unknown-platform lookups', async () => {
  await assert.rejects(
    systemDocumentsDirectory(1000, 'linux', fakeRun({ 'xdg-user-dir': '' }).run),
    /unavailable/
  );
  // XDG reports the home directory when the user directory is disabled.
  await assert.rejects(
    systemDocumentsDirectory(1000, 'linux', fakeRun({ 'xdg-user-dir': '/home/user\n' }).run, '/home/user'),
    /unavailable/
  );
  await assert.rejects(
    systemDocumentsDirectory(1000, 'freebsd', fakeRun({}).run),
    /unavailable on freebsd/
  );
  await assert.rejects(
    systemDocumentsDirectory(1000, 'linux', fakeRun({ 'xdg-user-dir': new Error('spawn xdg-user-dir ENOENT') }).run),
    /ENOENT/
  );
});

test('resolveStandaloneDirectory uses the configured directory when set', async () => {
  const configured = absolute('nws-configured');
  const resolved = await resolveStandaloneDirectory({ directory: configured });
  assert.equal(resolved, configured);
  rmSync(configured, { recursive: true, force: true });

  // Whitespace around the configured value is trimmed.
  const padded = absolute('nws-configured-padded');
  assert.equal(await resolveStandaloneDirectory({ directory: `  ${padded}  ` }), padded);
  rmSync(padded, { recursive: true, force: true });

  // A schema reference carrying the value works like a plain value.
  assert.equal(
    await resolveStandaloneDirectory({ directory: { get: () => padded } }),
    padded
  );
});

test('resolveStandaloneDirectory rejects a relative configured directory', async () => {
  await assert.rejects(
    resolveStandaloneDirectory({ directory: './scratch' }),
    /fully qualified/
  );
});

test('resolveStandaloneDirectory fails loudly when the configured path is a file', async () => {
  const filePath = absolute('nws-not-a-dir');
  writeFileSync(filePath, 'x');
  try {
    await assert.rejects(
      resolveStandaloneDirectory({ directory: filePath }),
      /not a directory|EEXIST|ENOTDIR/
    );
  } finally {
    rmSync(filePath, { force: true });
  }
});

test('resolveStandaloneDirectory defaults to DSH_NO_WORKSPACE under Documents', async () => {
  const home = absolute('nws-home');
  const documents = absolute('nws-documents');
  // Serve the fake Documents path for every platform lookup.
  const runner = async (command) => {
    if (command === 'powershell.exe') return documents;
    if (command === 'osascript') return documents + '\n';
    if (command === 'xdg-user-dir') return documents + '\n';
    throw new Error(`unexpected command ${command}`);
  };
  const resolved = await resolveStandaloneDirectory({}, {
    platform: process.platform,
    home,
    run: runner,
  });
  const expected = join(documents, 'DSH_NO_WORKSPACE');
  assert.equal(resolved, expected);
  rmSync(home, { recursive: true, force: true });
  rmSync(documents, { recursive: true, force: true });
});

test('resolveStandaloneDirectory falls back to home when Documents is unavailable', async () => {
  const home = absolute('nws-home-fallback');
  const runner = async () => {
    throw new Error('lookup failed');
  };
  const resolved = await resolveStandaloneDirectory({}, { home, run: runner });
  assert.equal(resolved, join(home, 'DSH_NO_WORKSPACE'));
  rmSync(home, { recursive: true, force: true });
});

test('resolveStandaloneDirectory falls back to home when the Documents folder is unusable', async () => {
  const home = absolute('nws-home-unusable');
  // Documents resolves to an existing file, so the candidate directory fails.
  const filePath = absolute('nws-documents-file');
  writeFileSync(filePath, 'x');
  const runner = async () => filePath;
  const resolved = await resolveStandaloneDirectory({}, {
    platform: process.platform,
    home,
    run: runner,
  });
  assert.equal(resolved, join(home, 'DSH_NO_WORKSPACE'));
  rmSync(home, { recursive: true, force: true });
  rmSync(filePath, { force: true });
});

test('createStandaloneSession resolves the working directory from context', async () => {
  const configured = absolute('nws-session-cwd');
  let createdMeta = null;
  const ctx = {
    sessions: {
      create: async (id, opts) => {
        createdMeta = opts.meta;
        return { id };
      },
    },
  };
  try {
    const result = await createStandaloneSession(ctx, {}, { config: { directory: configured } });
    assert.equal(result.ok, true);
    assert.equal(createdMeta.cwd, configured);
  } finally {
    rmSync(configured, { recursive: true, force: true });
  }

  // A caller-provided cwd still wins over the resolved directory.
  let meta = null;
  const ctx2 = {
    sessions: {
      create: async (id, opts) => {
        meta = opts.meta;
        return { id };
      },
    },
  };
  await createStandaloneSession(ctx2, { cwd: '/explicit/cwd' }, { config: { directory: configured } });
  assert.equal(meta.cwd, '/explicit/cwd');
});