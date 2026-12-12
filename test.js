import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { filterUnindexed, dedup, postProcessResults, isOurServer, isIndexable, userPort, BASE_PORT, MIN_SCORE, createHandler, memoizeAsync, singleFlight, purgeIncompleteModel, markModelComplete, serverDepsStamp, needsNativeRebuild } from "./lib.js";
import { createEmbedPool } from "./embed-pool.js";
import { resolveHome, homeKey, checkHome, Home, HomeRegistry, classifyServer, decideTakeover } from "./homes.js";
import { join, resolve, sep } from "node:path";

// --- Mock helpers for handler tests ---

function mockReq(method, url, body = {}) {
  const data = JSON.stringify(body);
  const stream = Readable.from([Buffer.from(data)]);
  stream.method = method;
  stream.url = url;
  return stream;
}

function mockRes() {
  const res = {
    statusCode: null,
    headers: {},
    body: null,
    writeHead(code, headers) { res.statusCode = code; res.headers = headers || {}; },
    end(data) { res.body = data ? JSON.parse(data) : null; res._ended = true; },
    _ended: false,
  };
  return res;
}

const HOME_A = resolve("/homes/a");
const HOME_B = resolve("/homes/b");

/** Registry stand-in: records touches and hands out real (unstarted) Home objects. */
function fakeRegistry() {
  const homes = new Map();
  const touched = [];
  return {
    touched,
    homes,
    touch(dir) {
      touched.push(dir);
      if (!homes.has(dir)) homes.set(dir, new Home(dir, dir, { idleTimeoutMs: 0 }));
      return homes.get(dir);
    },
  };
}

function makeDeps(overrides = {}) {
  const opened = [];
  const closedDbs = [];
  return {
    registry: fakeRegistry(),
    openVectorDb: (dir) => {
      opened.push(["vec", dir]);
      return {
        close() { closedDbs.push("vec"); },
        exec() {},
        prepare: () => ({ all: () => [] }),
      };
    },
    openSessionStore: (dir) => {
      opened.push(["session", dir]);
      return {
        close() { closedDbs.push("session"); },
        prepare: () => ({ all: () => [] }),
      };
    },
    getUnindexedContent: () => [],
    indexContent: async () => 0,
    search: async (_db, _q, _l) => [{ score: "0.5000", session_id: "s1", source_type: "turn", snippet: "test" }],
    runMaintenance: () => {},
    healthCheck: async () => true,
    getIdentity: () => ({ user: "testuser", version: "9.9.9", ready: true }),
    _opened: opened,
    _closedDbs: closedDbs,
    ...overrides,
  };
}

/** Holds a home's index lock until the returned release() is called. */
function holdLock(home) {
  let release;
  const held = home.withIndexLock(() => new Promise((r) => { release = r; }));
  return () => { release(); return held; };
}

describe("userPort", () => {
  it("returns a number within the expected range", () => {
    const port = userPort("testuser");
    assert.ok(port >= BASE_PORT, `port ${port} should be >= ${BASE_PORT}`);
    assert.ok(port <= BASE_PORT + 0xFFF, `port ${port} should be <= ${BASE_PORT + 0xFFF}`);
  });

  it("is deterministic for the same username", () => {
    assert.equal(userPort("alice"), userPort("alice"));
  });

  it("is case-insensitive", () => {
    assert.equal(userPort("Alice"), userPort("alice"));
  });

  it("returns different ports for different usernames", () => {
    // Not guaranteed for all pairs, but statistically overwhelmingly likely
    assert.notEqual(userPort("alice"), userPort("bob"));
  });
});

describe("filterUnindexed", () => {
  it("returns items not in the existing index", () => {
    const all = [
      { session_id: "s1", source_type: "turn", source_id: "1", content: "hello" },
      { session_id: "s1", source_type: "turn", source_id: "2", content: "world" },
      { session_id: "s2", source_type: "checkpoint", source_id: "1", content: "foo" },
    ];
    const existing = [
      { session_id: "s1", source_type: "turn", source_id: "1" },
    ];
    const result = filterUnindexed(all, existing);
    assert.equal(result.length, 2);
    assert.equal(result[0].content, "world");
    assert.equal(result[1].content, "foo");
  });

  it("returns all items when index is empty", () => {
    const all = [
      { session_id: "s1", source_type: "turn", source_id: "1", content: "a" },
    ];
    const result = filterUnindexed(all, []);
    assert.equal(result.length, 1);
  });

  it("returns empty when everything is indexed", () => {
    const all = [
      { session_id: "s1", source_type: "turn", source_id: "1", content: "a" },
    ];
    const existing = [
      { session_id: "s1", source_type: "turn", source_id: "1" },
    ];
    const result = filterUnindexed(all, existing);
    assert.equal(result.length, 0);
  });

  it("handles null source_id correctly", () => {
    const all = [
      { session_id: "s1", source_type: "turn", source_id: null, content: "a" },
      { session_id: "s1", source_type: "turn", source_id: null, content: "b" },
    ];
    const existing = [
      { session_id: "s1", source_type: "turn", source_id: null },
    ];
    // Both map to same key, so both filtered
    const result = filterUnindexed(all, existing);
    assert.equal(result.length, 0);
  });
});

describe("dedup", () => {
  it("removes duplicate content", () => {
    const results = [
      { content: "hello", distance: 0.1 },
      { content: "hello", distance: 0.2 },
      { content: "world", distance: 0.3 },
    ];
    const result = dedup(results);
    assert.equal(result.length, 2);
    assert.equal(result[0].distance, 0.1); // keeps first occurrence
  });

  it("preserves order of first occurrences", () => {
    const results = [
      { content: "a", distance: 0.1 },
      { content: "b", distance: 0.2 },
      { content: "a", distance: 0.3 },
      { content: "c", distance: 0.4 },
    ];
    const result = dedup(results);
    assert.deepEqual(result.map(r => r.content), ["a", "b", "c"]);
  });

  it("returns empty for empty input", () => {
    assert.equal(dedup([]).length, 0);
  });
});

describe("postProcessResults", () => {
  it("filters results below score floor", () => {
    const results = [
      { distance: 0.5, session_id: "s1", source_type: "turn", content: "good" },   // score 0.5 ✓
      { distance: 0.9, session_id: "s1", source_type: "turn", content: "bad" },     // score 0.1 ✗
    ];
    const processed = postProcessResults(results, 10);
    assert.equal(processed.length, 1);
    assert.equal(processed[0].score, "0.5000");
  });

  it("respects limit", () => {
    const results = Array.from({ length: 20 }, (_, i) => ({
      distance: 0.3 + i * 0.01,
      session_id: "s1",
      source_type: "turn",
      content: `item ${i}`,
    }));
    const processed = postProcessResults(results, 5);
    assert.equal(processed.length, 5);
  });

  it("truncates long content to 500 chars with ellipsis", () => {
    const longContent = "x".repeat(600);
    const results = [
      { distance: 0.3, session_id: "s1", source_type: "turn", content: longContent },
    ];
    const processed = postProcessResults(results, 10);
    assert.equal(processed[0].snippet.length, 503); // 500 + "..."
    assert.ok(processed[0].snippet.endsWith("..."));
  });

  it("reports true score, not jittered", () => {
    const results = [
      { distance: 0.4, session_id: "s1", source_type: "turn", content: "test" },
    ];
    const processed = postProcessResults(results, 10);
    assert.equal(processed[0].score, "0.6000");
  });

  it("returns empty for all-garbage input", () => {
    const results = [
      { distance: 0.95, session_id: "s1", source_type: "turn", content: "noise" },
    ];
    const processed = postProcessResults(results, 10);
    assert.equal(processed.length, 0);
  });

  it("score floor is exactly MIN_SCORE", () => {
    const exactlyAtFloor = [
      { distance: 1 - MIN_SCORE, session_id: "s1", source_type: "turn", content: "borderline" },
    ];
    const processed = postProcessResults(exactlyAtFloor, 10);
    assert.equal(processed.length, 1);
  });
});

