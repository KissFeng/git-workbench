// Safe SSH-backed Git execution layer with ControlMaster reuse, concurrency limit, circuit breaker, ssh -G resolution, and remote PATH cache.
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createLastingCache } from './lasting-cache.mjs';
import {
  buildMissingSshAliasMessage,
  buildRemoteUnsupportedMessage,
  diagnoseSshError,
  encodeRemoteCheckout,
  extractEnvironmentMatchInfo,
  isValidHostName,
  isValidSshAlias,
  mergeSshHostMap,
  parseSshGOutput,
  readPluginSettings,
  shellQuote,
  SSH_HOST_MAP_OVERRIDES_KEY,
} from './remote-config.mjs';

export const MAX_SSH_SESSIONS = 6;
export const SSH_FAILURE_COOLDOWN_MS = 20_000;
const SSH_TEST_TIMEOUT_MS = 8_000;
const SSH_G_CACHE_TTL_MS = 5 * 60_000;
const SSH_G_CONCURRENCY = 4;
const REMOTE_PATH_SUCCESS_TTL_MS = 30 * 60_000;
const REMOTE_PATH_FAILURE_TTL_MS = 5 * 60_000;
const REMOTE_PATH_TIMEOUT_MS = 5_000;
const ENV_LIST_CACHE_TTL_MS = 60_000;
const PATH_MARKER_START = '<gw-path>';
const PATH_MARKER_END = '</gw-path>';

const MAX_BUFFER = 16 * 1024 * 1024;
const MAX_VIEW_BYTES = 512 * 1024;
const METADATA_FORMAT = '%H%x00%P%x00%an%x00%aI%x00%s';
const OBJECT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const REF_NAME_RE = /^refs\/(heads|remotes|tags)\/(.+)$/;
const REF_KINDS = { heads: 'branch', remotes: 'remote', tags: 'tag' };
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i;
const UNSUPPORTED_OPERATION_ACTIONS = new Set([
  'init', 'clone', 'createWorktree', 'removeWorktree', 'moveWorktreeChanges', 'conflictResolve',
]);

// Per-host concurrency queues, circuit breaker states, ssh -G cache, and remote login PATH cache.
const hostQueues = new Map();
const hostCircuitState = new Map();
const sshGCache = new Map();
const remotePathCache = new Map();
const remotePathPending = new Map();
let envListCacheByCli = new Map();

