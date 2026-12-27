// Configuration, SSH alias resolution, and remote checkout URI helpers for Orca Git Workbench.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const REMOTE_SCHEME = 'orca-remote://';
export const DEFAULT_PLUGIN_SETTINGS = Object.freeze({
  remoteDiscovery: true,
  scanNestedRepos: true,
  sshHostMap: '',
});

const SAFE_SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidSshAlias(alias) {
  if (typeof alias !== 'string') return false;
  const trimmed = alias.trim();
  return trimmed.length > 0 && SAFE_SSH_ALIAS_RE.test(trimmed);
}

export function isValidHostName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= 255 && !/[\x00-\x1f\x7f/\\]/.test(trimmed);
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

export function parseSshConfigAliases(content) {
  const aliases = new Set();
  if (typeof content !== 'string' || !content) return aliases;
  for (const rawLine of content.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, '').trim();
    if (!stripped) continue;
    const match = /^Host\s+(.+)$/i.exec(stripped);
    if (!match) continue;
    for (const token of match[1].split(/\s+/)) {
      if (!token || /[*?!]/.test(token)) continue;
      if (isValidSshAlias(token)) aliases.add(token);
    }
  }
  return aliases;
}

export async function readExactSshConfigAliases(configPath = join(homedir(), '.ssh', 'config')) {
  try {
    const content = await readFile(configPath, 'utf8');
    return parseSshConfigAliases(content);
  } catch {
    return new Set();
  }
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
  if (!orca?.settings?.get) return result;
  try {
    const raw = await orca.settings.get();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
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
  } catch {
    /* Fall back to defaults if settings capability is unavailable or malformed. */
  }
  return result;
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
