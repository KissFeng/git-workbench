// Orca multi-host workspace and project discovery adapter for Git Workbench.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { createLastingCache } from './lasting-cache.mjs';
import {
  encodeRemoteCheckout,
  parseSshHostMap,
  readPluginSettings,
  readSshConfigEntries,
  resolveAutoSshAlias,
} from './remote-config.mjs';
import {
  clearEnvironmentEndpointsCache,
  clearSshGCache,
  listEnvironmentMatchInfos,
  resolveSshConfigDetails,
  scanRemoteNestedGitRepos,
} from './remote-git.mjs';

export const RECENT_CHECKOUTS_KEY = 'recentCheckouts';
export const PROJECTS_SNAPSHOT_KEY = 'projectsSnapshot';
const MAX_RECENT_CHECKOUTS = 50;
const REMOTE_CACHE_TTL_MS = 45_000;
const LASTING_DISCOVERY_TTL_MS = 60_000;
const DEFAULT_CLI_TIMEOUT_MS = 6_000;
const DEFAULT_NESTED_MAX_DEPTH = 2;
const DEFAULT_NESTED_MAX_REPOS = 50;
const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  'vendor',
  '.next',
  '.cache',
  '.turbo',
  '.output',
  '.nuxt',
  '.orca',
  '.pytest_cache',
  '.mypy_cache',
]);

let hostListCaches = new Map();
let envDiscoveryCaches = new Map();
let remoteNestedCaches = new Map();
let snapshotCache = { timestamp: 0, settingsKey: '', data: null };
let backgroundRefreshPromise = null;

export function clearRemoteDiscoveryCache() {
  for (const cache of hostListCaches.values()) cache.clear();
  hostListCaches.clear();
  for (const pair of envDiscoveryCaches.values()) {
    pair.repoCache.clear();
    pair.wtCache.clear();
  }
  envDiscoveryCaches.clear();
  for (const cache of remoteNestedCaches.values()) cache.clear();
  remoteNestedCaches.clear();
  clearEnvironmentEndpointsCache();
  clearSshGCache();
  snapshotCache = { timestamp: 0, settingsKey: '', data: null };
}

function getRemoteNestedCache(sshAlias, folderPath, runSsh) {
  const key = `${sshAlias}::${folderPath}`;
  let cache = remoteNestedCaches.get(key);
  if (!cache || runSsh) {
    cache = createLastingCache(LASTING_DISCOVERY_TTL_MS, () =>
      scanRemoteNestedGitRepos({ sshAlias, folderPath, ...(runSsh ? { runSsh } : {}) }),
    );
    if (!runSsh) remoteNestedCaches.set(key, cache);
  }
  return cache;
}

function getHostListCache(orcaCli, runCli, timeoutMs) {
  let cache = hostListCaches.get(orcaCli);
  if (!cache || runCli !== defaultRunCli) {
    cache = createLastingCache(LASTING_DISCOVERY_TTL_MS, async () => {
      const { stdout } = await runCli(orcaCli, ['host', 'list', '--json'], { timeout: timeoutMs });
      const parsed = parseJsonSafe(stdout);
      const list = parsed?.result?.hosts ?? parsed?.hosts;
      return Array.isArray(list) ? list : [];
    });
    if (runCli === defaultRunCli) hostListCaches.set(orcaCli, cache);
  }
  return cache;
}

function getEnvCaches(orcaCli, envName, runCli, timeoutMs) {
  const key = `${orcaCli}::${envName}`;
  let pair = envDiscoveryCaches.get(key);
  if (!pair || runCli !== defaultRunCli) {
    pair = {
      repoCache: createLastingCache(LASTING_DISCOVERY_TTL_MS, async () => {
        const { stdout } = await runCli(orcaCli, ['repo', 'list', '--environment', envName, '--json'], { timeout: timeoutMs });
        const parsed = parseJsonSafe(stdout);
        return Array.isArray(parsed?.result?.repos) ? parsed.result.repos : [];
      }),
      wtCache: createLastingCache(LASTING_DISCOVERY_TTL_MS, async () => {
        const { stdout } = await runCli(orcaCli, ['worktree', 'ps', '--environment', envName, '--json'], { timeout: timeoutMs });
        const parsed = parseJsonSafe(stdout);
        return Array.isArray(parsed?.result?.worktrees) ? parsed.result.worktrees : [];
      }),
    };
    if (runCli === defaultRunCli) envDiscoveryCaches.set(key, pair);
  }
  return pair;
}