function defaultRunCli(command, args, { timeout = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

export function buildSshBaseArgs({
  alias,
  connectTimeout = 5,
  platform = process.platform,
  sshDir = join(homedir(), '.ssh'),
  noMux = Boolean(process.env.GIT_WORKBENCH_SSH_NO_MUX),
} = {}) {
  const args = ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${connectTimeout}`];
  if (platform !== 'win32' && !noMux && sshDir) {
    let dirReady = true;
    try {
      mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    } catch {
      dirReady = false;
    }
    if (dirReady) {
      args.push(
        '-o', 'ControlMaster=auto',
        '-o', `ControlPath=${join(sshDir, 'gw-%C')}`,
        '-o', 'ControlPersist=300',
        '-o', 'ServerAliveInterval=20',
        '-o', 'ServerAliveCountMax=3',
      );
    }
  }
  args.push('--', alias);
  return args;
}

export function clearSshCircuitBreaker(alias) {
  if (alias) hostCircuitState.delete(alias);
  else hostCircuitState.clear();
}

export function clearSshGCache() {
  sshGCache.clear();
}

export function clearRemotePathCache(alias) {
  if (alias) {
    remotePathCache.delete(alias);
    remotePathPending.delete(alias);
  } else {
    remotePathCache.clear();
    remotePathPending.clear();
  }
}

export function clearEnvironmentEndpointsCache() {
  for (const cache of envListCacheByCli.values()) cache.clear();
  envListCacheByCli.clear();
}

function getEnvListCache(orcaCli, runCli, timeoutMs) {
  const key = orcaCli;
  let entry = envListCacheByCli.get(key);
  if (!entry || runCli !== defaultRunCli) {
    const cache = createLastingCache(ENV_LIST_CACHE_TTL_MS, async () => {
      const { stdout } = await runCli(orcaCli, ['environment', 'list', '--json'], { timeout: timeoutMs });
      const parsed = JSON.parse(stdout);
      const list = parsed?.result?.environments ?? parsed?.environments;
      const infoMap = new Map();
      if (Array.isArray(list)) {
        for (const env of list) {
          const info = extractEnvironmentMatchInfo(env);
          if (info) infoMap.set(info.name, info);
        }
      }
      return infoMap;
    });
    if (runCli === defaultRunCli) {
      envListCacheByCli.set(key, cache);
    }
    return cache;
  }
  return entry;
}

export async function listEnvironmentMatchInfos({
  orcaCli = process.env.ORCA_CLI_COMMAND || 'orca',
  runCli = defaultRunCli,
  timeoutMs = 4000,
  forceRefresh = false,
} = {}) {
  try {
    const cache = getEnvListCache(orcaCli, runCli, timeoutMs);
    return await cache.get({ force: forceRefresh });
  } catch {
    return new Map();
  }
}

export async function listEnvironmentEndpoints(options = {}) {
  const infoMap = await listEnvironmentMatchInfos(options);
  const hostMap = new Map();
  for (const [name, info] of infoMap.entries()) {
    hostMap.set(name, [...new Set(info.endpoints.map(ep => ep.hostname))]);
  }
  return hostMap;
}

export async function resolveSshConfigDetails(aliases, {
  runSshG = defaultRunSshG,
  ttlMs = SSH_G_CACHE_TTL_MS,
  concurrency = SSH_G_CONCURRENCY,
} = {}) {
  const result = new Map();
  const unique = [...new Set((Array.isArray(aliases) ? aliases : []).filter(isValidSshAlias))];
  const toResolve = [];
  const now = Date.now();

  for (const alias of unique) {
    const cached = sshGCache.get(alias);
    if (cached && cached.expiresAt > now) {
      if (cached.data) result.set(alias, cached.data);
    } else {
      toResolve.push(alias);
    }
  }

  let index = 0;
  const worker = async () => {
    while (index < toResolve.length) {
      const alias = toResolve[index++];
      try {
        const { stdout } = await runSshG(alias);
        const parsed = parseSshGOutput(stdout);
        sshGCache.set(alias, { expiresAt: Date.now() + ttlMs, data: parsed });
        result.set(alias, parsed);
      } catch {
        sshGCache.set(alias, { expiresAt: Date.now() + Math.min(ttlMs, 60_000), data: null });
      }
    }
  };

  if (toResolve.length) {
    await Promise.all(Array.from({ length: Math.min(concurrency, toResolve.length) }, worker));
  }
  return result;
}

function defaultRunSshG(alias) {
  return new Promise((resolve, reject) => {
    execFile('ssh', ['-G', '--', alias], { encoding: 'utf8', maxBuffer: 512 * 1024, timeout: 3000 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

async function runWithHostSlot(alias, fn) {
  let state = hostQueues.get(alias);
  if (!state) {
    state = { active: 0, queue: [] };
    hostQueues.set(alias, state);
  }
  if (state.active >= MAX_SSH_SESSIONS) {
    await new Promise(resolve => state.queue.push(resolve));
  }
  state.active++;
  try {
    return await fn();
  } finally {
    state.active--;
    const next = state.queue.shift();
    if (next) next();
    else if (state.active === 0) hostQueues.delete(alias);
  }
}

function isConnectionFailure(error) {
  if (!error) return false;
  if (error.code === 255 || error.killed) return true;
  const text = `${error.stderr || ''} ${error.message || ''}`;
  return /permission denied|publickey|timed out|timeout|connection refused|no route to host|could not resolve|host key verification failed|network is unreachable|connection closed/i.test(text);
}

export function parseRemotePathMarker(stdout) {
  const text = String(stdout || '');
  const start = text.indexOf(PATH_MARKER_START);
  if (start === -1) return null;
  const end = text.indexOf(PATH_MARKER_END, start + PATH_MARKER_START.length);
  if (end === -1) return null;
  const value = text.slice(start + PATH_MARKER_START.length, end).trim();
  if (!value || /[\x00\r\n]/.test(value)) return null;
  return value;
}

function getCachedRemotePath(alias) {
  const cached = remotePathCache.get(alias);
  if (!cached) return null;
  if (Date.now() >= cached.expiresAt) return null;
  return cached.path;
}

function scheduleRemotePathProbe(alias, runSsh) {
  if (!isValidSshAlias(alias)) return;
  const cached = remotePathCache.get(alias);
  if (cached && Date.now() < cached.expiresAt) return;
  if (remotePathPending.has(alias)) return;

  const probeCmd = `sh -lc 'printf "\\n${PATH_MARKER_START}%s${PATH_MARKER_END}\\n" "$PATH"' </dev/null 2>/dev/null`;
  const promise = runWithHostSlot(alias, () => runSsh(alias, probeCmd, { timeout: REMOTE_PATH_TIMEOUT_MS, connectTimeout: 4 }))
    .then(({ stdout }) => {
      const remotePath = parseRemotePathMarker(stdout);
      remotePathCache.set(alias, {
        path: remotePath,
        expiresAt: Date.now() + (remotePath ? REMOTE_PATH_SUCCESS_TTL_MS : REMOTE_PATH_FAILURE_TTL_MS),
      });
    })
    .catch(() => {
      remotePathCache.set(alias, {
        path: null,
        expiresAt: Date.now() + REMOTE_PATH_FAILURE_TTL_MS,
      });
    })
    .finally(() => {
      remotePathPending.delete(alias);
    });
  remotePathPending.set(alias, promise);
}

function defaultRunSsh(alias, remoteCommand, { input, timeout = 15000, connectTimeout = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const args = [...buildSshBaseArgs({ alias, connectTimeout }), remoteCommand];
    const child = execFile('ssh', args, {
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
      timeout,
    }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    if (input !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    } else {
      child.stdin?.end();
    }
  });
}

async function invokeSshManaged(alias, remoteCommand, options = {}) {
  const {
    runSsh = defaultRunSsh,
    bypassCircuitBreaker = false,
    skipPathProbe = false,
    ...execOpts
  } = options;

  if (!isValidSshAlias(alias)) throw new Error('Invalid SSH alias.');

  if (!bypassCircuitBreaker) {
    const circuit = hostCircuitState.get(alias);
    if (circuit && Date.now() < circuit.failedUntil) {
      throw Object.assign(new Error(circuit.message), { code: 255, circuitOpen: true });
    }
  }

  return runWithHostSlot(alias, async () => {
    try {
      const result = await runSsh(alias, remoteCommand, execOpts);
      hostCircuitState.delete(alias);
      if (!skipPathProbe && runSsh === defaultRunSsh) {
        scheduleRemotePathProbe(alias, runSsh);
      }
      return result;
    } catch (error) {
      if (isConnectionFailure(error)) {
        const cleanMsg = String(error?.stderr?.trim() || error?.message || 'SSH connection failed.')
          .replace(/(https?:\/\/)[^/\s@]+@/g, '$1')
          .slice(0, 500);
        hostCircuitState.set(alias, {
          failedUntil: Date.now() + SSH_FAILURE_COOLDOWN_MS,
          message: cleanMsg,
        });
      }
      throw error;
    }
  });
}

export async function scanRemoteNestedGitRepos({
  sshAlias,
  folderPath,
  maxDepth = 2,
  maxRepos = 50,
  runSsh = defaultRunSsh,
  timeout = 8_000,
} = {}) {
  if (!isValidSshAlias(sshAlias)) return [];
  if (typeof folderPath !== 'string' || !folderPath.startsWith('/') || /[\x00-\x1f\x7f]/.test(folderPath)) {
    return [];
  }
  const normalizedRoot = folderPath.length > 1 ? folderPath.replace(/\/+$/, '') : folderPath;
  const findExpr = `find "$root" -mindepth 1 -maxdepth ${Math.max(1, Math.min(Number(maxDepth) || 2, 3))} -type d \\( -name '.*' -o -name node_modules -o -name dist -o -name build -o -name target -o -name .venv -o -name venv -o -name __pycache__ -o -name vendor -o -name .next -o -name .cache -o -name .turbo -o -name .output -o -name .nuxt -o -name .orca -o -name .pytest_cache -o -name .mypy_cache \\) -prune -o -type d -exec sh -c '`;
  const cmd = [
    `root=${shellQuote(normalizedRoot)}`,
    '[ -d "$root" ] || exit 0',
    findExpr,
    '  for child do',
    '    [ -e "$child/.git" ] || continue',
    '    branch=$(LC_ALL=C GIT_OPTIONAL_LOCKS=0 git --no-optional-locks -C "$child" symbolic-ref --short -q HEAD 2>/dev/null || LC_ALL=C GIT_OPTIONAL_LOCKS=0 git --no-optional-locks -C "$child" rev-parse --short HEAD 2>/dev/null || true)',
    '    printf "%s\\0%s\\0" "$child" "$branch"',
    '  done',
    '\' sh {} +',
  ].join('\n');

  try {
    const { stdout } = await invokeSshManaged(sshAlias, cmd, {
      runSsh,
      timeout,
      connectTimeout: 4,
    });
    const fields = String(stdout || '').split('\0');
    const found = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const repoPath = fields[i];
      const branch = fields[i + 1].trim();
      if (!repoPath || !repoPath.startsWith(normalizedRoot + '/')) continue;
      const relPath = repoPath.slice(normalizedRoot.length + 1);
      if (!relPath) continue;
      found.push({ path: repoPath, relPath, branch });
    }
    found.sort((a, b) => a.relPath.localeCompare(b.relPath));
    // Skip repos nested inside another discovered git repo (matching local scanNestedGitRepos).
    const filtered = [];
    for (const item of found) {
      if (filtered.length >= maxRepos) break;
      if (filtered.some(parent => item.path.startsWith(parent.path + '/'))) continue;
      filtered.push(item);
    }
    return filtered;
  } catch {
    return [];
  }
}

export async function testSshConnection({
  alias,
  remotePath = '',
  runSsh = defaultRunSsh,
  locale = 'zh-CN',
} = {}) {
  if (!isValidSshAlias(alias)) {
    const zh = typeof locale === 'string' && /^zh\b/i.test(locale);
    return {
      ok: false,
      code: 'invalid-alias',
      message: zh
        ? 'SSH 别名格式无效：不能以 - 开头，且只能包含字母、数字、点、下划线、连字符或 user@host。'
        : 'Invalid SSH alias: must not start with "-" and may only contain letters, digits, ".", "_", "-", or user@host.',
    };
  }
  const cleanAlias = alias.trim();
  const hasRemotePath = typeof remotePath === 'string' && remotePath.startsWith('/');
  const cmd = hasRemotePath
    ? `echo __ORCA_SSH_OK__; if [ -d ${shellQuote(remotePath)} ] && git -C ${shellQuote(remotePath)} rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo __ORCA_REPO_OK__; else echo __ORCA_REPO_MISSING__; fi`
    : 'echo __ORCA_SSH_OK__';

  try {
    const { stdout, stderr } = await invokeSshManaged(cleanAlias, cmd, {
      runSsh,
      timeout: SSH_TEST_TIMEOUT_MS,
      connectTimeout: 4,
      bypassCircuitBreaker: true,
    });
    const out = String(stdout || '');
    if (!out.includes('__ORCA_SSH_OK__')) {
      return {
        ok: false,
        ...diagnoseSshError({ stderr, message: out, alias: cleanAlias, remotePath, stage: 'connect', locale }),
      };
    }
    if (hasRemotePath && !out.includes('__ORCA_REPO_OK__')) {
      return {
        ok: false,
        ...diagnoseSshError({ remotePath, alias: cleanAlias, stage: 'repo', locale }),
      };
    }
    clearSshCircuitBreaker(cleanAlias);
    return { ok: true, alias: cleanAlias };
  } catch (error) {
    return {
      ok: false,
      ...diagnoseSshError({
        stderr: error?.stderr,
        message: error?.message,
        alias: cleanAlias,
        remotePath,
        stage: 'connect',
        locale,
      }),
    };
  }
}

export async function testAndSaveSsh({
  orca,
  envName,
  alias,
  remotePath = '',
  locale = 'zh-CN',
  runSsh = defaultRunSsh,
  onSaved,
} = {}) {
  if (!isValidHostName(envName)) {
    return { ok: false, code: 'invalid-env', message: 'Invalid environment name.' };
  }
  const testResult = await testSshConnection({ alias, remotePath, runSsh, locale });
  if (!testResult.ok) return testResult;

  const cleanEnv = envName.trim();
  const cleanAlias = alias.trim();
  let savedVia = 'settings';
  try {
    const current = await readPluginSettings(orca);
    const updated = mergeSshHostMap(current.sshHostMap, cleanEnv, cleanAlias);
    if (typeof orca?.settings?.set === 'function') {
      await orca.settings.set('sshHostMap', updated);
    } else {
      throw new Error('settings.set unavailable');
    }
  } catch {
    savedVia = 'storage';
    if (typeof orca?.storage?.set === 'function') {
      const existing = await orca.storage.get(SSH_HOST_MAP_OVERRIDES_KEY).catch(() => null);
      const next = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
      next[cleanEnv] = cleanAlias;
      await orca.storage.set(SSH_HOST_MAP_OVERRIDES_KEY, next);
    }
  }

  clearSshCircuitBreaker(cleanAlias);
  onSaved?.();
  return { ok: true, envName: cleanEnv, alias: cleanAlias, savedVia };
}

function validateRelativeRepoPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0') || /[\r\n]/.test(relPath)) {
    throw new Error('Invalid repository-relative file path.');
  }
  if (relPath.startsWith('/') || relPath.includes('\\')) {
    throw new Error('Invalid repository-relative file path.');
  }
  const segments = relPath.split('/');
  if (segments.some(seg => !seg || seg === '..' || seg === '.')) {
    throw new Error('Repository-relative path escapes checkout.');
  }
  return relPath;
}

