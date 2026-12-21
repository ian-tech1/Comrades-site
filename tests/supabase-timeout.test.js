import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Fake configuration only; no real Supabase project is contacted. The
// global fetch is replaced with a mock before the API module loads, and
// short timeouts keep the hang cases fast.
process.env.SUPABASE_URL = "https://fakeproject.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role-key";
process.env.SESSION_SECRET = "fake-session-secret-at-least-32-chars";
process.env.SUPABASE_FETCH_TIMEOUT_MS = "300";
process.env.SUPABASE_DB_TIMEOUT_MS = "300";
process.env.HEALTH_DEADLINE_MS = "800";
process.env.SUPABASE_BOOTSTRAP_RETRY_MS = "50";
process.env.ADMIN_EMAIL = "admin@example.invalid";
process.env.ADMIN_PASSWORD = "fake-admin-password";

const root = new URL("../", import.meta.url);
let mode = "ok";
let calls = [];
let bootstrapAttempts = 0;

const jsonResponse = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

globalThis.fetch = async (input) => {
  const url = String(input);
  calls.push(url);
  if (mode === "hang") return new Promise(() => {}); // never settles
  if (mode === "refused")
    throw new TypeError("fetch failed", {
      cause: Object.assign(Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      }),
    });
  if (mode === "unauthorized")
    return jsonResponse({ message: "Invalid API key" }, 401);
  if (mode === "unavailable")
    return jsonResponse({ message: "Service Unavailable" }, 503, {
      "retry-after": "60",
    });
  if (mode === "bootstrap-flaky" && url.includes("role=eq.admin")) {
    bootstrapAttempts += 1;
    return bootstrapAttempts === 1
      ? jsonResponse({ message: "Service Unavailable" }, 503)
      : jsonResponse([{ id: "admin-1" }]);
  }
  if (url.includes("/storage/v1/bucket/avatars"))
    return jsonResponse({
      id: "avatars",
      name: "avatars",
      public: false,
      file_size_limit: 3 * 1024 * 1024,
      allowed_mime_types: ["image/jpeg", "image/png", "image/webp"],
    });
  if (url.includes("/storage/v1/bucket/"))
    return jsonResponse({
      id: "papers",
      name: "papers",
      public: false,
      file_size_limit: null,
      allowed_mime_types: null,
    });
  if (url.includes("/rest/v1/portal_settings"))
    return jsonResponse({ id: 1, login_design: "cdacc" });
  return jsonResponse([]);
};

const { default: handler } = await import("../api/index.js");
const { createTimeoutFetch, validateSupabaseUrl } = await import(
  "../api/db.js"
);

async function callApi(path) {
  const started = Date.now();
  let statusCode;
  let body = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader() {},
    end(chunk) {
      statusCode = this.statusCode;
      body = chunk || "";
      this.writableEnded = true;
    },
  };
  await handler(
    { method: "GET", url: path, headers: { host: "portal.example" } },
    res,
  );
  return {
    status: statusCode,
    json: body ? JSON.parse(body) : null,
    ms: Date.now() - started,
  };
}

test("health returns the existing contract when Supabase answers", async () => {
  mode = "ok";
  calls = [];
  const { status, json } = await callApi("/api/health");
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.database, "Supabase");
  assert.equal(json.storage, true);
  assert.equal(json.papersStorageReady, true);
  assert.equal(json.avatarStorageReady, true);
  assert.deepEqual(json.problems, []);
  assert.equal(json.version, "4.0.0");
  assert.equal(json.stages.database.ok, true);
  assert.equal(json.stages.storage.ok, true);
  assert.equal(typeof json.durationMs, "number");
  // 14 table checks + 2 bucket checks, no retries.
  assert.equal(calls.length, 16);
});

test("health answers 503 within budget when Supabase hangs", async () => {
  mode = "hang";
  const { status, json, ms } = await callApi("/api/health");
  assert.equal(status, 503);
  assert.equal(json.ok, false);
  assert.equal(json.code, "supabase_timeout");
  assert.match(json.hint, /Supabase did not answer/);
  assert.ok(ms < 3000, `health took ${ms}ms`);
});

