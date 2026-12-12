import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { Worker } from "worker_threads";
import { join, dirname } from "path";
import { existsSync, readFileSync, appendFileSync } from "fs";
import { fileURLToPath } from "url";
import { createServer, request as httpReq } from "http";
import { execSync } from "child_process";
import { userInfo } from "os";
import { filterUnindexed, dedup, postProcessResults, isOurServer, isIndexable, DIMS, createHandler, userPort, PROTOCOL } from "./lib.js";
import { HomeRegistry } from "./homes.js";
import { createEmbedPool } from "./embed-pool.js";

// One server per OS user, serving every Copilot home that calls it. No code here runs
// without a home: each request names one, and a home's lifecycle lives in homes.js.

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(readFileSync(join(__dirname, "package.json"), "utf-8"));
const SERVER_USER = userInfo().username;
const INDEX_INTERVAL_MS = 15 * 60 * 1000;
// Idle timeout per home: minutes. 0 or negative = disabled. Default 5 min.
const IDLE_TIMEOUT_MINUTES = parseFloat(process.env.VECTOR_MEMORY_IDLE_TIMEOUT || "5");
const IDLE_TIMEOUT_MS = IDLE_TIMEOUT_MINUTES > 0 ? IDLE_TIMEOUT_MINUTES * 60_000 : 0;
const SERVER_LOG_NAME = "vector-memory-server.log";

const pool = createEmbedPool(() => new Worker(join(__dirname, "embed-worker.js")));

const sessionStorePath = (dir) => join(dir, "session-store.db");

/** Opens a home's vector index, creating it only in a real Copilot home (one with a session store). */
function openVectorDb(dir) {
  if (!existsSync(sessionStorePath(dir))) throw new Error(`No Copilot session store in ${dir}`);
  const db = new Database(join(dir, "vector-index.db"));
  sqliteVec.load(db);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");

  db.exec(`
    CREATE TABLE IF NOT EXISTS indexed_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      source_type TEXT NOT NULL,
      content TEXT NOT NULL,
      source_id TEXT,
      UNIQUE(session_id, source_type, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_indexed_session ON indexed_items(session_id);
  `);

  const hasVec = db
    .prepare("SELECT count(*) as c FROM sqlite_master WHERE type='table' AND name='vec_items'")
    .get().c;
  if (!hasVec) {
    db.exec(`CREATE VIRTUAL TABLE vec_items USING vec0(rowid INTEGER PRIMARY KEY, embedding float[${DIMS}])`);
  }

  return db;
}

function openSessionStore(dir) {
  const path = sessionStorePath(dir);
  if (!existsSync(path)) return null;
  return new Database(path, { readonly: true });
}
function runMaintenance(db) {
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.exec("ANALYZE");
  } catch {}
}

function getUnindexedContent(vecDb, sessionDb) {
  const allContent = sessionDb
    .prepare("SELECT rowid, content, session_id, source_type, source_id FROM search_index")
    .all();
  const existing = vecDb.prepare("SELECT session_id, source_type, source_id FROM indexed_items").all();
  return filterUnindexed(allContent, existing);
}

async function indexContent(vecDb, items) {
  const insertMeta = vecDb.prepare(
    "INSERT OR IGNORE INTO indexed_items (session_id, source_type, content, source_id) VALUES (?, ?, ?, ?)"
  );
  const insertVec = vecDb.prepare("INSERT INTO vec_items (rowid, embedding) VALUES (?, ?)");

  let count = 0;
  for (const item of items) {
    if (!isIndexable(item)) continue;

    const embedding = await pool.embed(item.content);
    const result = insertMeta.run(item.session_id, item.source_type, item.content, item.source_id ?? null);
    if (result.changes > 0) {
      insertVec.run(BigInt(result.lastInsertRowid), embedding);
      count++;
    }
  }
  return count;
}

async function search(vecDb, query, limit = 10) {
  const queryEmbedding = await pool.embed(query);

  const results = vecDb
    .prepare(
      `SELECT v.rowid, v.distance, i.session_id, i.source_type, i.content
       FROM vec_items v
       JOIN indexed_items i ON i.id = v.rowid
       WHERE v.embedding MATCH ? AND k = ?
       ORDER BY v.distance`
    )
    .all(queryEmbedding, limit * 3);

  const unique = dedup(results);
  return postProcessResults(unique, limit);
}

// --- Per-home work, driven by HomeRegistry ---

/** Indexes a home's new session rows; returns how many were added. */
async function indexHome(home) {
  const sessionDb = openSessionStore(home.dir);
  if (!sessionDb) return 0;
  try {
    const vecDb = openVectorDb(home.dir);
    try {
      const unindexed = getUnindexedContent(vecDb, sessionDb);
      return unindexed.length > 0 ? await indexContent(vecDb, unindexed) : 0;
    } finally {
      vecDb.close();
    }
  } finally {
    sessionDb.close();
  }
}

function maintainHome(home) {
  if (!existsSync(sessionStorePath(home.dir))) return;
  const vecDb = openVectorDb(home.dir);
  try {
    runMaintenance(vecDb);
  } finally {
    vecDb.close();
  }
}

/** Home-scoped messages go to that home's own log. */
function logHome(home, message) {
  try {
    appendFileSync(join(home.dir, SERVER_LOG_NAME), `${new Date().toISOString()} [vector-memory] ${message}\n`);
  } catch { /* logging is best-effort */ }
}