function validateRevision(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || /^-|[:\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Invalid Git revision.');
  }
  return value;
}

function validateRefName(name, label = 'name') {
  if (typeof name !== 'string' || !name || name.startsWith('-') || /[\x00-\x1f\x7f\s~^:?*[\\]/.test(name) || name.includes('..')) {
    throw new Error(`Invalid ${label}.`);
  }
  return name;
}

function buildRemoteGitCommand(remotePath, gitArgs, sshAlias) {
  const quotedArgs = ['--no-optional-locks', '--literal-pathspecs', '-C', remotePath, ...gitArgs].map(shellQuote);
  const cachedPath = sshAlias ? getCachedRemotePath(sshAlias) : null;
  const pathPrefix = cachedPath ? `PATH=${shellQuote(cachedPath)} ` : '';
  return `LC_ALL=C GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 ${pathPrefix}git ${quotedArgs.join(' ')}`;
}

async function execRemoteGit({ sshAlias, remotePath, runSsh = defaultRunSsh, bypassCircuitBreaker = false }, gitArgs, options = {}) {
  if (!isValidSshAlias(sshAlias)) {
    throw new Error('Invalid SSH alias.');
  }
  const command = buildRemoteGitCommand(remotePath, gitArgs, sshAlias);
  return invokeSshManaged(sshAlias, command, { runSsh, bypassCircuitBreaker, ...options });
}

async function execRemoteShell({ sshAlias, runSsh = defaultRunSsh, bypassCircuitBreaker = false }, command, options = {}) {
  if (!isValidSshAlias(sshAlias)) {
    throw new Error('Invalid SSH alias.');
  }
  return invokeSshManaged(sshAlias, command, { runSsh, bypassCircuitBreaker, ...options });
}

function emptyGroups() {
  return { staged: [], unstaged: [], untracked: [], conflicts: [] };
}

function addFile(groups, status, path, originalPath) {
  const [index, working] = status;
  const file = { path, status };
  if (originalPath !== undefined) file.originalPath = originalPath;
  if (status === '??') groups.untracked.push(file);
  else if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(status)) groups.conflicts.push(file);
  else {
    if (index !== ' ') groups.staged.push({ ...file, change: index });
    if (working !== ' ') groups.unstaged.push({ ...file, change: working });
  }
}