describe("isOurServer", () => {
  it("matches our server", () => {
    assert.ok(isOurServer({
      Name: "node.exe",
      CommandLine: '"C:\\nvm4w\\nodejs\\node.exe" vector-memory-server.js',
    }));
  });

  it("rejects different process", () => {
    assert.ok(!isOurServer({
      Name: "python.exe",
      CommandLine: "python server.py",
    }));
  });

  it("rejects node running different script", () => {
    assert.ok(!isOurServer({
      Name: "node.exe",
      CommandLine: '"node" app.js',
    }));
  });

  it("rejects null/undefined info", () => {
    assert.ok(!isOurServer(null));
    assert.ok(!isOurServer(undefined));
    assert.ok(!isOurServer({}));
  });

  it("rejects missing CommandLine", () => {
    assert.ok(!isOurServer({ Name: "node.exe" }));
  });
});

describe("isIndexable", () => {
  it("accepts content >= 10 chars", () => {
    assert.ok(isIndexable({ content: "hello world" }));
  });

  it("rejects short content", () => {
    assert.ok(!isIndexable({ content: "hi" }));
  });

  it("rejects empty content", () => {
    assert.ok(!isIndexable({ content: "" }));
  });

  it("rejects null/undefined content", () => {
    assert.ok(!isIndexable({ content: null }));
    assert.ok(!isIndexable({}));
  });

  it("trims whitespace before checking length", () => {
    assert.ok(!isIndexable({ content: "   hi     " }));
    assert.ok(isIndexable({ content: "   hello world   " }));
  });
});

// --- Handler tests (DI) ---

async function call(deps, url, body, method = "POST") {
  const res = mockRes();
  await createHandler(deps)(mockReq(method, url, body), res);
  return res;
}

describe("handleRequest - routing", () => {
  it("returns 404 for GET requests", async () => {
    assert.equal((await call(makeDeps(), "/v2/ping", { home: HOME_A }, "GET")).statusCode, 404);
  });

  it("returns 404 for unknown POST paths", async () => {
    assert.equal((await call(makeDeps(), "/v2/unknown", { home: HOME_A })).statusCode, 404);
  });

  it("returns 400 for a body that isn't JSON", async () => {
    const stream = Readable.from([Buffer.from("{nope")]);
    stream.method = "POST";
    stream.url = "/v2/ping";
    const res = mockRes();
    await createHandler(makeDeps())(stream, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /JSON/);
  });
});

describe("handleRequest - home is required on v2 routes", () => {
  for (const url of ["/v2/ping", "/v2/search", "/v2/reindex"]) {
    it(`${url} rejects a missing home with 400 and touches nothing`, async () => {
      const deps = makeDeps();
      const res = await call(deps, url, { query: "q" });
      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /home/i);
      assert.deepEqual(deps.registry.touched, []);
      assert.deepEqual(deps._opened, []);
    });

    it(`${url} rejects a relative home with 400`, async () => {
      const deps = makeDeps();
      const res = await call(deps, url, { home: "relative/home", query: "q" });
      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /absolute/);
      assert.deepEqual(deps.registry.touched, []);
    });

    it(`${url} touches its home before doing anything else`, async () => {
      const deps = makeDeps();
      await call(deps, url, { home: HOME_A, query: "q" });
      assert.deepEqual(deps.registry.touched, [HOME_A]);
    });
  }
});

describe("handleRequest - /v2/ping", () => {
  it("returns ok, protocol 2 and the server identity", async () => {
    const res = await call(makeDeps(), "/v2/ping", { home: HOME_A });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true, protocol: 2, user: "testuser", version: "9.9.9", ready: true });
  });
});

describe("handleRequest - /v2/search", () => {
  it("returns search results", async () => {
    const res = await call(makeDeps(), "/v2/search", { home: HOME_A, query: "test", limit: 5 });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body[0].score, "0.5000");
  });

  it("defaults limit to 10", async () => {
    let capturedLimit;
    const deps = makeDeps({ search: async (_db, _q, limit) => { capturedLimit = limit; return []; } });
    await call(deps, "/v2/search", { home: HOME_A, query: "test" });
    assert.equal(capturedLimit, 10);
  });

  it("opens only the requested home's databases", async () => {
    const deps = makeDeps();
    await call(deps, "/v2/search", { home: HOME_B, query: "test" });
    assert.deepEqual(deps._opened, [["session", HOME_B], ["vec", HOME_B]]);
  });

  it("returns no results and creates no index when the home has no session store", async () => {
    const deps = makeDeps({ openSessionStore: () => null });
    const res = await call(deps, "/v2/search", { home: HOME_A, query: "test" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, []);
    assert.deepEqual(deps._opened, []);
  });

  it("indexes new rows before searching", async () => {
    let indexed = null;
    const deps = makeDeps({
      getUnindexedContent: () => [{ content: "something here!" }],
      indexContent: async (_db, items) => { indexed = items; return 1; },
    });
    await call(deps, "/v2/search", { home: HOME_A, query: "test" });
    assert.deepEqual(indexed, [{ content: "something here!" }]);
  });

  it("holds the home for the whole request, so it can't expire mid-search", async () => {
    let busyDuringSearch;
    const deps = makeDeps({ search: async () => { busyDuringSearch = deps.registry.homes.get(HOME_A).busy; return []; } });
    await call(deps, "/v2/search", { home: HOME_A, query: "test" });
    assert.equal(busyDuringSearch, true);
    assert.equal(deps.registry.homes.get(HOME_A).busy, false);
  });
  it("skips inline indexing while that home's lock is held, and still searches", async () => {
    let indexCalled = false;
    const deps = makeDeps({
      indexContent: async () => { indexCalled = true; return 1; },
      getUnindexedContent: () => [{ content: "something here!" }],
    });
    const release = holdLock(deps.registry.touch(HOME_A));
    const res = await call(deps, "/v2/search", { home: HOME_A, query: "test" });
    await release();
    assert.ok(!indexCalled);
    assert.equal(res.body[0].score, "0.5000");
  });

  it("another home's lock does not block indexing", async () => {
    let indexCalled = false;
    const deps = makeDeps({
      indexContent: async () => { indexCalled = true; return 1; },
      getUnindexedContent: () => [{ content: "something here!" }],
    });
    const release = holdLock(deps.registry.touch(HOME_B));
    await call(deps, "/v2/search", { home: HOME_A, query: "test" });
    await release();
    assert.ok(indexCalled);
  });

  it("releases the lock and closes both databases when indexing throws", async () => {
    const deps = makeDeps({
      getUnindexedContent: () => [{ content: "something here!" }],
      indexContent: async () => { throw new Error("boom"); },
    });
    const res = await call(deps, "/v2/search", { home: HOME_A, query: "test" });
    assert.equal(res.statusCode, 500);
    assert.equal(deps.registry.homes.get(HOME_A).indexing, false);
    assert.deepEqual(deps._closedDbs.sort(), ["session", "vec"]);
  });

  it("closes both databases when the search throws", async () => {
    const deps = makeDeps({ search: async () => { throw new Error("search failed"); } });
    const res = await call(deps, "/v2/search", { home: HOME_A, query: "test" });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(deps._closedDbs.sort(), ["session", "vec"]);
  });

  it("closes the session store when the index can't be opened", async () => {
    const deps = makeDeps({ openVectorDb: () => { throw new Error("locked"); } });
    const res = await call(deps, "/v2/search", { home: HOME_A, query: "test" });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(deps._closedDbs, ["session"]);
  });
});

