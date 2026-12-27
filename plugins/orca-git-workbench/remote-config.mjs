// Configuration, SSH config Include/ssh -G parsing, auto-matching, diagnostics, and remote URI helpers.
import { readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const REMOTE_SCHEME = 'orca-remote://';
export const SSH_HOST_MAP_OVERRIDES_KEY = 'sshHostMapOverrides';
export const DEFAULT_PLUGIN_SETTINGS = Object.freeze({
  remoteDiscovery: true,
  scanNestedRepos: true,
  sshHostMap: '',
});

const MAX_SSH_INCLUDE_FILES = 32;
const SAFE_SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const GIT_HOST_DOMAINS = [
  'github.com',
  'gitlab.com',
  'gitee.com',
  'bitbucket.org',
  'ssh.github.com',
  'ssh.dev.azure.com',
];

export function isValidSshAlias(alias) {
  if (typeof alias !== 'string') return false;
  const trimmed = alias.trim();
  if (!trimmed || trimmed.length > 128 || trimmed.startsWith('-')) return false;
  return SAFE_SSH_ALIAS_RE.test(trimmed);
}

export function isValidHostName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= 255 && !/[\x00-\x1f\x7f/\\]/.test(trimmed);
}

export function isLoopbackHost(host) {
  if (typeof host !== 'string') return true;
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  return clean === 'localhost'
    || clean === '::1'
    || clean === '0.0.0.0'
    || clean.startsWith('127.');
}

export function isGitHostingTarget(alias, hostName) {
  const candidates = [alias, hostName]
    .filter(value => typeof value === 'string' && value.trim())
    .map(value => value.trim().toLowerCase());
  for (const candidate of candidates) {
    for (const domain of GIT_HOST_DOMAINS) {
      if (candidate === domain || candidate.endsWith('.' + domain) || candidate.startsWith(domain.split('.')[0] + '-')) {
        return true;
      }
    }
  }
  return false;
}

export function parseSshHostMap(raw) {
  const map = new Map();
  const invalid = [];

  const addEntry = (envName, alias) => {
    const key = typeof envName === 'string' ? envName.trim() : '';
    const value = typeof alias === 'string' ? alias.trim() : '';
    if (!key) return;
    if (!isValidHostName(key) || !isValidSshAlias(value)) {
      invalid.push(`${key}=${value}`);
      return;
    }
    map.set(key, value);
  };

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) addEntry(key, value);
    return { map, invalid };
  }

  if (typeof raw !== 'string') return { map, invalid };
  const trimmed = raw.trim();
  if (!trimmed) return { map, invalid };

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) addEntry(key, value);
        return { map, invalid };
      }
      invalid.push(trimmed);
      return { map, invalid };
    } catch {
      invalid.push(trimmed);
      return { map, invalid };
    }
  }

  const parts = trimmed.split(/[,;\n]+/);
  for (const part of parts) {
    const entry = part.trim();
    if (!entry) continue;
    const eqIndex = entry.indexOf('=');
    if (eqIndex <= 0) {
      invalid.push(entry);
      continue;
    }
    addEntry(entry.slice(0, eqIndex), entry.slice(eqIndex + 1));
  }
  return { map, invalid };
}

export function serializeSshHostMap(map) {
  if (!(map instanceof Map) || map.size === 0) return '';
  return [...map.entries()].map(([env, alias]) => `${env}=${alias}`).join(',');
}

export function mergeSshHostMap(existingRaw, envName, alias) {
  if (!isValidHostName(envName)) throw new Error('Invalid environment name.');
  if (!isValidSshAlias(alias)) throw new Error('Invalid SSH alias.');
  const { map } = parseSshHostMap(existingRaw);
  map.set(envName.trim(), alias.trim());
  return serializeSshHostMap(map);
}

function unquoteIncludeToken(token) {
  if (token.length >= 2 && ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))) {
    return token.slice(1, -1);
  }
  return token;
}

function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

function parseIncludeLine(patternValue) {
  const tokens = patternValue.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  return tokens.map(unquoteIncludeToken).filter(Boolean);
}

