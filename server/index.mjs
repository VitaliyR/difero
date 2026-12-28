import { realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { serveAsset } from './assets.mjs';
import {
  countChanges,
  findRepo,
  findRepos,
  findRoot,
  listWorktrees,
  mapLimit,
  removeWorktree,
  stageAll,
  undoStageAll,
} from './git.mjs';
import { createSnapshots, serveDiff, serveFile } from './routes/diff.mjs';
import { createEvents } from './routes/events.mjs';
import { serveImage } from './routes/image.mjs';
import { canReveal, revealFile } from './reveal.mjs';

async function openWorkspace(cwd) {
  try {
    return { root: await findRoot(cwd), repos: null };
  } catch (error) {
    const repos = await findRepos(cwd).catch(() => []);
    if (!repos.length) throw error;
    return { root: cwd, repos };
  }
}

function isSameOrigin(request) {
  return request.headers['sec-fetch-site'] === 'same-origin';
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request.setEncoding('utf8')) body += chunk;
  try {
    return JSON.parse(body);
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { status: 400 });
  }
}

function sendJson(response, value) {
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

async function withCounts(entries) {
  const counts = await mapLimit(entries, 8, ({ path }) =>
    countChanges(path).catch(() => ({ changes: null })),
  );
  return entries.map((entry, index) => ({ ...entry, ...counts[index] }));
}

function hasChanges({ changes, worktrees = [] }) {
  return Boolean(changes) || worktrees.some(({ changes }) => changes);
}

// Each repository of a folder lists its other worktrees, wherever they are. A worktree that sits
// in the folder too is listed under its repository instead of on its own.
async function workspaceRepos(root) {
  const found = await mapLimit(await findRepos(root), 8, async (repo) => ({
    ...repo,
    realPath: await realpath(repo.path).catch(() => repo.path),
    worktrees: await listWorktrees(repo.path).catch(() => []),
  }));
  const groups = new Map();
  for (const repo of found) {
    const id = repo.worktrees[0]?.path ?? repo.realPath;
    groups.set(id, [...(groups.get(id) ?? []), repo]);
  }
  return [...groups.values()].map((members) => {
    const head =
      members.find(
        ({ realPath, worktrees }) => worktrees[0]?.main && worktrees[0].path === realPath,
      ) ?? members[0];
    const self = head.worktrees.find(({ path }) => path === head.realPath);
    return {
      name: head.name,
      path: head.path,
      key: self?.key ?? null,
      branch: self?.branch ?? null,
      main: self?.main ?? true,
      worktrees: head.worktrees.filter(({ path }) => path !== head.realPath),
    };
  });
}

async function singleWorktrees(root) {
  const worktrees = await listWorktrees(root).catch(() => []);
  if (worktrees.length < 2) return [];
  const self = await realpath(root).catch(() => root);
  return worktrees.map((worktree) =>
    worktree.path === self ? { ...worktree, path: root, current: true } : worktree,
  );
}

async function serveRepos(response, { root, workspace, reveal, knownRepos, knownWorktrees }) {
  knownWorktrees.clear();
  if (!workspace) {
    const worktrees = await withCounts(await singleWorktrees(root));
    for (const { key, path } of worktrees) knownWorktrees.set(`${root}\0${key}`, path);
    sendJson(response, { workspace: null, repos: [], worktrees, reveal });
    return;
  }
  const found = await workspaceRepos(root);
  knownRepos.clear();
  for (const repo of found) {
    knownRepos.set(repo.name, repo);
    for (const { key, path } of repo.worktrees) knownWorktrees.set(`${repo.path}\0${key}`, path);
  }
  const counted = await withCounts(found.flatMap((repo) => [repo, ...repo.worktrees]));
  let next = 0;
  const repos = found
    .map((repo) => {
      const counts = counted[next++];
      return { ...counts, worktrees: repo.worktrees.map(() => counted[next++]) };
    })
    .sort((a, b) => hasChanges(b) - hasChanges(a));
  sendJson(response, { workspace: root, repos, worktrees: [], reveal });
}

export async function startServer({
  cwd,
  assetsDir,
  port = 0,
  fallbackToFreePort = false,
  reveal = canReveal(),
}) {
  const { root, repos } = await openWorkspace(cwd);
  const workspace = Boolean(repos);
  const snapshots = createSnapshots();
  const events = createEvents();
  const knownRepos = new Map(repos?.map((repo) => [repo.name, repo]));
  const knownWorktrees = new Map();
  async function repoRoot(url) {
    if (!workspace) return root;
    const name = url.searchParams.get('repo');
    const repo = knownRepos.get(name) ?? (await findRepo(root, name));
    if (!repo) throw Object.assign(new Error('Unknown repository'), { status: 400 });
    knownRepos.set(repo.name, repo);
    return repo.path;
  }
  async function targetRoot(url) {
    const repo = await repoRoot(url);
    const key = url.searchParams.get('worktree');
    if (!key) return repo;
    const known = knownWorktrees.get(`${repo}\0${key}`);
    if (known) return known;
    const worktree = (await listWorktrees(repo)).find((item) => item.key === key);
    if (!worktree) throw Object.assign(new Error('Unknown worktree'), { status: 400 });
    knownWorktrees.set(`${repo}\0${key}`, worktree.path);
    return worktree.path;
  }
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'POST' && url.pathname.startsWith('/api/stage')) {
        if (!isSameOrigin(request)) {
          response.writeHead(403).end('Forbidden');
          return;
        }
        if (url.pathname === '/api/stage') {
          sendJson(response, await stageAll(await targetRoot(url)));
          return;
        }
        if (url.pathname === '/api/stage/undo') {
          await undoStageAll(await targetRoot(url), await readJson(request));
          response.writeHead(204).end();
          return;
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/worktree/remove') {
        if (!isSameOrigin(request)) {
          response.writeHead(403).end('Forbidden');
          return;
        }
        const repo = await repoRoot(url);
        const key = url.searchParams.get('worktree');
        const self = await realpath(repo).catch(() => repo);
        const worktree = (await listWorktrees(repo)).find((item) => item.key === key);
        if (!worktree || worktree.main || worktree.path === self) {
          throw Object.assign(new Error('Cannot delete this worktree'), { status: 400 });
        }
        await removeWorktree(repo, worktree.path, { force: url.searchParams.has('force') });
        knownWorktrees.delete(`${repo}\0${key}`);
        response.writeHead(204).end();
        return;
      }
      if (request.method === 'POST' && url.pathname === '/api/reveal') {
        if (!reveal || !isSameOrigin(request)) {
          response.writeHead(403).end('Forbidden');
          return;
        }
        await revealFile(await targetRoot(url), url.searchParams.get('path'));
        response.writeHead(204).end();
        return;
      }
      if (request.method !== 'GET') {
        response.writeHead(405).end('Method not allowed');
        return;
      }
      if (url.pathname === '/api/repos') {
        await serveRepos(response, { root, workspace, reveal, knownRepos, knownWorktrees });
        return;
      }
      if (url.pathname === '/api/diff') {
        const target = await targetRoot(url);
        const selected = workspace || url.searchParams.has('worktree');
        await serveDiff(response, url, { root: target, cwd: selected ? target : cwd, snapshots });
        return;
      }
      if (url.pathname === '/api/events') {
        await events.serve(response, await targetRoot(url));
        return;
      }
      if (url.pathname === '/api/file') {
        serveFile(response, url, { snapshots });
        return;
      }
      if (url.pathname === '/api/image') {
        await serveImage(response, url, { root: await targetRoot(url) });
        return;
      }
      await serveAsset(response, url, assetsDir);
    } catch (error) {
      response.writeHead(error.status ?? (error.code === 'ENOENT' ? 404 : 500), {
        'content-type': 'text/plain; charset=utf-8',
      });
      response.end(error.code === 'ENOENT' ? 'Not found' : error.message);
    }
  });
  const close = server.close.bind(server);
  server.close = (callback) => {
    events.close();
    return close(callback);
  };
  await listenWithFallback(server, port, fallbackToFreePort);
  return { server, root, repos, url: `http://127.0.0.1:${server.address().port}/` };
}

const FALLBACK_PORT_ATTEMPTS = 200;

async function listenWithFallback(server, port, fallbackToFreePort) {
  const lastPort = fallbackToFreePort ? Math.min(port + FALLBACK_PORT_ATTEMPTS, 65535) : port;
  for (let candidate = port; candidate <= lastPort; candidate++) {
    try {
      await listen(server, candidate);
      return;
    } catch (error) {
      if (!fallbackToFreePort || error.code !== 'EADDRINUSE') throw error;
    }
  }
  await listen(server, 0);
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
}
