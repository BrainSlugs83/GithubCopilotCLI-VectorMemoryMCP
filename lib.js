// Pure functions extracted for testability
import { checkHome, PROTOCOL } from "./homes.js";

export const DIMS = 384;
export const MIN_SCORE = 0.25;
export const JITTER = 0.05;
export const BASE_PORT = 31337;

/** FNV-1a hash with ROR by length, truncated to 12 bits. Deterministic port per username. */
export function userPort(username) {
  const str = username.toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h = h >>> 0;
  const rot = str.length % 32;
  h = ((h >>> rot) | (h << (32 - rot))) >>> 0;
  return BASE_PORT + (h & 0xFFF);
}

/** Filter out already-indexed items by comparing composite keys */
export function filterUnindexed(allContent, existingIndex) {
  const indexed = new Set();
  for (const row of existingIndex) {
    indexed.add(`${row.session_id}|${row.source_type}|${row.source_id ?? ""}`);
  }
  return allContent.filter(
    (row) => !indexed.has(`${row.session_id}|${row.source_type}|${row.source_id ?? ""}`)
  );
}

/** Deduplicate results by content */
export function dedup(results) {
  return results.filter(
    (r, i, arr) => arr.findIndex((x) => x.content === r.content) === i
  );
}

/** Apply score floor, jitter, sort, and trim to search results */
export function postProcessResults(results, limit) {
  const filtered = results.filter((r) => (1 - r.distance) >= MIN_SCORE);

  const jittered = filtered.map((r) => ({
    ...r,
    jitteredDistance: r.distance + (Math.random() * 2 - 1) * JITTER,
  }));
  jittered.sort((a, b) => a.jitteredDistance - b.jitteredDistance);

  return jittered.slice(0, limit).map((r) => ({
    score: (1 - r.distance).toFixed(4),
    session_id: r.session_id,
    source_type: r.source_type,
    snippet: r.content.length > 500 ? r.content.slice(0, 500) + "..." : r.content,
  }));
}

/** Check if a process info object looks like our server */
export function isOurServer(info) {
  if (!info?.CommandLine) return false;
  return info.Name === "node.exe" && info.CommandLine.includes("vector-memory-server.js");
}

/** Check if content is too short to index */
export function isIndexable(item) {
  return item.content && item.content.trim().length >= 10;
}

export { PROTOCOL };

function mismatchMessage(version) {
  return `This vector-memory server is ${version} (protocol ${PROTOCOL}) and needs a matching proxy; ` +
    "this Copilot session is running an older one. Restart this Copilot session.";
}

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Create the HTTP request handler. Every /v2 route except the server-to-server /v2/health
 * names its Copilot home; the home is touched (created if new) before anything runs.
 * @param {object} deps
 * @param {{ touch: (dir: string) => import("./homes.js").Home }} deps.registry
 * @param {(dir: string) => object} deps.openVectorDb
 * @param {(dir: string) => object|null} deps.openSessionStore  null when the home has no session store
 * @param {(vecDb, sessionDb) => Array} deps.getUnindexedContent
 * @param {(vecDb, items) => Promise<number>} deps.indexContent
 * @param {(vecDb, query, limit) => Promise<Array>} deps.search
 * @param {(db) => void} deps.runMaintenance
 * @param {() => Promise<boolean>} deps.healthCheck
 * @param {() => { user: string, version: string, ready: boolean }} deps.getIdentity
 */
