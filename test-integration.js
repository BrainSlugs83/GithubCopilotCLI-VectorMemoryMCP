/**
 * Integration tests for the MCP STDIO proxy + HTTP server pipeline.
 *
 * Spawns index.js (the proxy), which spawns vector-memory-server.js (the
 * HTTP server). Every proxy gets a temp Copilot home through COPILOT_HOME and
 * a random test port, leaving the real ~/.copilot/ and the live server alone.
 *
 * Refs #5
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { execSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_JS = join(__dirname, "index.js");

// --- MCP JSON-RPC helpers ---

let msgId = 0;

function jsonrpc(method, params = {}) {
  return JSON.stringify({ jsonrpc: "2.0", id: ++msgId, method, params });
}

function notification(method, params = {}) {
  return JSON.stringify({ jsonrpc: "2.0", method, params });
}

/**
 * Spawns the MCP proxy, performs the initialize handshake, and returns
 * a helper object for sending tool calls and reading responses.
 */
function createMcpClient(env = {}, indexJs = INDEX_JS) {
  const child = spawn(process.execPath, [indexJs], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
    windowsHide: true,
  });

  let buffer = "";
  const pending = new Map();

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    // MCP messages are newline-delimited JSON
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id != null && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch { /* ignore non-JSON lines */ }
    }
  });

  function send(text) {
    child.stdin.write(text + "\n");
  }

  function request(method, params = {}, timeoutMs = 120_000) {
    const id = ++msgId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request "${method}" (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });

      send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  async function initialize() {
    const resp = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "integration-test", version: "0.1" },
    });
    // Send initialized notification (required by MCP spec)
    send(notification("notifications/initialized"));
    return resp;
  }

  async function callTool(name, args = {}, timeoutMs = 120_000) {
    return request("tools/call", { name, arguments: args }, timeoutMs);
  }

  async function listTools() {
    return request("tools/list");
  }

  function kill() {
    try { child.stdin.end(); } catch {}
    try { child.kill(); } catch {}
  }

  return { initialize, callTool, listTools, request, kill, child };
}

// --- Fixtures and probes ---

/** A temp Copilot home whose session-store.db holds the given turns. */
function makeHome(contents) {
  const dir = mkdtempSync(join(tmpdir(), "vector-memory-home-"));
  if (contents) {
    const db = new DatabaseSync(join(dir, "session-store.db"));
    db.exec("CREATE TABLE search_index (content TEXT, session_id TEXT, source_type TEXT, source_id TEXT)");
    const insert = db.prepare("INSERT INTO search_index VALUES (?, ?, ?, ?)");
    contents.forEach((text, i) => insert.run(text, `session-${i}`, "turn", `turn-${i}`));
    db.close();
  }
  return dir;
}

/** A free port chosen by the OS. Random picks can land in Windows' reserved (excluded) port ranges. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function post(port, path, body, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = request(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.end(data);
  });
}

function listeningPid(port) {
  const out = execSync("netstat -ano", { encoding: "utf-8", windowsHide: true });
  for (const line of out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols[1]?.endsWith(`:${port}`) && cols.includes("LISTENING")) return parseInt(cols.at(-1), 10);
  }
  return null;
}

function killPort(port) {
  const pid = listeningPid(port);
  if (pid && pid !== process.pid) try { process.kill(pid); } catch {}
}

async function waitFor(check, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(intervalMs);
  }
  return false;
}

const SERVER_JS = join(existsSync(join(__dirname, "node_modules", "better-sqlite3")) ? __dirname : join(__dirname, ".server"), "vector-memory-server.js");

/** Starts a server directly on a port; resolves its exit code and stderr. */
function runServer(port, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER_JS], {
      env: { ...process.env, VECTOR_MEMORY_PORT: String(port), VECTOR_MEMORY_IDLE_TIMEOUT: "0" },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, stderr }); });
  });
}

const toolText = (resp) => resp.result?.content?.[0]?.text ?? JSON.stringify(resp.error);
const FIRST_CALL_MS = 600_000; // first run may install server deps and download the model

const DONUTS = "The raccoons keep their donut stash in the dumpster behind the bakery on Fifth Street.";
const GARAGE = "Coco serves the quantized model from the inference box in the garage next to the network rack.";

// --- One home, end to end ---