export function parseRemotePorcelainStatus(output) {
  const groups = emptyGroups();
  const branchInfo = { branch: null, head: null, upstream: null, ahead: null, behind: null, detached: false };
  const records = String(output || '').split('\0');
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (record.startsWith('# branch.oid ')) {
      const object = record.slice(13);
      if (object !== '(initial)') branchInfo.head = object;
    } else if (record.startsWith('# branch.head ')) {
      branchInfo.branch = record.slice(14);
    } else if (record.startsWith('# branch.upstream ')) {
      branchInfo.upstream = record.slice(18);
    } else if (record.startsWith('# branch.ab ')) {
      const counts = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
      if (counts) [branchInfo.ahead, branchInfo.behind] = counts.slice(1).map(Number);
    } else if (record.startsWith('? ')) {
      addFile(groups, '??', record.slice(2));
    } else if (record[0] === '1' || record[0] === '2' || record[0] === 'u') {
      const prefixFields = { 1: 8, 2: 9, u: 10 }[record[0]];
      const prefix = record.split(' ', prefixFields);
      const path = record.slice(prefix.join(' ').length + 1);
      addFile(groups, prefix[1].replaceAll('.', ' '), path, record[0] === '2' ? records[++index] : undefined);
    }
  }
  if (branchInfo.branch === '(detached)') {
    branchInfo.detached = true;
    branchInfo.branch = 'Detached HEAD · ' + (branchInfo.head?.slice(0, 7) || 'HEAD');
  }
  return { ...branchInfo, ...groups };
}

function parseOperationMarker(stdout) {
  const line = String(stdout || '').trim();
  if (!line) return null;
  if (line === 'rebase') return 'rebase';
  if (line === 'merge') return 'merge';
  if (line === 'cherryPick') return 'cherryPick';
  return null;
}

async function getRemoteOperation(ctx) {
  const cmd = [
    `gitdir=$(${buildRemoteGitCommand(ctx.remotePath, ['rev-parse', '--absolute-git-dir'], ctx.sshAlias)}) || exit 0`,
    'if [ -e "$gitdir/rebase-merge" ] || [ -e "$gitdir/rebase-apply" ]; then echo rebase',
    'elif [ -e "$gitdir/MERGE_HEAD" ]; then echo merge',
    'elif [ -e "$gitdir/CHERRY_PICK_HEAD" ] || [ -e "$gitdir/sequencer/todo" ]; then echo cherryPick',
    'fi',
  ].join('\n');
  try {
    const { stdout } = await execRemoteShell(ctx, cmd);
    return parseOperationMarker(stdout);
  } catch {
    return null;
  }
}

