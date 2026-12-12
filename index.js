#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { join, dirname } from "path";
import { homedir } from "os";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import { existsSync, readFileSync, mkdirSync, writeFileSync, openSync, closeSync, statSync } from "fs";
import { request } from "http";
import { userInfo } from "os";

const __dirname = dirname(fileURLToPath(import.meta.url));
// This session's Copilot home. The agent never names it; every server call carries it.
const HOME = resolveHome(process.env, homedir());
const EXPECTED_USER = userInfo().username;
const PKG = JSON.parse(readFileSync(join(__dirname, "package.json"), "utf-8"));

import { userPort, singleFlight, serverDepsStamp, needsNativeRebuild } from "./lib.js";
import { resolveHome, classifyServer } from "./homes.js";
const PORT = parseInt(process.env.VECTOR_MEMORY_PORT || String(userPort(EXPECTED_USER)), 10);
const SERVER_URL = `http://127.0.0.1:${PORT}`;
const SERVER_LOG = join(HOME, "vector-memory-server.log");
const SERVER_LOG_MAX_BYTES = 1_000_000;

// --- Server dependency management ---
// In npx mode, server-only deps (onnxruntime, better-sqlite3, etc.) are NOT in
// node_modules — they'd bloat the install by 400+ MB and block the MCP handshake.
// We install them to __dirname/.server/ on first use instead.

const SERVER_DEPS_DIR = join(__dirname, ".server");
const SERVER_DEPS_JSON = join(__dirname, "server-deps.json");
const SERVER_FILES = ["vector-memory-server.js", "embed-worker.js", "embed-pool.js", "lib.js", "homes.js"];
const SERVER_DEPS_STAMP_FILE = join(SERVER_DEPS_DIR, ".version");
const NODE_ABI = process.versions.modules;

function readServerDepsStamp() {
  try {
    return readFileSync(SERVER_DEPS_STAMP_FILE, "utf-8").trim();
  } catch { return null; }
}

/** Check if server deps are available (either in node_modules or .server/) for this Node ABI */
function serverDepsInstalled() {
  if (existsSync(join(__dirname, "node_modules", "better-sqlite3"))) return true;
  return readServerDepsStamp() === serverDepsStamp(PKG.version, NODE_ABI);
}

/** Return the directory the server should run from */
function getServerDir() {
  if (existsSync(join(__dirname, "node_modules", "better-sqlite3"))) return __dirname;
  return SERVER_DEPS_DIR;
}

/** Copies changed server files into .server/, so a launch never runs stale server code. */
function syncServerFiles() {
  for (const file of SERVER_FILES) {
    const source = readFileSync(join(__dirname, file));
    const target = join(SERVER_DEPS_DIR, file);
    let current = null;
    try { current = readFileSync(target); } catch { /* not copied yet */ }
    if (!current || !current.equals(source)) writeFileSync(target, source);
  }
}

let _installPromise = null;

/** Install server deps to .server/ (singleton — only one install runs at a time) */
function installServerDeps() {
  if (_installPromise) return _installPromise;

  _installPromise = new Promise((resolve) => {
    try {
      mkdirSync(SERVER_DEPS_DIR, { recursive: true });

      const deps = JSON.parse(readFileSync(SERVER_DEPS_JSON, "utf-8"));
      const pkg = {
        name: "vector-memory-server-deps",
        private: true,
        type: "module",
        version: PKG.version,
        dependencies: deps,
      };
      writeFileSync(join(SERVER_DEPS_DIR, "package.json"), JSON.stringify(pkg, null, 2));

      syncServerFiles();

      // After a Node upgrade, `npm install` keeps native binaries built for the old ABI
      // (better-sqlite3 then fails to load and the server dies), so rebuild them too.
      const rebuild = needsNativeRebuild(readServerDepsStamp(), NODE_ABI);
      const command = "npm install --omit=dev --no-audit --no-fund" + (rebuild ? " && npm rebuild" : "");
      process.stderr.write(
        rebuild
          ? `[vector-memory] Node changed (ABI ${NODE_ABI}); reinstalling and rebuilding server dependencies...\n`
          : "[vector-memory] Installing server dependencies (one-time setup)...\n"
      );
      const child = spawn(command, {
        cwd: SERVER_DEPS_DIR,
        stdio: "pipe",
        shell: true,
        windowsHide: true,
      });

      child.on("close", (code) => {
        if (code === 0) {
          writeFileSync(SERVER_DEPS_STAMP_FILE, serverDepsStamp(PKG.version, NODE_ABI));
          process.stderr.write("[vector-memory] Server dependencies installed.\n");
        } else {
          process.stderr.write(`[vector-memory] npm install failed (exit ${code}). Will retry.\n`);
        }
        _installPromise = null;
        resolve(code === 0);
      });

      child.on("error", (err) => {
        process.stderr.write(`[vector-memory] npm install error: ${err.message}\n`);
        _installPromise = null;
        resolve(false);
      });
    } catch (err) {
      process.stderr.write(`[vector-memory] Setup error: ${err.message}\n`);
      _installPromise = null;
      resolve(false);
    }
  });

  return _installPromise;
}