describe("MCP proxy, one home", { timeout: 900_000 }, () => {
  let home;
  let client;
  let port;

  before(async () => {
    home = makeHome([DONUTS]);
    port = await freePort();
    client = createMcpClient({ COPILOT_HOME: home, VECTOR_MEMORY_PORT: String(port), VECTOR_MEMORY_IDLE_TIMEOUT: "0" });
    const initResp = await client.initialize();
    assert.ok(initResp.result?.protocolVersion, "initialize should return a protocol version");
  });

  after(async () => {
    client?.kill();
    await sleep(500);
    killPort(port);
    rmSync(home, { recursive: true, force: true });
  });

  it("tools/list returns vector_search and vector_reindex, with no home parameter", async () => {
    const tools = (await client.listTools()).result.tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), ["vector_reindex", "vector_search"]);
    const search = tools.find((t) => t.name === "vector_search");
    assert.deepEqual(Object.keys(search.inputSchema.properties).sort(), ["limit", "query"]);
  });

  it("vector_search finds this home's sessions", async () => {
    const text = toolText(await client.callTool("vector_search", { query: "where is the donut stash", limit: 5 }, FIRST_CALL_MS));
    assert.match(text, /dumpster behind the bakery/, text.slice(0, 300));
  });

  it("vector_search with missing query returns validation error", async () => {
    const resp = await client.callTool("vector_search", {});
    assert.ok(resp.result?.isError || resp.error, "should be flagged as error");
  });

  it("vector_search with invalid limit type returns validation error", async () => {
    const resp = await client.callTool("vector_search", { query: "test", limit: "not a number" });
    assert.ok(resp.result?.isError || resp.error, "should be flagged as error");
  });

  it("vector_reindex rebuilds this home's index", async () => {
    assert.match(toolText(await client.callTool("vector_reindex", {})), /Reindexed 1 items/);
  });

  it("calling unknown tool returns error", async () => {
    const resp = await client.callTool("nonexistent_tool", {});
    assert.ok(resp.error || resp.result?.isError);
  });

  it("keeps its index in the home and writes no pidfile", () => {
    assert.ok(existsSync(join(home, "vector-index.db")), "vector-index.db should be in the home");
    assert.ok(!existsSync(join(home, "vector-memory.pid")), "no pidfile");
  });

  it("creates no index for a home without a session store", async () => {
    const empty = makeHome(null);
    try {
      const res = await post(port, "/v2/search", { home: empty, query: "anything" }, 60_000);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, []);
      assert.ok(!existsSync(join(empty, "vector-index.db")));
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("a second server started on the port backs off from this healthy one", async () => {
    const owner = listeningPid(port);
    const { code } = await runServer(port);
    assert.equal(code, 0);
    assert.equal(listeningPid(port), owner, "the running server should be untouched");
  });

  it("rejects a request without a home, and pre-v2 requests", async () => {
    assert.equal((await post(port, "/v2/search", { query: "x" })).status, 400);
    const legacy = await post(port, "/search", { query: "x" });
    assert.equal(legacy.status, 426);
    assert.match(legacy.body.error, /Restart this Copilot session/);
  });
});

// --- Two homes, one server ---

describe("MCP proxy, two homes share one server", { timeout: 900_000 }, () => {
  const IDLE_SECONDS = 4;
  let homeA, homeB, clientA, clientB, port, serverPid;

  before(async () => {
    homeA = makeHome([DONUTS]);
    homeB = makeHome([GARAGE]);
    port = await freePort();
    const env = { VECTOR_MEMORY_PORT: String(port), VECTOR_MEMORY_IDLE_TIMEOUT: String(IDLE_SECONDS / 60) };
    clientA = createMcpClient({ ...env, COPILOT_HOME: homeA });
    clientB = createMcpClient({ ...env, COPILOT_HOME: homeB });
    await clientA.initialize();
    await clientB.initialize();
  });

  after(async () => {
    clientA?.kill();
    clientB?.kill();
    await sleep(500);
    killPort(port);
    for (const dir of [homeA, homeB]) rmSync(dir, { recursive: true, force: true });
  });

  it("each home searches only its own sessions", async () => {
    const a = toolText(await clientA.callTool("vector_search", { query: "inference box in the garage", limit: 5 }, FIRST_CALL_MS));
    const b = toolText(await clientB.callTool("vector_search", { query: "donut stash dumpster", limit: 5 }, FIRST_CALL_MS));
    assert.match(a, /dumpster/);
    assert.doesNotMatch(a, /garage/);
    assert.match(b, /garage/);
    assert.doesNotMatch(b, /dumpster/);
  });

  it("both proxies use the same server, and each home has its own index", () => {
    serverPid = listeningPid(port);
    assert.ok(serverPid, "a server should be listening");
    assert.ok(existsSync(join(homeA, "vector-index.db")));
    assert.ok(existsSync(join(homeB, "vector-index.db")));
  });

  it("an idle home is released while the other stays live", async () => {
    clientA.kill();
    const deadline = Date.now() + (IDLE_SECONDS + 4) * 1000;
    while (Date.now() < deadline) {
      await post(port, "/v2/ping", { home: homeB }); // stand in for B's 2-minute keepalive
      await sleep(1000);
    }
    const logA = join(homeA, "vector-memory-server.log");
    const logB = join(homeB, "vector-memory-server.log");
    assert.ok(existsSync(logA) && /released/.test(readFileSync(logA, "utf-8")), "home A should be released");
    assert.ok(!existsSync(logB) || !/released/.test(readFileSync(logB, "utf-8")), "home B should still be live");
    assert.equal(listeningPid(port), serverPid, "the server should still be running");
  });

  it("the server exits once every home is idle", async () => {
    clientB.kill();
    const gone = await waitFor(() => listeningPid(port) === null, (IDLE_SECONDS + 8) * 1000);
    assert.ok(gone, "the server should exit after the last home is released");
  });
});