describe("handleRequest - /v2/reindex", () => {
  it("returns the count and runs maintenance", async () => {
    let maintained = false;
    const deps = makeDeps({
      openSessionStore: () => ({
        close() {},
        prepare: () => ({ all: () => [{ content: "x", session_id: "s", source_type: "t", source_id: "1" }] }),
      }),
      indexContent: async () => 42,
      runMaintenance: () => { maintained = true; },
    });
    const res = await call(deps, "/v2/reindex", { home: HOME_A });
    assert.equal(res.body.count, 42);
    assert.ok(maintained);
  });

  it("rejects while that home is already indexing", async () => {
    const deps = makeDeps();
    const release = holdLock(deps.registry.touch(HOME_A));
    const res = await call(deps, "/v2/reindex", { home: HOME_A });
    await release();
    assert.equal(res.body.error, "Indexing already in progress. Try again shortly.");
  });

  it("returns an error and creates no index when the session store is missing", async () => {
    const deps = makeDeps({ openSessionStore: () => null });
    const res = await call(deps, "/v2/reindex", { home: HOME_A });
    assert.equal(res.body.error, "Session store not found.");
    assert.deepEqual(deps._opened, []);
  });

  it("opens only the requested home's databases", async () => {
    const deps = makeDeps();
    await call(deps, "/v2/reindex", { home: HOME_B });
    assert.deepEqual(deps._opened, [["session", HOME_B], ["vec", HOME_B]]);
  });

  it("releases the lock and closes both databases on error", async () => {
    const deps = makeDeps({
      openVectorDb: () => ({ close() { deps._closedDbs.push("vec"); }, exec() { throw new Error("db exploded"); } }),
    });
    const res = await call(deps, "/v2/reindex", { home: HOME_A });
    assert.equal(res.statusCode, 500);
    assert.equal(deps.registry.homes.get(HOME_A).indexing, false);
    assert.deepEqual(deps._closedDbs.sort(), ["session", "vec"]);
  });
});

describe("handleRequest - /v2/health (server-to-server, no home)", () => {
  it("reports protocol, identity and a passing health check", async () => {
    const deps = makeDeps();
    const res = await call(deps, "/v2/health", {});
    assert.deepEqual(res.body, { ok: true, protocol: 2, user: "testuser", version: "9.9.9", ready: true, healthy: true });
    assert.deepEqual(deps.registry.touched, []);
  });

  it("reports a failing health check", async () => {
    const res = await call(makeDeps({ healthCheck: async () => false }), "/v2/health", {});
    assert.equal(res.body.healthy, false);
  });

  it("skips the health check while the model is still loading", async () => {
    let checked = false;
    const deps = makeDeps({
      getIdentity: () => ({ user: "u", version: "v", ready: false }),
      healthCheck: async () => { checked = true; return true; },
    });
    const res = await call(deps, "/v2/health", {});
    assert.equal(res.body.healthy, null);
    assert.ok(!checked);
  });
});

describe("handleRequest - legacy (pre-v2) clients fail clearly", () => {
  it("/ping answers ok but not ready, so an old server backs off instead of killing this one", async () => {
    const deps = makeDeps();
    const res = await call(deps, "/ping", {});
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.ready, false);
    assert.equal(res.body.protocol, 2);
    assert.equal(res.body.user, "testuser");
    assert.match(res.body.error, /9\.9\.9.*restart/i);
    assert.deepEqual(deps.registry.touched, []);
  });

  it("a pre-v2 server's own health-check search gets an empty result, so 1.6.0 backs off", async () => {
    const deps = makeDeps();
    const res = await call(deps, "/search", { query: "health check", limit: 1 });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, []);
    assert.deepEqual(deps.registry.touched, []);
    assert.deepEqual(deps._opened, []);
  });

  for (const url of ["/search", "/reindex"]) {
    it(`${url} returns 426 with a version-mismatch message and touches nothing`, async () => {
      const deps = makeDeps();
      const res = await call(deps, url, { query: "q" });
      assert.equal(res.statusCode, 426);
      assert.match(res.body.error, /9\.9\.9.*restart/i);
      assert.deepEqual(deps.registry.touched, []);
      assert.deepEqual(deps._opened, []);
    });
  }
});
// --- MockWorker for embed pool tests ---

class MockWorker extends EventEmitter {
  constructor() {
    super();
    this.messages = [];
    this.terminated = false;
  }
  postMessage(msg) {
    this.messages.push(msg);
  }
  terminate() {
    this.terminated = true;
  }
}

function mockWorkerFactory() {
  const workers = [];
  const factory = () => {
    const w = new MockWorker();
    workers.push(w);
    return w;
  };
  factory.workers = workers;
  return factory;
}

// --- Embed pool tests ---