export async function getRemoteStatus(ctx) {
  const uri = encodeRemoteCheckout(ctx.hostName, ctx.remotePath);
  const [statusRes, operation, remotesRes] = await Promise.all([
    execRemoteGit(ctx, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']),
    getRemoteOperation(ctx),
    execRemoteGit(ctx, ['remote']),
  ]);
  const parsed = parseRemotePorcelainStatus(statusRes.stdout);
  return {
    checkout: uri,
    contextSource: `Orca remote (${ctx.hostName})`,
    launchDirectory: ctx.remotePath,
    checkedAt: new Date().toISOString(),
    ...parsed,
    operation: operation ?? (parsed.conflicts.length ? 'conflict' : null),
    hasRemote: Boolean(String(remotesRes.stdout || '').trim()),
    hostName: ctx.hostName,
    hostKind: ctx.hostKind || 'environment',
    sshAlias: ctx.sshAlias,
    remoteReady: true,
  };
}

async function getRemoteFile(ctx, args) {
  const { path, group, mode } = args;
  if (!['staged', 'unstaged', 'untracked', 'conflicts'].includes(group) || !['source', 'diff'].includes(mode)) {
    throw new Error('Invalid file view.');
  }
  const relPath = validateRelativeRepoPath(path);
  const status = await getRemoteStatus(ctx);
  const file = status[group].find(item => item.path === relPath);
  if (!file) throw new Error(`This file is no longer in ${group} changes. Refresh the file list.`);

  if (IMAGE_EXT_RE.test(relPath)) {
    return {
      checkout: status.checkout,
      path: relPath,
      group,
      mode,
      message: buildRemoteUnsupportedMessage({ action: 'image preview', locale: ctx.locale }),
      sourceLabel: group === 'staged' ? 'Staged snapshot' : 'Working copy',
    };
  }

  let view;
  if (mode === 'source') {
    if (group === 'staged') {
      if (file.change === 'D') {
        view = { message: 'This file is deleted in the staged snapshot.' };
      } else {
        const object = `:${relPath}`;
        const { stdout: typeOut } = await execRemoteGit(ctx, ['cat-file', '-t', object]);
        if (typeOut.trim() !== 'blob') {
          view = { message: 'Git submodule. Source preview is unavailable.' };
        } else {
          const { stdout: sizeOut } = await execRemoteGit(ctx, ['cat-file', '-s', object]);
          if (Number(sizeOut.trim()) > MAX_VIEW_BYTES) {
            view = { message: 'File is larger than the 512 KB viewer limit.' };
          } else {
            const { stdout: text } = await execRemoteGit(ctx, ['show', '--no-ext-diff', '--no-textconv', object]);
            view = text.includes('\0')
              ? { message: 'Binary or non-UTF-8 file. Source preview is unavailable.' }
              : { text, sourceLabel: 'Staged snapshot' };
          }
        }
      }
    } else if (file.change === 'D') {
      view = { message: 'This file is deleted from the working copy.' };
    } else {
      const target = `${ctx.remotePath}/${relPath}`;
      const cmd = `set -e; [ -f ${shellQuote(target)} ] || { echo "__NOT_FILE__"; exit 0; }; size=$(wc -c < ${shellQuote(target)}); if [ "$size" -gt ${MAX_VIEW_BYTES} ]; then echo "__TOO_LARGE__"; else cat ${shellQuote(target)}; fi`;
      const { stdout } = await execRemoteShell(ctx, cmd);
      if (stdout.trim() === '__NOT_FILE__') view = { message: 'This entry is a directory, symbolic link, or submodule.' };
      else if (stdout.trim() === '__TOO_LARGE__') view = { message: 'File is larger than the 512 KB viewer limit.' };
      else if (stdout.includes('\0')) view = { message: 'Binary or non-UTF-8 file. Source preview is unavailable.' };
      else view = { text: stdout, sourceLabel: 'Working copy' };
    }
  } else if (group === 'untracked') {
    const target = `${ctx.remotePath}/${relPath}`;
    const cmd = `set -e; [ -f ${shellQuote(target)} ] || { echo "__NOT_FILE__"; exit 0; }; size=$(wc -c < ${shellQuote(target)}); if [ "$size" -gt ${MAX_VIEW_BYTES} ]; then echo "__TOO_LARGE__"; else cat ${shellQuote(target)}; fi`;
    const { stdout } = await execRemoteShell(ctx, cmd);
    if (stdout.trim() === '__NOT_FILE__') view = { message: 'This entry is a directory, symbolic link, or submodule.' };
    else if (stdout.trim() === '__TOO_LARGE__') view = { message: 'File is larger than the 512 KB viewer limit.' };
    else if (stdout.includes('\0')) view = { message: 'Binary or non-UTF-8 file. Source preview is unavailable.' };
    else {
      const lines = stdout.split('\n');
      if (lines.at(-1) === '') lines.pop();
      view = {
        text: lines.length ? `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => '+' + line).join('\n')}` : '',
        sourceLabel: 'New file · not tracked',
      };
    }
  } else {
    const paths = file.originalPath ? [validateRelativeRepoPath(file.originalPath), relPath] : [relPath];
    const gitArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '--unified=3'];
    if (group === 'staged') gitArgs.push('--cached');
    gitArgs.push('--', ...paths);
    const { stdout: text } = await execRemoteGit(ctx, gitArgs);
    view = Buffer.byteLength(text) > MAX_VIEW_BYTES
      ? { message: 'Diff is larger than the 512 KB viewer limit.' }
      : { text, sourceLabel: group === 'staged' ? 'HEAD → staged snapshot' : 'Staged snapshot → working copy' };
  }

  return { checkout: status.checkout, path: relPath, group, mode, ...view };
}

async function runRemotePathspecGit(ctx, gitArgs, paths) {
  const uniquePaths = [...new Set(paths.map(validateRelativeRepoPath))];
  if (!uniquePaths.length) return;
  await execRemoteGit(ctx, [...gitArgs, '--pathspec-from-file=-', '--pathspec-file-nul'], {
    input: uniquePaths.join('\0') + '\0',
  });
}

async function updateRemoteIndex(ctx, action, files) {
  const paths = files.flatMap(file => file.change === 'R' && file.originalPath
    ? [file.originalPath, file.path]
    : [file.path]);
  if (!paths.length) return;
  if (action === 'stage') {
    await runRemotePathspecGit(ctx, ['add'], paths);
    return;
  }
  let gitArgs;
  try {
    await execRemoteGit(ctx, ['rev-parse', '--verify', 'HEAD']);
    gitArgs = ['restore', '--staged'];
  } catch (error) {
    if (error.code !== 128) throw error;
    gitArgs = ['rm', '--cached', '--force'];
  }
  await runRemotePathspecGit(ctx, gitArgs, paths);
}

