import { createClient } from "@supabase/supabase-js";

// Single shared Supabase client for the whole API (PostgREST + Storage).
// Every outbound request is time-bounded so a paused/unreachable Supabase
// project fails fast with a clear error instead of hanging until the
// Vercel function timeout (30s) kills the request with no JSON response.

const clampMs = (value, fallback, min, max) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(max, Math.max(min, Math.round(parsed)))
    : fallback;
};

// PostgREST-level timeout (supabase-js >= 2.9x honours db.timeout; older
// versions ignore it, so the fetch wrapper below is the real guarantee).
export const DB_TIMEOUT_MS = clampMs(
  process.env.SUPABASE_DB_TIMEOUT_MS,
  6000,
  100,
  15000,
);
// Hard cap for every HTTP request the client makes, including Storage,
// which db.timeout does not cover.
export const FETCH_TIMEOUT_MS = clampMs(
  process.env.SUPABASE_FETCH_TIMEOUT_MS,
  8000,
  100,
  15000,
);

const clean = (value) =>
  typeof value === "string"
    ? value
        .trim()
        .split(/\s+/)[0]
        .replace(/^["']|["']$/g, "")
    : "";

/**
 * Validate SUPABASE_URL. It must be the project API URL
 * (https://<project-ref>.supabase.co), not a direct Postgres host
 * (db.<ref>.supabase.co), not a pooler host (*.pooler.supabase.com),
 * and must not carry a path, query string, or credentials — those
 * shapes hang or fail opaquely against PostgREST/Storage.
 * Returns { url } on success or { error } with a sanitised message
 * that never echoes the configured value.
 */
export function validateSupabaseUrl(raw) {
  const value = clean(raw);
  if (!value) return { error: "SUPABASE_URL is not configured in Vercel." };
  let url;
  try {
    url = new URL(value);
  } catch {
    return {
      error:
        "SUPABASE_URL is not a valid URL. Use the project API URL from Supabase (Project Settings > API), e.g. https://<project-ref>.supabase.co.",
    };
  }
  const host = url.hostname.toLowerCase();
  const isLocal = ["localhost", "127.0.0.1"].includes(host);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal))
    return {
      error:
        "SUPABASE_URL must use https:// (the project API URL, e.g. https://<project-ref>.supabase.co).",
    };
  if (/^db\..*\.supabase\.co$/.test(host))
    return {
      error:
        "SUPABASE_URL points at the direct database host (db.<project-ref>.supabase.co). Use the project API URL instead: https://<project-ref>.supabase.co.",
    };
  if (host.endsWith(".pooler.supabase.com") || host === "pooler.supabase.com")
    return {
      error:
        "SUPABASE_URL points at a Postgres pooler host. Use the project API URL instead: https://<project-ref>.supabase.co.",
    };
  if (url.username || url.password)
    return {
      error:
        "SUPABASE_URL must not contain credentials. Use https://<project-ref>.supabase.co and put the key in SUPABASE_SERVICE_ROLE_KEY.",
    };
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash)
    return {
      error:
        "SUPABASE_URL must be the bare project API URL with no path or query string: https://<project-ref>.supabase.co.",
    };
  return { url: url.toString().replace(/\/+$/, "") };
}

const validated = validateSupabaseUrl(process.env.SUPABASE_URL);
export const supabaseUrl = validated.url || "";
// Sanitised, operator-facing configuration error (never contains values).
export const supabaseConfigError = validated.error || null;

const serviceRoleKey = clean(process.env.SUPABASE_SERVICE_ROLE_KEY);

/**
 * Wrap fetch so every request aborts after timeoutMs, merged with any
 * caller-supplied AbortSignal. This caps PostgREST, Storage and Auth
 * alike, and — combined with db.retry=false — stops supabase-js from
 * retrying GETs with backoff (it otherwise honours Retry-After with no
 * cap, which is how a 503 from Supabase hung past the function limit).
 */
export function createTimeoutFetch(baseFetch, timeoutMs = FETCH_TIMEOUT_MS) {
  return async (input, init = {}) => {
    const callerSignal =
      init?.signal ??
      (typeof Request !== "undefined" && input instanceof Request
        ? input.signal
        : undefined);
    // Manual timer rather than AbortSignal.timeout: its timer is
    // unref'd, so a request with nothing else pending can be dropped
    // before the abort ever fires.
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(
          Object.assign(
            Error(`Supabase request timed out after ${timeoutMs}ms`),
            {
              name: "TimeoutError",
            },
          ),
        ),
      timeoutMs,
    );
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, controller.signal])
      : controller.signal;
    const impl = baseFetch || globalThis.fetch;
    try {
      return await impl(input, { ...init, signal });
    } finally {
      clearTimeout(timer);
    }
  };
}

export const db = createClient(
  supabaseUrl || "https://placeholder.supabase.co",
  serviceRoleKey || "placeholder",
  {
    db: { timeout: DB_TIMEOUT_MS, retry: false },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: { fetch: createTimeoutFetch() },
  },
);
