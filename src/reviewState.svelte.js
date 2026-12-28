import { tick } from 'svelte';
import {
  diffKey,
  estimatedHeight,
  fileId,
  formatComments,
  isRenderable,
  LARGE_FILE_LINES,
  orderFiles,
  parseContents,
} from './review.js';
import { primeHighlight } from './pierre.js';
import { resetRenderBudget } from './renderScheduler.js';
import { scrollToCard } from './scrollToCard.js';

const NO_COMMENTS = [];
const PRELOAD_MARGIN = 1500;
const PRELOAD_TIMEOUT = 1500;

const validModes = new Set(['all', 'base', 'staged', 'unstaged']);
const initialMode = new URLSearchParams(window.location.search).get('mode');
const initialBase = new URLSearchParams(window.location.search).get('base');
const initialRepo = new URLSearchParams(window.location.search).get('repo');
const initialWorktree = new URLSearchParams(window.location.search).get('worktree');
const DIFF_STYLE_KEY = 'difero:diff-style';
const initialDiffStyle = localStorage.getItem(DIFF_STYLE_KEY) === 'split' ? 'split' : 'unified';

export class ReviewState {
  mode = $state(validModes.has(initialMode) ? initialMode : 'all');
  base = $state(initialBase || '');
  loadedBase = $state('');
  branches = $state.raw([]);
  loadedMode = $state(this.mode);
  root = $state('');
  workspace = $state('');
  repos = $state.raw([]);
  worktrees = $state.raw([]);
  canReveal = $state(false);
  repo = $state(initialRepo || '');
  worktree = $state(initialWorktree || '');
  loadedTarget = $state.raw({});
  multiple = $derived(Boolean(this.workspace) || this.worktrees.length > 1);
  targets = $derived(reviewTargets(this.repos, this.worktrees));
  diffStyle = $state(initialDiffStyle);
  files = $state.raw([]);
  comments = $state.raw([]);
  otherComments = $state.raw([]);
  draft = $state.raw(null);
  loading = $state(false);
  staging = $state(false);
  loaded = $state(false);
  activeFile = $state(null);
  search = $state('');
  collapsedFolders = $state.raw(new Set());
  collapsedFiles = $state.raw({});
  toastMessage = $state('');
  toastVisible = $state(false);
  toastAction = $state.raw(null);
  loadedVersion = $state('');
  latestVersion = $state('');
  stale = $derived(
    Boolean(this.loadedVersion && this.latestVersion && this.loadedVersion !== this.latestVersion),
  );
  commentsByPath = $derived(groupByPath(this.comments, this.previousGroups));
  previousGroups = new Map();
  request = 0;
  snapshot = null;
  expiredSnapshot = null;
  navigation = null;
  diffs = new Map();
  events = null;
  eventsTarget = null;
  toastTimer;

  commentsFor(path) {
    return this.commentsByPath.get(path) ?? NO_COMMENTS;
  }

  draftFor(path) {
    return this.draft?.path === path ? this.draft : null;
  }

  loadDiff(file, snapshot = this.snapshot) {
    const key = diffKey(file);
    let diff = this.diffs.get(key);
    if (!diff) {
      const params = new URLSearchParams({ snapshot, path: file.path });
      diff = fetch(`/api/file?${params}`, { cache: 'no-store' })
        .then(async (response) => {
          if (response.status === 404 && snapshot === this.snapshot) {
            this.reloadExpiredSnapshot(snapshot);
            throw new Error('Snapshot expired');
          }
          if (!response.ok) throw new Error(await response.text());
          return parseContents(file, await response.json());
        })
        .catch((error) => {
          if (this.diffs.get(key) === diff) this.diffs.delete(key);
          if (snapshot === this.snapshot && snapshot !== this.expiredSnapshot)
            this.toast(`Could not load ${file.path}: ${error.message}`);
          throw error;
        });
      this.diffs.set(key, diff);
    }
    return diff;
  }

  reloadExpiredSnapshot(snapshot) {
    if (this.expiredSnapshot === snapshot) return;
    this.expiredSnapshot = snapshot;
    this.reload();
  }

  // Waits for the diffs that will be on screen so the new list doesn't flash empty cards.
  async preloadDiffs(files, snapshot) {
    const top = window.scrollY - PRELOAD_MARGIN;
    const bottom = window.scrollY + window.innerHeight + PRELOAD_MARGIN;
    const pending = [];
    let offset = 0;
    for (const file of files) {
      if (offset > bottom) break;
      const collapsed = this.isFileCollapsed(file);
      const height = 64 + (collapsed || !isRenderable(file) ? 0 : estimatedHeight(file));
      if (offset + height >= top && !collapsed && isRenderable(file)) {
        pending.push(
          this.loadDiff(file, snapshot)
            .then(primeHighlight)
            .catch(() => {}),
        );
      }
      offset += height;
    }
    await Promise.race([
      Promise.all(pending),
      new Promise((resolve) => setTimeout(resolve, PRELOAD_TIMEOUT)),
    ]);
  }

