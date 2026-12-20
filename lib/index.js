// dsh-plugin-no-workspace — host half.
//
// Owns the /no-workspace HTTP route and Cordis service orchestration:
// - POST /no-workspace/detach: Detaches a session from its owning workspace(s),
//   moving it into the standalone/direct chats view without losing session history.
// - POST /no-workspace/create: Creates a fresh standalone session without a workspace.
// - GET /no-workspace/status: Diagnostics endpoint.
//
// Standalone sessions have no project directory. Their neutral execution
// directory is the configured `directory`, or by default a `DSH_NO_WORKSPACE`
// folder under the account's Documents directory. When the effective
// directory changes, the plugin remembers the previous one and moves its
// contents into the new directory (best effort; conflicts are kept).

import { cp, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import z from '@deepseek-ai/schemastery';

const { version: PLUGIN_VERSION } = createRequire(import.meta.url)('../package.json');

const NO_WORKSPACE_PATH = '/no-workspace';
/** Folder name appended to the system Documents directory for the default working directory. */
const DEFAULT_DIRECTORY_NAME = 'DSH_NO_WORKSPACE';
/** Maximum duration of the operating system's Documents lookup. */
const DOCUMENTS_LOOKUP_TIMEOUT_MS = 10_000;

export const name = 'no-workspace';
export const inject = [
  'sessions',
  'agents',
  'sessionPersistence',
  'sessionQuery',
  'webServer',
  'workspaceRegistry',
  'sessionController',
];

export const Config = z.object({
  /**
   * Working directory for standalone sessions, as a fully qualified path.
   * Empty (the default) resolves a `DSH_NO_WORKSPACE` folder under the
   * account's Documents directory and creates it when missing. A set value
   * replaces that default; it is validated and created on first use.
   * Volatile so Settings edits apply without restarting the plugin.
   */
  directory: z.string().default('').volatile(),
});

function pathsFor(platform) {
  return platform === 'win32' ? win32 : posix;
}

/**
 * Validate a directory path without resolving it against cwd.
 * @param directory - fully qualified directory spelling.
 * @param platform - Host platform.
 * @returns the normalized directory.
 */
export function validateDirectory(directory, platform = process.platform) {
  const paths = pathsFor(platform);
  const root = paths.parse(directory).root;
  if (!paths.isAbsolute(directory) || (platform === 'win32' && (root === '\\' || root === '/'))) {
    throw new Error(`Directory must be fully qualified: '${directory}'`);
  }
  return paths.normalize(directory);
}

function runNativeCommand(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

/**
 * Resolve the Host account's system Documents directory. The lookups mirror
 * what DSH's workspace controller uses for first-use workspace creation.
 * @param timeoutMs - lookup deadline.
 * @param platform - Host platform override for tests.
 * @param run - native command runner override for tests.
 * @param home - home directory override for tests.
 * @returns the absolute Documents path.
 */
export async function systemDocumentsDirectory(
  timeoutMs = DOCUMENTS_LOOKUP_TIMEOUT_MS,
  platform = process.platform,
  run = runNativeCommand,
  home = homedir(),
) {
  let stdout;
  switch (platform) {
    case 'darwin':
      stdout = await run('osascript', [
        '-e', 'POSIX path of (path to documents folder from user domain without folder creation)',
      ], timeoutMs);
      break;
    case 'win32':
      stdout = await run('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
        + '[Environment]::GetFolderPath([Environment+SpecialFolder]::MyDocuments, '
        + '[Environment+SpecialFolderOption]::DoNotVerify)',
      ], timeoutMs);
      break;
    case 'linux':
      stdout = await run('xdg-user-dir', ['DOCUMENTS'], timeoutMs);
      break;
    default:
      throw new Error(`system Documents directory is unavailable on ${platform}`);
  }
  const directory = stdout.replace(/[\r\n]+$/, '');
  // XDG reports the home directory when this user directory is disabled.
  if (directory === '' || (platform === 'linux' && posix.normalize(directory) === home)) {
    throw new Error('system Documents directory is unavailable');
  }
  return validateDirectory(directory, platform);
}

async function ensureDirectory(directory) {
  await mkdir(directory, { recursive: true });
  const stats = await stat(directory);
  if (!stats.isDirectory()) {
    throw new Error(`Working directory is not a directory: '${directory}'`);
  }
  return directory;
}

/** Read the configured directory from a plain value or a schema reference. */
function readConfiguredDirectory(config) {
  const field = config?.directory;
  const value = field && typeof field.get === 'function' ? field.get() : field;
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Resolve the working directory for standalone sessions and make sure it
 * exists. A configured directory wins. Otherwise the default is a
 * `DSH_NO_WORKSPACE` folder under the system Documents directory, falling
 * back to `<home>/DSH_NO_WORKSPACE` when Documents cannot be resolved or made
 * usable.
 * @param config - plugin configuration (plain object or schema references).
 * @param internals - platform, home, run, and timeout overrides for tests.
 * @returns the absolute working directory.
 */
export async function resolveStandaloneDirectory(config, internals = {}) {
  const platform = internals.platform ?? process.platform;
  const paths = pathsFor(platform);
  const home = internals.home ?? homedir();
  const run = internals.run ?? runNativeCommand;
  const timeoutMs = internals.timeoutMs ?? DOCUMENTS_LOOKUP_TIMEOUT_MS;

  const configured = readConfiguredDirectory(config);
  if (configured !== '') {
    return ensureDirectory(validateDirectory(configured, platform));
  }

  let documents = null;
  try {
    documents = await systemDocumentsDirectory(timeoutMs, platform, run, home);
  } catch {
    documents = null;
  }
  const fallback = paths.join(home, DEFAULT_DIRECTORY_NAME);
  const candidate = documents === null ? fallback : paths.join(documents, DEFAULT_DIRECTORY_NAME);
  try {
    return await ensureDirectory(candidate);
  } catch (error) {
    // Documents resolved but is unusable (permissions, replaced by a file):
    // fall back to the home folder before failing.
    if (documents === null) throw error;
    return ensureDirectory(fallback);
  }
}

// ---------------------------------------------------------------------------
// Working-directory migration
//
// The plugin remembers the last directory it used for standalone sessions in
// a state file under $DSH_HOME. When the effective directory changes (the
// configuration was edited, or a fallback kicked in), the top-level contents
// of the previous directory are moved into the new one. Conflicting entries
// are never overwritten; the previous directory itself is retained because
// existing sessions still point at it.
// ---------------------------------------------------------------------------

/** Relative state-file path under the DSH home directory. */
const STATE_RELATIVE_PATH = ['storages', 'dsh-plugin-no-workspace', 'state.json'];

/** Resolve the DSH home directory, mirroring how other plugins locate it. */
export function resolveDshHome(env = process.env, home = homedir()) {
  const fromEnv = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  return fromEnv !== '' ? fromEnv : join(home, '.dsh');
}

/** Absolute state-file path for the current host. */
export function stateFilePath(env = process.env, home = homedir()) {
  return join(resolveDshHome(env, home), ...STATE_RELATIVE_PATH);
}

/**
 * Read the migration state. A missing, unreadable, or corrupt file simply
 * means no previous directory is known.
 */
export async function readMigrationState(statePath) {
  try {
    const value = JSON.parse(await readFile(statePath, 'utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Write the migration state atomically through a temporary file. */
export async function writeMigrationState(statePath, state) {
  const temporary = `${statePath}.tmp`;
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(temporary, statePath);
}

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function copyEntry(source, target) {
  if (typeof cp === 'function') {
    await cp(source, target, { recursive: true });
    return;
  }
  // Very old runtimes without fs.cp: copy directories entry by entry.
  const stats = await stat(source);
  if (stats.isDirectory()) {
    await mkdir(target, { recursive: true });
    for (const entry of await readdir(source)) {
      await copyEntry(join(source, entry), join(target, entry));
    }
    return;
  }
  await writeFile(target, await readFile(source));
}

async function moveEntry(source, target, renameFn) {
  try {
    await renameFn(source, target);
    return;
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
    // Cross-volume move: copy first, then remove the source.
    await copyEntry(source, target);
    await rm(source, { recursive: true, force: true });
  }
}

/**
 * Move the top-level contents of `from` into `to`. An entry whose name
 * already exists in `to` is left in `from` and reported as skipped; nothing
 * in `to` is ever overwritten. Per-entry failures are collected and do not
 * abort the remaining entries. The `from` directory itself is never removed.
 * @param from - source directory.
 * @param to - destination directory.
 * @param options - optional rename override for tests.
 * @returns the move report.
 */
export async function migrateDirectoryContents(from, to, options = {}) {
  const renameFn = options.rename ?? rename;
  const entries = await readdir(from);
  const moved = [];
  const skipped = [];
  const errors = [];
  for (const entry of entries) {
    const target = join(to, entry);
    try {
      if (await pathExists(target)) {
        skipped.push(entry);
        continue;
      }
      await moveEntry(join(from, entry), target, renameFn);
      moved.push(entry);
    } catch (error) {
      errors.push({
        entry,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { moved, skipped, errors };
}

/** Platform-aware directory equality; Windows paths are case-insensitive. */
export function sameDirectory(a, b, platform = process.platform) {
  const paths = pathsFor(platform);
  const stripTrailingSeparator = (value) => {
    const normalized = paths.normalize(value);
    if (normalized.length > 1 && (normalized.endsWith('\\') || normalized.endsWith('/'))) {
      return normalized.slice(0, -1);
    }
    return normalized;
  };
  const left = stripTrailingSeparator(a);
  const right = stripTrailingSeparator(b);
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Best-effort migration of one directory's contents into another. Never
 * throws: filesystem problems become report entries so session creation
 * continues with the new directory.
 */
export async function migrateStandaloneDirectories(from, to) {
  const report = {
    from,
    to,
    at: new Date().toISOString(),
    moved: [],
    skipped: [],
    errors: [],
  };
  try {
    const stats = await stat(from);
    if (!stats.isDirectory()) {
      report.note = 'previous directory is not a directory';
      return report;
    }
    const result = await migrateDirectoryContents(from, to);
    report.moved = result.moved;
    report.skipped = result.skipped;
    report.errors = result.errors;
    if (report.moved.length === 0 && report.skipped.length === 0 && report.errors.length === 0) {
      report.note = 'previous directory was empty';
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      report.note = 'previous directory does not exist';
      return report;
    }
    report.errors.push({
      entry: '*',
      message: error instanceof Error ? error.message : String(error),
    });
  }
  return report;
}

function respondJson(response, status, value) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

function requestJson(request) {
  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder();
    let text = '';
    request.on('data', (chunk) => {
      text += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    });
    request.on('end', () => {
      try {
        text += decoder.decode();
        resolve(text ? JSON.parse(text) : {});
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function sessionIdOf(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError('sessionId must be a non-empty string.');
  }
  return value.trim();
}

/**
 * Detach a session from all workspaces it belongs to.
 */
export async function detachSessionFromWorkspaces(ctx, sessionId) {
  const targetId = sessionIdOf(sessionId);
  const registry = ctx.get('workspaceRegistry') || ctx.workspaceRegistry;
  if (!registry) {
    throw new Error('workspaceRegistry service is not available.');
  }

  const rawWorkspaces = typeof registry.list === 'function' ? registry.list() : [];
  const workspaces = Array.isArray(rawWorkspaces) ? rawWorkspaces : [];
  const matches = workspaces.filter(
    (w) => w && Array.isArray(w.sessionIds) && w.sessionIds.includes(targetId)
  );

  if (matches.length === 0) {
    return { ok: true, detached: false, message: 'Session is not attached to any workspace.' };
  }

  const fromWorkspaces = [];
  for (const workspace of matches) {
    if (typeof workspace.detachSession === 'function') {
      await workspace.detachSession(targetId);
      fromWorkspaces.push({
        id: workspace.id,
        title: workspace.title,
        path: workspace.path,
      });
    }
  }

  return {
    ok: true,
    detached: true,
    detachedCount: fromWorkspaces.length,
    fromWorkspaces,
  };
}

function containsFolder(root, candidate) {
  const relation = relative(root, candidate);
  return relation === '' || (!isAbsolute(relation) && relation !== '..' && !relation.startsWith(`..${sep}`));
}

/**
 * The working folder of a chat without a workspace: the plugin's own folder in
 * the DSH home's data category, DSH's dshPath('data', 'no-workspace')
 * (~/.dsh/data/no-workspace by default). It is never the account home: the
 * Windows sandbox refuses a working folder that contains the temp folder, and
 * the home holds AppData\Local\Temp, so every shell command there needed an
 * approval (#7). The folder is made on first use and kept across restarts.
 */
async function standaloneFolder(ctx) {
  const homePath = ctx.get?.('dshHomePath');
  const folder = typeof homePath === 'function'
    ? homePath('data', 'no-workspace')
    : resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'data', 'no-workspace');
  const temp = await realpath(tmpdir()).catch(() => resolve(tmpdir()));
  // A TEMP set inside the folder cannot be inside a sibling of it.
  for (const candidate of [folder, `${folder}-chats`]) {
    await mkdir(candidate, { recursive: true });
    if (!containsFolder(await realpath(candidate), temp)) return candidate;
  }
  return folder;
}

/**
 * Create a new standalone session without associating it with any workspace.
 * @param ctx - Cordis context.
 * @param options - sessionId, cwd, and agentPreset overrides.
 * @param context - working-directory resolution: `directory` (an async
 *   resolver) wins; otherwise the directory resolves from `config` with
 *   optional `internals` overrides for tests.
 */
export async function createStandaloneSession(ctx, options = {}, context = {}) {
  const opts = options || {};
  const sessionId = opts.sessionId || `session-${crypto.randomUUID()}`;
  // A caller-provided cwd wins. Then the directory resolver wired by apply()
  // (configured directory plus migration), or a bare configured directory.
  // Without either, the chat runs in the plugin's own folder under the DSH
  // home, which never contains the temp folder.
  const configured = readConfiguredDirectory(context.config);
  const cwd = opts.cwd
    || (typeof context.directory === 'function'
      ? await context.directory()
      : configured !== '' || context.internals
        ? await resolveStandaloneDirectory(context.config, context.internals)
        : await standaloneFolder(ctx));

  // DSH 0.1.5 moved blank-session durability and agent ownership into the
  // Session Controller. Use the same transaction as the native New Session
  // action so an immediately restarted blank remains resumable.
  const controller = ctx.get?.('sessionController') ?? ctx.sessionController;
  if (typeof controller?.create === 'function') {
    const created = await controller.create({ sessionId, cwd,
      ...opts.agentPreset ? { agentPreset: opts.agentPreset } : {},
    });
    return { ok: true, sessionId: created.sessionId };
  }

  // DSH 0.2.3-alpha.3 removed SessionStore.create. Older DSH uses the raw
  // store; newer DSH creates the session through the Agent registry.
  if (typeof ctx.sessions?.create === 'function') {
    const session = await ctx.sessions.create(sessionId, {
      meta: {
        cwd,
        ...opts.agentPreset ? { agentPreset: opts.agentPreset } : {},
      },
    });
    // Empty sessions are lazy in current DSH. Make the blank session durable
    // before returning its id so restart/resume cannot lose it.
    if (typeof ctx.sessionPersistence?.ensureMaterialized === 'function') {
      await ctx.sessionPersistence.ensureMaterialized(session);
    }
    return { ok: true, sessionId: session?.id || sessionId };
  }
  if (typeof ctx.agents?.create === 'function') {
    const handle = await ctx.agents.create({
      sessionId,
      meta: {
        cwd,
        ...opts.agentPreset ? { agentPreset: opts.agentPreset } : {},
      },
    });
    return { ok: true, sessionId: handle?.agent?.id || sessionId };
  }
  throw new Error('Cannot create a standalone session: no session store or agent registry is mounted.');
}

async function handleRoute(ctx, request, response, context) {
  const url = new URL(request.url || NO_WORKSPACE_PATH, 'http://no-workspace.local');
  const pathname = url.pathname.replace(/\/+$/, '');

  try {
    if (request.method === 'GET') {
      if (pathname === NO_WORKSPACE_PATH || pathname === `${NO_WORKSPACE_PATH}/status` || pathname === `${NO_WORKSPACE_PATH}/info`) {
        respondJson(response, 200, {
          ok: true,
          plugin: 'dsh-plugin-no-workspace',
          version: PLUGIN_VERSION,
          features: ['detach', 'create-standalone', 'workspace-free'],
          directory: {
            configured: readConfiguredDirectory(context.config),
            defaultFolder: DEFAULT_DIRECTORY_NAME,
          },
          migration: context.migrationInfo(),
        });
        return;
      }
      respondJson(response, 404, { error: `Not found: ${url.pathname}` });
      return;
    }

    if (request.method === 'POST') {
      const body = await requestJson(request);

      if (pathname === `${NO_WORKSPACE_PATH}/detach` || body.action === 'detach') {
        const result = await detachSessionFromWorkspaces(ctx, body.sessionId);
        respondJson(response, 200, result);
        return;
      }

      if (pathname === `${NO_WORKSPACE_PATH}/create` || body.action === 'create') {
        const result = await createStandaloneSession(ctx, body, context);
        respondJson(response, 200, result);
        return;
      }

      respondJson(response, 400, { error: `Unknown action or path: ${pathname}` });
      return;
    }

    response.writeHead(405);
    response.end();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = (error instanceof TypeError || error instanceof SyntaxError) ? 400 : 500;
    respondJson(response, status, { error: message });
  }
}

export function apply(ctx, config = {}) {
  const statePath = stateFilePath();
  // Cache the resolved working directory per configured value. Failed
  // resolutions are not cached, so the next creation retries them.
  let cacheKey;
  let cacheValue;
  let pending;
  let pendingKey;
  // The persisted state is loaded once at startup; every resolution awaits
  // that load so the first creation cannot race ahead of it.
  let state = null;
  const stateLoaded = readMigrationState(statePath).then((value) => { state = value; });

  async function resolveAndMigrate() {
    await stateLoaded;
    const resolved = await resolveStandaloneDirectory(config);
    const previous = typeof state?.lastDirectory === 'string' ? state.lastDirectory.trim() : '';
    if (previous !== '' && !sameDirectory(previous, resolved)) {
      // The effective directory changed: move the previous contents over.
      const report = await migrateStandaloneDirectories(previous, resolved);
      state = { ...(state ?? {}), lastMigration: report };
    }
    state = { ...(state ?? {}), lastDirectory: resolved };
    state.updatedAt = new Date().toISOString();
    // A state write failure must not block session creation.
    try {
      await writeMigrationState(statePath, state);
    } catch {
      // keep going with the resolved directory
    }
    return resolved;
  }

  async function standaloneDirectory() {
    const key = readConfiguredDirectory(config);
    if (cacheKey === key && cacheValue !== undefined) return cacheValue;
    if (pending !== undefined && pendingKey === key) return pending;
    pendingKey = key;
    pending = resolveAndMigrate().then(
      (value) => {
        cacheKey = key;
        cacheValue = value;
        pending = undefined;
        return value;
      },
      (error) => {
        if (pendingKey === key) pending = undefined;
        throw error;
      },
    );
    return pending;
  }

  const context = {
    config,
    directory: standaloneDirectory,
    migrationInfo: () => ({
      statePath,
      lastDirectory: typeof state?.lastDirectory === 'string' ? state.lastDirectory : '',
      lastMigration: state?.lastMigration ?? null,
    }),
  };
  const webServer = ctx.get('webServer') || ctx.webServer;
  if (webServer && typeof webServer.register === 'function') {
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: NO_WORKSPACE_PATH,
      handler: (request, response) => handleRoute(ctx, request, response, context),
    }), 'no-workspace: HTTP route');
  }
}