async function healthCheck() {
  try {
    await pool.embed("health check");
    return true;
  } catch {
    return false;
  }
}

const registry = new HomeRegistry({
  idleTimeoutMs: IDLE_TIMEOUT_MS,
  indexIntervalMs: INDEX_INTERVAL_MS,
  maintainHome,
  indexHome,
  log: logHome,
  onEmpty: () => {
    process.stderr.write(`[vector-memory] No Copilot home active for ${IDLE_TIMEOUT_MINUTES} min; shutting down.\n`);
    cleanup();
  },
});

// --- HTTP Server (singleton, per-user port via userPort()) ---

const PORT = parseInt(process.env.VECTOR_MEMORY_PORT || String(userPort(SERVER_USER)), 10);

const handleRequest = createHandler({
  registry,
  openVectorDb,
  openSessionStore,
  getUnindexedContent,
  indexContent,
  search,
  runMaintenance,
  healthCheck,
  getIdentity: () => ({ user: SERVER_USER, version: PKG.version, ready: pool.isReady() }),
});
// --- Port conflict resolution ---

function getPortOwnerPid() {
  try {
    const out = execSync(`netstat -ano`, { encoding: "utf-8", windowsHide: true });
    for (const line of out.split("\n")) {
      if (line.includes(`:${PORT}`) && line.includes("LISTENING")) {
        const pid = parseInt(line.trim().split(/\s+/).pop());
        if (!isNaN(pid) && pid > 0) return pid;
      }
    }
  } catch {}
  return null;
}

function getProcessInfo(pid) {
  try {
    const out = execSync(
      `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' | Select-Object Name,CommandLine | ConvertTo-Json -Compress)"`,
      { encoding: "utf-8", windowsHide: true, timeout: 5000 }
    );
    return JSON.parse(out.trim());
  } catch {}
  return null;
}




function httpPost(path, body, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = httpReq(`http://127.0.0.1:${PORT}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
        catch { resolve(null); }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.end(data);
  });
}

function tryListen(server) {
  return new Promise((resolve, reject) => {
    const onError = (err) => { server.removeListener("listening", onOk); reject(err); };
    const onOk = () => { server.removeListener("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onOk);
    server.listen(PORT, "127.0.0.1");
  });
}

function killPid(pid) {
  try { process.kill(pid, "SIGTERM"); } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Startup ---

const httpServer = createServer(handleRequest);

try {
  await tryListen(httpServer);
} catch (err) {
  if (err.code !== "EADDRINUSE") throw err;

  // Port conflict — investigate
  const ownerPid = getPortOwnerPid();
  const info = ownerPid ? getProcessInfo(ownerPid) : null;

  // Every vector-memory server answers the legacy /ping; v2 ones say protocol 2.
  const owner = await httpPost("/ping", {}, 3000);
  if (owner?.ok === true && owner.protocol !== PROTOCOL) {
    // An older version: never kill it. Its own sessions still depend on it.
    process.stderr.write(
      `[vector-memory] FATAL: An older vector-memory server (${owner.version ?? "unknown version"}, pre-v2 protocol) ` +
      `is running on port ${PORT} (PID: ${ownerPid ?? "unknown"}). Not taking over; close the Copilot sessions ` +
      "still using the old version.\n"
    );
    process.exit(1);
  }
  if (owner?.ok === true) {
    // A v2 server: healthy, or still loading its model (healthy: null), means leave it be.
    const health = await httpPost("/v2/health", {}, 15000);
    if (health?.ok === true && health.healthy !== false) process.exit(0);
    process.stderr.write(
      `[vector-memory] Existing server (PID: ${ownerPid}) responds but its embedding worker is broken. Taking over.\n`
    );
  } else if (isOurServer(info)) {
    // Process looks like ours but doesn't respond to ping — dead zombie
    process.stderr.write(
      `[vector-memory] Existing server (PID: ${ownerPid}) is not responding. Taking over.\n`
    );
  } else {
    // Foreign process — report and bail (no worker was started)
    const name = info?.Name ?? "unknown";
    const cmd = info?.CommandLine ?? "(no command line)";
    process.stderr.write(
      `[vector-memory] FATAL: Port ${PORT} already in use by ${name} (PID: ${ownerPid ?? "unknown"})\n` +
      `  Command: ${cmd}\n` +
      `  Cannot start vector-memory server. Free the port or set VECTOR_MEMORY_PORT.\n`
    );
    process.exit(1);
  }
  killPid(ownerPid);
  await sleep(3000);

  // Retry
  try {
    const retryServer = createServer(handleRequest);
    await tryListen(retryServer);
  } catch (retryErr) {
    process.stderr.write(
      `[vector-memory] FATAL: Failed to bind port ${PORT} even after killing PID ${ownerPid}.\n` +
      `  ${retryErr.message}\n`
    );
    process.exit(1);
  }
}

// --- We won the singleton race — now do the heavy init ---
process.stderr.write(`[vector-memory] ${PKG.version} listening on 127.0.0.1:${PORT} (protocol ${PROTOCOL}).\n`);
pool.initWorker();
registry.startGrace(); // homes register themselves on their first request

// Cleanup on exit
function cleanup() {
  registry.disposeAll();
  pool.shutdown();
  process.exit(0);
}
process.on("SIGTERM", cleanup);
process.on("SIGINT", cleanup);