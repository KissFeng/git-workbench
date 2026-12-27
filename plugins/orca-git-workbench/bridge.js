(() => {
  const orca = window.orca;
  if (!orca) return;

  const PREFERENCES_KEY = 'preferences';
  const REPO_UI_STATE_KEY = 'repoUiState';
  const uiModel = globalThis.OrcaUiModel || null;
  const workspaceListeners = new Set();
  let currentWorkspaceKey = '';
  let pendingForceRefresh = false;

  // Cached catalog metadata returned by git_projects for grouping and SSH status badges.
  let catalogProjectsByPath = new Map();
  let catalogHosts = [];
  let repoUiState = uiModel
    ? uiModel.normalizeRepoUiState(null)
    : { activeHostFilter: 'all', expandedDevices: ['local'], expandedFolders: [], hasSavedDevices: false };
  let repoUiStateLoaded = false;
  let enhancingRepos = false;
  let handlingFeedback = false;
  let lastErrorText = '';
  let sshNoticeNode = null;
  let hostFilterBarNode = null;
  let loadingHintNode = null;
  let hasLoadedCatalogOnce = false;
  let catalogLoading = false;
  let repoListObserver = null;
  let errorObserver = null;

  function resolveInitialLocale(locale) {
    if (typeof locale !== 'string' || !locale.trim()) return 'zh-CN';
    return /^zh\b/i.test(locale.trim()) ? 'zh-CN' : 'en';
  }

  function currentLocale() {
    return document.documentElement?.lang || orca.locale || 'zh-CN';
  }

  function applyThemeScheme(scheme) {
    if (scheme === 'light' || scheme === 'dark') {
      document.documentElement.style.colorScheme = scheme;
    }
  }

  function detectDocumentTheme() {
    const classes = document.documentElement.classList;
    if (classes.contains('dark')) return 'dark';
    if (classes.contains('light')) return 'light';
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function workspaceKeyFrom(source) {
    if (!source || typeof source !== 'object') return '';
    if (typeof source.workspaceId === 'string' && source.workspaceId) return source.workspaceId;
    if (typeof source.displayName === 'string' && source.displayName) {
      return source.displayName + '::' + (typeof source.branch === 'string' ? source.branch : '');
    }
    if (typeof source.path === 'string' && source.path) return source.path;
    return '';
  }

  function emitWorkspaceChange(key) {
    currentWorkspaceKey = key;
    const uris = key ? [key] : [];
    for (const listener of workspaceListeners) {
      try {
        listener(uris);
      } catch {
        /* Keep other listeners isolated. */
      }
    }
  }

  function jsonResponse(status, data) {
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return data;
      },
    };
  }

  function toolTimeoutMs(name, args) {
    if (name === 'desktop_pick_checkout' && !args?.path) return 60000;
    if (name === 'git_operation' || name === 'git_commit') return 120000;
    return 30000;
  }

  function saveRepoUiState() {
    if (!orca.storage?.set) return;
    const payload = {
      activeHostFilter: repoUiState.activeHostFilter,
      expandedDevices: [...repoUiState.expandedDevices],
      expandedFolders: [...repoUiState.expandedFolders],
    };
    orca.storage.set(REPO_UI_STATE_KEY, payload).catch(() => {});
  }

  async function loadRepoUiState() {
    if (repoUiStateLoaded || !orca.storage?.get) return;
    repoUiStateLoaded = true;
    try {
      const saved = await orca.storage.get(REPO_UI_STATE_KEY);
      if (saved && uiModel) {
        repoUiState = uiModel.normalizeRepoUiState(saved);
        scheduleRepoGrouping();
      }
    } catch {
      /* Keep default UI state if storage read fails. */
    }
  }

  function updateLoadingHint() {
    if (typeof document.getElementById !== 'function') return;
    const section = document.getElementById('repositories-section');
    const list = document.getElementById('repository-list');
    if (!section || !list) return;
    const hasRows = Boolean(list.querySelector?.('.sc-repo-row'));
    const shouldShow = !hasLoadedCatalogOnce && !hasRows;
    if (!shouldShow) {
      if (loadingHintNode) {
        loadingHintNode.remove();
        loadingHintNode = null;
      }
      return;
    }
    if (!loadingHintNode || !loadingHintNode.isConnected) {
      const hint = document.createElement('div');
      hint.id = 'orca-loading-hint';
      hint.className = 'orca-loading-hint';
      hint.setAttribute('role', 'status');
      const dot = document.createElement('span');
      dot.className = 'orca-loading-dot';
      dot.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.className = 'orca-loading-text';
      label.textContent = uiModel?.isZhLocale(currentLocale()) ? '正在发现仓库…' : 'Discovering repositories…';
      hint.append(dot, label);
      section.insertBefore(hint, list);
      loadingHintNode = hint;
    } else {
      const label = loadingHintNode.querySelector?.('.orca-loading-text');
      if (label) {
        label.textContent = uiModel?.isZhLocale(currentLocale()) ? '正在发现仓库…' : 'Discovering repositories…';
      }
    }
  }

  function recordCatalogMetadata(structuredContent) {
    if (!structuredContent || typeof structuredContent !== 'object') return;
    hasLoadedCatalogOnce = true;
    catalogLoading = false;
    const projects = Array.isArray(structuredContent.projects) ? structuredContent.projects : [];
    const nextMap = new Map();
    for (const project of projects) {
      if (!project) continue;
      if (project.path) nextMap.set(project.path, project);
      for (const checkout of Array.isArray(project.checkouts) ? project.checkouts : []) {
        if (checkout?.path && !nextMap.has(checkout.path)) {
          nextMap.set(checkout.path, { ...project, ...checkout, path: project.path });
        }
      }
    }
    catalogProjectsByPath = nextMap;
    catalogHosts = Array.isArray(structuredContent.hosts) ? structuredContent.hosts : [];
    updateLoadingHint();
  }

  function copyTextQuietly(text, button, notice) {
    const done = () => {
      button.textContent = notice.copiedLabel;
      setTimeout(() => {
        if (button.isConnected) button.textContent = notice.copyLabel;
      }, 1800);
    };
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, onDone) {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      document.body.appendChild(area);
      area.select();
      document.execCommand?.('copy');
      area.remove();
      onDone();
    } catch {
      /* Ignore copy failures inside restricted frames. */
    }
  }

  function ensureChangesFeedbackPlacement() {
    const changesSection = document.getElementById('changes-section');
    const changesBody = document.getElementById('changes-body');
    const feedback = document.querySelector?.('.sc-workspace-feedback');
    if (changesSection && changesBody && feedback && feedback.parentElement !== changesSection) {
      changesSection.insertBefore(feedback, changesBody);
    }
    return { changesSection, changesBody, feedback };
  }

  function ensureErrorDismissButton(errorEl) {
    if (!errorEl || errorEl.hidden) return;
    if (errorEl.querySelector?.('.orca-error-close')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'orca-error-close';
    btn.setAttribute('aria-label', uiModel?.isZhLocale(currentLocale()) ? '关闭错误' : 'Dismiss error');
    btn.textContent = '×';
    btn.addEventListener('click', event => {
      event.stopPropagation();
      errorEl.hidden = true;
      errorEl.textContent = '';
    });
    errorEl.appendChild(btn);
  }

  function hideSshNotice() {
    if (sshNoticeNode) {
      sshNoticeNode.remove();
      sshNoticeNode = null;
    }
  }

  function showSshNotice(notice) {
    const { changesSection, changesBody } = ensureChangesFeedbackPlacement();
    if (!changesSection || !changesBody) return;
    hideSshNotice();

    const card = document.createElement('div');
    card.id = 'orca-ssh-notice';
    card.className = 'orca-ssh-notice';
    card.setAttribute('role', 'status');

    const header = document.createElement('div');
    header.className = 'orca-ssh-notice-header';
    const title = document.createElement('span');
    title.className = 'orca-ssh-notice-title';
    title.textContent = notice.title;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'orca-ssh-notice-close';
    closeBtn.setAttribute('aria-label', notice.dismissLabel);
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => hideSshNotice());
    header.append(title, closeBtn);

    const detail = document.createElement('p');
    detail.className = 'orca-ssh-notice-detail';
    detail.textContent = notice.detail;

    const actions = document.createElement('div');
    actions.className = 'orca-ssh-notice-actions';
    const code = document.createElement('code');
    code.className = 'orca-ssh-notice-code';
    code.textContent = notice.example;
    code.title = notice.example;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'orca-ssh-notice-copy';
    copyBtn.textContent = notice.copyLabel;
    copyBtn.addEventListener('click', () => copyTextQuietly(notice.example, copyBtn, notice));
    actions.append(code, copyBtn);

    card.append(header, detail, actions);
    changesSection.insertBefore(card, changesBody);
    sshNoticeNode = card;
  }

  function handleErrorElementUpdate() {
    if (handlingFeedback) return;
    const errorEl = document.getElementById('error');
    if (!errorEl) return;
    handlingFeedback = true;
    if (errorObserver) errorObserver.disconnect();
    try {
      ensureChangesFeedbackPlacement();
      if (errorEl.hidden) {
        lastErrorText = '';
        return;
      }
      const rawText = (errorEl.textContent || '').replace(/×$/, '').trim();
      if (!rawText) {
        errorEl.hidden = true;
        return;
      }
      lastErrorText = rawText;
      const notice = uiModel?.parseMissingSshNotice(rawText, currentLocale());
      if (notice) {
        errorEl.hidden = true;
        showSshNotice(notice);
      } else {
        hideSshNotice();
        ensureErrorDismissButton(errorEl);
      }
    } finally {
      if (errorObserver) {
        errorObserver.observe(errorEl, { attributes: true, attributeFilter: ['hidden'], childList: true, characterData: true, subtree: true });
      }
      handlingFeedback = false;
    }
  }

  function ensureHostFilterBar() {
    const section = document.getElementById('repositories-section');
    const list = document.getElementById('repository-list');
    if (!section || !list) return null;
    if (!hostFilterBarNode || !hostFilterBarNode.isConnected) {
      const existing = document.getElementById('orca-host-filter');
      if (existing) {
        hostFilterBarNode = existing;
      } else {
        const bar = document.createElement('div');
        bar.id = 'orca-host-filter';
        bar.className = 'orca-host-filter';
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', uiModel?.isZhLocale(currentLocale()) ? '按设备筛选' : 'Filter by host');
        bar.hidden = true;
        section.insertBefore(bar, list);
        hostFilterBarNode = bar;
      }
    }
    return hostFilterBarNode;
  }

  function renderHostFilterBar(groups, effectiveFilter) {
    const bar = ensureHostFilterBar();
    if (!bar) return;
    if (groups.length < 2) {
      bar.hidden = true;
      bar.replaceChildren?.();
      return;
    }
    const zh = uiModel.isZhLocale(currentLocale());
    const totalCount = groups.reduce((sum, group) => sum + group.count, 0);
    const pills = [
      { key: 'all', label: zh ? '全部' : 'All', count: totalCount },
      ...groups.map(group => ({ key: group.hostName, label: group.displayName, count: group.count })),
    ];

    bar.hidden = false;
    bar.replaceChildren?.();
    for (const pill of pills) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'orca-host-pill';
      btn.setAttribute('aria-pressed', String(effectiveFilter === pill.key));
      btn.dataset.host = pill.key;

      const labelSpan = document.createElement('span');
      labelSpan.textContent = pill.label;
      const countSpan = document.createElement('span');
      countSpan.className = 'orca-host-pill-count';
      countSpan.textContent = String(pill.count);
      btn.append(labelSpan, countSpan);

      btn.addEventListener('click', () => {
        repoUiState.activeHostFilter = pill.key;
        if (pill.key !== 'all' && !repoUiState.expandedDevices.includes(pill.key)) {
          repoUiState.expandedDevices = [...repoUiState.expandedDevices, pill.key];
        }
        saveRepoUiState();
        applyRepositoryGrouping();
      });
      bar.appendChild(btn);
    }
  }

  function collectRepoUnits(list) {
    const units = [];
    let currentUnit = null;
    for (const child of Array.from(list.children || [])) {
      if (!child.classList?.contains('sc-repo-row')) continue;
      if (child.classList.contains('sc-repo-linked') && currentUnit) {
        currentUnit.children.push(child);
        if (child.dataset?.current === 'true') currentUnit.current = true;
      } else {
        const selectBtn = child.querySelector?.('.sc-repo-select');
        const focusKey = selectBtn?.dataset?.focusKey || '';
        const checkoutPath = focusKey.startsWith('repo:') ? focusKey.slice(5) : '';
        const nameEl = child.querySelector?.('.sc-repo-name');
        const originalLabel = nameEl?.dataset?.orcaOriginalLabel || nameEl?.textContent || '';
        if (nameEl && !nameEl.dataset?.orcaOriginalLabel) {
          nameEl.dataset.orcaOriginalLabel = originalLabel;
        }
        const projectMeta = catalogProjectsByPath.get(checkoutPath) || null;
        currentUnit = {
          row: child,
          children: [],
          checkoutPath,
          label: originalLabel,
          current: child.dataset?.current === 'true',
          projectMeta,
          nameEl,
        };
        units.push(currentUnit);
      }
    }
    return units;
  }

  function extractExistingUnits(list) {
    const flatRows = list.querySelectorAll?.('.sc-repo-row');
    if (!flatRows || !flatRows.length) return [];
    const units = [];
    let currentUnit = null;
    for (const row of Array.from(flatRows)) {
      if (row.classList.contains('sc-repo-linked') && currentUnit) {
        currentUnit.children.push(row);
        if (row.dataset?.current === 'true') currentUnit.current = true;
      } else {
        const selectBtn = row.querySelector?.('.sc-repo-select');
        const focusKey = selectBtn?.dataset?.focusKey || '';
        const checkoutPath = focusKey.startsWith('repo:') ? focusKey.slice(5) : '';
        const nameEl = row.querySelector?.('.sc-repo-name');
        const originalLabel = nameEl?.dataset?.orcaOriginalLabel || nameEl?.textContent || '';
        if (nameEl && !nameEl.dataset?.orcaOriginalLabel) {
          nameEl.dataset.orcaOriginalLabel = originalLabel;
        }
        const projectMeta = catalogProjectsByPath.get(checkoutPath) || null;
        currentUnit = {
          row,
          children: [],
          checkoutPath,
          label: originalLabel,
          current: row.dataset?.current === 'true',
          projectMeta,
          nameEl,
        };
        units.push(currentUnit);
      }
    }
    return units;
  }

  function mountUnit(container, entry) {
    const { row, children, nameEl, meta } = entry;
    if (nameEl) {
      nameEl.textContent = meta.shortName;
      nameEl.title = meta.originalLabel;
    }
    if (!meta.isLocal && !meta.remoteReady) {
      row.dataset.orcaUnconfigured = 'true';
    } else {
      delete row.dataset.orcaUnconfigured;
    }
    container.appendChild(row);
    for (const linkedRow of children) {
      container.appendChild(linkedRow);
    }
  }

  function applyRepositoryGrouping() {
    if (enhancingRepos || !uiModel) return;
    const list = document.getElementById('repository-list');
    if (!list) return;

    const alreadyGrouped = Boolean(list.querySelector?.('.orca-device-group'));
    const units = alreadyGrouped ? extractExistingUnits(list) : collectRepoUnits(list);
    if (!units.length) {
      renderHostFilterBar([], 'all');
      updateLoadingHint();
      return;
    }
    updateLoadingHint();

    enhancingRepos = true;
    const prevScrollTop = list.scrollTop || 0;
    if (repoListObserver) repoListObserver.disconnect();
    try {
      const groups = uiModel.buildDeviceGroups({
        entries: units,
        hostsMeta: catalogHosts,
        locale: currentLocale(),
      });

      const resolved = uiModel.resolveVisibleGroups({
        groups,
        activeHostFilter: repoUiState.activeHostFilter,
        expandedDevices: repoUiState.expandedDevices,
        expandedFolders: repoUiState.expandedFolders,
      });

      if (repoUiState.activeHostFilter !== resolved.effectiveFilter) {
        repoUiState.activeHostFilter = resolved.effectiveFilter;
      }

      renderHostFilterBar(groups, resolved.effectiveFilter);

      const singleLocalOnly = groups.length === 1 && groups[0].hostName === 'local' && groups[0].folders.length === 0;
      const fragment = document.createDocumentFragment();

      if (singleLocalOnly) {
        for (const entry of resolved.groups[0].standalone) {
          mountUnit(fragment, entry);
        }
        list.replaceChildren(fragment);
        list.scrollTop = prevScrollTop;
        return;
      }

      for (const group of resolved.groups) {
        const wrapper = document.createElement('div');
        wrapper.className = 'orca-device-group';
        wrapper.dataset.host = group.hostName;

        const header = document.createElement('button');
        header.type = 'button';
        header.className = 'orca-device-header';
        header.setAttribute('aria-expanded', String(group.expanded));

        const arrow = document.createElement('span');
        arrow.className = 'orca-disclosure-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '▾';

        const name = document.createElement('span');
        name.className = 'orca-device-name';
        name.textContent = group.displayName;
        name.title = group.displayName;

        const metaBox = document.createElement('span');
        metaBox.className = 'orca-device-meta';
        const dot = document.createElement('span');
        dot.className = 'orca-status-dot';
        dot.dataset.tone = group.badge.tone;
        metaBox.appendChild(dot);

        if (group.badge.text) {
          const badge = document.createElement('span');
          badge.className = 'orca-status-badge';
          badge.dataset.tone = group.badge.tone;
          badge.textContent = group.badge.text;
          metaBox.appendChild(badge);
        }

        const count = document.createElement('span');
        count.className = 'orca-group-count';
        count.textContent = String(group.count);
        metaBox.appendChild(count);

        header.append(arrow, name, metaBox);

        const body = document.createElement('div');
        body.className = 'orca-device-body';
        body.hidden = !group.expanded;

        header.addEventListener('click', () => {
          const nextExpanded = body.hidden;
          body.hidden = !nextExpanded;
          header.setAttribute('aria-expanded', String(nextExpanded));
          const currentSet = new Set(repoUiState.expandedDevices);
          if (nextExpanded) currentSet.add(group.hostName);
          else currentSet.delete(group.hostName);
          repoUiState.expandedDevices = [...currentSet];
          saveRepoUiState();
        });

        for (const folder of group.folders) {
          const folderWrap = document.createElement('div');
          folderWrap.className = 'orca-folder-group';
          folderWrap.dataset.folder = folder.key;

          const folderHeader = document.createElement('button');
          folderHeader.type = 'button';
          folderHeader.className = 'orca-folder-header';
          folderHeader.setAttribute('aria-expanded', String(folder.expanded));

          const folderArrow = document.createElement('span');
          folderArrow.className = 'orca-disclosure-arrow';
          folderArrow.setAttribute('aria-hidden', 'true');
          folderArrow.textContent = '▾';

          const folderName = document.createElement('span');
          folderName.className = 'orca-folder-name';
          folderName.textContent = folder.name;
          folderName.title = folder.name;

          const folderCount = document.createElement('span');
          folderCount.className = 'orca-group-count';
          folderCount.textContent = String(folder.count);

          folderHeader.append(folderArrow, folderName, folderCount);

          const folderBody = document.createElement('div');
          folderBody.className = 'orca-folder-body';
          folderBody.hidden = !folder.expanded;

          folderHeader.addEventListener('click', () => {
            const nextExpanded = folderBody.hidden;
            folderBody.hidden = !nextExpanded;
            folderHeader.setAttribute('aria-expanded', String(nextExpanded));
            const currentSet = new Set(repoUiState.expandedFolders);
            if (nextExpanded) currentSet.add(folder.key);
            else currentSet.delete(folder.key);
            repoUiState.expandedFolders = [...currentSet];
            saveRepoUiState();
          });

          for (const entry of folder.entries) {
            mountUnit(folderBody, entry);
          }
          folderWrap.append(folderHeader, folderBody);
          body.appendChild(folderWrap);
        }

        for (const entry of group.standalone) {
          mountUnit(body, entry);
        }

        wrapper.append(header, body);
        fragment.appendChild(wrapper);
      }

      list.replaceChildren(fragment);
      list.scrollTop = prevScrollTop;
    } finally {
      if (repoListObserver) {
        repoListObserver.observe(list, { childList: true });
      }
      enhancingRepos = false;
    }
  }

  let groupingScheduled = false;
  function scheduleRepoGrouping() {
    if (groupingScheduled) return;
    groupingScheduled = true;
    queueMicrotask(() => {
      groupingScheduled = false;
      applyRepositoryGrouping();
    });
  }

  function installDomEnhancers() {
    if (typeof MutationObserver !== 'function') return;
    ensureChangesFeedbackPlacement();

    const list = document.getElementById('repository-list');
    if (list && !repoListObserver) {
      repoListObserver = new MutationObserver(() => {
        if (!enhancingRepos) applyRepositoryGrouping();
      });
      repoListObserver.observe(list, { childList: true });
      applyRepositoryGrouping();
    }

    const errorEl = document.getElementById('error');
    if (errorEl && !errorObserver) {
      errorObserver = new MutationObserver(() => {
        handleErrorElementUpdate();
      });
      errorObserver.observe(errorEl, { attributes: true, attributeFilter: ['hidden'], childList: true, characterData: true, subtree: true });
      handleErrorElementUpdate();
    }

    const langObserver = new MutationObserver(() => {
      if (lastErrorText) {
        const notice = uiModel?.parseMissingSshNotice(lastErrorText, currentLocale());
        if (notice) showSshNotice(notice);
      }
      if (hostFilterBarNode) {
        hostFilterBarNode.setAttribute('aria-label', uiModel?.isZhLocale(currentLocale()) ? '按设备筛选' : 'Filter by host');
      }
      updateLoadingHint();
      scheduleRepoGrouping();
    });
    if (document.documentElement) {
      langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
    }
  }

  // Provide Orca's UI locale as the default language hint before panel-locale.mjs initializes.
  if (!window.openai) {
    window.openai = {
      widgetState: {
        language: resolveInitialLocale(orca.locale),
      },
    };
  }

  applyThemeScheme(detectDocumentTheme());
  orca.on?.('theme', payload => {
    applyThemeScheme(payload?.colorScheme || detectDocumentTheme());
  });

  // Open external links through Orca's user-gesture shell API, and mark manual refresh clicks.
  document.addEventListener('click', event => {
    if (event.target?.closest?.('#refresh')) {
      pendingForceRefresh = true;
    }
    const link = event.target?.closest?.('a[href]');
    if (!link) return;
    const href = link.getAttribute('href') || '';
    if (!/^(https?:|mailto:)/i.test(href)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    orca.shell?.openExternal?.(link.href)?.catch?.(() => {});
  }, true);

  orca.plugin?.on?.('workspace.changed', payload => {
    emitWorkspaceChange(workspaceKeyFrom(payload));
  });

  orca.on?.('workspace.changed', payload => {
    emitWorkspaceChange(workspaceKeyFrom(payload?.context));
  });

  if (typeof document.addEventListener === 'function') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        installDomEnhancers();
        void loadRepoUiState();
      }, { once: true });
    } else {
      queueMicrotask(() => {
        installDomEnhancers();
        void loadRepoUiState();
      });
    }
  }

  window.sidecar = {
    conversationId: '',
    async getWorkspaceUris() {
      try {
        const context = await orca.plugin.request('git-workbench.context', {});
        const key = workspaceKeyFrom(context);
        currentWorkspaceKey = key;
        return key ? [key] : [];
      } catch {
        try {
          if (orca.host?.has?.('workspace.readContext')) {
            const context = await orca.host.call('workspace.readContext', {});
            const key = workspaceKeyFrom(context);
            currentWorkspaceKey = key;
            return key ? [key] : [];
          }
        } catch {
          /* Ignore fallback context read failures. */
        }
        return [];
      }
    },
    onWorkspaceChange(listener) {
      if (typeof listener !== 'function') return () => {};
      workspaceListeners.add(listener);
      return () => workspaceListeners.delete(listener);
    },
    async fetch(url, options = {}) {
      const method = String(options.method || 'GET').toUpperCase();
      if (url === '/api/preferences') {
        if (method === 'GET') {
          try {
            const prefs = await orca.storage.get(PREFERENCES_KEY);
            const data = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
            return jsonResponse(200, data);
          } catch {
            return jsonResponse(200, {});
          }
        }
        if (method === 'POST') {
          try {
            const parsed = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              await orca.storage.set(PREFERENCES_KEY, parsed);
            }
            return jsonResponse(200, { ok: true });
          } catch (error) {
            return jsonResponse(500, { error: String(error?.message || 'Failed to save preferences.') });
          }
        }
      }

      if (url === '/api/tool' && method === 'POST') {
        const parsed = typeof options.body === 'string' ? JSON.parse(options.body) : (options.body || {});
        const toolName = parsed.name;
        const toolArgs = parsed.arguments || {};
        const forceRefresh = toolName === 'git_projects' && pendingForceRefresh;
        if (forceRefresh) pendingForceRefresh = false;
        if (toolName === 'git_projects' && !hasLoadedCatalogOnce) {
          catalogLoading = true;
          updateLoadingHint();
        }
        const timeoutMs = toolTimeoutMs(toolName, toolArgs);
        try {
          const result = await orca.plugin.request(
            'git-workbench.tool',
            {
              name: toolName,
              arguments: toolArgs,
              workspaceId: currentWorkspaceKey || undefined,
              locale: currentLocale(),
              ...(forceRefresh ? { forceRefresh: true } : {}),
            },
            { signal: options.signal, timeoutMs },
          );
          if (toolName === 'git_projects' && result?.structuredContent) {
            recordCatalogMetadata(result.structuredContent);
            scheduleRepoGrouping();
          } else if (['source_control_panel', 'git_status'].includes(toolName) && result?.structuredContent?.checkout) {
            hideSshNotice();
          }
          return jsonResponse(200, result);
        } catch (error) {
          if (toolName === 'git_projects') {
            hasLoadedCatalogOnce = true;
            catalogLoading = false;
            updateLoadingHint();
          }
          if (error?.name === 'AbortError' || error?.code === 'cancelled') {
            const abortError = new Error('Aborted');
            abortError.name = 'AbortError';
            throw abortError;
          }
          if (error?.code === 'timeout') {
            return jsonResponse(504, { error: 'Git request timed out. Refresh to verify the result.' });
          }
          return jsonResponse(500, { error: String(error?.message || 'Request failed.') });
        }
      }

      return jsonResponse(404, { error: 'Not found.' });
    },
  };
})();
