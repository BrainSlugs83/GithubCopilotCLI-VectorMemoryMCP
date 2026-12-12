// Copilot home resolution and per-home lifecycle.
import { join, resolve, isAbsolute, parse, sep } from "node:path";
import { realpathSync } from "node:fs";

/** The Copilot CLI's home: $COPILOT_HOME, else ~/.copilot. Always absolute. */
export function resolveHome(env, homedir) {
  const custom = env.COPILOT_HOME?.trim();
  return custom ? resolve(custom) : join(homedir, ".copilot");
}

/** Identity of a home directory: real path, no trailing separator, case-folded on Windows. */
export function homeKey(dir, { platform = process.platform, realpath = realpathSync.native } = {}) {
  let path;
  try {
    path = realpath(dir);
  } catch {
    path = resolve(dir);
  }
  const root = parse(path).root;
  while (path.length > root.length && path.endsWith(sep)) path = path.slice(0, -1);
  return platform === "win32" ? path.toLowerCase() : path;
}

/** Returns null for a usable home, otherwise the reason it isn't. */
export function checkHome(home) {
  if (typeof home !== "string" || home === "") return "Missing home: every request must name its Copilot home.";
  if (!isAbsolute(home)) return `The Copilot home must be an absolute path: ${home}`;
  return null;
}

const realTimers = { setTimeout, clearTimeout, setInterval, clearInterval };

/**
 * One Copilot home's lifecycle: its own idle timer, background index timer and index lock.
 * Knows nothing about HTTP, SQLite or other homes; collaborators are injected.
 */
export class Home {
  #idleTimer = null;
  #indexTimer = null;
  #indexing = false;
  #busy = 0;
  #expiryDeferred = false;
  #disposed = false;
  #opts;

  constructor(dir, key, opts) {
    this.dir = dir;
    this.key = key;
    this.#opts = opts;
  }

  get indexing() { return this.#indexing; }

  /** True while a request or an index run holds this home; it can't expire then. */
  get busy() { return this.#busy > 0; }

  /** Maintenance, then an immediate index, then the background index timer. */
  start() {
    try {
      this.#opts.maintainHome(this);
    } catch (err) {
      this.#opts.log(this, `maintenance failed: ${err.message}`);
    }
    this.#indexTimer = this.#opts.timers.setInterval(() => this.runIndex(), this.#opts.indexIntervalMs);
    return this.runIndex();
  }

  /** Activity: re-arms this home's idle timer. */
  touch() {
    const { idleTimeoutMs, timers, onExpire } = this.#opts;
    if (this.#disposed || idleTimeoutMs <= 0) return;
    this.#expiryDeferred = false;
    timers.clearTimeout(this.#idleTimer);
    this.#idleTimer = timers.setTimeout(() => {
      if (this.busy) this.#expiryDeferred = true;
      else onExpire(this);
    }, idleTimeoutMs);
  }

  /**
   * Runs fn while holding this home alive. An idle timeout that comes due meanwhile is
   * deferred, and the full timeout restarts once the last holder lets go.
   */
  async hold(fn) {
    this.#busy++;
    try {
      return await fn();
    } finally {
      this.#busy--;
      if (!this.busy && this.#expiryDeferred) this.touch();
    }
  }

  /** Runs fn holding this home's index lock; { ran: false } if another holder has it. */
  async withIndexLock(fn) {
    if (this.#indexing) return { ran: false };
    this.#indexing = true;
    try {
      return { ran: true, value: await this.hold(fn) };
    } finally {
      this.#indexing = false;
    }
  }

  /** Background index pass; new rows count as activity. Never throws. */
  async runIndex() {
    try {
      const { ran, value } = await this.withIndexLock(() => this.#opts.indexHome(this));
      if (ran && value > 0) this.touch();
    } catch (err) {
      this.#opts.log(this, `indexing failed: ${err.message}`);
    }
  }

  dispose() {
    this.#disposed = true;
    this.#opts.timers.clearTimeout(this.#idleTimer);
    this.#opts.timers.clearInterval(this.#indexTimer);
  }
}

/** The live homes. touch(dir) is the single entry point: get or create, then mark active. */
export class HomeRegistry {
  #homes = new Map();
  #graceTimer = null;
  #opts;

  constructor({ idleTimeoutMs, indexIntervalMs, maintainHome, indexHome, onEmpty,
    log = () => {}, timers = realTimers, keyOf = homeKey }) {
    this.#opts = { idleTimeoutMs, indexIntervalMs, maintainHome, indexHome, onEmpty, log, timers, keyOf };
  }

  get size() { return this.#homes.size; }

  touch(dir) {
    const { keyOf, timers } = this.#opts;
    const key = keyOf(dir);
    let home = this.#homes.get(key);
    if (!home) {
      timers.clearTimeout(this.#graceTimer);
      home = new Home(dir, key, { ...this.#opts, onExpire: (h) => this.#expire(h) });
      this.#homes.set(key, home);
      home.start();
    }
    home.touch();
    return home;
  }

  /** Exit if no home arrives within the idle timeout of startup. */
  startGrace() {
    const { idleTimeoutMs, timers, onEmpty } = this.#opts;
    if (idleTimeoutMs <= 0) return;
    this.#graceTimer = timers.setTimeout(() => { if (this.#homes.size === 0) onEmpty(); }, idleTimeoutMs);
  }

  disposeAll() {
    this.#opts.timers.clearTimeout(this.#graceTimer);
    for (const home of this.#homes.values()) home.dispose();
    this.#homes.clear();
  }

  #expire(home) {
    home.dispose();
    this.#homes.delete(home.key);
    this.#opts.log(home, `idle for ${Math.round(this.#opts.idleTimeoutMs / 1000)}s; released`);
    if (this.#homes.size === 0) this.#opts.onEmpty();
  }
}
/**
 * The proxy's decision about what answers on its port, from its /v2/ping reply (null: no
 * answer) and, after a 404, the legacy /ping reply. Never launches over a live server.
 * @returns {{ action: "use", warning?: string } | { action: "launch" } | { action: "fail", message: string }}
 */
export function classifyServer({ v2, legacy, user, version, port }) {
  if (!v2) return { action: "launch" };
  const notOurs = {
    action: "fail",
    message: `Port ${port} is in use by something that isn't a vector-memory server. ` +
      "Set VECTOR_MEMORY_PORT to a free port in this home's mcp-config.json.",
  };
  if (v2.status === 404) {
    if (!legacy?.body?.ok) return notOurs;
    return {
      action: "fail",
      message: `An older vector-memory server (${legacy.body.version ?? "unknown version"}, pre-v2 protocol) ` +
        `is running on port ${port}. Close the Copilot sessions still using the old version; ` +
        "it exits on its own a few minutes after they close.",
    };
  }
  if (v2.status !== 200) return { action: "fail", message: v2.body?.error ?? `vector-memory server error (HTTP ${v2.status}).` };
  if (!v2.body?.ok || v2.body.protocol !== 2) return notOurs;
  if (v2.body.user && v2.body.user !== user) {
    return {
      action: "fail",
      message: `Port ${port} is owned by user "${v2.body.user}" (expected "${user}"). ` +
        "Set VECTOR_MEMORY_PORT to a unique port in this home's mcp-config.json.",
    };
  }
  if (v2.body.version !== version) {
    return { action: "use", warning: `server version ${v2.body.version} differs from proxy version ${version}.` };
  }
  return { action: "use" };
}