  setDiffStyle(style) {
    this.diffStyle = style;
    localStorage.setItem(DIFF_STYLE_KEY, style);
  }

  commentsKey(root = this.root) {
    return `difero:comments:${root}`;
  }

  collapsedFilesKey() {
    return `difero:collapsed-files:${this.root}`;
  }

  readComments(root) {
    try {
      const value = JSON.parse(localStorage.getItem(this.commentsKey(root)) || '[]');
      return Array.isArray(value)
        ? value.filter(
            (item) =>
              typeof item.path === 'string' &&
              Number.isInteger(item.line) &&
              typeof item.text === 'string',
          )
        : [];
    } catch {
      return [];
    }
  }

  loadComments() {
    this.comments = this.readComments(this.root);
    this.loadOtherComments();
  }

  loadOtherComments() {
    this.otherComments = this.targets
      .filter(({ root }) => root !== this.root)
      .map(({ name, root }) => ({ name, root, comments: this.readComments(root) }))
      .filter(({ comments }) => comments.length);
  }

  loadCollapsedFiles() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(this.collapsedFilesKey()) || '{}');
      this.collapsedFiles = Object.fromEntries(
        Object.entries(saved).filter(([, collapsed]) => typeof collapsed === 'boolean'),
      );
    } catch {
      this.collapsedFiles = {};
    }
  }

  saveComments() {
    localStorage.setItem(this.commentsKey(), JSON.stringify(this.comments));
  }

  toast(message, action = null) {
    this.toastMessage = message;
    this.toastAction = action;
    this.toastVisible = true;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.hideToast(), action ? 6000 : 2800);
  }

  holdToast() {
    clearTimeout(this.toastTimer);
  }

  releaseToast() {
    if (!this.toastVisible) return;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.hideToast(), 2000);
  }

  hideToast() {
    clearTimeout(this.toastTimer);
    this.toastVisible = false;
    this.toastAction = null;
  }

  repoKey() {
    return `difero:repo:${this.workspace}`;
  }

  async loadRepos() {
    try {
      const response = await fetch('/api/repos', { cache: 'no-store' });
      if (!response.ok) throw new Error(await response.text());
      const result = await response.json();
      this.workspace = result.workspace || '';
      this.repos = result.repos;
      this.worktrees = result.worktrees ?? [];
      this.canReveal = Boolean(result.reveal);
      this.loadOtherComments();
    } catch (error) {
      this.toast(`Could not load repositories: ${error.message}`);
      return;
    }
    if (!this.workspace || this.repos.some(({ name }) => name === this.repo)) {
      if (!this.worktree || this.worktreeOptions().some(({ key }) => key === this.worktree)) return;
      if (this.loaded) this.switchRepo(this.repo);
      else {
        this.updateUrl('worktree', '');
        this.worktree = '';
      }
      return;
    }
    const saved = localStorage.getItem(this.repoKey());
    const repo =
      this.repos.find(({ name }) => name === saved) ??
      this.repos.find(({ changes }) => changes) ??
      this.repos[0];
    if (!repo) {
      this.clearRepo();
    } else if (this.loaded) {
      this.switchRepo(repo.name);
    } else {
      this.updateUrl('repo', repo.name);
      this.updateUrl('worktree', '');
      this.repo = repo.name;
      this.worktree = '';
    }
  }

  worktreeOptions(repo = this.repo) {
    return this.workspace
      ? (this.repos.find(({ name }) => name === repo)?.worktrees ?? [])
      : this.worktrees.filter(({ current }) => !current);
  }

  target(repo = this.repo, worktree = this.worktree) {
    return { ...(this.workspace ? { repo } : {}), ...(worktree ? { worktree } : {}) };
  }

  targetName(root = this.root) {
    return this.targets.find((target) => target.root === root)?.name ?? root.split('/').at(-1);
  }

  watchChanges(target) {
    const params = new URLSearchParams(target);
    if (this.events && this.eventsTarget === `${params}`) return;
    this.unwatchChanges();
    this.eventsTarget = `${params}`;
    this.events = new EventSource(`/api/events?${params}`);
    this.events.onmessage = (event) => {
      this.latestVersion = JSON.parse(event.data).version;
    };
  }

  unwatchChanges() {
    this.events?.close();
    this.events = null;
    this.eventsTarget = null;
    this.latestVersion = '';
  }

  clearRepo() {
    this.unwatchChanges();
    this.request++;
    this.repo = '';
    this.worktree = '';
    this.loadedTarget = {};
    this.updateUrl('repo', '');
    this.updateUrl('worktree', '');
    document.title = `Difero - ${this.workspace.split(/[\\/]/).filter(Boolean).slice(-2).join('/')}`;
    this.root = '';
    this.comments = [];
    this.loadOtherComments();
    this.files = [];
    this.snapshot = null;
    this.activeFile = null;
    this.draft = null;
    this.loading = false;
    this.loaded = true;
  }

  async start() {
    await this.loadRepos();
    await this.reload();
  }

  async reload({ repos = false } = {}) {
    if (this.workspace && !this.repo) return this.loadRepos();
    const currentRequest = ++this.request;
    this.loading = true;
    const refreshRepos = this.multiple && this.loaded;
    try {
      const target = this.target();
      const params = new URLSearchParams({ mode: this.mode, ...target });
      if (this.mode === 'base' && this.base) params.set('base', this.base);
      const response = await fetch(`/api/diff?${params}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(await response.text());
      const result = await response.json();
      if (currentRequest !== this.request) return;
      const rootChanged = this.root !== result.root;
      this.root = result.root;
      if (rootChanged) {
        this.loadComments();
        this.loadCollapsedFiles();
      }
      const parts = result.cwd.split(/[\\/]/).filter(Boolean);
      document.title = `Difero - ${parts.slice(-2).join('/')}`;
      const files = orderFiles(result.files);
      const keys = new Set(files.map(diffKey));
      for (const key of this.diffs.keys()) if (!keys.has(key)) this.diffs.delete(key);
      await this.preloadDiffs(files, result.snapshot);
      if (currentRequest !== this.request) return;
      this.snapshot = result.snapshot;
      this.loadedMode = result.mode;
      this.loadedTarget = target;
      this.loadedVersion = result.version;
      this.watchChanges(target);
      this.loadedBase = result.base || '';
      this.branches = result.branches || [];
      if (result.mode === 'base') this.base = result.base || '';
      this.files = files;
      resetRenderBudget();
      this.activeFile = this.files[0]?.path || null;
      await tick();
      this.updateActiveFile();
      if (repos && refreshRepos) this.loadRepos();
    } catch (error) {
      if (refreshRepos) await this.loadRepos();
      if (currentRequest === this.request) this.toast(`Could not load diff: ${error.message}`);
    } finally {
      if (currentRequest === this.request) {
        this.loading = false;
        this.loaded = true;
      }
    }
  }

  updateUrl(key, value) {
    const url = new URL(window.location.href);
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
    history.replaceState(null, '', url);
  }

  setMode(nextMode) {
    if (this.mode === nextMode) return;
    this.mode = nextMode;
    this.updateUrl('mode', nextMode);
    this.draft = null;
    this.reload();
  }

  setBase(base) {
    if (this.base === base) return;
    this.base = base;
    this.updateUrl('base', base);
    this.draft = null;
    this.reload();
  }

  setRepo(repo, worktree = '') {
    if (this.repo === repo && this.worktree === worktree) return;
    if (this.workspace) localStorage.setItem(this.repoKey(), repo);
    this.switchRepo(repo, worktree);
  }

  switchRepo(repo, worktree = '') {
    this.repo = repo;
    this.worktree = worktree;
    this.updateUrl('repo', repo);
    this.updateUrl('worktree', worktree);
    this.base = '';
    this.updateUrl('base', '');
    this.draft = null;
    this.search = '';
    this.collapsedFolders = new Set();
    window.scrollTo({ top: 0, behavior: 'instant' });
    this.reload();
  }

  // scope 'all' includes the workspace's other repositories; 'repo' only the current one.
  async copyComments({ clear, scope = 'all' }) {
    const current = {
      name: this.targetName(),
      root: this.root,
      comments: this.comments,
    };
    const groups = [current, ...(scope === 'all' ? this.otherComments : [])]
      .filter(({ comments }) => comments.length)
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!groups.length) return;
    // Comments from more than one repository or worktree sit under its name.
    const text =
      this.workspace || groups.length > 1
        ? groups.map(({ name, comments }) => `${name}/\n${formatComments(comments)}`).join('\n\n')
        : formatComments(groups[0].comments);
    try {
      await navigator.clipboard.writeText(text);
      if (clear) {
        for (const group of groups) {
          if (group === current) {
            this.comments = [];
            this.draft = null;
            this.saveComments();
          } else {
            localStorage.removeItem(this.commentsKey(group.root));
          }
        }
        this.loadOtherComments();
      }
      const from = groups.length > 1 ? ` from ${groups.length} repositories` : '';
      if (clear) {
        this.toast(`Comments${from} copied and cleared`, {
          label: 'Undo',
          run: () => this.restoreComments(groups),
        });
      } else {
        this.toast(`Comments${from} copied`);
      }
    } catch {
      this.toast('Clipboard access failed. Check browser permissions.');
    }
  }

  async stageAll() {
    if (this.staging || (this.workspace && !this.repo)) return;
    const params = new URLSearchParams(this.target());
    this.staging = true;
    try {
      const response = await fetch(`/api/stage?${params}`, { method: 'POST' });
      if (!response.ok) throw new Error(await response.text());
      const { changed, ...snapshot } = await response.json();
      const where = this.multiple ? ` in ${this.targetName()}` : '';
      if (!changed) this.toast(`Nothing to stage${where}`);
      else if (!snapshot.before || !snapshot.after) this.toast(`Staged all changes${where}`);
      else {
        this.toast(`Staged all changes${where}`, {
          label: 'Undo',
          run: () => this.undoStageAll(params, snapshot),
        });
      }
      if (changed) this.reload({ repos: true });
    } catch (error) {
      this.toast(`Could not stage changes: ${error.message}`);
    } finally {
      this.staging = false;
    }
  }

  async removeWorktree(repo, worktree, { force = false } = {}) {
    const params = new URLSearchParams({
      ...(this.workspace ? { repo } : {}),
      worktree,
      ...(force ? { force: '1' } : {}),
    });
    try {
      const response = await fetch(`/api/worktree/remove?${params}`, { method: 'POST' });
      if (!response.ok) throw new Error(await response.text());
      this.toast(`Deleted worktree ${worktree}`);
    } catch (error) {
      this.toast(`Could not delete worktree: ${error.message}`);
    }
    await this.loadRepos();
  }

  async revealFile(path) {
    const params = new URLSearchParams({ path, ...this.target() });
    try {
      const response = await fetch(`/api/reveal?${params}`, { method: 'POST' });
      if (!response.ok) throw new Error(await response.text());
    } catch (error) {
      this.toast(`Could not reveal ${path}: ${error.message}`);
    }
  }

  async copyPath(path) {
    const fullPath = `${this.root}/${path}`;
    try {
      await navigator.clipboard.writeText(fullPath);
      this.toast(`Copied ${fullPath}`);
    } catch {
      this.toast('Clipboard access failed. Check browser permissions.');
    }
  }

  async undoStageAll(params, snapshot) {
    try {
      const response = await fetch(`/api/stage/undo?${params}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(snapshot),
      });
      if (!response.ok) throw new Error(await response.text());
      this.toast('Staging undone');
      this.reload({ repos: true });
    } catch (error) {
      this.toast(`Could not undo staging: ${error.message}`);
    }
  }

  restoreComments(groups) {
    for (const { root, comments } of groups) {
      const current = root === this.root ? this.comments : this.readComments(root);
      const ids = new Set(current.map(({ id }) => id));
      const restored = [...comments.filter(({ id }) => !ids.has(id)), ...current];
      if (root === this.root) {
        this.comments = restored;
        this.saveComments();
      } else {
        localStorage.setItem(this.commentsKey(root), JSON.stringify(restored));
      }
    }
    this.loadOtherComments();
    this.toast('Comments restored');
  }

  async navigateToFile(path) {
    this.activeFile = path;
    const parts = path.split('/');
    const expanded = new Set(this.collapsedFolders);
    for (let index = 1; index < parts.length; index++) {
      expanded.delete(parts.slice(0, index).join('/'));
    }
    this.collapsedFolders = expanded;
    await tick();
    const card = document.getElementById(fileId(path));
    if (!card) return;
    this.navigation?.abort();
    const navigation = (this.navigation = new AbortController());
    const { signal } = navigation;
    for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) {
      window.addEventListener(type, () => navigation.abort(), { once: true, signal });
    }
    await scrollToCard(card, signal);
    navigation.abort();
    if (this.navigation === navigation) this.navigation = null;
  }

  moveFile(direction) {
    if (!this.files.length) return;
    const index = this.files.findIndex((file) => file.path === this.activeFile);
    const next = Math.max(0, Math.min(this.files.length - 1, index + direction));
    this.navigateToFile(this.files[next].path);
  }

  updateActiveFile() {
    if (!this.files.length || this.navigation) return;
    const threshold = 87;
    let low = 0;
    let high = this.files.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      const card = document.getElementById(fileId(this.files[middle].path));
      if (card && card.getBoundingClientRect().bottom > threshold) high = middle;
      else low = middle + 1;
    }
    this.activeFile = this.files[low].path;
  }

  toggleFolder(path) {
    const next = new Set(this.collapsedFolders);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    this.collapsedFolders = next;
  }

  isFileCollapsed(file) {
    return this.collapsedFiles[file.path] ?? file.additions + file.deletions > LARGE_FILE_LINES;
  }

  async toggleFile(file) {
    const card = document.getElementById(fileId(file.path));
    const bounds = card?.getBoundingClientRect();
    const wasSticky = bounds && bounds.top < 86 && bounds.bottom > 86;
    this.collapsedFiles = {
      ...this.collapsedFiles,
      [file.path]: !this.isFileCollapsed(file),
    };
    sessionStorage.setItem(this.collapsedFilesKey(), JSON.stringify(this.collapsedFiles));
    if (wasSticky && this.isFileCollapsed(file)) {
      await tick();
      requestAnimationFrame(() => {
        const top = card.getBoundingClientRect().top + window.scrollY - 86;
        window.scrollTo({ top: Math.max(0, top), behavior: 'instant' });
        this.updateActiveFile();
      });
    }
  }

  beginComment(path, line, side) {
    if (!line) return;
    this.draft = { path, line, side: side || 'additions', text: '' };
  }

  editComment(id) {
    const comment = this.comments.find((item) => item.id === id);
    if (comment) this.draft = { ...comment, editingId: id };
  }

  addComment() {
    if (!this.draft?.text.trim()) return;
    const { editingId, ...comment } = this.draft;
    this.comments = editingId
      ? this.comments.map((item) =>
          item.id === editingId ? { ...comment, text: comment.text.trim() } : item,
        )
      : [...this.comments, { ...comment, id: crypto.randomUUID(), text: comment.text.trim() }];
    this.draft = null;
    this.saveComments();
    this.toast(editingId ? 'Comment updated' : 'Comment added');
  }

  deleteComment(id) {
    const index = this.comments.findIndex((item) => item.id === id);
    if (index === -1) return;
    const comment = this.comments[index];
    const root = this.root;
    this.comments = this.comments.filter((item) => item.id !== id);
    this.saveComments();
    this.toast('Comment deleted', {
      label: 'Undo',
      run: () => this.restoreComment(root, comment, index),
    });
  }

  restoreComment(root, comment, index) {
    const current = root === this.root ? this.comments : this.readComments(root);
    if (current.some(({ id }) => id === comment.id)) return;
    const restored = current.toSpliced(Math.min(index, current.length), 0, comment);
    if (root === this.root) {
      this.comments = restored;
      this.saveComments();
    } else {
      localStorage.setItem(this.commentsKey(root), JSON.stringify(restored));
      this.loadOtherComments();
    }
    this.toast('Comment restored');
  }

  destroy() {
    this.unwatchChanges();
    clearTimeout(this.toastTimer);
  }
}

function reviewTargets(repos, worktrees) {
  if (repos.length) {
    return repos.flatMap((repo) => [
      { name: repo.name, root: repo.path, repo: repo.name, worktree: '' },
      ...repo.worktrees.map(({ key, path }) => ({
        name: `${repo.name}@${key}`,
        root: path,
        repo: repo.name,
        worktree: key,
      })),
    ]);
  }
  const main = (worktrees.find((item) => item.main) ?? worktrees[0])?.path.split('/').at(-1);
  return worktrees.map(({ key, path, main: isMain, current }) => ({
    name: isMain ? main : `${main}@${key}`,
    root: path,
    repo: '',
    worktree: current ? '' : key,
  }));
}

// Reuses unchanged arrays so only diffs whose comments changed re-render.
function groupByPath(comments, previous) {
  const groups = new Map();
  for (const comment of comments) {
    const group = groups.get(comment.path);
    if (group) group.push(comment);
    else groups.set(comment.path, [comment]);
  }
  for (const [path, group] of groups) {
    const old = previous.get(path);
    if (old?.length === group.length && old.every((item, index) => item === group[index])) {
      groups.set(path, old);
    }
  }
  previous.clear();
  for (const [path, group] of groups) previous.set(path, group);
  return groups;
}