async function updateRemoteStaging(ctx, args) {
  const { path, group, action } = args;
  if (!['stage', 'unstage'].includes(action) || !['staged', 'unstaged', 'untracked', 'conflicts'].includes(group)) {
    throw new Error('Invalid staging request.');
  }
  const relPath = validateRelativeRepoPath(path);
  const status = await getRemoteStatus(ctx);
  const file = status[group].find(item => item.path === relPath);
  if (!file) throw new Error(`This file is no longer in ${group} changes. Refresh the file list.`);
  await updateRemoteIndex(ctx, action, [file]);
  return getRemoteStatus(ctx);
}

async function remoteGitChange(ctx, args) {
  const { path, group, action, confirmed } = args;
  if (!['stage', 'unstage', 'discard'].includes(action)) {
    throw new Error(buildRemoteUnsupportedMessage({ action: `git_change:${action}`, locale: ctx.locale }));
  }
  const status = await getRemoteStatus(ctx);
  const targetGroups = group
    ? [group]
    : action === 'stage' ? ['unstaged', 'untracked', 'conflicts']
      : action === 'unstage' ? ['staged']
        : ['unstaged'];
  const files = targetGroups.flatMap(g => status[g] || [])
    .filter(file => path === undefined || file.path === validateRelativeRepoPath(path));
  if (!files.length) return status;

  if (action === 'stage' || action === 'unstage') {
    await updateRemoteIndex(ctx, action, files);
    return getRemoteStatus(ctx);
  }

  if (confirmed !== true) throw new Error('Confirm this change before continuing.');
  if (group === 'untracked') {
    throw new Error(buildRemoteUnsupportedMessage({ action: 'discard untracked', locale: ctx.locale }));
  }
  await runRemotePathspecGit(ctx, ['checkout', '--'], files.map(file => file.path));
  return getRemoteStatus(ctx);
}

async function remoteGitCommit(ctx, args) {
  const { action, message, signed, signoff, noVerify, all, confirmed } = args;
  if (action === 'undoCommit') {
    throw new Error(buildRemoteUnsupportedMessage({ action: 'undoCommit', locale: ctx.locale }));
  }
  if (!['commit', 'commitAll', 'amend', 'commitEmpty'].includes(action)) {
    throw new Error('Invalid commit request.');
  }
  if (action === 'amend' && confirmed !== true) throw new Error('Confirm this commit action before continuing.');
  if (action !== 'amend' && !String(message || '').trim()) throw new Error('Enter a commit message.');

  const status = await getRemoteStatus(ctx);
  if (status.conflicts.length) throw new Error('Resolve conflicts before committing.');
  if (action === 'commitAll' || all) {
    await execRemoteGit(ctx, ['add', '--all'], { timeout: 60000 });
  }
  const gitArgs = ['commit'];
  if (action === 'amend') gitArgs.push('--amend');
  if (action === 'commitEmpty') gitArgs.push('--only', '--allow-empty');
  if (signed !== undefined) gitArgs.push(signed ? '--gpg-sign' : '--no-gpg-sign');
  if (signoff) gitArgs.push('--signoff');
  if (noVerify) gitArgs.push('--no-verify');
  if (String(message || '').trim()) gitArgs.push('--file=-');
  else if (action === 'amend') gitArgs.push('--no-edit');

  await execRemoteGit(ctx, gitArgs, { input: message, timeout: 60000 });
  return getRemoteStatus(ctx);
}

function parseRemoteLog(output) {
  const fields = String(output || '').split('\0');
  const commits = [];
  for (let index = 0; index + 5 < fields.length; index += 5) {
    const [id, parentIds, author, date, subject] = fields.slice(index, index + 5);
    commits.push({
      id,
      parents: parentIds ? parentIds.split(' ') : [],
      author: author.slice(0, 512),
      date,
      subject: subject.slice(0, 4096),
      refs: [],
      relation: 'other',
    });
  }
  return commits;
}

async function getRemoteHistory(ctx, args) {
  const limit = Math.min(Math.max(Number.isInteger(args.limit) ? args.limit : 50, 1), 100);
  const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
  const status = await getRemoteStatus(ctx);

  const [refsRes, logRes] = await Promise.all([
    execRemoteGit(ctx, ['show-ref', '--dereference']).catch(err => (err.code === 1 ? { stdout: '' } : Promise.reject(err))),
    status.head
      ? execRemoteGit(ctx, [
        'log', '--no-show-signature', '--no-notes', '--no-ext-diff', '--no-textconv', '--no-color',
        '--encoding=UTF-8', '--topo-order', '-z', `--format=${METADATA_FORMAT}`,
        `--max-count=${limit + 1}`, `--skip=${offset}`,
        ...(args.scope === 'all' ? ['--all'] : args.ref ? [validateRevision(args.ref)] : ['HEAD']),
        ...(args.path ? ['--follow', '--', validateRelativeRepoPath(args.path)] : []),
      ])
      : Promise.resolve({ stdout: '' }),
  ]);

  const commits = parseRemoteLog(logRes.stdout);
  const nextOffset = commits.length > limit ? offset + limit : null;
  commits.length = Math.min(commits.length, limit);

  const byId = new Map(commits.map(commit => [commit.id, commit]));
  if (status.head && byId.has(status.head)) {
    byId.get(status.head).refs.push({ name: 'HEAD', kind: 'head', ref: 'HEAD' });
  }
  for (const line of String(refsRes.stdout || '').split('\n')) {
    const [id, fullName] = line.split(' ');
    if (!fullName || !OBJECT_ID_RE.test(id)) continue;
    const ref = fullName.replace(/\^\{\}$/, '');
    const match = REF_NAME_RE.exec(ref);
    if (!match) continue;
    const commit = byId.get(id);
    if (commit && commit.refs.length < 64) {
      commit.refs.push({ name: match[2], kind: REF_KINDS[match[1]], ref });
    }
  }

  return {
    commits,
    ahead: status.ahead ?? 0,
    behind: status.behind ?? 0,
    base: null,
    head: status.head,
    upstream: status.upstream,
    nextOffset,
    cursor: null,
  };
}