export async function readProjectsSnapshot(storage) {
  if (snapshotCache.data) return snapshotCache.data;
  if (!storage?.get) return null;
  try {
    const raw = await storage.get(PROJECTS_SNAPSHOT_KEY);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!Array.isArray(raw.projects)) return null;
    return raw;
  } catch {
    return null;
  }
}

export async function writeProjectsSnapshot(storage, payload, settingsKey = '') {
  const snapshot = {
    projects: payload.projects,
    hosts: payload.hosts,
    homeDirectory: payload.homeDirectory,
    discovery: payload.discovery,
    updatedAt: Date.now(),
  };
  snapshotCache = { timestamp: snapshot.updatedAt, settingsKey, data: snapshot };
  if (!storage?.set) return snapshot;
  try {
    await storage.set(PROJECTS_SNAPSHOT_KEY, snapshot);
  } catch {
    /* Non-fatal: snapshot persistence is best-effort. */
  }
  return snapshot;
}

export function isLocalHost(hostId) {
  return !hostId || hostId === 'local';
}

function isAbsoluteString(value) {
  return typeof value === 'string' && value.length > 0 && isAbsolute(value);
}

function stripHeadsPrefix(branch) {
  if (typeof branch !== 'string') return '';
  return branch.replace(/^refs\/heads\//, '').trim();
}

function defaultRunCli(command, args, { timeout = DEFAULT_CLI_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function readRecentCheckouts(storage) {
  if (!storage?.get) return [];
  try {
    const raw = await storage.get(RECENT_CHECKOUTS_KEY);
    return Array.isArray(raw) ? raw.filter(isAbsoluteString) : [];
  } catch {
    return [];
  }
}

export async function rememberCheckout(storage, repoPath) {
  if (!storage?.set || !isAbsoluteString(repoPath)) return;
  try {
    const existing = await readRecentCheckouts(storage);
    const next = [repoPath, ...existing.filter(item => item !== repoPath)].slice(0, MAX_RECENT_CHECKOUTS);
    await storage.set(RECENT_CHECKOUTS_KEY, next);
  } catch {
    /* Non-fatal: history persistence is best-effort. */
  }
}

async function readHostContext(orca) {
  if (!orca?.host?.call) return null;
  if (typeof orca.host.has === 'function' && !orca.host.has('workspace.readContext')) return null;
  try {
    return await orca.host.call('workspace.readContext', {});
  } catch {
    return null;
  }
}

async function listHostWorkspaces(orca) {
  if (!orca?.host?.call) return null;
  if (typeof orca.host.has === 'function' && !orca.host.has('workspace.list')) return null;
  try {
    return await orca.host.call('workspace.list', {});
  } catch {
    return null;
  }
}

async function listHostProjects(orca) {
  if (!orca?.host?.call) return null;
  if (typeof orca.host.has === 'function' && !orca.host.has('project.list')) return null;
  try {
    return await orca.host.call('project.list', {});
  } catch {
    return null;
  }
}

export async function readOrcaWorkspaceState(orca, contextOverride = undefined) {
  const [context, workspaceResult, projectResult] = await Promise.all([
    contextOverride !== undefined
      ? Promise.resolve(contextOverride)
      : readHostContext(orca),
    listHostWorkspaces(orca),
    listHostProjects(orca),
  ]);

  const workspaces = Array.isArray(workspaceResult?.workspaces)
    ? workspaceResult.workspaces.filter(item => item && isAbsoluteString(item.path))
    : [];
  const projects = Array.isArray(projectResult?.projects)
    ? projectResult.projects.filter(item => item && isAbsoluteString(item.path))
    : [];

  return {
    context: context && typeof context === 'object' ? context : null,
    workspaces,
    projects,
  };
}

export function matchActiveWorkspace(workspaces, context, hintWorkspaceId = '') {
  if (!Array.isArray(workspaces) || !workspaces.length) return null;
  const targetId = (typeof hintWorkspaceId === 'string' && hintWorkspaceId) || context?.workspaceId || '';
  if (targetId) {
    const byId = workspaces.find(item => item.id === targetId);
    if (byId) return byId;
    if (isAbsoluteString(targetId)) {
      const byPath = workspaces.find(item => item.path === targetId);
      if (byPath) return byPath;
    }
  }
  if (context?.displayName) {
    const byNameAndBranch = workspaces.find(
      item => item.name === context.displayName && (!context.branch || item.branch === context.branch),
    );
    if (byNameAndBranch) return byNameAndBranch;
    const byName = workspaces.find(item => item.name === context.displayName);
    if (byName) return byName;
  }
  return null;
}

export async function resolveActiveWorkspaceSummary(orca, { contextOverride = undefined, hintWorkspaceId = '' } = {}) {
  const { context, workspaces } = await readOrcaWorkspaceState(orca, contextOverride);
  const active = matchActiveWorkspace(workspaces, context, hintWorkspaceId);
  if (!active && !context) return null;
  const local = isLocalHost(active?.hostId);
  return {
    workspaceId: active?.id || context?.workspaceId || null,
    projectId: active?.projectId || null,
    path: active?.path || null,
    hostId: active?.hostId || 'local',
    isLocal: local,
    branch: active?.branch || context?.branch || null,
    displayName: active?.name || context?.displayName || null,
  };
}

async function hasGitMarker(dirPath) {
  try {
    const info = await stat(join(dirPath, '.git'));
    return info.isDirectory() || info.isFile();
  } catch {
    return false;
  }
}

export async function scanNestedGitRepos(folderPath, {
  maxDepth = DEFAULT_NESTED_MAX_DEPTH,
  maxRepos = DEFAULT_NESTED_MAX_REPOS,
  skipDirs = SKIP_SCAN_DIRS,
} = {}) {
  if (!isAbsoluteString(folderPath) || !existsSync(folderPath)) return [];
  const results = [];
  const seenRealPaths = new Set();
  const rootName = basename(folderPath);

  async function walk(currentDir, depth) {
    if (results.length >= maxRepos || depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxRepos) return;
      if (!entry.isDirectory()) continue;
      if (skipDirs.has(entry.name) || entry.name.startsWith('.')) continue;

      const childPath = join(currentDir, entry.name);
      if (await hasGitMarker(childPath)) {
        try {
          const canonical = await realpath(childPath);
          if (!seenRealPaths.has(canonical)) {
            seenRealPaths.add(canonical);
            const rel = relative(folderPath, childPath).split(sep).join('/');
            results.push({
              path: childPath,
              canonicalPath: canonical,
              folderName: rootName,
              folderPath,
              relPath: rel || entry.name,
              shortName: entry.name,
              label: `${rootName}/${rel || entry.name}`,
            });
          }
        } catch {
          /* Skip unreadable directories. */
        }
        continue;
      }

      if (depth < maxDepth) {
        await walk(childPath, depth + 1);
      }
    }
  }

  await walk(folderPath, 1);
  return results;
}

async function resolveLocalRepo(candidate, git) {
  try {
    const topLevel = (await git(candidate.path, 'rev-parse', '--show-toplevel')).trim();
    const raw = await git(topLevel, 'worktree', 'list', '--porcelain', '-z');
    const checkouts = [];
    let checkout;
    for (const field of raw.split('\0')) {
      if (field.startsWith('worktree ')) {
        checkout = {
          path: field.slice(9),
          branch: 'Detached HEAD',
          hostName: 'local',
          hostKind: 'local',
          sshAlias: null,
          remoteReady: true,
          sshReady: true,
        };
        checkouts.push(checkout);
      } else if (checkout && field.startsWith('branch ')) {
        checkout.branch = stripHeadsPrefix(field.slice(7));
      } else if (checkout && field.startsWith('prunable')) {
        checkout.prunable = true;
      }
    }
    const activeCheckouts = checkouts.filter(item => !item.prunable);
    const mainCheckout = activeCheckouts[0]?.path || topLevel;
    const name = candidate.label || candidate.projectName || basename(mainCheckout);
    const shortName = candidate.shortName || candidate.projectName || basename(mainCheckout);
    return {
      projectId: candidate.projectId || mainCheckout,
      projectName: name,
      shortName,
      label: name,
      path: mainCheckout,
      hostName: 'local',
      hostKind: 'local',
      sshAlias: null,
      remoteReady: true,
      sshReady: true,
      folderGroup: candidate.folderGroup || null,
      folderPath: candidate.folderPath || null,
      relPath: candidate.relPath || null,
      checkouts: activeCheckouts,
    };
  } catch {
    return null;
  }
}

export async function discoverRemoteHostsAndRepos({
  orcaCli = process.env.ORCA_CLI_COMMAND || 'orca',
  runCli = defaultRunCli,
  runSsh,
  timeoutMs = DEFAULT_CLI_TIMEOUT_MS,
  sshHostMap = new Map(),
  sshConfigEntries = [],
  sshGByAlias = new Map(),
  envMatchInfos = new Map(),
  scanNestedRepos = true,
  forceRefresh = false,
} = {}) {
  let hostRows = [];
  try {
    const hostCache = getHostListCache(orcaCli, runCli, timeoutMs);
    hostRows = await hostCache.get({ force: forceRefresh });
  } catch {
    return { hosts: [], projects: [], warning: null };
  }

  const remoteHosts = hostRows
    .filter(host => host && (host.kind === 'environment' || host.kind === 'ssh') && typeof host.name === 'string' && host.name)
    .map(host => {
      const resolved = resolveAutoSshAlias({
        envName: host.name,
        envInfo: envMatchInfos.get(host.name) || null,
        entries: sshConfigEntries,
        sshGByAlias,
        explicitMap: sshHostMap,
      });
      return {
        id: host.id || host.name,
        name: host.name,
        kind: host.kind,
        platform: host.platform || null,
        connected: typeof host.connected === 'boolean' ? host.connected : null,
        sshAlias: resolved.alias,
        sshSource: resolved.source,
        remoteReady: Boolean(resolved.alias),
      };
    });

  const envHosts = remoteHosts.filter(host => host.kind === 'environment');
  const envResults = await Promise.allSettled(envHosts.map(async host => {
    const { repoCache, wtCache } = getEnvCaches(orcaCli, host.name, runCli, timeoutMs);
    const [reposRes, wtRes] = await Promise.allSettled([
      repoCache.get({ force: forceRefresh }),
      wtCache.get({ force: forceRefresh }),
    ]);

    const repoRows = reposRes.status === 'fulfilled' && Array.isArray(reposRes.value) ? reposRes.value : [];
    const wtRows = wtRes.status === 'fulfilled' && Array.isArray(wtRes.value) ? wtRes.value : [];

    const repoMap = new Map();
    const repoNameToKey = new Map();
    const folderRepoIds = new Set();
    const folderRepoPaths = new Set();
    const folderRepoNames = new Set();
    const remoteFolders = [];

    for (const repo of repoRows) {
      if (!repo || typeof repo.path !== 'string' || !repo.path.startsWith('/')) continue;
      if (repo.kind === 'folder') {
        if (repo.id) folderRepoIds.add(repo.id);
        folderRepoPaths.add(repo.path);
        const folderName = repo.displayName || basename(repo.path);
        if (folderName) folderRepoNames.add(folderName);
        remoteFolders.push({ path: repo.path, name: folderName });
        continue;
      }
      const uri = encodeRemoteCheckout(host.name, repo.path);
      const repoName = repo.displayName || basename(repo.path);
      const label = `[${host.name}] ${repoName}`;
      const project = {
        projectId: `env:${host.name}:${repo.id || repo.path}`,
        projectName: label,
        shortName: repoName,
        label,
        path: uri,
        hostName: host.name,
        hostKind: 'environment',
        sshAlias: host.sshAlias,
        sshSource: host.sshSource,
        remoteReady: host.remoteReady,
        sshReady: host.remoteReady,
        folderGroup: null,
        checkouts: [],
      };
      repoMap.set(uri, project);
      repoNameToKey.set(repoName, uri);
    }

    for (const wt of wtRows) {
      if (!wt || wt.isArchived || wt.workspaceKind !== 'git' || typeof wt.path !== 'string' || !wt.path.startsWith('/')) {
        continue;
      }
      // Orca's `worktree ps` can report `workspaceKind: "git"` even for `kind: "folder"` repos.
      if (
        (wt.repoId && folderRepoIds.has(wt.repoId))
        || folderRepoPaths.has(wt.path)
        || (!wt.repoId && wt.repo && folderRepoNames.has(wt.repo))
      ) {
        continue;
      }
      const wtUri = encodeRemoteCheckout(host.name, wt.path);
      const branch = stripHeadsPrefix(wt.branch) || wt.displayName || 'HEAD';
      const checkout = {
        path: wtUri,
        branch,
        hostName: host.name,
        hostKind: 'environment',
        sshAlias: host.sshAlias,
        sshSource: host.sshSource,
        remoteReady: host.remoteReady,
        sshReady: host.remoteReady,
      };

      const targetKey = repoMap.has(wtUri)
        ? wtUri
        : (wt.repo && repoNameToKey.has(wt.repo) ? repoNameToKey.get(wt.repo) : null);

      if (targetKey) {
        const project = repoMap.get(targetKey);
        if (!project.checkouts.some(item => item.path === wtUri)) {
          project.checkouts.push(checkout);
        }
      } else {
        const repoName = wt.repo || basename(wt.path);
        const label = `[${host.name}] ${repoName}`;
        const project = {
          projectId: `env:${host.name}:${wt.repoId || wt.path}`,
          projectName: label,
          shortName: repoName,
          label,
          path: wtUri,
          hostName: host.name,
          hostKind: 'environment',
          sshAlias: host.sshAlias,
          sshSource: host.sshSource,
          remoteReady: host.remoteReady,
          sshReady: host.remoteReady,
          folderGroup: null,
          checkouts: [checkout],
        };
        repoMap.set(wtUri, project);
        if (wt.repo) repoNameToKey.set(wt.repo, wtUri);
      }
    }

    // Discover nested Git repos inside remote folder workspaces when SSH is already ready.
    if (scanNestedRepos && host.sshAlias && remoteFolders.length) {
      const nestedGroups = await Promise.allSettled(
        remoteFolders.map(async folder => ({
          folder,
          repos: await getRemoteNestedCache(host.sshAlias, folder.path, runSsh).get({ force: forceRefresh }),
        })),
      );
      for (const settled of nestedGroups) {
        if (settled.status !== 'fulfilled') continue;
        const { folder, repos } = settled.value;
        for (const nested of Array.isArray(repos) ? repos : []) {
          const uri = encodeRemoteCheckout(host.name, nested.path);
          if (repoMap.has(uri)) continue;
          const label = `[${host.name}] ${folder.name}/${nested.relPath}`;
          repoMap.set(uri, {
            projectId: `env:${host.name}:nested:${nested.path}`,
            projectName: label,
            shortName: nested.relPath,
            label,
            path: uri,
            hostName: host.name,
            hostKind: 'environment',
            sshAlias: host.sshAlias,
            sshSource: host.sshSource,
            remoteReady: host.remoteReady,
            sshReady: host.remoteReady,
            folderGroup: folder.name,
            folderPath: folder.path,
            relPath: nested.relPath,
            checkouts: [{
              path: uri,
              branch: nested.branch || '',
              hostName: host.name,
              hostKind: 'environment',
              sshAlias: host.sshAlias,
              sshSource: host.sshSource,
              remoteReady: host.remoteReady,
              sshReady: host.remoteReady,
            }],
          });
        }
      }
    }

    for (const project of repoMap.values()) {
      if (!project.checkouts.length) {
        project.checkouts.push({
          path: project.path,
          branch: '',
          hostName: host.name,
          hostKind: 'environment',
          sshAlias: host.sshAlias,
          sshSource: host.sshSource,
          remoteReady: host.remoteReady,
          sshReady: host.remoteReady,
        });
      }
    }

    return [...repoMap.values()];
  }));

  const remoteProjects = [];
  for (const settled of envResults) {
    if (settled.status === 'fulfilled') remoteProjects.push(...settled.value);
  }

  return { hosts: remoteHosts, projects: remoteProjects, warning: null };
}

export async function listOrcaProjects(orca, {
  git,
  forceRefresh = false,
  orcaCli = process.env.ORCA_CLI_COMMAND || 'orca',
  runCli = defaultRunCli,
  runSsh,
  runSshG,
  sshConfigPath,
  settingsOverride,
  onUpdate,
  waitForBackground = false,
} = {}) {
  const [settings, { entries: sshConfigEntries }] = await Promise.all([
    settingsOverride ? Promise.resolve(settingsOverride) : readPluginSettings(orca),
    readSshConfigEntries(sshConfigPath),
  ]);
  const { map: sshHostMap } = parseSshHostMap(settings.sshHostMap);
  const sshConfigAliases = sshConfigEntries.map(entry => entry.alias);
  const settingsKey = JSON.stringify([
    orcaCli,
    settings.remoteDiscovery,
    settings.scanNestedRepos,
    [...sshHostMap.entries()].sort(),
    [...sshConfigAliases].sort(),
  ]);

  const loadRemoteDiscovery = async () => {
    const serverAliases = sshConfigEntries.filter(entry => !entry.isGitHost).map(entry => entry.alias);
    const [envMatchInfos, sshGByAlias] = await Promise.all([
      listEnvironmentMatchInfos({ orcaCli, runCli, forceRefresh }),
      resolveSshConfigDetails(serverAliases, { ...(runSshG ? { runSshG } : {}) }),
    ]);
    return {
      envMatchInfos,
      sshGByAlias,
      discovery: await discoverRemoteHostsAndRepos({
        orcaCli,
        runCli,
        runSsh,
        sshHostMap,
        sshConfigEntries,
        sshGByAlias,
        envMatchInfos,
        scanNestedRepos: settings.scanNestedRepos,
        forceRefresh,
      }),
    };
  };

  const runFullDiscovery = async () => {
    const [{ context, workspaces, projects: orcaProjects }, recentCheckouts] = await Promise.all([
      readOrcaWorkspaceState(orca),
      readRecentCheckouts(orca?.storage),
    ]);

    const { localCandidates, folderPathsToScan } = collectLocalCandidates({
      context,
      workspaces,
      orcaProjects,
      recentCheckouts,
    });

    if (settings.scanNestedRepos && folderPathsToScan.size) {
      const nestedGroups = await Promise.all([...folderPathsToScan].map(folderPath => scanNestedGitRepos(folderPath)));
      for (const group of nestedGroups) {
        for (const repo of group) {
          addNestedCandidate(localCandidates, repo);
        }
      }
    }

    const [resolvedLocal, remoteBundle] = await Promise.all([
      Promise.all(localCandidates.map(candidate => resolveLocalRepo(candidate, git))),
      settings.remoteDiscovery
        ? loadRemoteDiscovery()
        : Promise.resolve({ envMatchInfos: new Map(), sshGByAlias: new Map(), discovery: { hosts: [], projects: [], warning: null } }),
    ]);

    const payload = assembleProjectsPayload({
      resolvedLocal,
      remoteDiscovery: remoteBundle.discovery,
      orcaProjects,
      workspaces,
      sshHostMap,
      sshConfigEntries,
      sshGByAlias: remoteBundle.sshGByAlias,
      envMatchInfos: remoteBundle.envMatchInfos,
      settings,
    });
    const saved = await writeProjectsSnapshot(orca?.storage, payload, settingsKey);
    return { ...saved, stale: false, refreshing: false, discoveringRemote: false };
  };

  // Stale-while-revalidate when background updates are supported and refresh is not forced.
  if (!forceRefresh && typeof onUpdate === 'function') {
    const existingSnapshot = await readProjectsSnapshot(orca?.storage);
    if (existingSnapshot) {
      const isFresh = snapshotCache.settingsKey === settingsKey
        && typeof existingSnapshot.updatedAt === 'number'
        && (Date.now() - existingSnapshot.updatedAt) < REMOTE_CACHE_TTL_MS;
      if (isFresh) {
        return { ...existingSnapshot, stale: false, refreshing: false, discoveringRemote: false };
      }

      if (!backgroundRefreshPromise) {
        backgroundRefreshPromise = runFullDiscovery()
          .then(fresh => {
            onUpdate(fresh);
            return fresh;
          })
          .catch(() => null)
          .finally(() => {
            backgroundRefreshPromise = null;
          });
      }
      if (waitForBackground) await backgroundRefreshPromise;
      return { ...existingSnapshot, stale: true, refreshing: true, discoveringRemote: false };
    }

    // Cold start with no snapshot: return local repositories quickly and discover remotes in background.
    if (settings.remoteDiscovery) {
      const [{ context, workspaces, projects: orcaProjects }, recentCheckouts] = await Promise.all([
        readOrcaWorkspaceState(orca),
        readRecentCheckouts(orca?.storage),
      ]);
      const { localCandidates, folderPathsToScan } = collectLocalCandidates({
        context,
        workspaces,
        orcaProjects,
        recentCheckouts,
      });
      if (settings.scanNestedRepos && folderPathsToScan.size) {
        const nestedGroups = await Promise.all([...folderPathsToScan].map(folderPath => scanNestedGitRepos(folderPath)));
        for (const group of nestedGroups) {
          for (const repo of group) addNestedCandidate(localCandidates, repo);
        }
      }
      const resolvedLocal = await Promise.all(localCandidates.map(candidate => resolveLocalRepo(candidate, git)));
      const localOnly = assembleProjectsPayload({
        resolvedLocal,
        remoteDiscovery: { hosts: [], projects: [], warning: null },
        orcaProjects,
        workspaces,
        sshHostMap,
        sshConfigEntries,
        sshGByAlias: new Map(),
        envMatchInfos: new Map(),
        settings,
      });

      if (!backgroundRefreshPromise) {
        backgroundRefreshPromise = loadRemoteDiscovery()
          .then(async remoteBundle => {
            const full = assembleProjectsPayload({
              resolvedLocal,
              remoteDiscovery: remoteBundle.discovery,
              orcaProjects,
              workspaces,
              sshHostMap,
              sshConfigEntries,
              sshGByAlias: remoteBundle.sshGByAlias,
              envMatchInfos: remoteBundle.envMatchInfos,
              settings,
            });
            const saved = await writeProjectsSnapshot(orca?.storage, full, settingsKey);
            const result = { ...saved, stale: false, refreshing: false, discoveringRemote: false };
            onUpdate(result);
            return result;
          })
          .catch(() => {
            onUpdate({ ...localOnly, updatedAt: Date.now(), stale: false, refreshing: false, discoveringRemote: false });
            return null;
          })
          .finally(() => {
            backgroundRefreshPromise = null;
          });
      }
      if (waitForBackground) await backgroundRefreshPromise;
      return { ...localOnly, updatedAt: Date.now(), stale: false, refreshing: true, discoveringRemote: true };
    }
  }

  return runFullDiscovery();
}

function collectLocalCandidates({ context, workspaces, orcaProjects, recentCheckouts }) {
  const projectNamesById = new Map();
  for (const project of orcaProjects) {
    if (project.id && project.name) projectNamesById.set(project.id, project.name);
  }

  const localCandidates = [];
  const seenLocalCandidate = new Set();
  const addLocalCandidate = (path, {
    projectId = null,
    projectName = null,
    shortName = null,
    label = null,
    folderGroup = null,
    folderPath = null,
    relPath = null,
  } = {}) => {
    if (!isAbsoluteString(path) || seenLocalCandidate.has(path)) return;
    seenLocalCandidate.add(path);
    localCandidates.push({ path, projectId, projectName, shortName, label, folderGroup, folderPath, relPath });
  };

  const folderPathsToScan = new Set();
  const active = matchActiveWorkspace(workspaces, context);
  if (active && isLocalHost(active.hostId)) {
    addLocalCandidate(active.path, {
      projectId: active.projectId || null,
      projectName: active.project || projectNamesById.get(active.projectId) || null,
    });
    if (active.kind === 'folder') folderPathsToScan.add(active.path);
  }

  for (const workspace of workspaces) {
    if (!isLocalHost(workspace.hostId)) continue;
    addLocalCandidate(workspace.path, {
      projectId: workspace.projectId || null,
      projectName: workspace.project || projectNamesById.get(workspace.projectId) || null,
    });
    if (workspace.kind === 'folder') folderPathsToScan.add(workspace.path);
  }

  for (const project of orcaProjects) {
    if (project.hidden || !isLocalHost(project.hostId)) continue;
    addLocalCandidate(project.path, {
      projectId: project.id || null,
      projectName: project.name || null,
    });
    if (project.kind === 'folder') folderPathsToScan.add(project.path);
  }

  for (const path of recentCheckouts) {
    addLocalCandidate(path);
  }

  return { localCandidates, folderPathsToScan };
}

function addNestedCandidate(localCandidates, repo) {
  if (localCandidates.some(item => item.path === repo.path)) return;
  localCandidates.push({
    path: repo.path,
    projectId: `nested:${repo.canonicalPath}`,
    projectName: repo.label,
    shortName: repo.relPath || repo.shortName,
    label: repo.label,
    folderGroup: repo.folderName,
    folderPath: repo.folderPath,
    relPath: repo.relPath,
  });
}

function assembleProjectsPayload({
  resolvedLocal,
  remoteDiscovery,
  orcaProjects,
  workspaces,
  sshHostMap,
  sshConfigEntries = [],
  sshGByAlias = new Map(),
  envMatchInfos = new Map(),
  settings,
}) {
  const projects = [];
  const seenRepos = new Set();
  for (const project of resolvedLocal) {
    if (!project || seenRepos.has(project.path)) continue;
    seenRepos.add(project.path);
    projects.push(project);
  }

  const hostRemoteRepos = new Map();
  for (const project of orcaProjects) {
    if (project.hidden || isLocalHost(project.hostId) || project.kind === 'folder') continue;
    const hostName = String(project.hostId).replace(/^ssh:/, '');
    const uri = encodeRemoteCheckout(hostName, project.path);
    if (seenRepos.has(uri) || hostRemoteRepos.has(uri)) continue;
    const resolved = resolveAutoSshAlias({
      envName: hostName,
      envInfo: envMatchInfos.get(hostName) || null,
      entries: sshConfigEntries,
      sshGByAlias,
      explicitMap: sshHostMap,
    });
    const sshAlias = resolved.alias;
    const shortName = project.name || basename(project.path);
    const label = `[${hostName}] ${shortName}`;
    hostRemoteRepos.set(uri, {
      projectId: project.id || uri,
      projectName: label,
      shortName,
      label,
      path: uri,
      hostName,
      hostKind: String(project.hostId).startsWith('ssh:') ? 'ssh' : 'environment',
      sshAlias,
      sshSource: resolved.source,
      remoteReady: Boolean(sshAlias),
      sshReady: Boolean(sshAlias),
      folderGroup: null,
      checkouts: [{
        path: uri,
        branch: '',
        hostName,
        hostKind: String(project.hostId).startsWith('ssh:') ? 'ssh' : 'environment',
        sshAlias,
        sshSource: resolved.source,
        remoteReady: Boolean(sshAlias),
        sshReady: Boolean(sshAlias),
      }],
    });
  }

  for (const workspace of workspaces) {
    if (isLocalHost(workspace.hostId) || workspace.kind === 'folder') continue;
    const hostName = String(workspace.hostId).replace(/^ssh:/, '');
    const uri = encodeRemoteCheckout(hostName, workspace.path);
    if (seenRepos.has(uri) || hostRemoteRepos.has(uri)) continue;
    const resolved = resolveAutoSshAlias({
      envName: hostName,
      envInfo: envMatchInfos.get(hostName) || null,
      entries: sshConfigEntries,
      sshGByAlias,
      explicitMap: sshHostMap,
    });
    const sshAlias = resolved.alias;
    const shortName = workspace.project || workspace.name || basename(workspace.path);
    const label = `[${hostName}] ${shortName}`;
    hostRemoteRepos.set(uri, {
      projectId: workspace.projectId || uri,
      projectName: label,
      shortName,
      label,
      path: uri,
      hostName,
      hostKind: String(workspace.hostId).startsWith('ssh:') ? 'ssh' : 'environment',
      sshAlias,
      sshSource: resolved.source,
      remoteReady: Boolean(sshAlias),
      sshReady: Boolean(sshAlias),
      folderGroup: null,
      checkouts: [{
        path: uri,
        branch: stripHeadsPrefix(workspace.branch || ''),
        hostName,
        hostKind: String(workspace.hostId).startsWith('ssh:') ? 'ssh' : 'environment',
        sshAlias,
        sshSource: resolved.source,
        remoteReady: Boolean(sshAlias),
        sshReady: Boolean(sshAlias),
      }],
    });
  }

  for (const project of remoteDiscovery.projects) {
    if (seenRepos.has(project.path)) continue;
    seenRepos.add(project.path);
    projects.push(project);
  }
  for (const project of hostRemoteRepos.values()) {
    if (seenRepos.has(project.path)) continue;
    seenRepos.add(project.path);
    projects.push(project);
  }

  return {
    projects,
    hosts: [
      { id: 'local', name: 'local', kind: 'local', sshAlias: null, remoteReady: true },
      ...remoteDiscovery.hosts,
    ],
    homeDirectory: homedir(),
    discovery: {
      source: 'Orca workspaces',
      remoteDiscovery: settings.remoteDiscovery,
      scanNestedRepos: settings.scanNestedRepos,
      remoteHostCount: remoteDiscovery.hosts.length,
    },
  };
}
