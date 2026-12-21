import { watch } from 'node:fs';
import { changeVersion, outsideGitDirs } from '../git.mjs';

const DEBOUNCE_MS = 250;
const KEEPALIVE_MS = 25_000;

function createWatcher(root, onEmpty) {
  const clients = new Set();
  let version = null;
  let timer = null;
  let running = null;
  let dirty = false;
  let watchers = [];
  let closed = false;

  function send(response) {
    if (version) response.write(`data: ${JSON.stringify({ version })}\n\n`);
  }

  async function refresh(broadcast = true) {
    if (running) {
      dirty = true;
      return running;
    }
    running = (async () => {
      do {
        dirty = false;
        const next = await changeVersion(root).catch(() => null);
        if (next && next !== version) {
          version = next;
          if (broadcast) for (const response of clients) send(response);
        }
      } while (dirty && clients.size);
    })();
    try {
      await running;
    } finally {
      running = null;
    }
  }

  function schedule(_event, filename) {
    if (filename && filename.split(/[\\/]/).includes('node_modules')) return;
    clearTimeout(timer);
    timer = setTimeout(refresh, DEBOUNCE_MS);
  }

  function watchDir(path, recursive) {
    try {
      const watcher = watch(path, { recursive }, schedule);
      watcher.on('error', () => watcher.close());
      watchers.push(watcher);
    } catch {
      return;
    }
  }

  function unwatch() {
    closed = true;
    for (const watcher of watchers) watcher.close();
    watchers = [];
  }

  watchDir(root, true);
  outsideGitDirs(root).then(
    (dirs) => {
      if (!closed) for (const { path, recursive } of dirs) watchDir(path, recursive);
    },
    () => {},
  );
  const ready = refresh(false);

  return {
    async add(response) {
      clients.add(response);
      await ready;
      if (clients.has(response)) send(response);
    },
    remove(response) {
      clients.delete(response);
      if (clients.size) return;
      clearTimeout(timer);
      unwatch();
      onEmpty();
    },
    close() {
      clearTimeout(timer);
      unwatch();
      for (const response of clients) response.end();
    },
  };
}

export function createEvents() {
  const watchers = new Map();
  return {
    async serve(response, root) {
      if (response.destroyed) return;
      let entry = watchers.get(root);
      if (!entry) {
        entry = createWatcher(root, () => watchers.delete(root));
        watchers.set(root, entry);
      }
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      response.write(': connected\n\n');
      const keepalive = setInterval(() => response.write(': ping\n\n'), KEEPALIVE_MS);
      response.on('close', () => {
        clearInterval(keepalive);
        entry.remove(response);
      });
      await entry.add(response);
    },
    close() {
      for (const entry of watchers.values()) entry.close();
    },
  };
}