// Parse only non-sensitive Host, HostName, and Include directives from ssh config content.
export function parseSshConfigContent(content) {
  const entries = [];
  const includes = [];
  const byAlias = new Map();
  if (typeof content !== 'string' || !content) return { entries, includes };

  let currentAliases = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, '').trim();
    if (!stripped) continue;

    const includeMatch = /^Include\s+(.+)$/i.exec(stripped);
    if (includeMatch) {
      includes.push(...parseIncludeLine(includeMatch[1]));
      continue;
    }

    const hostMatch = /^Host\s+(.+)$/i.exec(stripped);
    if (hostMatch) {
      currentAliases = [];
      for (const token of hostMatch[1].split(/\s+/)) {
        if (!token || /[*?!]/.test(token)) continue;
        if (!isValidSshAlias(token)) continue;
        currentAliases.push(token);
        if (!byAlias.has(token)) {
          const entry = {
            alias: token,
            hostName: null,
            isGitHost: isGitHostingTarget(token, null),
          };
          byAlias.set(token, entry);
          entries.push(entry);
        }
      }
      continue;
    }

    const hostNameMatch = /^HostName\s+(\S+)/i.exec(stripped);
    if (hostNameMatch && currentAliases.length) {
      const target = hostNameMatch[1].trim();
      for (const alias of currentAliases) {
        const entry = byAlias.get(alias);
        if (!entry || entry.hostName) continue;
        entry.hostName = target;
        entry.isGitHost = isGitHostingTarget(alias, target);
      }
    }
  }

  return { entries, includes };
}

export function parseSshConfigEntries(content) {
  return parseSshConfigContent(content).entries;
}

export function parseSshConfigAliases(content) {
  return new Set(parseSshConfigEntries(content).map(entry => entry.alias));
}

async function resolveIncludePattern(pattern, sshDir, baseDir) {
  const expanded = pattern.startsWith('~/')
    ? join(homedir(), pattern.slice(2))
    : pattern === '~'
      ? homedir()
      : isAbsolute(pattern)
        ? pattern
        : resolve(sshDir || baseDir, pattern);

  if (!/[*?]/.test(expanded)) {
    return [expanded];
  }

  const dir = dirname(expanded);
  const filePattern = expanded.slice(dir.length + 1);
  if (/[*?]/.test(dir) || !filePattern) return [];
  const matcher = wildcardToRegExp(filePattern);
  try {
    const dirEntries = await readdir(dir, { withFileTypes: true });
    return dirEntries
      .filter(item => (item.isFile() || item.isSymbolicLink()) && matcher.test(item.name))
      .map(item => join(dir, item.name))
      .sort();
  } catch {
    return [];
  }
}

export async function readSshConfigEntries(configPath = join(homedir(), '.ssh', 'config'), { maxFiles = MAX_SSH_INCLUDE_FILES } = {}) {
  const entries = [];
  const byAlias = new Map();
  const seenFiles = new Set();
  const sshDir = dirname(configPath);
  let hasConfigFile = false;

  async function loadFile(filePath) {
    if (seenFiles.size >= maxFiles) return;
    let canonical = resolve(filePath);
    try {
      canonical = await realpath(filePath);
    } catch {
      return;
    }
    if (seenFiles.has(canonical)) return;
    seenFiles.add(canonical);

    let content;
    try {
      content = await readFile(canonical, 'utf8');
    } catch {
      return;
    }
    hasConfigFile = true;

    const parsed = parseSshConfigContent(content);
    for (const includePattern of parsed.includes) {
      if (seenFiles.size >= maxFiles) break;
      const matches = await resolveIncludePattern(includePattern, sshDir, dirname(canonical));
      for (const targetFile of matches) {
        if (seenFiles.size >= maxFiles) break;
        await loadFile(targetFile);
      }
    }

    for (const item of parsed.entries) {
      if (!byAlias.has(item.alias)) {
        byAlias.set(item.alias, item);
        entries.push(item);
      } else if (!byAlias.get(item.alias).hostName && item.hostName) {
        const existing = byAlias.get(item.alias);
        existing.hostName = item.hostName;
        existing.isGitHost = isGitHostingTarget(existing.alias, item.hostName);
      }
    }
  }

  await loadFile(configPath);
  return { entries, hasConfigFile };
}

export async function readExactSshConfigAliases(configPath = join(homedir(), '.ssh', 'config')) {
  const { entries } = await readSshConfigEntries(configPath);
  return new Set(entries.map(entry => entry.alias));
}