// --- Old server on the port ---

/**
 * Starts a stand-in for vector-memory 1.6.0 in its own process: it answers /ping, and its
 * search answers the 1.6.0 health check; it knows nothing about /v2. Resolves its process.
 */
async function startLegacyServer(port) {
  const dir = mkdtempSync(join(tmpdir(), "vector-memory-legacy-"));
  const script = join(dir, "vector-memory-server.js");
  writeFileSync(script, `
    import { createServer } from "node:http";
    import { userInfo } from "node:os";
    createServer((req, res) => {
      res.writeHead(req.url === "/ping" || req.url === "/search" ? 200 : 404, { "Content-Type": "application/json" });
      if (req.url === "/ping") res.end(JSON.stringify({ ok: true, user: userInfo().username, version: "1.6.0" }));
      else if (req.url === "/search") res.end("[]");
      else res.end();
    }).listen(${port}, "127.0.0.1", () => process.stdout.write("listening\\n"));
  `);
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.exited = new Promise((resolve) => child.once("exit", resolve));
  child.dir = dir;
  return child;
}

describe("a pre-v2 server on the port is replaced", { timeout: 600_000 }, () => {
  let port, home, legacy, client;

  before(async () => {
    port = await freePort();
    home = makeHome([DONUTS]);
  });

  after(async () => {
    client?.kill();
    legacy?.kill();
    await sleep(500);
    killPort(port);
    rmSync(home, { recursive: true, force: true });
    if (legacy) rmSync(legacy.dir, { recursive: true, force: true });
  });

  it("a new server takes over the port from it", async () => {
    legacy = await startLegacyServer(port);
    const server = spawn(process.execPath, [SERVER_JS], {
      env: { ...process.env, VECTOR_MEMORY_PORT: String(port), VECTOR_MEMORY_IDLE_TIMEOUT: "1" },
      stdio: "ignore",
      windowsHide: true,
      detached: true,
    });
    server.unref();
    assert.ok(await waitFor(async () => (await post(port, "/v2/health", {}))?.body?.protocol === 2, 30_000), "the new server should own the port");
    await legacy.exited;
    assert.equal(listeningPid(port), server.pid);
    killPort(port);
    assert.ok(await waitFor(() => listeningPid(port) === null, 10_000));
  });

  it("a v2 proxy that finds it launches a replacement and searches", async () => {
    legacy = await startLegacyServer(port);
    client = createMcpClient({ COPILOT_HOME: home, VECTOR_MEMORY_PORT: String(port), VECTOR_MEMORY_IDLE_TIMEOUT: "0" });
    await client.initialize();
    const text = toolText(await client.callTool("vector_search", { query: "donut stash" }, FIRST_CALL_MS));
    assert.match(text, /dumpster behind the bakery/, text.slice(0, 300));
    await legacy.exited;
  });

  it("an old server started next to the new one backs off instead of killing it", async () => {
    const owner = listeningPid(port);
    // The exact checks a 1.6.0 server makes before deciding to kill a port's owner:
    const ping = await post(port, "/ping", {});
    assert.equal(ping.body.ok, true);
    const health = await post(port, "/search", { query: "health check", limit: 1 });
    assert.ok(Array.isArray(health.body), "1.6.0 treats an array as healthy");
    assert.equal(listeningPid(port), owner);
  });

  it("an old session's searches get told to restart", async () => {
    const res = await post(port, "/search", { query: "donuts", limit: 10 });
    assert.equal(res.status, 426);
    assert.match(res.body.error, /Restart this Copilot session/);
  });
});
// --- The package as npm installs it ---

describe("packed npm install", { timeout: 600_000 }, () => {
  let dir, home, client, port;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "vector-memory-pack-"));
    const npm = (args) => execSync(`npm ${args}`, { cwd: dir, encoding: "utf-8", windowsHide: true, stdio: "pipe" });
    const tarball = npm(`pack "${__dirname}" --pack-destination "${dir}" --silent`).trim().split(/\r?\n/).pop();
    npm(`install "${join(dir, tarball)}" --no-audit --no-fund --silent`);
    home = makeHome([DONUTS]);
    port = await freePort();
    client = createMcpClient(
      { COPILOT_HOME: home, VECTOR_MEMORY_PORT: String(port), VECTOR_MEMORY_IDLE_TIMEOUT: "0" },
      join(dir, "node_modules", "ghcp-cli-vector-memory-mcp", "index.js"),
    );
  });

  after(async () => {
    client?.kill();
    await sleep(500);
    killPort(port);
    for (const d of [dir, home]) rmSync(d, { recursive: true, force: true });
  });

  it("starts, lists its tools, and searches", async () => {
    const init = await client.initialize();
    assert.ok(init.result?.protocolVersion, `initialize failed: ${JSON.stringify(init).slice(0, 300)}`);
    const tools = (await client.listTools()).result.tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["vector_reindex", "vector_search"]);
    const text = toolText(await client.callTool("vector_search", { query: "donut stash" }, FIRST_CALL_MS));
    assert.match(text, /dumpster behind the bakery/, text.slice(0, 300));
  });
});