async function getRemoteHistoryDetail(ctx, args) {
  const commit = validateRevision(args.commit);
  const relPath = args.path ? validateRelativeRepoPath(args.path) : undefined;
  const { stdout } = await execRemoteGit(ctx, [
    'show', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames',
    '--format=%B', '--name-status', '-z', commit, '--', ...(relPath ? [relPath] : []),
  ]);
  const firstNul = stdout.indexOf('\0');
  const message = firstNul === -1 ? stdout.trim() : stdout.slice(0, firstNul).trim();
  const rest = firstNul === -1 ? '' : stdout.slice(firstNul);
  const fields = rest.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++][0];
    const first = fields[i++];
    if (!first) break;
    if (status === 'R' || status === 'C') {
      const next = fields[i++];
      if (next) files.push({ path: next, originalPath: first, status });
    } else {
      files.push({ path: first, status });
    }
  }
  const result = { commit, message, files };
  if (relPath) {
    const diffRes = await execRemoteGit(ctx, [
      'show', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames',
      '--format=', '--patch', '--unified=3', commit, '--', relPath,
    ]);
    result.diff = diffRes.stdout.slice(0, MAX_VIEW_BYTES);
  }
  return result;
}

async function getRemoteHistoryStats(ctx, args) {
  const commit = validateRevision(args.commit);
  const { stdout } = await execRemoteGit(ctx, [
    'show', '--no-ext-diff', '--no-textconv', '--no-color', '--numstat', '--format=%b%x00', commit, '--',
  ]);
  const nulIdx = stdout.indexOf('\0');
  const message = nulIdx === -1 ? '' : stdout.slice(0, nulIdx).trim();
  const lines = (nulIdx === -1 ? stdout : stdout.slice(nulIdx + 1)).split('\n').filter(Boolean);
  let additions = 0;
  let deletions = 0;
  let binaryFiles = 0;
  let filesChanged = 0;
  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    filesChanged++;
    if (parts[0] === '-' || parts[1] === '-') binaryFiles++;
    else {
      additions += Number(parts[0]) || 0;
      deletions += Number(parts[1]) || 0;
    }
  }
  return { additions, deletions, binaryFiles, filesChanged, message };
}

async function listRemoteRefs(ctx, prefix, fields) {
  const format = fields.map(field => `%(${field})`).join('%00');
  const { stdout } = await execRemoteGit(ctx, ['for-each-ref', `--format=${format}`, prefix]);
  return String(stdout || '').split('\n').filter(Boolean).map(line => line.split('\0'));
}

async function getRemoteReferences(ctx, args = {}) {
  const [branchRows, remoteNamesRes, tagRows, stashRes, worktreeRes] = await Promise.all([
    listRemoteRefs(ctx, 'refs/heads/', ['refname', 'objectname', 'HEAD', 'upstream:short', 'upstream:remotename', 'upstream:remoteref', 'upstream:track', 'subject']),
    execRemoteGit(ctx, ['remote']),
    listRemoteRefs(ctx, 'refs/tags/', ['refname', 'objectname', 'subject']),
    execRemoteGit(ctx, ['stash', 'list', '--format=%gd%x00%H%x00%gs']),
    execRemoteGit(ctx, ['worktree', 'list', '--porcelain', '-z']),
  ]);

  const branches = branchRows.map(([ref, head, current, upstream, remote, remoteRef, track, subject]) => ({
    name: ref.slice('refs/heads/'.length),
    ref,
    head,
    current: current === '*',
    upstream: upstream || null,
    remote: remote || null,
    remoteRef: remoteRef || null,
    ahead: upstream && track !== '[gone]' ? Number(/ahead (\d+)/.exec(track)?.[1] || 0) : null,
    behind: upstream && track !== '[gone]' ? Number(/behind (\d+)/.exec(track)?.[1] || 0) : null,
    subject,
  }));

  const remoteNames = String(remoteNamesRes.stdout || '').split('\n').filter(Boolean);
  const remotes = await Promise.all(remoteNames.map(async name => {
    const [fetchRes, pushRes] = await Promise.all([
      execRemoteGit(ctx, ['remote', 'get-url', '--', name]).catch(() => ({ stdout: '' })),
      execRemoteGit(ctx, ['remote', 'get-url', '--push', '--', name]).catch(() => ({ stdout: '' })),
    ]);
    return {
      name,
      fetchUrl: String(fetchRes.stdout || '').trim(),
      pushUrl: String(pushRes.stdout || '').trim(),
    };
  }));

  const remoteBranchRows = await listRemoteRefs(ctx, 'refs/remotes/', ['refname', 'objectname', 'symref', 'subject']);
  const sortedRemoteNames = remotes.map(remote => remote.name).sort((a, b) => b.length - a.length);
  const remoteBranches = remoteBranchRows
    .filter(([, , symbolic]) => args.includeSymbolic || !symbolic)
    .map(([ref, head, , subject]) => {
      const name = ref.slice('refs/remotes/'.length);
      const remote = sortedRemoteNames.find(value => name.startsWith(value + '/')) || null;
      return { name, ref, head, remote, branch: remote ? name.slice(remote.length + 1) : null, subject };
    });

  const tags = tagRows.map(([ref, head, subject]) => ({
    name: ref.slice('refs/tags/'.length),
    ref,
    head,
    subject,
  }));

  const stashes = String(stashRes.stdout || '').split('\n').filter(Boolean).map(line => {
    const [ref, head, subject] = line.split('\0');
    return { name: ref, ref, head, subject };
  });

  const worktrees = String(worktreeRes.stdout || '').split('\0\0').filter(Boolean).map((record, index) => {
    const fields = new Map(record.split('\0').map(field => {
      const space = field.indexOf(' ');
      return space < 0 ? [field, ''] : [field.slice(0, space), field.slice(space + 1)];
    }));
    const rawPath = fields.get('worktree');
    return {
      path: rawPath ? encodeRemoteCheckout(ctx.hostName, rawPath) : '',
      branch: fields.get('branch')?.slice('refs/heads/'.length) || null,
      head: fields.get('HEAD') || null,
      detached: fields.has('detached'),
      locked: fields.has('locked'),
      prunable: fields.has('prunable'),
      bare: fields.has('bare'),
      main: index === 0,
    };
  });

  return { branches, remoteBranches, remotes, tags, stashes, worktrees };
}