describe("createEmbedPool", () => {
  it("embeds text through the worker (happy path)", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory);
    pool.initWorker();

    const p = pool.embed("hello");
    const msg = factory.workers[0].messages[0];
    factory.workers[0].emit("message", { id: msg.id, embedding: Buffer.from([1, 2, 3]) });

    const result = await p;
    assert.deepEqual(result, Buffer.from([1, 2, 3]));
    pool.shutdown();
  });

  it("rejects an embed the worker reports as failed, without killing the worker", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory);
    pool.initWorker();

    const p = pool.embed("hello");
    const msg = factory.workers[0].messages[0];
    factory.workers[0].emit("message", { id: msg.id, error: "Protobuf parsing failed" });

    await assert.rejects(() => p, /Embedding failed: Protobuf parsing failed/);
    assert.equal(pool.isAlive(), true);
    pool.shutdown();
  });

  it("reports ready only after the worker loads its model, and not after it dies", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { restartDelay: 50 });
    pool.initWorker();
    assert.equal(pool.isReady(), false, "warming up: model still loading");

    factory.workers[0].emit("message", { type: "ready" });
    assert.equal(pool.isReady(), true);

    factory.workers[0].emit("exit", 1);
    assert.equal(pool.isReady(), false);
    await new Promise(r => setTimeout(r, 100));
    assert.equal(pool.isReady(), false, "restarted worker must load the model again");
    pool.shutdown();
  });
  it("rejects embed when worker was never started", async () => {
    const pool = createEmbedPool(() => new MockWorker());
    await assert.rejects(() => pool.embed("hello"), /Embed worker is not running/);
  });

  it("rejects pending embeds on worker error", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory);
    pool.initWorker();

    const p = pool.embed("hello");
    factory.workers[0].emit("error", new Error("segfault"));

    await assert.rejects(() => p, /Worker crashed/);
    pool.shutdown();
  });

  it("restarts worker on non-zero exit", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { restartDelay: 50 });
    pool.initWorker();

    factory.workers[0].emit("exit", 1);
    await new Promise(r => setTimeout(r, 100));

    assert.equal(factory.workers.length, 2, "worker should have been recreated");
    assert.equal(pool.isAlive(), true);
    pool.shutdown();
  });

  // === BUG TESTS: these demonstrate the issues we're fixing ===

  it("restarts worker on code-0 exit (bug: currently does not)", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { restartDelay: 50 });
    pool.initWorker();

    factory.workers[0].emit("exit", 0);
    await new Promise(r => setTimeout(r, 100));

    assert.equal(factory.workers.length, 2, "worker should restart even on clean exit");
    assert.equal(pool.isAlive(), true, "pool should be alive after code-0 restart");
    pool.shutdown();
  });

  it("waits for worker restart instead of rejecting immediately (bug: currently rejects)", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { restartDelay: 50, workerReadyTimeout: 5000 });
    pool.initWorker();

    // Crash the worker
    factory.workers[0].emit("exit", 1);

    // Immediately try to embed — should wait for restart, not reject
    let rejected = false;
    let error = null;
    const embedPromise = pool.embed("test text")
      .catch(e => { rejected = true; error = e; });

    // Give microtasks a chance to settle (synchronous rejection would be caught here)
    await new Promise(r => setTimeout(r, 10));

    assert.equal(rejected, false,
      `embed() rejected immediately with "${error?.message}" instead of waiting for worker restart`);

    // Let restart happen
    await new Promise(r => setTimeout(r, 100));

    // Respond from new worker
    assert.equal(factory.workers.length, 2, "worker should have restarted");
    const msg = factory.workers[1].messages[0];
    factory.workers[1].emit("message", { id: msg.id, embedding: Buffer.from([4, 5, 6]) });

    await embedPromise;
    assert.equal(rejected, false);
    pool.shutdown();
  });

  it("does not restart after explicit shutdown", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { restartDelay: 50 });
    pool.initWorker();
    pool.shutdown();

    factory.workers[0].emit("exit", 1);
    await new Promise(r => setTimeout(r, 100));

    assert.equal(factory.workers.length, 1, "should not restart after shutdown");
  });

  it("times out if worker restart takes too long", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { restartDelay: 10000, workerReadyTimeout: 50 });
    pool.initWorker();

    factory.workers[0].emit("exit", 1);

    await assert.rejects(() => pool.embed("test"), /restart timed out/i);
    pool.shutdown();
  });

  it("handles worker 'error' message type (model error)", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory);
    pool.initWorker();

    // Send an error-type message (model failed to load, etc.)
    factory.workers[0].emit("message", { type: "error", message: "ONNX load failed" });

    // Pool should still be alive — this is a non-fatal model error, not a crash
    assert.equal(pool.isAlive(), true);
    pool.shutdown();
  });

  it("times out embed when worker never responds", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { embedTimeout: 50 });
    pool.initWorker();

    // Send an embed but never respond from the mock worker
    await assert.rejects(() => pool.embed("hello"), /timed out after 50ms/);
    pool.shutdown();
  });

  it("rejects embed when postMessage throws", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory);
    pool.initWorker();

    // Make postMessage throw (simulates worker in bad state)
    factory.workers[0].postMessage = () => { throw new Error("DataCloneError"); };

    await assert.rejects(() => pool.embed("hello"), /DataCloneError/);
    pool.shutdown();
  });

  it("ignores 'ready' message type without affecting pending embeds", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory);
    pool.initWorker();

    const p = pool.embed("hello");
    // Send a ready message — should be ignored, embed still pending
    factory.workers[0].emit("message", { type: "ready" });

    // Now send the real response
    const msg = factory.workers[0].messages[0];
    factory.workers[0].emit("message", { id: msg.id, embedding: Buffer.from([9]) });

    const result = await p;
    assert.deepEqual(result, Buffer.from([9]));
    pool.shutdown();
  });

  it("ignores response for unknown embed id", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory);
    pool.initWorker();

    // Send a response for an ID that was never requested — should not throw
    factory.workers[0].emit("message", { id: 99999, embedding: Buffer.from([1]) });
    pool.shutdown();
  });

  it("shutdown is idempotent when no worker was started", () => {
    const pool = createEmbedPool(() => new MockWorker());
    // Should not throw
    pool.shutdown();
    pool.shutdown();
  });

  it("BUG: workerFactory() throwing in scheduleRestart retries with backoff", async () => {
    let callCount = 0;
    const workers = [];
    const factory = () => {
      callCount++;
      if (callCount === 2) throw new Error("Worker constructor exploded");
      const w = new MockWorker();
      workers.push(w);
      return w;
    };
    const pool = createEmbedPool(factory, { restartDelay: 50, workerReadyTimeout: 2000, maxRestartDelay: 200 });
    pool.initWorker();

    // Worker exits cleanly — first restart throws, second should succeed via backoff
    workers[0].emit("exit", 0);

    // Wait for retry
    await new Promise(r => setTimeout(r, 500));

    assert.ok(callCount >= 3, `Expected at least 3 factory calls, got ${callCount}`);
    assert.equal(pool.isAlive(), true, "pool should recover via backoff retry");
    pool.shutdown();
  });

  it("BUG: shutdown during restart delay still spawns zombie worker", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { restartDelay: 50 });
    pool.initWorker();

    // Worker exits — restart is scheduled with 50ms delay
    factory.workers[0].emit("exit", 1);

    // Shutdown immediately (before the 50ms restart fires)
    pool.shutdown();

    // Wait for the restart timer to fire (guard should catch it)
    await new Promise(r => setTimeout(r, 150));

    // Should NOT have created a second worker — guard prevents it
    assert.equal(factory.workers.length, 1,
      `Expected 1 worker but got ${factory.workers.length} — zombie worker spawned after shutdown`);
  });

  it("shutdown resolves pending restart waiters", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { restartDelay: 10000, workerReadyTimeout: 5000 });
    pool.initWorker();

    // Trigger exit — restart is scheduled but slow
    factory.workers[0].emit("exit", 1);

    // Start an embed — it will wait for the restart
    const embedPromise = pool.embed("hello").catch(e => e);

    // Shutdown while it's waiting
    pool.shutdown();

    const result = await embedPromise;
    assert.ok(result instanceof Error);
    assert.match(result.message, /not running|shutting down/i);
  });

  // === BUG: code-0 exit orphans in-flight embeds ===

  it("BUG: code-0 exit rejects in-flight embeds (not orphaned for 60s)", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { embedTimeout: 5000, restartDelay: 50 });
    pool.initWorker();

    // Start an embed (worker won't respond)
    const embedPromise = pool.embed("hello").catch(e => e);
    await new Promise(r => setTimeout(r, 10));

    // Worker exits cleanly — in-flight embed should be rejected promptly
    const start = Date.now();
    factory.workers[0].emit("exit", 0);

    const result = await embedPromise;
    const elapsed = Date.now() - start;

    assert.ok(result instanceof Error, "in-flight embed should have been rejected");
    assert.ok(elapsed < 1000,
      `embed took ${elapsed}ms to reject — orphaned until embedTimeout instead of rejected on exit`);
    pool.shutdown();
  });

  // === BUG: failed restart = permanent death (no retry) ===

  it("BUG: failed restart retries with backoff instead of dying permanently", async () => {
    let callCount = 0;
    const workers = [];
    const factory = () => {
      callCount++;
      // Fail on attempts 2 and 3, succeed on attempt 4
      if (callCount >= 2 && callCount <= 3) throw new Error("ONNX load failed");
      const w = new MockWorker();
      workers.push(w);
      return w;
    };
    const pool = createEmbedPool(factory, {
      restartDelay: 30,
      workerReadyTimeout: 5000,
      maxRestartDelay: 200,
    });
    pool.initWorker();

    // Worker exits — first restart attempt will fail, second will fail, third should succeed
    workers[0].emit("exit", 0);

    // Wait for backoff retries to play out
    await new Promise(r => setTimeout(r, 1500));

    assert.ok(callCount >= 4,
      `Expected at least 4 factory calls (1 init + 2 failures + 1 success), got ${callCount}`);
    assert.equal(pool.isAlive(), true, "pool should have recovered after transient failures");
    pool.shutdown();
  });

  it("POSITIVE: backoff delay increases on consecutive failures", async () => {
    let callCount = 0;
    const timestamps = [];
    const workers = [];
    const factory = () => {
      callCount++;
      timestamps.push(Date.now());
      if (callCount >= 2) throw new Error("still broken");
      const w = new MockWorker();
      workers.push(w);
      return w;
    };
    const pool = createEmbedPool(factory, {
      restartDelay: 50,
      workerReadyTimeout: 5000,
      maxRestartDelay: 400,
    });
    pool.initWorker();

    workers[0].emit("exit", 0);
    // Wait for several backoff attempts
    await new Promise(r => setTimeout(r, 2000));

    // Should have multiple attempts with increasing gaps
    assert.ok(callCount >= 4, `Expected at least 4 attempts, got ${callCount}`);

    // Verify delays are increasing (backoff)
    for (let i = 2; i < timestamps.length - 1; i++) {
      const gap1 = timestamps[i] - timestamps[i - 1];
      const gap2 = timestamps[i + 1] - timestamps[i];
      assert.ok(gap2 >= gap1 * 0.8,  // allow 20% timing jitter
        `Expected increasing delays but gap ${i}: ${gap1}ms, gap ${i+1}: ${gap2}ms`);
    }
    pool.shutdown();
  });

  it("POSITIVE: backoff resets after a successful restart", async () => {
    let callCount = 0;
    const workers = [];
    const factory = () => {
      callCount++;
      // Fail on second call, succeed on all others
      if (callCount === 2) throw new Error("transient failure");
      const w = new MockWorker();
      workers.push(w);
      return w;
    };
    const pool = createEmbedPool(factory, {
      restartDelay: 30,
      workerReadyTimeout: 5000,
      maxRestartDelay: 500,
    });
    pool.initWorker();

    // First exit → restart fails → retries → succeeds
    workers[0].emit("exit", 0);
    await new Promise(r => setTimeout(r, 500));

    assert.equal(pool.isAlive(), true, "pool should have recovered");
    const secondWorkerIdx = workers.length - 1;

    // Second exit → should restart with initial delay (not backoff from previous failure)
    workers[secondWorkerIdx].emit("exit", 0);
    await new Promise(r => setTimeout(r, 200));

    assert.equal(pool.isAlive(), true, "pool should restart at base delay after prior success");
    pool.shutdown();
  });

  it("POSITIVE: backoff caps at maxRestartDelay", async () => {
    let callCount = 0;
    const timestamps = [];
    const workers = [];
    const factory = () => {
      callCount++;
      timestamps.push(Date.now());
      if (callCount >= 2) throw new Error("permanently broken");
      const w = new MockWorker();
      workers.push(w);
      return w;
    };
    const pool = createEmbedPool(factory, {
      restartDelay: 50,
      maxRestartDelay: 150,
    });
    pool.initWorker();
    workers[0].emit("exit", 0);

    await new Promise(r => setTimeout(r, 2000));

    // All gaps after the first few should be capped at ~150ms
    const gaps = [];
    for (let i = 1; i < timestamps.length; i++) {
      gaps.push(timestamps[i] - timestamps[i - 1]);
    }
    // The last few gaps should all be ≤ maxRestartDelay + jitter
    const lastGaps = gaps.slice(-3);
    for (const gap of lastGaps) {
      assert.ok(gap <= 250,
        `Gap ${gap}ms exceeds maxRestartDelay (150ms) + reasonable jitter`);
    }
    pool.shutdown();
  });

  it("shutdown cancels pending restart timer", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { restartDelay: 50 });
    pool.initWorker();

    // Trigger exit — restart timer starts
    factory.workers[0].emit("exit", 1);

    // Shutdown immediately — should cancel the restart
    pool.shutdown();

    // Wait for timer that would have fired
    await new Promise(r => setTimeout(r, 100));

    // Should NOT have created a second worker
    assert.equal(factory.workers.length, 1, "shutdown should cancel pending restart");
  });

  it("belt-and-suspenders: shuttingDown guard catches callback when clearTimeout fails", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory, { restartDelay: 50 });
    pool.initWorker();

    // Worker exits — restart timer is scheduled
    factory.workers[0].emit("exit", 1);

    // Monkeypatch clearTimeout to a no-op, simulating a race where
    // the timer callback is already queued when shutdown tries to cancel it
    const realClearTimeout = globalThis.clearTimeout;
    globalThis.clearTimeout = () => {};

    try {
      pool.shutdown();
    } finally {
      globalThis.clearTimeout = realClearTimeout;
    }

    // Timer fires because clearTimeout was neutered — the shuttingDown guard catches it
    await new Promise(r => setTimeout(r, 150));

    // No zombie worker spawned — guard did its job
    assert.equal(factory.workers.length, 1,
      "shuttingDown guard should prevent zombie worker when clearTimeout fails");
  });

  it("uses default options when none provided", async () => {
    const factory = mockWorkerFactory();
    const pool = createEmbedPool(factory);
    pool.initWorker();

    const p = pool.embed("test");
    const msg = factory.workers[0].messages[0];
    factory.workers[0].emit("message", { id: msg.id, embedding: Buffer.from([1]) });
    await p;
    pool.shutdown();
  });
});