export function createHandler(deps) {
  async function search(dir, home, body) {
    const sessionDb = deps.openSessionStore(dir);
    if (!sessionDb) return []; // no session store: nothing to search, and no index gets created
    try {
      const vecDb = deps.openVectorDb(dir);
      try {
        await home.withIndexLock(async () => {
          const unindexed = deps.getUnindexedContent(vecDb, sessionDb);
          if (unindexed.length > 0) await deps.indexContent(vecDb, unindexed);
        });
        return await deps.search(vecDb, body.query, body.limit || 10);
      } finally {
        vecDb.close();
      }
    } finally {
      sessionDb.close();
    }
  }

  async function reindex(dir, home) {
    const { ran, value } = await home.withIndexLock(async () => {
      const sessionDb = deps.openSessionStore(dir);
      if (!sessionDb) return { error: "Session store not found." };
      try {
        const vecDb = deps.openVectorDb(dir);
        try {
          vecDb.exec("DELETE FROM indexed_items");
          vecDb.exec("DROP TABLE IF EXISTS vec_items");
          vecDb.exec(`CREATE VIRTUAL TABLE vec_items USING vec0(rowid INTEGER PRIMARY KEY, embedding float[${DIMS}])`);
          const allContent = sessionDb
            .prepare("SELECT rowid, content, session_id, source_type, source_id FROM search_index")
            .all();
          const count = await deps.indexContent(vecDb, allContent);
          deps.runMaintenance(vecDb);
          return { count };
        } finally {
          vecDb.close();
        }
      } finally {
        sessionDb.close();
      }
    });
    return ran ? value : { error: "Indexing already in progress. Try again shortly." };
  }

  const homeRoutes = {
    "/v2/ping": () => ({ ok: true, protocol: PROTOCOL, ...deps.getIdentity() }),
    "/v2/search": search,
    "/v2/reindex": reindex,
  };

  return async function handleRequest(req, res) {
    if (req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      send(res, 400, { error: "Request body is not valid JSON." });
      return;
    }

    try {
      const route = homeRoutes[req.url];
      if (route) {
        const problem = checkHome(body.home);
        if (problem) {
          send(res, 400, { error: problem });
          return;
        }
        const home = deps.registry.touch(body.home);
        send(res, 200, await home.hold(() => route(body.home, home, body)));
      } else if (req.url === "/v2/health") {
        const identity = deps.getIdentity();
        const healthy = identity.ready ? await deps.healthCheck() : null;
        send(res, 200, { ok: true, protocol: PROTOCOL, ...identity, healthy });
      } else if (req.url === "/ping") {
        // Pre-v2 servers kill a vector-memory server that doesn't answer their /ping; "ok but not
        // ready" makes them back off. Pre-v2 proxies get the mismatch on their next search.
        const identity = deps.getIdentity();
        send(res, 200, { ...identity, ok: true, ready: false, protocol: PROTOCOL, error: mismatchMessage(identity.version) });
      } else if (req.url === "/search" && body.query === "health check" && body.limit === 1) {
        // A 1.6.0 server checks a port's owner with exactly this search and kills it unless
        // it succeeds. Answer it, so an old server started next to this one backs off.
        send(res, 200, []);
      } else if (req.url === "/search" || req.url === "/reindex") {
        send(res, 426, { error: mismatchMessage(deps.getIdentity().version) });
      } else {
        res.writeHead(404);
        res.end();
      }
    } catch (err) {
      send(res, 500, { error: err.message });
    }
  };
}

/**
 * Share one in-flight async call between concurrent callers. A rejection clears the
 * memo so the next call retries. Prevents parallel model loads racing one download.
 */
export function memoizeAsync(fn) {
  let promise = null;
  return () => {
    if (!promise) {
      promise = fn().catch((err) => {
        promise = null;
        throw err;
      });
    }
    return promise;
  };
}

/**
 * Like memoizeAsync, but forgets the call once it settles: concurrent callers share one
 * run, and the next call after it finishes starts a fresh one.
 */
export function singleFlight(fn) {
  let promise = null;
  return () => {
    if (!promise) {
      promise = fn().finally(() => { promise = null; });
    }
    return promise;
  };
}

/**
 * The model library writes downloads straight to their final path and treats "file exists"
 * as cached, so an interrupted download leaves a truncated model forever. We record the
 * model's size in a marker after a successful load; a model without a matching marker is
 * incomplete and its directory is deleted so the next load re-downloads it.
 * @returns {boolean} true if the cache directory was deleted.
 */
export function purgeIncompleteModel({ modelPath, markerPath, modelDir }, fsOps) {
  let size;
  try {
    size = fsOps.statSync(modelPath).size;
  } catch {
    return false;
  }
  let recorded = NaN;
  try {
    recorded = parseInt(fsOps.readFileSync(markerPath, "utf-8"), 10);
  } catch { /* no marker: never completed */ }
  if (recorded === size) return false;
  fsOps.rmSync(modelDir, { recursive: true, force: true });
  return true;
}

/** Record that the model at modelPath loaded successfully (see purgeIncompleteModel). */
export function markModelComplete({ modelPath, markerPath }, fsOps) {
  fsOps.writeFileSync(markerPath, String(fsOps.statSync(modelPath).size));
}

/**
 * Stamp written to .server/.version after installing server deps. Includes the Node ABI
 * (process.versions.modules) because native deps such as better-sqlite3 are compiled for
 * one ABI: after a Node upgrade the old binaries fail to load and the server dies at start.
 */
export function serverDepsStamp(version, nodeAbi) {
  return `${version} node-abi-${nodeAbi}`;
}

/**
 * True if an existing .server install was built for a different (or unrecorded) Node ABI,
 * so `npm install` alone would keep incompatible native binaries and a rebuild is needed.
 * @param {string|null} previousStamp contents of .server/.version, or null if absent.
 */
export function needsNativeRebuild(previousStamp, nodeAbi) {
  if (previousStamp == null) return false;
  return !previousStamp.trim().endsWith(` node-abi-${nodeAbi}`);
}