/** Ensure server deps are available; installs them if missing or outdated */
async function ensureServerDeps() {
  if (serverDepsInstalled()) return true;
  if (!existsSync(SERVER_DEPS_JSON)) return true; // dev mode — deps in node_modules
  return await installServerDeps();
}

// --- Talking to the server ---

/** POST to the server; resolves { status, body } or null when nothing answers in time. */
function post(path, body, timeoutMs) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = request(`${SERVER_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* empty or non-JSON body */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.end(data);
  });
}

const shownNotes = new Set();

/** What answers on our port? A /v2/ping also marks this home active (registering it if new). */
async function probe() {
  const v2 = await post("/v2/ping", { home: HOME }, 2000);
  const legacy = v2?.status === 404 ? await post("/ping", {}, 2000) : null;
  const verdict = classifyServer({ v2, legacy, user: EXPECTED_USER, version: PKG.version, port: PORT });
  const note = verdict.warning ? `Warning: ${verdict.warning} Consider restarting.` : verdict.note;
  if (note && !shownNotes.has(note)) {
    shownNotes.add(note);
    process.stderr.write(`[vector-memory] ${note}\n`);
  }
  if (verdict.action === "fail") throw new Error(verdict.message);
  return verdict.action;
}

// Concurrent callers (startup, keepalive, a tool call's retry) share one launch. Without this,
// two callers both spawn a server after the first-run install, and the loser's health check
// kills the winner mid model download.
const ensureServer = singleFlight(launchServerIfNeeded);

async function launchServerIfNeeded() {
  if ((await probe()) === "use") return; // throws for anything we must not launch over

  // Ensure server deps are installed (no-op in dev mode; installs in npx mode)
  const depsReady = await ensureServerDeps();
  if (!depsReady) return; // logged in ensureServerDeps; will retry on next call

  // Launch server detached from the correct directory
  const serverDir = getServerDir();
  if (serverDir === SERVER_DEPS_DIR) syncServerFiles();
  const serverPath = join(serverDir, "vector-memory-server.js");
  // The server is detached, so its stderr is the only record of why it died: keep it,
  // in the home of the session that launched it.
  let logFd = "ignore";
  try {
    let mode = "a";
    try { if (statSync(SERVER_LOG).size > SERVER_LOG_MAX_BYTES) mode = "w"; } catch { /* no log yet */ }
    logFd = openSync(SERVER_LOG, mode);
  } catch { /* logging is best-effort */ }
  const child = spawn(process.execPath, [serverPath], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
    env: { ...process.env, VECTOR_MEMORY_PORT: String(PORT) },
  });
  if (typeof logFd === "number") closeSync(logFd);
  child.unref();
}

// Wait for the server to answer for this home. Returns true if ready, false if timed out;
// throws if something we must not use answers instead.
async function waitForServer(maxWaitMs = 300_000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if ((await probe()) === "use") return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

// Auto-relaunch wrapper: if the server isn't reachable, launch it and wait patiently.
// On first run the model download can take several minutes — we wait up to 5 min.
const WARMUP_MSG =
  "⏳ Vector memory server is still starting up (first launch installs server dependencies " +
  "and downloads a ~34 MB ML model — this is a one-time cost). Try again in a minute or two. " +
  `If this keeps happening, the server's log is at ${SERVER_LOG}.`;

const CALL_TIMEOUT_MS = 120_000;

/** Calls a /v2 route for this home; resolves the route's result or { error }. */
async function callServer(path, body) {
  const payload = { ...body, home: HOME };
  let res = await post(path, payload, CALL_TIMEOUT_MS);
  // No answer, or a server without /v2 (probe throws if it's one we must not replace):
  // (re)launch and wait for ours.
  if (!res || (res.status === 404 && (await probe()) === "launch")) {
    await ensureServer();
    if (!(await waitForServer(300_000))) return { error: WARMUP_MSG };
    res = await post(path, payload, CALL_TIMEOUT_MS);
    if (!res) return { error: WARMUP_MSG };
  }
  if (res.status !== 200) return { error: res.body?.error ?? `vector-memory server error (HTTP ${res.status}).` };
  return res.body;
}

// --- Keepalive: every 2 minutes, mark this home active (and relaunch a dead server) ---
const KEEPALIVE_MS = 2 * 60_000;
const keepaliveTimer = setInterval(async () => {
  try {
    if ((await probe()) === "launch") await ensureServer();
  } catch {}
}, KEEPALIVE_MS);
keepaliveTimer.unref(); // Don't block process exit for keepalive

// --- Start: launch server in background, connect MCP transport immediately ---
// Don't block here — the server may need minutes on first run to download the ML model.
// Once it answers, the first /v2/ping registers this home, which starts its first index.
ensureServer().then(() => waitForServer()).catch(() => {}); // fire-and-forget; tools handle readiness
const warmStart = serverDepsInstalled();

const instructionLines = [
  "## Vector Memory — Usage Guide",
  "",
  "You have a `vector_search` tool that provides **semantic search across all past session history.**",
  "Use it proactively and aggressively — don't wait to be asked.",
  "",
  "### When to search (default to searching — it's local, free, and instant):",
  "- Any topic where prior sessions might have context (a project, tool, concept, problem)",
  "- User mentions something that implies shared history: \"remember when...\", \"didn't we...\", \"have we ever...\"",
  "- User annotates a word with `(r)` or `(recall)` — e.g. \"my RTX 3090(r) machine\" — treat it like a hyperlink to memory",
  "- Beginning of a new session — search for recent context on the current repo/directory",
  "- Before making assumptions about prior decisions or conventions — check memory first",
  "- When the user starts a task similar to something done before",
  "",
  "### How it works:",
  "- It's **semantic** search — query by concept, not just keywords. \"How did we handle auth\" finds results even if \"auth\" was never literally used.",
  "- It's stochastic — results vary slightly each call. If a search doesn't surface what you need, rephrase and try again.",
  "- Better to search and find nothing than to miss context that existed.",
  "- Use `vector_reindex` only if results seem stale — auto-indexing handles most cases.",
  "",
  "### Architecture (for troubleshooting):",
  "- Singleton HTTP server per OS user (one ONNX model in memory), serving every Copilot home",
  "- Thin STDIO proxy per copilot instance auto-launches the server and scopes every call to this session's home ($COPILOT_HOME or ~/.copilot)",
];

if (warmStart) {
  instructionLines.push(
    "",
    "### Bottom line:",
    "**Search early, search often.** You have virtually unlimited long-term memory at zero cost.",
    "If there's even a chance a prior session touched on the current topic, search before responding.",
    "The user expects you to leverage this — not searching when you should is a missed opportunity.",
  );
}

const server = new McpServer(
  {
    name: "vector-memory",
    version: PKG.version,
  },
  {
    instructions: instructionLines.join("\n"),
  },
);

server.tool(
  "vector_search",
  "Semantic search across all past GHCP session history. Use this for finding past conversations, " +
    "code changes, decisions, and context by meaning — not just keywords. Returns ranked results " +
    "with similarity scores. Much better than FTS5 keyword search for conceptual queries.",
  {
    query: z.string().describe("Natural language search query — what are you looking for?"),
    limit: z
      .number()
      .min(1)
      .max(50)
      .default(10)
      .describe("Max results to return (default 10)"),
  },
  async ({ query, limit }) => {
    try {
      const results = await callServer("/v2/search", { query, limit });

      if (results.error) {
        return { content: [{ type: "text", text: `Error: ${results.error}` }] };
      }
      if (!results.length || results.length === 0) {
        return { content: [{ type: "text", text: "No results found." }] };
      }

      const formatted = results
        .map(
          (r, i) =>
            `**#${i + 1}** (score: ${r.score}, type: ${r.source_type}, session: ${r.session_id})\n${r.snippet}`
        )
        .join("\n\n---\n\n");

      return { content: [{ type: "text", text: formatted }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Vector search unavailable: ${err.message}` }] };
    }
  }
);

server.tool(
  "vector_reindex",
  "Force a full reindex of the vector search database. Normally not needed — " +
    "vector_search auto-indexes new content. Use this if the index seems stale or corrupted.",
  {},
  async () => {
    try {
      const result = await callServer("/v2/reindex", {});
      if (result.error) {
        return { content: [{ type: "text", text: `Error: ${result.error}` }] };
      }
      return {
        content: [{ type: "text", text: `Reindexed ${result.count} items into vector search database.` }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Reindex unavailable: ${err.message}` }] };
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