describe("memoizeAsync", () => {
  it("shares one in-flight call between concurrent callers", async () => {
    let calls = 0;
    let release;
    const get = memoizeAsync(() => { calls++; return new Promise(r => { release = r; }); });
    const a = get();
    const b = get();
    release("model");
    assert.deepEqual(await Promise.all([a, b]), ["model", "model"]);
    assert.equal(calls, 1);
  });

  it("retries on the next call after a rejection", async () => {
    let calls = 0;
    const get = memoizeAsync(async () => { if (++calls === 1) throw new Error("EACCES"); return "ok"; });
    await assert.rejects(get, /EACCES/);
    assert.equal(await get(), "ok");
    assert.equal(calls, 2);
  });
});

describe("purgeIncompleteModel / markModelComplete", () => {
  const paths = { modelDir: "D", modelPath: "D/m.onnx", markerPath: "D/.complete" };
  function fakeFs(files) {
    return {
      files,
      removed: [],
      statSync(p) { if (!(p in files)) throw new Error("ENOENT"); return { size: files[p].length }; },
      readFileSync(p) { if (!(p in files)) throw new Error("ENOENT"); return files[p]; },
      writeFileSync(p, data) { files[p] = data; },
      rmSync(p) { this.removed.push(p); },
    };
  }

  it("does nothing when the model has not been downloaded", () => {
    const fs = fakeFs({});
    assert.equal(purgeIncompleteModel(paths, fs), false);
    assert.deepEqual(fs.removed, []);
  });

  it("deletes a model that never completed (no marker): the truncated-download case", () => {
    const fs = fakeFs({ "D/m.onnx": "x".repeat(15) });
    assert.equal(purgeIncompleteModel(paths, fs), true);
    assert.deepEqual(fs.removed, ["D"]);
  });

  it("deletes a model whose size no longer matches its marker", () => {
    const fs = fakeFs({ "D/m.onnx": "x".repeat(15), "D/.complete": "34" });
    assert.equal(purgeIncompleteModel(paths, fs), true);
  });

  it("keeps a model marked complete at its current size", () => {
    const fs = fakeFs({ "D/m.onnx": "x".repeat(34) });
    markModelComplete(paths, fs);
    assert.equal(fs.files["D/.complete"], "34");
    assert.equal(purgeIncompleteModel(paths, fs), false);
    assert.deepEqual(fs.removed, []);
  });
});

describe("singleFlight", () => {
  it("shares one run between concurrent callers, then starts fresh once it settles", async () => {
    let calls = 0;
    const launch = singleFlight(async () => ++calls);
    assert.deepEqual(await Promise.all([launch(), launch()]), [1, 1]);
    assert.equal(await launch(), 2);
  });

  it("starts fresh after a rejection", async () => {
    let calls = 0;
    const launch = singleFlight(async () => { if (++calls === 1) throw new Error("boom"); return calls; });
    await assert.rejects(launch, /boom/);
    assert.equal(await launch(), 2);
  });
});