async function runRemoteOperation(ctx, args) {
  const { action } = args;
  if (UNSUPPORTED_OPERATION_ACTIONS.has(action)) {
    throw new Error(buildRemoteUnsupportedMessage({ action, locale: ctx.locale }));
  }

  let message = '';
  const run = async (gitArgs, timeout = 60000) => {
    const res = await execRemoteGit(ctx, gitArgs, { timeout });
    message = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
  };

  switch (action) {
    case 'fetch':
      await run(['fetch', '--all', ...(args.prune ? ['--prune'] : [])]);
      break;
    case 'pull':
      await run(['pull', '--ff-only']);
      break;
    case 'pullMerge':
      await run(['pull', '--no-rebase']);
      break;
    case 'pullRebase':
      await run(['pull', '--rebase']);
      break;
    case 'push':
      await run(['push', ...(args.followTags ? ['--follow-tags'] : [])]);
      break;
    case 'publish': {
      const remote = validateRefName(args.remote || 'origin', 'remote');
      const status = await getRemoteStatus(ctx);
      if (!status.branch || status.detached) throw new Error('Switch to a local branch before publishing.');
      await run(['push', '--set-upstream', remote, '--', status.branch]);
      break;
    }
    case 'sync':
      await run(['pull', '--ff-only']);
      await run(['push']);
      break;
    case 'syncRebase':
      await run(['pull', '--rebase']);
      await run(['push']);
      break;
    case 'switchBranch': {
      const name = validateRefName(args.name, 'branch name');
      await run(['checkout', name]);
      break;
    }
    case 'createBranch': {
      const name = validateRefName(args.name, 'branch name');
      const startPoint = args.startPoint ? [validateRevision(args.startPoint)] : [];
      await run(args.checkout === false ? ['branch', name, ...startPoint] : ['checkout', '-b', name, ...startPoint]);
      break;
    }
    case 'checkoutDetached': {
      const ref = validateRevision(args.ref);
      await run(['checkout', '--detach', ref]);
      break;
    }
    case 'deleteBranch': {
      if (args.confirmed !== true) throw new Error('Confirm this operation before continuing.');
      const name = validateRefName(args.name, 'branch name');
      await run(['branch', args.force ? '-D' : '-d', name]);
      break;
    }
    case 'renameBranch': {
      const oldName = validateRefName(args.name, 'branch name');
      const newName = validateRefName(args.newName, 'new branch name');
      await run(['branch', '-m', oldName, newName]);
      break;
    }
    case 'stashPush': {
      const gitArgs = ['stash', 'push'];
      if (args.includeUntracked) gitArgs.push('--include-untracked');
      if (args.message) gitArgs.push('-m', String(args.message));
      await run(gitArgs);
      break;
    }
    case 'stashApply': {
      const ref = validateRevision(args.ref || 'stash@{0}');
      await run(['stash', 'apply', ref]);
      break;
    }
    case 'stashPop': {
      const ref = validateRevision(args.ref || 'stash@{0}');
      await run(['stash', 'pop', ref]);
      break;
    }
    case 'stashDrop': {
      if (args.confirmed !== true) throw new Error('Confirm this operation before continuing.');
      const ref = validateRevision(args.ref);
      await run(['stash', 'drop', ref]);
      break;
    }
    default:
      throw new Error(buildRemoteUnsupportedMessage({ action, locale: ctx.locale }));
  }

  const status = await getRemoteStatus(ctx);
  return { ...status, ...(message ? { message } : {}) };
}

export async function handleRemoteToolCall({
  name,
  args = {},
  remote,
  sshAlias,
  hostKind = 'environment',
  locale = 'zh-CN',
  runSsh = defaultRunSsh,
  bypassCircuitBreaker = false,
}) {
  if (name === 'desktop_pick_checkout' || name === 'desktop_file_action') {
    throw new Error(buildRemoteUnsupportedMessage({ action: name, locale }));
  }
  if (!sshAlias) {
    throw new Error(buildMissingSshAliasMessage({
      hostName: remote.hostName,
      remotePath: remote.remotePath,
      locale,
    }));
  }

  const ctx = {
    hostName: remote.hostName,
    hostKind,
    remotePath: remote.remotePath,
    sshAlias,
    locale,
    runSsh,
    bypassCircuitBreaker,
  };

  switch (name) {
    case 'source_control_panel':
    case 'git_status':
      return getRemoteStatus(ctx);
    case 'git_file':
      return getRemoteFile(ctx, args);
    case 'git_staging':
      return updateRemoteStaging(ctx, args);
    case 'git_change':
      return remoteGitChange(ctx, args);
    case 'git_commit':
      return remoteGitCommit(ctx, args);
    case 'git_history':
      return getRemoteHistory(ctx, args);
    case 'git_history_detail':
      return getRemoteHistoryDetail(ctx, args);
    case 'git_history_stats':
      return getRemoteHistoryStats(ctx, args);
    case 'git_references':
      return getRemoteReferences(ctx, args);
    case 'git_operation':
      return runRemoteOperation(ctx, args);
    default:
      throw new Error(buildRemoteUnsupportedMessage({ action: name, locale }));
  }
}