test("health does not retry or honour a long Retry-After on 503", async () => {
  mode = "unavailable";
  calls = [];
  const { status, json, ms } = await callApi("/api/health");
  assert.equal(status, 503);
  assert.equal(json.ok, false);
  assert.equal(json.code, "supabase_http_503");
  assert.ok(ms < 3000, `health took ${ms}ms`);
  // Exactly one attempt per check: retry/backoff would multiply this
  // and a honoured Retry-After: 60 would blow the time budget.
  assert.equal(calls.length, 16);
});

test("health answers 503 fast when the connection is refused", async () => {
  mode = "refused";
  const { status, json, ms } = await callApi("/api/health");
  assert.equal(status, 503);
  assert.equal(json.code, "supabase_unreachable");
  assert.ok(ms < 3000, `health took ${ms}ms`);
});

test("health answers 503 fast on 401 and leaks no upstream detail", async () => {
  mode = "unauthorized";
  const { status, json, ms } = await callApi("/api/health");
  assert.equal(status, 503);
  assert.equal(json.code, "supabase_http_401");
  assert.ok(!JSON.stringify(json).includes("Invalid API key"));
  assert.ok(!JSON.stringify(json).includes("fakeproject"));
  assert.ok(ms < 3000, `health took ${ms}ms`);
});

test("bootstrapAdmin is cached per instance and retries after failure", async () => {
  mode = "bootstrap-flaky";
  bootstrapAttempts = 0;
  // First attempt fails (503): the route still answers, no hang/500
  // from bootstrap itself.
  const first = await callApi("/api/me");
  assert.equal(first.status, 200);
  assert.equal(bootstrapAttempts, 1);
  // Inside the retry cooldown: no new bootstrap query.
  await callApi("/api/me");
  assert.equal(bootstrapAttempts, 1);
  // After the cooldown the failure is retried, not cached forever.
  await new Promise((resolve) => setTimeout(resolve, 70));
  await callApi("/api/me");
  assert.equal(bootstrapAttempts, 2);
  // Success is cached for the life of the instance.
  await callApi("/api/me");
  await callApi("/api/me");
  assert.equal(bootstrapAttempts, 2);
});

test("SUPABASE_URL validator rejects database and pooler hosts", () => {
  for (const bad of [
    "https://db.fakeproject.supabase.co",
    "https://aws-0-eu-west-1.pooler.supabase.com",
    "https://fakeproject.supabase.co/rest/v1",
    "https://fakeproject.supabase.co?x=1",
    "https://fakeproject.supabase.co#frag",
    "http://fakeproject.supabase.co",
    "https://user:pass@fakeproject.supabase.co",
    "not-a-url",
    "",
  ]) {
    const result = validateSupabaseUrl(bad);
    assert.ok(result.error, `expected rejection for ${bad}`);
    assert.ok(!result.error.includes("fakeproject"), "error echoes value");
  }
  assert.equal(
    validateSupabaseUrl("https://fakeproject.supabase.co/").url,
    "https://fakeproject.supabase.co",
  );
  assert.equal(
    validateSupabaseUrl("http://localhost:54321").url,
    "http://localhost:54321",
  );
});

test("timeout fetch aborts a hanging request and merges caller signal", async () => {
  const hanging = (input, init) =>
    new Promise((_, reject) =>
      init.signal.addEventListener("abort", () => reject(init.signal.reason)),
    );
  const timed = createTimeoutFetch(hanging, 50);
  await assert.rejects(timed("https://example.invalid"), /timed out|abort/i);

  const caller = new AbortController();
  const merged = createTimeoutFetch(hanging, 60000);
  const pending = merged("https://example.invalid", {
    signal: caller.signal,
  });
  caller.abort(Error("caller cancelled"));
  await assert.rejects(pending, /caller cancelled/);
});

test("exactly one Supabase client exists, in api/db.js", async () => {
  const [db, index] = await Promise.all([
    readFile(new URL("api/db.js", root), "utf8"),
    readFile(new URL("api/index.js", root), "utf8"),
  ]);
  assert.equal((db.match(/createClient\(/g) || []).length, 1);
  assert.ok(!index.includes("createClient"));
  assert.match(index, /const supabase = db;/);
  assert.match(db, /retry: false/);
  assert.match(db, /persistSession: false/);
  assert.match(db, /autoRefreshToken: false/);
});