describe("serverDepsStamp / needsNativeRebuild", () => {
  it("stamps the package version and the Node ABI", () => {
    assert.equal(serverDepsStamp("1.6.1", "147"), "1.6.1 node-abi-147");
  });

  it("does not rebuild a first install (nothing installed yet)", () => {
    assert.equal(needsNativeRebuild(null, "147"), false);
  });

  it("does not rebuild when only the package version changed", () => {
    assert.equal(needsNativeRebuild("1.6.0 node-abi-147", "147"), false);
  });

  it("rebuilds after a Node upgrade changed the ABI", () => {
    assert.equal(needsNativeRebuild("1.6.1 node-abi-137", "147"), true);
  });

  it("rebuilds a legacy stamp that never recorded an ABI", () => {
    assert.equal(needsNativeRebuild("1.6.0", "147"), true);
  });
});
// --- Copilot home resolution ---

describe("resolveHome", () => {
  it("uses COPILOT_HOME when set", () => {
    const dir = resolve("/coco/.copilot-coco");
    assert.equal(resolveHome({ COPILOT_HOME: dir }, "/users/mikey"), dir);
  });

  it("falls back to ~/.copilot when COPILOT_HOME is unset", () => {
    assert.equal(resolveHome({}, resolve("/users/mikey")), join(resolve("/users/mikey"), ".copilot"));
  });

  it("treats an empty or blank COPILOT_HOME as unset", () => {
    const fallback = join(resolve("/users/mikey"), ".copilot");
    assert.equal(resolveHome({ COPILOT_HOME: "" }, resolve("/users/mikey")), fallback);
    assert.equal(resolveHome({ COPILOT_HOME: "   " }, resolve("/users/mikey")), fallback);
  });

  it("ignores the removed VECTOR_MEMORY_DATA_DIR", () => {
    const env = { VECTOR_MEMORY_DATA_DIR: resolve("/somewhere/else") };
    assert.equal(resolveHome(env, resolve("/users/mikey")), join(resolve("/users/mikey"), ".copilot"));
  });

  it("returns an absolute path for a relative COPILOT_HOME", () => {
    assert.equal(resolveHome({ COPILOT_HOME: "rel-home" }, "/users/mikey"), resolve("rel-home"));
  });
});

describe("homeKey", () => {
  const noRealpath = () => { throw new Error("ENOENT"); };

  it("uses the real path, so junctions and links map to one key", () => {
    const key = homeKey("/a/link", { platform: "linux", realpath: () => "/a/target" });
    assert.equal(key, "/a/target");
  });

  it("falls back to the resolved path when the directory doesn't exist", () => {
    assert.equal(homeKey("/a/b/../c", { platform: "linux", realpath: noRealpath }), resolve("/a/c"));
  });

  it("strips trailing separators", () => {
    const real = `${resolve("/a/home")}${sep}${sep}`;
    assert.equal(homeKey("x", { platform: "linux", realpath: () => real }), resolve("/a/home"));
  });

  it("keeps the separator of a root directory", () => {
    const root = resolve("/");
    assert.equal(homeKey(root, { platform: "linux", realpath: () => root }), root);
  });

  it("case-folds on Windows", () => {
    assert.equal(homeKey("x", { platform: "win32", realpath: () => "C:\\Users\\Mikey\\.Copilot" }), "c:\\users\\mikey\\.copilot");
  });

  it("keeps case on other platforms", () => {
    assert.equal(homeKey("x", { platform: "linux", realpath: () => "/Home/Mikey" }), "/Home/Mikey");
  });

  it("defaults to the current platform and the real filesystem", () => {
    const here = resolve(".");
    const expected = process.platform === "win32" ? homeKey(here, { platform: "win32" }) : here;
    assert.equal(homeKey(here), expected);
  });
});

describe("checkHome", () => {
  it("accepts an absolute path", () => {
    assert.equal(checkHome(resolve("/coco/.copilot")), null);
  });

  it("rejects a missing home", () => {
    assert.match(checkHome(undefined), /home/i);
  });

  it("rejects a non-string or empty home", () => {
    assert.match(checkHome(42), /home/i);
    assert.match(checkHome(""), /home/i);
  });

  it("rejects a relative home", () => {
    assert.match(checkHome("relative/dir"), /absolute/i);
  });
});
// --- Per-home lifecycle (fake timers, injected collaborators) ---

function fakeTimers() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  const add = (fn, ms, repeat) => { const id = ++seq; timers.set(id, { fn, at: now + ms, ms, repeat }); return id; };
  return {
    setTimeout: (fn, ms) => add(fn, ms, false),
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms) => add(fn, ms, true),
    clearInterval: (id) => { timers.delete(id); },
    // Like a real event loop, settles pending promises after each timer callback.
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const entry of timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
        if (!next) break;
        const [id, t] = next;
        now = t.at;
        if (t.repeat) t.at += t.ms; else timers.delete(id);
        t.fn();
        await flush();
      }
      now = end;
    },
    get pending() { return timers.size; },
  };
}

const flush = () => new Promise((r) => setImmediate(r));

function makeRegistry(overrides = {}) {
  const calls = { maintain: [], index: [], empty: 0, log: [] };
  const timers = fakeTimers();
  const registry = new HomeRegistry({
    idleTimeoutMs: 100,
    indexIntervalMs: 60,
    timers,
    keyOf: (dir) => dir.toLowerCase(),
    maintainHome: (home) => { calls.maintain.push(home.dir); },
    indexHome: async (home) => { calls.index.push(home.dir); return 0; },
    onEmpty: () => { calls.empty++; },
    log: (home, message) => { calls.log.push([home.dir, message]); },
    ...overrides,
  });
  return { registry, timers, calls };
}

describe("HomeRegistry.touch", async () => {
  it("creates a home on first touch: maintenance, then an immediate index", async () => {
    const { registry, calls } = makeRegistry();
    const home = registry.touch("/a/home");
    await flush();
    assert.equal(home.dir, "/a/home");
    assert.equal(registry.size, 1);
    assert.deepEqual(calls.maintain, ["/a/home"]);
    assert.deepEqual(calls.index, ["/a/home"]);
  });

  it("returns the same home for later touches and different spellings of it", async () => {
    const { registry, calls } = makeRegistry();
    const first = registry.touch("/a/home");
    assert.equal(registry.touch("/A/HOME"), first);
    await flush();
    assert.equal(registry.size, 1);
    assert.equal(calls.maintain.length, 1);
    assert.equal(calls.index.length, 1);
  });

  it("keeps separate homes apart", async () => {
    const { registry } = makeRegistry();
    assert.notEqual(registry.touch("/a/home"), registry.touch("/b/home"));
    assert.equal(registry.size, 2);
  });

  it("logs a maintenance failure and still indexes", async () => {
    const { registry, calls } = makeRegistry({ maintainHome: () => { throw new Error("locked"); } });
    registry.touch("/a/home");
    await flush();
    assert.deepEqual(calls.index, ["/a/home"]);
    assert.match(calls.log[0][1], /maintenance failed: locked/);
  });
});

describe("Home background indexing", async () => {
  it("indexes on its own interval", async () => {
    const { registry, timers, calls } = makeRegistry();
    registry.touch("/a/home");
    await flush();
    await timers.advance(60);
    await flush();
    assert.deepEqual(calls.index, ["/a/home", "/a/home"]);
  });

  it("logs indexing failures instead of throwing", async () => {
    const { registry, calls } = makeRegistry({ indexHome: async () => { throw new Error("disk full"); } });
    registry.touch("/a/home");
    await flush();
    assert.match(calls.log[0][1], /indexing failed: disk full/);
  });

  it("new rows from the indexer count as activity", async () => {
    let rows = 0;
    const { registry, timers } = makeRegistry({ indexHome: async () => rows });
    registry.touch("/a/home");
    await flush();
    rows = 5;
    await timers.advance(60); // the interval index finds rows and re-arms the idle timer to t=160
    await flush();
    rows = 0;
    await timers.advance(60); // t=120: past the original 100 ms timeout
    assert.equal(registry.size, 1);
    await timers.advance(40); // t=160
    assert.equal(registry.size, 0);
  });

  it("skips a background run while the home's index lock is held", async () => {
    const { registry, timers, calls } = makeRegistry();
    const home = registry.touch("/a/home");
    await flush();
    let release;
    const held = home.withIndexLock(() => new Promise((r) => { release = r; }));
    await timers.advance(60);
    await flush();
    assert.equal(calls.index.length, 1);
    release();
    await held;
  });
});