export function parseSshGOutput(stdout) {
  let hostname = null;
  let port = null;
  let user = null;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const space = rawLine.indexOf(' ');
    if (space <= 0) continue;
    const key = rawLine.slice(0, space).toLowerCase();
    const val = rawLine.slice(space + 1).trim();
    if (!val) continue;
    if (key === 'hostname' && !hostname) hostname = val.toLowerCase().replace(/^\[|\]$/g, '');
    else if (key === 'port' && port === null) {
      const num = Number(val);
      if (Number.isInteger(num) && num > 0 && num <= 65535) port = num;
    } else if (key === 'user' && !user) user = val;
  }
  return { hostname, port, user };
}

export function extractEndpointDetails(environmentRecord) {
  const results = [];
  const seen = new Set();
  const candidates = [];
  if (Array.isArray(environmentRecord?.endpoints)) {
    for (const item of environmentRecord.endpoints) {
      if (typeof item === 'string') candidates.push(item);
      else if (item && typeof item === 'object') {
        if (typeof item.endpoint === 'string') candidates.push(item.endpoint);
        if (typeof item.url === 'string') candidates.push(item.url);
        if (typeof item.host === 'string') candidates.push(item.host);
      }
    }
  }
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let hostname = '';
    let port = null;
    try {
      const parsed = new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `ws://${trimmed}`);
      hostname = parsed.hostname;
      if (parsed.port) {
        const num = Number(parsed.port);
        if (Number.isInteger(num) && num > 0 && num <= 65535) port = num;
      }
    } catch {
      hostname = trimmed.replace(/^[a-z]+:\/\//i, '').split(/[/:]/)[0];
    }
    const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!clean || isLoopbackHost(clean)) continue;
    const key = `${clean}:${port ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ hostname: clean, port });
  }
  return results;
}

export function extractEndpointHostnames(environmentRecord) {
  return [...new Set(extractEndpointDetails(environmentRecord).map(item => item.hostname))];
}

export function extractEnvironmentMatchInfo(environmentRecord) {
  if (!environmentRecord || typeof environmentRecord !== 'object') return null;
  const name = typeof environmentRecord.name === 'string' ? environmentRecord.name.trim() : '';
  if (!name) return null;
  const sshTargetId = typeof environmentRecord.orcadDeployment?.sshTargetId === 'string'
    && environmentRecord.orcadDeployment.sshTargetId.trim()
    ? environmentRecord.orcadDeployment.sshTargetId.trim()
    : null;
  return {
    name,
    sshTargetId,
    endpoints: extractEndpointDetails(environmentRecord),
  };
}

export function resolveAutoSshAlias({
  envName,
  envInfo = null,
  entries = [],
  sshGByAlias = new Map(),
  explicitMap = new Map(),
} = {}) {
  if (!isValidHostName(envName)) return { alias: null, source: null };

  // 1. Explicit user setting or storage override always wins.
  if (explicitMap instanceof Map && explicitMap.has(envName)) {
    const mapped = explicitMap.get(envName);
    if (isValidSshAlias(mapped)) return { alias: mapped, source: 'setting' };
  }

  const serverEntries = (Array.isArray(entries) ? entries : []).filter(entry => !entry.isGitHost && isValidSshAlias(entry.alias));
  const serverAliasSet = new Set(serverEntries.map(entry => entry.alias));

  // 2. orcadDeployment.sshTargetId exact match.
  if (envInfo?.sshTargetId && isValidSshAlias(envInfo.sshTargetId) && serverAliasSet.has(envInfo.sshTargetId)) {
    return { alias: envInfo.sshTargetId, source: 'auto-target' };
  }

  // 3. Unique non-loopback endpoint hostname match via `ssh -G` resolved hostname.
  const nonLoopbackEndpoints = (Array.isArray(envInfo?.endpoints) ? envInfo.endpoints : [])
    .filter(ep => ep && typeof ep.hostname === 'string' && !isLoopbackHost(ep.hostname));

  if (nonLoopbackEndpoints.length) {
    const matches = new Set();
    for (const ep of nonLoopbackEndpoints) {
      const targetHost = ep.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
      for (const entry of serverEntries) {
        const resolved = sshGByAlias instanceof Map ? sshGByAlias.get(entry.alias) : null;
        const gHost = resolved?.hostname && resolved.hostname !== entry.alias.toLowerCase() ? resolved.hostname : '';
        const resolvedHost = (gHost || entry.hostName || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
        if (!resolvedHost || isLoopbackHost(resolvedHost)) continue;
        if (resolvedHost !== targetHost) continue;
        // Never reject when Orca's WS port differs from SSH port (22 vs 8443), only ensure unique host match.
        matches.add(entry.alias);
      }
    }
    if (matches.size === 1) {
      return { alias: [...matches][0], source: 'auto-config' };
    }
  }

  // 4. Exact environment name matching a non-Git-host SSH alias.
  if (serverAliasSet.has(envName) && isValidSshAlias(envName)) {
    return { alias: envName, source: 'auto-name' };
  }

  return { alias: null, source: null };
}

export function recommendSshCandidates({ envName, entries = [], envEndpoints = [], sshGByAlias = new Map() } = {}) {
  const endpointSet = new Set(
    (Array.isArray(envEndpoints) ? envEndpoints : [])
      .map(value => typeof value === 'string' ? value : value?.hostname)
      .filter(value => typeof value === 'string' && !isLoopbackHost(value))
      .map(value => value.trim().toLowerCase().replace(/^\[|\]$/g, '')),
  );

  const enriched = (Array.isArray(entries) ? entries : []).map(entry => {
    const resolved = sshGByAlias instanceof Map ? sshGByAlias.get(entry.alias) : null;
    const gHost = resolved?.hostname && resolved.hostname !== entry.alias.toLowerCase() ? resolved.hostname : '';
    const rawHost = gHost || entry.hostName || '';
    const normalizedHost = rawHost ? rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '') : '';
    const isExactAlias = Boolean(envName && entry.alias === envName && !entry.isGitHost);
    const isEndpointMatch = Boolean(normalizedHost && !isLoopbackHost(normalizedHost) && endpointSet.has(normalizedHost));
    const recommended = isExactAlias || isEndpointMatch;
    const reason = isExactAlias ? 'exact-alias' : isEndpointMatch ? 'endpoint-match' : null;
    return {
      alias: entry.alias,
      hostName: entry.hostName || resolved?.hostname || null,
      isGitHost: Boolean(entry.isGitHost),
      recommended,
      reason,
    };
  });

  enriched.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    if (a.isGitHost !== b.isGitHost) return a.isGitHost ? 1 : -1;
    return a.alias.localeCompare(b.alias);
  });

  return enriched;
}

export function resolveSshAlias(hostName, sshHostMap, sshConfigAliases = new Set()) {
  if (!isValidHostName(hostName)) return null;
  if (sshHostMap instanceof Map && sshHostMap.has(hostName)) {
    const mapped = sshHostMap.get(hostName);
    return isValidSshAlias(mapped) ? mapped : null;
  }
  if (sshConfigAliases instanceof Set && sshConfigAliases.has(hostName) && isValidSshAlias(hostName)) {
    return hostName;
  }
  return null;
}

export async function readPluginSettings(orca) {
  const result = { ...DEFAULT_PLUGIN_SETTINGS };
  if (orca?.settings?.get) {
    try {
      const raw = await orca.settings.get();
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        if (typeof raw.remoteDiscovery === 'boolean') result.remoteDiscovery = raw.remoteDiscovery;
        if (typeof raw.scanNestedRepos === 'boolean') result.scanNestedRepos = raw.scanNestedRepos;
        if (typeof raw.sshHostMap === 'string') result.sshHostMap = raw.sshHostMap;
        else if (raw.sshHostMap && typeof raw.sshHostMap === 'object' && !Array.isArray(raw.sshHostMap)) {
          try {
            result.sshHostMap = JSON.stringify(raw.sshHostMap);
          } catch {
            result.sshHostMap = '';
          }
        }
      }
    } catch {
      /* Fall back to defaults if settings capability is unavailable or malformed. */
    }
  }

  if (orca?.storage?.get) {
    try {
      const overrides = await orca.storage.get(SSH_HOST_MAP_OVERRIDES_KEY);
      if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
        const { map } = parseSshHostMap(result.sshHostMap);
        for (const [key, value] of Object.entries(overrides)) {
          if (isValidHostName(key) && isValidSshAlias(value)) {
            map.set(key, value);
          }
        }
        result.sshHostMap = serializeSshHostMap(map);
      }
    } catch {
      /* Ignore storage override read errors. */
    }
  }

  return result;
}

export function diagnoseSshError({ stderr = '', message = '', alias = '', remotePath = '', stage = 'connect', locale = 'zh-CN' } = {}) {
  const zh = typeof locale === 'string' && /^zh\b/i.test(locale);
  const raw = String(stderr || message || '')
    .replace(/(https?:\/\/)[^/\s@]+@/g, '$1')
    .trim();

  if (stage === 'repo') {
    return {
      code: 'repo-missing',
      message: zh
        ? `已连上主机，但远端找不到该 Git 仓库（${remotePath}），可能选错了服务器。`
        : `Connected to host, but the Git repository was not found at ${remotePath}. You may have selected the wrong server.`,
    };
  }

  if (/host key verification failed|remote host identification has changed/i.test(raw)) {
    return {
      code: 'hostkey',
      message: zh
        ? `主机指纹未信任，请先在终端执行一次 ssh ${alias} 确认。`
        : `Host key is not trusted yet. Run "ssh ${alias}" once in a terminal to verify it.`,
    };
  }

  if (/permission denied|publickey|authentication failed/i.test(raw)) {
    return {
      code: 'auth',
      message: zh
        ? 'SSH 免密认证失败，请确认该别名已配置可用密钥。'
        : 'SSH key authentication failed. Ensure this alias uses a working non-interactive key.',
    };
  }

  if (/timed out|timeout|no route to host|connection refused|could not resolve|network is unreachable|connection closed/i.test(raw)) {
    return {
      code: 'unreachable',
      message: zh
        ? '无法连接到该主机，请检查网络、端口或主机名。'
        : 'Unable to reach this host. Check network connectivity, port, and hostname.',
    };
  }

  return {
    code: 'unknown',
    message: raw.slice(0, 300) || (zh ? 'SSH 连接测试失败。' : 'SSH connection test failed.'),
  };
}

export function encodeRemoteCheckout(hostName, remotePath) {
  if (!isValidHostName(hostName)) throw new Error('Invalid remote host name.');
  if (typeof remotePath !== 'string' || !remotePath.startsWith('/') || /[\x00-\x1f\x7f]/.test(remotePath)) {
    throw new Error('Remote checkout path must be an absolute POSIX path.');
  }
  const normalizedPath = remotePath.length > 1 ? remotePath.replace(/\/+$/, '') : remotePath;
  return `${REMOTE_SCHEME}${encodeURIComponent(hostName)}${normalizedPath}`;
}

export function parseRemoteCheckout(value) {
  if (typeof value !== 'string' || !value.startsWith(REMOTE_SCHEME)) return null;
  const rest = value.slice(REMOTE_SCHEME.length);
  const slashIndex = rest.indexOf('/');
  if (slashIndex <= 0) return null;
  let hostName;
  try {
    hostName = decodeURIComponent(rest.slice(0, slashIndex));
  } catch {
    return null;
  }
  const remotePath = rest.slice(slashIndex);
  if (!isValidHostName(hostName) || !remotePath.startsWith('/') || /[\x00-\x1f\x7f]/.test(remotePath)) {
    return null;
  }
  const normalizedPath = remotePath.length > 1 ? remotePath.replace(/\/+$/, '') : remotePath;
  return {
    uri: `${REMOTE_SCHEME}${encodeURIComponent(hostName)}${normalizedPath}`,
    hostName,
    remotePath: normalizedPath,
  };
}

export function isRemoteCheckout(value) {
  return parseRemoteCheckout(value) !== null;
}

export function shellQuote(value) {
  const text = String(value ?? '');
  if (text.includes('\0')) throw new Error('Null byte is not allowed in remote arguments.');
  return `'${text.replace(/'/g, "'\\''")}'`;
}

export function buildMissingSshAliasMessage({ hostName, remotePath, locale = 'zh-CN' }) {
  const isZh = typeof locale === 'string' && /^zh\b/i.test(locale);
  if (isZh) {
    return `远程环境「${hostName}」未配置 SSH 别名，无法直接读取或操作 ${remotePath}。`
      + `请在 Orca「设置 → 插件 → Git Workbench → Environment SSH aliases」中添加映射（例如：${hostName}=your-ssh-alias），并在 ~/.ssh/config 中确保该别名可免密登录。`;
  }
  return `Remote environment "${hostName}" has no SSH alias configured for ${remotePath}. `
    + `Add a mapping in Orca Settings → Plugins → Git Workbench → Environment SSH aliases (for example: ${hostName}=your-ssh-alias) and ensure the alias works non-interactively via ~/.ssh/config.`;
}

export function buildRemoteUnsupportedMessage({ action, locale = 'zh-CN' }) {
  const isZh = typeof locale === 'string' && /^zh\b/i.test(locale);
  if (isZh) {
    return `远程 SSH 工作副本暂不支持「${action}」操作。`;
  }
  return `"${action}" is not yet supported for remote SSH checkouts.`;
}
