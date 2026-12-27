// Orca multi-host workspace and project discovery adapter for Git Workbench.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import {
  encodeRemoteCheckout,
  parseSshHostMap,
  readExactSshConfigAliases,
  readPluginSettings,
  resolveSshAlias,
} from './remote-config.mjs';

export const RECENT_CHECKOUTS_KEY = 'recentCheckouts';
const MAX_RECENT_CHECKOUTS = 50;
const REMOTE_CACHE_TTL_MS = 10_000;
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

let remoteCache = { timestamp: 0, settingsKey: '', data: null };

export function clearRemoteDiscoveryCache() {
  remoteCache = { timestamp: 0, settingsKey: '', data: null };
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
  timeoutMs = DEFAULT_CLI_TIMEOUT_MS,
  sshHostMap = new Map(),
  sshConfigAliases = new Set(),
  forceRefresh = false,
} = {}) {
  const settingsKey = JSON.stringify([
    orcaCli,
    [...sshHostMap.entries()].sort(),
    [...sshConfigAliases].sort(),
  ]);
  const now = Date.now();
  if (!forceRefresh && remoteCache.data && remoteCache.settingsKey === settingsKey && (now - remoteCache.timestamp) < REMOTE_CACHE_TTL_MS) {
    return remoteCache.data;
  }

  let hostRows = [];
  try {
    const { stdout } = await runCli(orcaCli, ['host', 'list', '--json'], { timeout: timeoutMs });
    const parsed = parseJsonSafe(stdout);
    const list = parsed?.result?.hosts ?? parsed?.hosts;
    if (Array.isArray(list)) hostRows = list;
  } catch {
    return { hosts: [], projects: [], warning: null };
  }

  const remoteHosts = hostRows
    .filter(host => host && (host.kind === 'environment' || host.kind === 'ssh') && typeof host.name === 'string' && host.name)
    .map(host => {
      const sshAlias = resolveSshAlias(host.name, sshHostMap, sshConfigAliases);
      return {
        id: host.id || host.name,
        name: host.name,
        kind: host.kind,
        platform: host.platform || null,
        connected: typeof host.connected === 'boolean' ? host.connected : null,
        sshAlias,
        remoteReady: Boolean(sshAlias),
      };
    });

  const envHosts = remoteHosts.filter(host => host.kind === 'environment');
  const envResults = await Promise.allSettled(envHosts.map(async host => {
    const [reposRes, wtRes] = await Promise.allSettled([
      runCli(orcaCli, ['repo', 'list', '--environment', host.name, '--json'], { timeout: timeoutMs }),
      runCli(orcaCli, ['worktree', 'ps', '--environment', host.name, '--json'], { timeout: timeoutMs }),
    ]);

    const reposPayload = reposRes.status === 'fulfilled' ? parseJsonSafe(reposRes.value.stdout) : null;
    const wtPayload = wtRes.status === 'fulfilled' ? parseJsonSafe(wtRes.value.stdout) : null;
    const repoRows = Array.isArray(reposPayload?.result?.repos) ? reposPayload.result.repos : [];
    const wtRows = Array.isArray(wtPayload?.result?.worktrees) ? wtPayload.result.worktrees : [];

    const repoMap = new Map();
    const repoNameToKey = new Map();

    for (const repo of repoRows) {
      if (!repo || repo.kind === 'folder' || typeof repo.path !== 'string' || !repo.path.startsWith('/')) continue;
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
      const wtUri = encodeRemoteCheckout(host.name, wt.path);
      const branch = stripHeadsPrefix(wt.branch) || wt.displayName || 'HEAD';
      const checkout = {
        path: wtUri,
        branch,
        hostName: host.name,
        hostKind: 'environment',
        sshAlias: host.sshAlias,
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
          remoteReady: host.remoteReady,
          sshReady: host.remoteReady,
          folderGroup: null,
          checkouts: [checkout],
        };
        repoMap.set(wtUri, project);
        if (wt.repo) repoNameToKey.set(wt.repo, wtUri);
      }
    }

    // Ensure every registered git repo shows up even if worktree ps did not list an entry.
    for (const project of repoMap.values()) {
      if (!project.checkouts.length) {
        project.checkouts.push({
          path: project.path,
          branch: '',
          hostName: host.name,
          hostKind: 'environment',
          sshAlias: host.sshAlias,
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

  const data = { hosts: remoteHosts, projects: remoteProjects, warning: null };
  remoteCache = { timestamp: Date.now(), settingsKey, data };
  return data;
}

export async function listOrcaProjects(orca, {
  git,
  forceRefresh = false,
  orcaCli = process.env.ORCA_CLI_COMMAND || 'orca',
  runCli = defaultRunCli,
  sshConfigPath,
  settingsOverride,
} = {}) {
  const [settings, { context, workspaces, projects: orcaProjects }, recentCheckouts, sshConfigAliases] = await Promise.all([
    settingsOverride ? Promise.resolve(settingsOverride) : readPluginSettings(orca),
    readOrcaWorkspaceState(orca),
    readRecentCheckouts(orca?.storage),
    readExactSshConfigAliases(sshConfigPath),
  ]);

  const { map: sshHostMap } = parseSshHostMap(settings.sshHostMap);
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

  // Scan nested git repositories inside local folder workspaces when enabled.
  if (settings.scanNestedRepos && folderPathsToScan.size) {
    const nestedGroups = await Promise.all([...folderPathsToScan].map(folderPath => scanNestedGitRepos(folderPath)));
    for (const group of nestedGroups) {
      for (const repo of group) {
        addLocalCandidate(repo.path, {
          projectId: `nested:${repo.canonicalPath}`,
          projectName: repo.label,
          shortName: repo.relPath || repo.shortName,
          label: repo.label,
          folderGroup: repo.folderName,
          folderPath: repo.folderPath,
          relPath: repo.relPath,
        });
      }
    }
  }

  const [resolvedLocal, remoteDiscovery] = await Promise.all([
    Promise.all(localCandidates.map(candidate => resolveLocalRepo(candidate, git))),
    settings.remoteDiscovery
      ? discoverRemoteHostsAndRepos({
        orcaCli,
        runCli,
        sshHostMap,
        sshConfigAliases,
        forceRefresh,
      })
      : Promise.resolve({ hosts: [], projects: [], warning: null }),
  ]);

  const projects = [];
  const seenRepos = new Set();
  for (const project of resolvedLocal) {
    if (!project || seenRepos.has(project.path)) continue;
    seenRepos.add(project.path);
    projects.push(project);
  }

  // Include non-local projects/workspaces surfaced directly by orca.host.call (without dropping them).
  const hostRemoteRepos = new Map();
  for (const project of orcaProjects) {
    if (project.hidden || isLocalHost(project.hostId) || project.kind === 'folder') continue;
    const hostName = String(project.hostId).replace(/^ssh:/, '');
    const uri = encodeRemoteCheckout(hostName, project.path);
    if (seenRepos.has(uri) || hostRemoteRepos.has(uri)) continue;
    const sshAlias = resolveSshAlias(hostName, sshHostMap, sshConfigAliases);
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
      remoteReady: Boolean(sshAlias),
      sshReady: Boolean(sshAlias),
      folderGroup: null,
      checkouts: [{
        path: uri,
        branch: '',
        hostName,
        hostKind: String(project.hostId).startsWith('ssh:') ? 'ssh' : 'environment',
        sshAlias,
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
    const sshAlias = resolveSshAlias(hostName, sshHostMap, sshConfigAliases);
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
      remoteReady: Boolean(sshAlias),
      sshReady: Boolean(sshAlias),
      folderGroup: null,
      checkouts: [{
        path: uri,
        branch: stripHeadsPrefix(workspace.branch || ''),
        hostName,
        hostKind: String(workspace.hostId).startsWith('ssh:') ? 'ssh' : 'environment',
        sshAlias,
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