describe("Home.withIndexLock", async () => {
  it("runs the function and reports it ran", async () => {
    const { registry } = makeRegistry();
    const home = registry.touch("/a/home");
    await flush(); // let the initial index release the lock
    assert.deepEqual(await home.withIndexLock(async () => 7), { ran: true, value: 7 });
    assert.equal(home.indexing, false);
  });

  it("refuses a second holder while the first runs", async () => {
    const { registry } = makeRegistry();
    const home = registry.touch("/a/home");
    await flush();
    let release;
    const first = home.withIndexLock(() => new Promise((r) => { release = r; }));
    assert.equal(home.indexing, true);
    assert.deepEqual(await home.withIndexLock(async () => 1), { ran: false });
    release();
    await first;
    assert.equal(home.indexing, false);
  });

  it("releases the lock when the function throws", async () => {
    const { registry } = makeRegistry();
    const home = registry.touch("/a/home");
    await flush();
    await assert.rejects(home.withIndexLock(async () => { throw new Error("boom"); }), /boom/);
    assert.equal(home.indexing, false);
  });

  it("locks each home separately", async () => {
    const { registry } = makeRegistry();
    const a = registry.touch("/a/home");
    const b = registry.touch("/b/home");
    await flush();
    let release;
    const held = a.withIndexLock(() => new Promise((r) => { release = r; }));
    assert.deepEqual(await b.withIndexLock(async () => "b"), { ran: true, value: "b" });
    release();
    await held;
  });
});

describe("Home idle expiry", async () => {
  it("expires a home after the idle timeout with no touch", async () => {
    const { registry, timers, calls } = makeRegistry();
    registry.touch("/a/home");
    await flush();
    await timers.advance(99);
    assert.equal(registry.size, 1);
    await timers.advance(1);
    assert.equal(registry.size, 0);
    assert.ok(calls.log.some(([dir, m]) => dir === "/a/home" && /idle/.test(m)));
  });

  it("a touch re-arms only that home's idle timer", async () => {
    const { registry, timers } = makeRegistry();
    registry.touch("/a/home");
    await timers.advance(50);
    registry.touch("/b/home");
    await timers.advance(40);
    registry.touch("/b/home");
    await timers.advance(10); // a: 100 ms since its touch; b: 10 ms
    assert.equal(registry.size, 1);
    await timers.advance(89);
    assert.equal(registry.size, 1);
    await timers.advance(1);
    assert.equal(registry.size, 0);
  });

  it("an expired home stops indexing and holds no timers", async () => {
    const { registry, timers, calls } = makeRegistry();
    registry.touch("/a/home");
    await flush();
    await timers.advance(100);
    const indexed = calls.index.length;
    await timers.advance(1000);
    await flush();
    assert.equal(calls.index.length, indexed);
    assert.equal(timers.pending, 0);
  });

  it("a touch after expiry creates a fresh home", async () => {
    const { registry, timers, calls } = makeRegistry();
    const old = registry.touch("/a/home");
    await timers.advance(100);
    const fresh = registry.touch("/a/home");
    await flush();
    assert.notEqual(fresh, old);
    assert.equal(calls.maintain.length, 2);
  });

  it("an index finishing after disposal does not revive the home", async () => {
    let finish;
    const { registry, timers } = makeRegistry({ indexHome: () => new Promise((r) => { finish = r; }) });
    registry.touch("/a/home");
    registry.disposeAll();
    finish(10);
    await flush();
    assert.equal(registry.size, 0);
    assert.equal(timers.pending, 0);
  });

  it("does not expire while a request holds the home, and re-arms when it lets go", async () => {
    const { registry, timers } = makeRegistry();
    const home = registry.touch("/a/home");
    await flush();
    let release;
    const held = home.hold(() => new Promise((r) => { release = r; }));
    assert.equal(home.busy, true);
    await timers.advance(500);
    assert.equal(registry.size, 1);
    release("done");
    assert.equal(await held, "done");
    assert.equal(home.busy, false);
    await timers.advance(99);
    assert.equal(registry.size, 1);
    await timers.advance(1);
    assert.equal(registry.size, 0);
  });

  it("does not expire while its index runs (a long first-run index)", async () => {
    let finish;
    const { registry, timers, calls } = makeRegistry({ indexIntervalMs: 10_000, indexHome: () => new Promise((r) => { finish = r; }) });
    registry.touch("/a/home");
    await timers.advance(500);
    assert.equal(registry.size, 1);
    assert.equal(calls.empty, 0);
    finish(0);
    await flush();
    await timers.advance(100);
    assert.equal(registry.size, 0);
    assert.equal(calls.empty, 1);
  });

  it("releases its hold when the held function throws", async () => {
    const { registry } = makeRegistry();
    const home = registry.touch("/a/home");
    await flush();
    await assert.rejects(home.hold(async () => { throw new Error("boom"); }), /boom/);
    assert.equal(home.busy, false);
  });

  it("never expires homes when the timeout is 0 or less", async () => {
    const { registry, timers, calls } = makeRegistry({ idleTimeoutMs: 0 });
    registry.touch("/a/home");
    await timers.advance(1_000_000);
    assert.equal(registry.size, 1);
    assert.equal(calls.empty, 0);
  });
});

describe("HomeRegistry shutdown decisions", async () => {
  it("calls onEmpty when the last home expires, not before", async () => {
    const { registry, timers, calls } = makeRegistry();
    registry.touch("/a/home");
    await timers.advance(50);
    registry.touch("/b/home");
    await timers.advance(50);
    assert.equal(calls.empty, 0);
    await timers.advance(50);
    assert.equal(calls.empty, 1);
  });

  it("startup grace: calls onEmpty if no home arrives within the timeout", async () => {
    const { registry, timers, calls } = makeRegistry();
    registry.startGrace();
    await timers.advance(100);
    assert.equal(calls.empty, 1);
  });

  it("startup grace is cancelled by the first home", async () => {
    const { registry, timers, calls } = makeRegistry();
    registry.startGrace();
    await timers.advance(50);
    registry.touch("/a/home");
    await timers.advance(60);
    assert.equal(calls.empty, 0);
    await timers.advance(40);
    assert.equal(calls.empty, 1);
  });

  it("startup grace does nothing when the timeout is 0 or less", async () => {
    const { registry, timers, calls } = makeRegistry({ idleTimeoutMs: -1 });
    registry.startGrace();
    await timers.advance(1_000_000);
    assert.equal(calls.empty, 0);
    assert.equal(timers.pending, 0);
  });

  it("disposeAll stops every home and the grace timer without calling onEmpty", async () => {
    const { registry, timers, calls } = makeRegistry();
    registry.startGrace();
    registry.touch("/a/home");
    registry.touch("/b/home");
    registry.disposeAll();
    assert.equal(registry.size, 0);
    assert.equal(timers.pending, 0);
    assert.equal(calls.empty, 0);
  });

  it("defaults to real timers, homeKey and a silent log", async () => {
    const registry = new HomeRegistry({
      idleTimeoutMs: 60_000,
      indexIntervalMs: 60_000,
      maintainHome: () => { throw new Error("x"); },
      indexHome: async () => 0,
      onEmpty: () => {},
    });
    registry.startGrace();
    const home = registry.touch(resolve("."));
    assert.equal(home.key, homeKey(resolve(".")));
    await flush();
    registry.disposeAll();
    assert.equal(registry.size, 0);
  });
});
// --- Proxy: what is answering on our port? ---

describe("classifyServer", () => {
  const base = { user: "mikey", version: "2.0.0", port: 31999 };
  const v2ok = (body = {}) => ({ status: 200, body: { ok: true, protocol: 2, user: "mikey", version: "2.0.0", ...body } });

  it("launches when nothing answers", () => {
    assert.deepEqual(classifyServer({ ...base, v2: null }), { action: "launch" });
  });

  it("uses a matching v2 server", () => {
    assert.deepEqual(classifyServer({ ...base, v2: v2ok() }), { action: "use" });
  });

  it("uses a v2 server of another version, with a warning", () => {
    const result = classifyServer({ ...base, v2: v2ok({ version: "2.0.3" }) });
    assert.equal(result.action, "use");
    assert.match(result.warning, /2\.0\.3.*2\.0\.0/);
  });

  it("fails on a v2 server owned by another user", () => {
    const result = classifyServer({ ...base, v2: v2ok({ user: "aubrie" }) });
    assert.equal(result.action, "fail");
    assert.match(result.message, /aubrie.*VECTOR_MEMORY_PORT/);
  });

  it("launches a replacement for this user's pre-v2 vector-memory server", () => {
    const legacy = { status: 200, body: { ok: true, user: "mikey", version: "1.6.0" } };
    const result = classifyServer({ ...base, v2: { status: 404, body: null }, legacy });
    assert.equal(result.action, "launch");
    assert.match(result.note, /older vector-memory server \(1\.6\.0\).*replacing it/);
  });

  it("names an unknown version when the old server didn't report one", () => {
    const legacy = { status: 200, body: { ok: true } };
    const result = classifyServer({ ...base, v2: { status: 404, body: null }, legacy });
    assert.equal(result.action, "launch");
    assert.match(result.note, /unknown version/);
  });

  it("fails on another user's pre-v2 server", () => {
    const legacy = { status: 200, body: { ok: true, user: "aubrie", version: "1.6.0" } };
    const result = classifyServer({ ...base, v2: { status: 404, body: null }, legacy });
    assert.equal(result.action, "fail");
    assert.match(result.message, /aubrie.*VECTOR_MEMORY_PORT/);
  });

  it("fails on a newer-protocol server, telling the user to restart this session", () => {
    const result = classifyServer({ ...base, v2: v2ok({ protocol: 3, version: "3.0.0" }) });
    assert.equal(result.action, "fail");
    assert.match(result.message, /newer vector-memory server \(3\.0\.0\).*Restart this Copilot session/);
  });

  it("fails on something that isn't a vector-memory server", () => {
    for (const legacy of [null, { status: 404, body: null }]) {
      const result = classifyServer({ ...base, v2: { status: 404, body: null }, legacy });
      assert.equal(result.action, "fail");
      assert.match(result.message, /isn't a vector-memory server.*VECTOR_MEMORY_PORT/);
    }
    const odd = classifyServer({ ...base, v2: { status: 200, body: { hello: "world" } } });
    assert.match(odd.message, /isn't a vector-memory server/);
  });

  it("passes on a server-side error message", () => {
    const result = classifyServer({ ...base, v2: { status: 400, body: { error: "Missing home" } } });
    assert.deepEqual(result, { action: "fail", message: "Missing home" });
    const bare = classifyServer({ ...base, v2: { status: 500, body: null } });
    assert.match(bare.message, /HTTP 500/);
  });
});
// --- Packaging: everything shipped code imports must ship too ---

describe("package files", () => {
  it("includes every local module that shipped code imports", async () => {
    const { readFileSync } = await import("node:fs");
    const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf-8"));
    const shipped = new Set(pkg.files);
    const missing = [];
    for (const file of pkg.files.filter((f) => f.endsWith(".js"))) {
      const src = readFileSync(new URL(`./${file}`, import.meta.url), "utf-8");
      for (const [, dep] of src.matchAll(/(?:from|import)\s*\(?\s*["']\.\/([^"']+)["']/g)) {
        if (!shipped.has(dep)) missing.push(`${file} -> ${dep}`);
      }
      for (const [, dep] of src.matchAll(/new Worker\(join\(__dirname, "([^"]+)"\)\)/g)) {
        if (!shipped.has(dep)) missing.push(`${file} -> ${dep}`);
      }
    }
    assert.deepEqual(missing, []);
  });
});
// --- Server: what to do about whoever holds our port ---

describe("decideTakeover", () => {
  const base = { user: "mikey", port: 31999, pid: 4242, protocol: 2 };

  it("backs off from a healthy server of our protocol", () => {
    const owner = { ok: true, protocol: 2, user: "mikey" };
    assert.deepEqual(decideTakeover({ ...base, owner, health: { ok: true, healthy: true } }), { action: "backoff" });
  });

  it("backs off from a server of our protocol that is still loading its model", () => {
    const owner = { ok: true, protocol: 2, user: "mikey" };
    assert.deepEqual(decideTakeover({ ...base, owner, health: { ok: true, healthy: null } }), { action: "backoff" });
  });

  it("replaces a server of our protocol whose embedding worker is broken", () => {
    const owner = { ok: true, protocol: 2, user: "mikey" };
    for (const health of [{ ok: true, healthy: false }, null]) {
      const result = decideTakeover({ ...base, owner, health });
      assert.equal(result.action, "replace");
      assert.match(result.message, /4242.*broken/);
    }
  });

  it("replaces this user's pre-v2 server", () => {
    const owner = { ok: true, user: "mikey", version: "1.6.0" };
    const result = decideTakeover({ ...base, owner });
    assert.equal(result.action, "replace");
    assert.match(result.message, /older vector-memory server \(1\.6\.0, PID 4242\)/);
    const unversioned = decideTakeover({ ...base, owner: { ok: true, user: "mikey" } });
    assert.match(unversioned.message, /unknown version, PID 4242/);
  });

  it("refuses another user's server, of any protocol", () => {
    for (const owner of [{ ok: true, user: "aubrie", version: "1.6.0" }, { ok: true, protocol: 2, user: "aubrie" }]) {
      const result = decideTakeover({ ...base, owner, health: { ok: true, healthy: false } });
      assert.equal(result.action, "fatal");
      assert.match(result.message, /aubrie/);
    }
  });

  it("refuses a newer-protocol server", () => {
    const result = decideTakeover({ ...base, owner: { ok: true, protocol: 3, user: "mikey", version: "3.0.0" } });
    assert.equal(result.action, "fatal");
    assert.match(result.message, /newer vector-memory server \(3\.0\.0\)/);
  });

  it("can't replace a server whose PID is unknown", () => {
    const result = decideTakeover({ ...base, pid: null, owner: { ok: true, user: "mikey", version: "1.6.0" } });
    assert.equal(result.action, "fatal");
    assert.match(result.message, /PID/);
  });

  it("replaces an unresponsive process that looks like ours", () => {
    const result = decideTakeover({ ...base, owner: null, isOurProcess: true });
    assert.equal(result.action, "replace");
    assert.match(result.message, /not responding/);
  });

  it("refuses a foreign process, naming it", () => {
    const result = decideTakeover({ ...base, owner: null, isOurProcess: false, processName: "nginx.exe", commandLine: "nginx -g" });
    assert.equal(result.action, "fatal");
    assert.match(result.message, /nginx\.exe.*4242[\s\S]*nginx -g/);
    const bare = decideTakeover({ ...base, pid: null, owner: null, isOurProcess: false });
    assert.match(bare.message, /unknown.*unknown[\s\S]*no command line/);
  });
});