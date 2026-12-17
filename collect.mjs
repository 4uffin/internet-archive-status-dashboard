// Internet Archive status collector v2.
//
// Run on a schedule. Each run records core probes twice and deeper
// collector-only probes once, updates the CDX capture-activity history, and
// maintains incident state for GitHub Issues plus optional ntfy/webhook
// alerts. The collector never saves a page or uploads anything.
//
// data.json format (v2):
// {
//   v: 2,
//   updated: <ms>, lastSampleAt: <ms|null>,
//   b: { "<10-min bucket>": { "<service>": [n, fails, sumOkMs, slow] } },
//   cap: { sites: [<url>, ...], d: { "YYYYMMDD": [[24 hourly counts], ...] } },
//   state: { services: {...}, incident: {...}|null, pendingAlerts: [...] },
//   collector: { version: 2, services: [...], ... }
// }
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const USER_AGENT =
  "ia-status-collector/2.0 (+https://github.com/4uffin/internet-archive-status-dashboard)";

const jsonValidator = (check) => ({ text }) => {
  try {
    return !!check(JSON.parse(text));
  } catch {
    return false;
  }
};
const textIncludes = (...needles) => ({ text }) =>
  needles.some((needle) => text.toLowerCase().includes(needle.toLowerCase()));

export const CORE_SERVICES = [
  {
    id: "avail",
    name: "Wayback Availability API",
    url: "https://archive.org/wayback/available?url=example.com",
    validate: jsonValidator((j) => j && typeof j === "object" && "archived_snapshots" in j),
  },
  {
    id: "cdx",
    name: "Wayback CDX Index",
    url: "https://web.archive.org/cdx/search/cdx?url=archive.org&limit=1&output=json",
    validate: jsonValidator((j) => Array.isArray(j)),
  },
  {
    id: "search",
    name: "Search / Advanced Search",
    url: "https://archive.org/advancedsearch.php?q=mediatype%3Atexts&rows=1&fl%5B%5D=identifier&output=json",
    validate: jsonValidator((j) => j?.response?.numFound > 0),
  },
  {
    id: "meta",
    name: "Metadata API",
    url: "https://archive.org/metadata/nasa",
    maxBytes: 1024 * 1024,
    validate: jsonValidator((j) => !!j?.metadata),
  },
  {
    id: "ol",
    name: "Open Library API",
    url: "https://openlibrary.org/search.json?q=archive&limit=1",
    validate: jsonValidator((j) => j?.numFound > 0),
  },
  {
    id: "site",
    name: "archive.org website",
    url: "https://archive.org/",
    maxBytes: 256 * 1024,
    validate: textIncludes("Internet Archive"),
  },
  {
    id: "wb",
    name: "web.archive.org website",
    url: "https://web.archive.org/",
    maxBytes: 256 * 1024,
    validate: textIncludes("Wayback Machine"),
  },
];

export const DEEP_SERVICES = [
  {
    id: "play",
    name: "Wayback playback",
    // A fixed, old snapshot of a tiny page. This checks that Wayback can
    // render archived content, not merely answer its index APIs.
    url: "https://web.archive.org/web/20191231234501/https://example.com/",
    timeoutMs: 30000,
    maxBytes: 256 * 1024,
    validate: ({ response, text }) =>
      response.url.includes("/web/") && text.includes("Example Domain"),
  },
  {
    id: "dl",
    name: "Item download (storage)",
    url: "https://archive.org/download/nasa/nasa_meta.xml",
    headers: { Range: "bytes=0-1023" },
    maxBytes: 8192,
    validate: ({ response, text }) =>
      (response.status === 200 || response.status === 206) &&
      text.includes("<identifier>nasa</identifier>"),
  },
  {
    id: "img",
    name: "Thumbnail service",
    url: "https://archive.org/services/img/nasa",
    maxBytes: 8192,
    validate: ({ response, bytes }) => {
      const type = response.headers.get("content-type") || "";
      if (!type.toLowerCase().startsWith("image/") || bytes.length < 4) return false;
      const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
      const png = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
      const gif = bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
      const webp =
        bytes.length >= 12 &&
        String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
        String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
      return jpeg || png || gif || webp;
    },
  },
  {
    id: "spn",
    name: "Save Page Now (reachable)",
    // GET on the form only. A URL after /save/ would start a save, so the
    // collector deliberately never requests one.
    url: "https://web.archive.org/save/",
    timeoutMs: 30000,
    maxBytes: 256 * 1024,
    validate: ({ response, text }) => {
      let path = "";
      try {
        path = new URL(response.url).pathname;
      } catch {
        return false;
      }
      return (
        (path === "/save" || path === "/save/") &&
        /save page now|save a page|save page/i.test(text)
      );
    },
  },
  {
    id: "s3",
    name: "Upload API (reachable)",
    // Read-only front-door check. No bucket is created and nothing is PUT.
    url: "https://s3.us.archive.org/",
    maxBytes: 32768,
    validate: ({ response, text }) => {
      let host = "";
      try {
        host = new URL(response.url).hostname;
      } catch {
        return false;
      }
      if (host !== "s3.us.archive.org") return false;
      if (response.status === 200) return text.includes("ListAllMyBucketsResult");
      // Authentication and authorization responses still prove the S3 front
      // door is answering. Server errors and rate limits do not.
      return [401, 403].includes(response.status) && /<Error>|<Code>/i.test(text);
    },
  },
];

export const SERVICES = [...CORE_SERVICES, ...DEEP_SERVICES];
export const SERVICE_NAMES = Object.fromEntries(SERVICES.map((s) => [s.id, s.name]));

const CONTROLS = [
  {
    id: "gstatic",
    url: "https://www.gstatic.com/generate_204",
    validate: ({ response }) => response.status === 204,
  },
  {
    id: "cloudflare",
    url: "https://www.cloudflare.com/cdn-cgi/trace",
    validate: textIncludes("ip=", "loc="),
  },
];

export const CAPTURE_SITES = [
  "https://www.bbc.com/",
  "https://www.reddit.com/",
  "https://www.nytimes.com/",
  "https://en.wikipedia.org/wiki/Main_Page",
  "https://www.cnn.com/",
  "https://www.washingtonpost.com/",
];

const BUCKET_MS = 10 * 60 * 1000;
const KEEP_BUCKETS = 21 * 144;
const CAPTURE_DAYS = 28;
const INCIDENT_LABEL = "ia-incident";
const INCIDENT_MARKER = "<!-- ia-status-incident -->";
const TEST_MARKER = "<!-- ia-status-incident-test -->";

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isNonNegativeNumber = (value) => Number.isFinite(value) && value >= 0;
const isNonNegativeInteger = (value) => Number.isInteger(value) && value >= 0;

export function parseBoundedInteger(value, fallback, min, max, name) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function defaultServiceState() {
  return {
    streak: 0,
    alerting: false,
    lastStatus: null,
    lastCheckedAt: null,
    lastOkAt: null,
    downSince: null,
    lastError: null,
  };
}

export function emptyData() {
  return {
    v: 2,
    updated: null,
    lastSampleAt: null,
    b: {},
    cap: { sites: [...CAPTURE_SITES], d: {} },
    state: {
      services: Object.fromEntries(SERVICES.map((s) => [s.id, defaultServiceState()])),
      incident: null,
      pendingAlerts: [],
      lastRunAt: null,
      previousRunAt: null,
      lastRunGapMs: null,
      runCount: 0,
      lastControlOkAt: null,
    },
    collector: {
      version: 2,
      services: SERVICES.map((s) => s.id),
      coreSamplesPerRun: 2,
      deepSamplesPerRun: 1,
    },
  };
}

function validateBuckets(b) {
  if (!isPlainObject(b)) throw new Error("data.json field b must be an object");
  for (const [bucket, services] of Object.entries(b)) {
    if (!/^\d+$/.test(bucket)) throw new Error(`invalid bucket key: ${bucket}`);
    if (!isPlainObject(services)) throw new Error(`bucket ${bucket} must be an object`);
    for (const [id, values] of Object.entries(services)) {
      if (!Array.isArray(values) || values.length !== 4) {
        throw new Error(`bucket ${bucket} service ${id} must be [n, fails, sumOkMs, slow]`);
      }
      const [n, fails, sumOkMs, slow] = values;
      if (
        !isNonNegativeInteger(n) ||
        !isNonNegativeInteger(fails) ||
        !isNonNegativeNumber(sumOkMs) ||
        !isNonNegativeInteger(slow) ||
        fails > n ||
        slow > n - fails
      ) {
        throw new Error(`bucket ${bucket} service ${id} has invalid counters`);
      }
    }
  }
}

function validateCapture(cap) {
  if (cap === undefined) return;
  if (!isPlainObject(cap) || !Array.isArray(cap.sites) || !isPlainObject(cap.d)) {
    throw new Error("data.json field cap has an invalid shape");
  }
  if (!cap.sites.every((site) => typeof site === "string" && site)) {
    throw new Error("data.json capture sites must be non-empty strings");
  }
  for (const [day, sites] of Object.entries(cap.d)) {
    if (!/^\d{8}$/.test(day)) throw new Error(`invalid capture day: ${day}`);
    const date = new Date(Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8)));
    if (
      date.getUTCFullYear() !== +day.slice(0, 4) ||
      date.getUTCMonth() !== +day.slice(4, 6) - 1 ||
      date.getUTCDate() !== +day.slice(6, 8)
    ) {
      throw new Error(`invalid capture day: ${day}`);
    }
    if (!Array.isArray(sites) || sites.length !== cap.sites.length) {
      throw new Error(`capture day ${day} does not match the site list`);
    }
    for (const hours of sites) {
      if (
        !Array.isArray(hours) ||
        hours.length !== 24 ||
        !hours.every(isNonNegativeInteger)
      ) {
        throw new Error(`capture day ${day} must contain 24 hourly counts per site`);
      }
    }
  }
}

function validateState(state) {
  if (state === undefined) return;
  if (!isPlainObject(state)) throw new Error("data.json field state must be an object");
  if (state.services !== undefined && !isPlainObject(state.services)) {
    throw new Error("data.json state.services must be an object");
  }
  if (state.incident !== undefined && state.incident !== null && !isPlainObject(state.incident)) {
    throw new Error("data.json state.incident must be an object or null");
  }
  if (state.pendingAlerts !== undefined && !Array.isArray(state.pendingAlerts)) {
    throw new Error("data.json state.pendingAlerts must be an array");
  }
}

export function validateAndMigrateData(input) {
  if (!isPlainObject(input)) throw new Error("data.json must contain a JSON object");
  if (input.v !== undefined && ![1, 2].includes(input.v)) {
    throw new Error(`unsupported data.json version: ${input.v}`);
  }
  const data = { ...emptyData(), ...input, v: 2 };
  data.b = input.b ?? {};
  validateBuckets(data.b);
  validateCapture(input.cap);
  validateState(input.state);

  if (
    !input.cap ||
    JSON.stringify(input.cap.sites) !== JSON.stringify(CAPTURE_SITES)
  ) {
    data.cap = { sites: [...CAPTURE_SITES], d: {} };
  } else {
    data.cap = { sites: [...input.cap.sites], d: { ...input.cap.d } };
  }

  const priorState = isPlainObject(input.state) ? input.state : {};
  const priorServices = isPlainObject(priorState.services) ? priorState.services : {};
  data.state = {
    services: Object.fromEntries(
      SERVICES.map((service) => [
        service.id,
        { ...defaultServiceState(), ...(isPlainObject(priorServices[service.id]) ? priorServices[service.id] : {}) },
      ]),
    ),
    incident: isPlainObject(priorState.incident) ? priorState.incident : null,
    pendingAlerts: Array.isArray(priorState.pendingAlerts) ? priorState.pendingAlerts : [],
    lastRunAt: priorState.lastRunAt ?? null,
    previousRunAt: priorState.previousRunAt ?? null,
    lastRunGapMs: priorState.lastRunGapMs ?? null,
    runCount: isNonNegativeInteger(priorState.runCount) ? priorState.runCount : 0,
    lastControlOkAt: priorState.lastControlOkAt ?? null,
  };
  if (data.state.incident) {
    data.state.incident.services = Array.isArray(data.state.incident.services)
      ? data.state.incident.services.filter((id) => SERVICE_NAMES[id])
      : [];
    data.state.incident.pendingEvents = Array.isArray(data.state.incident.pendingEvents)
      ? data.state.incident.pendingEvents
      : [];
  }
  data.updated = isNonNegativeNumber(input.updated) ? input.updated : null;
  data.lastSampleAt = isNonNegativeNumber(input.lastSampleAt) ? input.lastSampleAt : null;
  data.collector = {
    version: 2,
    services: SERVICES.map((s) => s.id),
    coreSamplesPerRun: 2,
    deepSamplesPerRun: 1,
  };
  return data;
}

export function slowThresholds(data, now = Date.now()) {
  const currentBucket = Math.floor(now / BUCKET_MS);
  const thresholds = {};
  for (const service of SERVICES) {
    const means = [];
    for (let bucket = currentBucket - 7 * 144; bucket <= currentBucket; bucket++) {
      const values = data.b[bucket]?.[service.id];
      if (values && values[0] > values[1] && values[2] > 0) {
        means.push(values[2] / (values[0] - values[1]));
      }
    }
    if (means.length < 12) {
      thresholds[service.id] = 3000;
      continue;
    }
    means.sort((a, b) => a - b);
    const median = means[means.length >> 1];
    const deviations = means.map((value) => Math.abs(value - median)).sort((a, b) => a - b);
    const mad = deviations[deviations.length >> 1];
    thresholds[service.id] = Math.min(
      8000,
      Math.max(500, median * 2.5, median + 4 * 1.4826 * mad),
    );
  }
  return thresholds;
}

export function recordSample(data, results, thresholds, now = Date.now()) {
  const bucketKey = Math.floor(now / BUCKET_MS);
  const bucket = data.b[bucketKey] ?? (data.b[bucketKey] = {});
  for (const [id, result] of Object.entries(results)) {
    const values = bucket[id] ?? (bucket[id] = [0, 0, 0, 0]);
    values[0]++;
    if (!result.ok) {
      values[1]++;
    } else {
      values[2] = Math.round(values[2] + result.ms);
      if (result.ms > (thresholds[id] ?? 3000)) values[3]++;
    }
  }
  return bucketKey;
}

function pruneBuckets(data, now) {
  const cutoff = Math.floor(now / BUCKET_MS) - KEEP_BUCKETS;
  for (const bucket of Object.keys(data.b)) {
    if (+bucket < cutoff) delete data.b[bucket];
  }
}

export function updateIncidentState(data, runResults, now = Date.now(), alertAfter = 2) {
  const events = [];
  const state = data.state;

  for (const service of SERVICES) {
    const result = runResults[service.id];
    if (!result || result.status === "skipped") continue;
    const serviceState = state.services[service.id];
    serviceState.lastCheckedAt = now;
    serviceState.lastStatus = result.status;

    if (result.status === "down") {
      serviceState.streak = (serviceState.streak || 0) + 1;
      serviceState.downSince ??= now;
      serviceState.lastError = result.error || "probe failed";
      if (serviceState.streak >= alertAfter && !serviceState.alerting) {
        serviceState.alerting = true;
        const createdIncident = !state.incident || !!state.incident.resolvedAt;
        if (createdIncident) {
          state.incident = {
            openedAt: now,
            resolvedAt: null,
            services: [],
            issueNumber: null,
            issueUrl: null,
            needsSync: true,
            suppressed: false,
            pendingEvents: [],
          };
        }
        if (!state.incident.services.includes(service.id)) {
          state.incident.services.push(service.id);
        }
        const event = {
          id: `${now}-${service.id}-${createdIncident ? "opened" : "joined"}`,
          type: createdIncident ? "opened" : "joined",
          service: service.id,
          at: now,
          downSince: serviceState.downSince,
          streak: serviceState.streak,
          services: [...state.incident.services],
          issueUrl: state.incident.issueUrl || null,
        };
        state.incident.pendingEvents.push(event);
        state.incident.needsSync = true;
        events.push(event);
      }
    } else if (result.status === "up") {
      const wasAlerting = !!serviceState.alerting;
      serviceState.streak = 0;
      serviceState.alerting = false;
      serviceState.downSince = null;
      serviceState.lastOkAt = now;
      serviceState.lastError = null;
      if (wasAlerting && state.incident) {
        state.incident.services = state.incident.services.filter((id) => id !== service.id);
        const resolved = state.incident.services.length === 0;
        if (resolved) state.incident.resolvedAt = now;
        const event = {
          id: `${now}-${service.id}-${resolved ? "resolved" : "recovered"}`,
          type: resolved ? "resolved" : "recovered",
          service: service.id,
          at: now,
          services: [...state.incident.services],
          issueUrl: state.incident.issueUrl || null,
        };
        state.incident.pendingEvents.push(event);
        state.incident.needsSync = true;
        events.push(event);
      }
    }
  }
  return events;
}

async function readLimited(response, maxBytes) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.slice(0, maxBytes - total);
      chunks.push(chunk);
      total += chunk.length;
      if (chunk.length < value.length) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The response may already be complete.
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function probe(service, fetchImpl = fetch) {
  const started = performance.now();
  try {
    const response = await fetchImpl(service.url, {
      signal: AbortSignal.timeout(service.timeoutMs ?? 15000),
      headers: { "User-Agent": USER_AGENT, ...(service.headers || {}) },
      redirect: "follow",
    });
    const bytes = await readLimited(response, service.maxBytes ?? 262144);
    const text = new TextDecoder().decode(bytes);
    let ok = response.ok;
    // S3 reachability deliberately accepts selected authentication responses.
    if (service.id === "s3") ok = true;
    if (ok && service.validate) {
      try {
        ok = !!service.validate({ response, text, bytes });
      } catch {
        ok = false;
      }
    }
    return {
      ok,
      ms: performance.now() - started,
      status: response.status,
      error: ok ? null : `HTTP ${response.status} or unexpected content`,
    };
  } catch (error) {
    return {
      ok: false,
      ms: performance.now() - started,
      status: null,
      error: error?.name === "TimeoutError" ? "timeout" : "network error",
    };
  }
}

const dayKeyFromDate = (date) =>
  `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(
    date.getUTCDate(),
  ).padStart(2, "0")}`;

export function captureWindow(now = Date.now()) {
  // A day is eligible once its end is at least 48 hours old. That is the
  // UTC day containing now minus 72 hours.
  const latest = new Date(now - 72 * 60 * 60 * 1000);
  latest.setUTCHours(0, 0, 0, 0);
  return Array.from({ length: CAPTURE_DAYS }, (_, index) => {
    const day = new Date(latest.getTime() - index * 86400000);
    return dayKeyFromDate(day);
  });
}

export function countCaptureRows(rows, day) {
  if (!Array.isArray(rows)) throw new Error("CDX capture response was not an array");
  const hours = Array(24).fill(0);
  if (rows.length === 0) return hours;
  const header = rows[0];
  if (!Array.isArray(header) || !header.includes("timestamp")) {
    throw new Error("CDX capture response had no timestamp header");
  }
  const timestampIndex = header.indexOf("timestamp");
  for (const row of rows.slice(1)) {
    if (!Array.isArray(row)) throw new Error("CDX capture response contained a malformed row");
    const timestamp = String(row[timestampIndex] ?? "");
    if (!/^\d{14}$/.test(timestamp) || !timestamp.startsWith(day)) {
      throw new Error("CDX capture response contained a timestamp outside the requested day");
    }
    hours[+timestamp.slice(8, 10)]++;
  }
  return hours;
}

export async function fetchCaptureDay(day, fetchImpl = fetch, delayMs = 250) {
  const results = [];
  // Sequential on purpose: six parallel CDX queries are more likely to be
  // rate-limited, and capture history is not time-critical.
  for (const site of CAPTURE_SITES) {
    const params = new URLSearchParams({
      url: site,
      from: `${day}000000`,
      to: `${day}235959`,
      output: "json",
      fl: "timestamp",
    });
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetchImpl(`https://web.archive.org/cdx/search/cdx?${params}`, {
          signal: AbortSignal.timeout(30000),
          headers: { "User-Agent": USER_AGENT },
        });
        const bytes = await readLimited(response, 4 * 1024 * 1024);
        if (!response.ok) {
          const error = new Error(`CDX capture request failed with HTTP ${response.status}`);
          error.status = response.status;
          throw error;
        }
        let rows;
        try {
          rows = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          throw new Error("CDX capture response was not valid JSON");
        }
        results.push(countCaptureRows(rows, day));
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        const retryable =
          error.name === "TimeoutError" ||
          error.message === "fetch failed" ||
          error.status === 429 ||
          error.status >= 500;
        if (!retryable || attempt === 3) break;
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
      }
    }
    if (lastError) {
      const host = new URL(site).hostname;
      const cause = lastError.cause?.code || lastError.cause?.message;
      throw new Error(`${host}: ${lastError.message}${cause ? ` (${cause})` : ""}`);
    }
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return results;
}

export async function updateCaptureData(
  data,
  { now = Date.now(), maxDays = 4, fetchImpl = fetch, log = console.log, delayMs = 250 } = {},
) {
  const window = captureWindow(now);
  const allowed = new Set(window);
  for (const day of Object.keys(data.cap.d)) {
    if (!allowed.has(day)) delete data.cap.d[day];
  }
  const missing = window.filter((day) => !data.cap.d[day]);
  let fetched = 0;
  for (const day of missing.slice(0, maxDays)) {
    try {
      data.cap.d[day] = await fetchCaptureDay(day, fetchImpl, delayMs);
      fetched++;
      log(`capture history: fetched ${day}`);
    } catch (error) {
      log(`capture history: could not fetch ${day}: ${error.message}`);
      break;
    }
  }
  return fetched;
}

function eventTitle(event) {
  if (event.type === "test") return "IA status collector test";
  if (event.type === "resolved") return "Internet Archive incident resolved";
  if (event.type === "recovered") return `${SERVICE_NAMES[event.service]} recovered`;
  if (event.type === "joined") return `${SERVICE_NAMES[event.service]} is also unreachable`;
  return "Internet Archive service incident";
}

function eventMessage(event) {
  const lines = [];
  if (event.type === "test") {
    lines.push("This is a test alert from the Internet Archive status collector.");
  } else if (event.type === "resolved") {
    lines.push(`${SERVICE_NAMES[event.service]} recovered. All monitored services are responding again.`);
  } else if (event.type === "recovered") {
    lines.push(`${SERVICE_NAMES[event.service]} recovered.`);
    if (event.services?.length) {
      lines.push(`Still unreachable: ${event.services.map((id) => SERVICE_NAMES[id]).join(", ")}.`);
    }
  } else {
    lines.push(
      `${SERVICE_NAMES[event.service]} failed ${event.streak || "repeated"} collector run${event.streak === 1 ? "" : "s"} in a row.`,
    );
    if (event.downSince) {
      lines.push(`First failed run: ${new Date(event.downSince).toISOString()}`);
    }
    if (event.services?.length) {
      lines.push(`Currently unreachable: ${event.services.map((id) => SERVICE_NAMES[id]).join(", ")}.`);
    }
  }
  lines.push(`Time: ${new Date(event.at).toISOString()}`);
  if (event.issueUrl) lines.push(`Incident: ${event.issueUrl}`);
  return lines.join("\n");
}

export function webhookPayload(webhookUrl, event) {
  const title = eventTitle(event);
  const message = eventMessage(event);
  let host = "";
  try {
    host = new URL(webhookUrl).hostname.toLowerCase();
  } catch {
    // Config validation reports the malformed URL before delivery.
  }
  if (host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) {
    return { content: `**${title}**\n${message}`.slice(0, 1900) };
  }
  if (host === "hooks.slack.com") {
    return { text: `*${title}*\n${message}` };
  }
  return {
    text: `${title}\n${message}`,
    title,
    message,
    event: event.type,
    service: event.service || null,
    services: event.services || [],
    issueUrl: event.issueUrl || null,
    at: new Date(event.at).toISOString(),
  };
}

function configuredDestinations(config) {
  const destinations = [];
  if (config.ntfyTopic) destinations.push("ntfy");
  if (config.webhookUrl) destinations.push("webhook");
  return destinations;
}

async function sendToDestination(destination, event, config, fetchImpl) {
  if (destination === "ntfy") {
    const base = (config.ntfyUrl || "https://ntfy.sh").replace(/\/+$/, "");
    const response = await fetchImpl(`${base}/${encodeURIComponent(config.ntfyTopic)}`, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: {
        "User-Agent": USER_AGENT,
        Title: eventTitle(event),
        Priority: event.type === "opened" || event.type === "joined" ? "4" : "3",
        Tags: event.type === "resolved" || event.type === "recovered" ? "white_check_mark" : "warning",
        ...(event.issueUrl ? { Click: event.issueUrl } : {}),
      },
      body: eventMessage(event),
    });
    await readLimited(response, 65536);
    if (!response.ok) throw new Error(`ntfy returned HTTP ${response.status}`);
    return;
  }
  const response = await fetchImpl(config.webhookUrl, {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: { "User-Agent": USER_AGENT, "Content-Type": "application/json" },
    body: JSON.stringify(webhookPayload(config.webhookUrl, event)),
  });
  await readLimited(response, 65536);
  if (!response.ok) throw new Error(`webhook returned HTTP ${response.status}`);
}

export async function deliverExternalAlerts(data, newEvents, config, fetchImpl = fetch, log = console.log) {
  const destinations = configuredDestinations(config);
  if (!destinations.length) {
    if (newEvents.length) log("external alerts: no ntfy topic or webhook configured");
    data.state.pendingAlerts = [];
    return { sent: 0, pending: 0, skipped: true };
  }

  const queue = [];
  const seen = new Set();
  for (const pending of data.state.pendingAlerts || []) {
    if (!pending?.event?.id || seen.has(pending.event.id)) continue;
    seen.add(pending.event.id);
    queue.push({
      event: {
        ...pending.event,
        issueUrl: data.state.incident?.issueUrl || pending.event.issueUrl || null,
      },
      remaining: (pending.remaining || destinations).filter((destination) =>
        destinations.includes(destination),
      ),
    });
  }
  for (const event of newEvents) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    queue.push({ event, remaining: [...destinations] });
  }

  let sent = 0;
  const stillPending = [];
  for (const item of queue) {
    const remaining = [];
    for (const destination of item.remaining) {
      try {
        await sendToDestination(destination, item.event, config, fetchImpl);
        sent++;
      } catch (error) {
        remaining.push(destination);
        log(`external alerts: ${destination} delivery failed: ${error.message}`);
      }
    }
    if (remaining.length) stillPending.push({ event: item.event, remaining });
  }
  data.state.pendingAlerts = stillPending.slice(-20);
  return { sent, pending: stillPending.length, skipped: false };
}

async function githubRequest(config, fetchImpl, path, options = {}) {
  const response = await fetchImpl(`https://api.github.com${path}`, {
    ...options,
    signal: AbortSignal.timeout(20000),
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${config.githubToken}`,
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const bytes = await readLimited(response, 1024 * 1024);
  const text = new TextDecoder().decode(bytes);
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    const error = new Error(
      `GitHub API ${options.method || "GET"} ${path} failed with HTTP ${response.status}${
        body?.message ? `: ${body.message}` : ""
      }`,
    );
    error.status = response.status;
    throw error;
  }
  return body;
}

function repoPath(config) {
  const [owner, repo] = String(config.repository || "").split("/");
  if (!owner || !repo) throw new Error("GITHUB_REPOSITORY must be owner/repo");
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

async function ensureIncidentLabel(config, fetchImpl) {
  const base = repoPath(config);
  try {
    await githubRequest(config, fetchImpl, `${base}/labels/${INCIDENT_LABEL}`);
  } catch (error) {
    if (error.status !== 404) throw error;
    try {
      await githubRequest(config, fetchImpl, `${base}/labels`, {
        method: "POST",
        body: JSON.stringify({
          name: INCIDENT_LABEL,
          color: "d73a4a",
          description: "Automatically opened by the Internet Archive status collector",
        }),
      });
    } catch (createError) {
      // Another run may have created it between the check and the POST.
      if (createError.status !== 422) throw createError;
    }
  }
}

function incidentIssueBody(data, eventLog = []) {
  const incident = data.state.incident;
  const affected = incident.services.length
    ? incident.services
        .map((id) => {
          const serviceState = data.state.services[id];
          const since = serviceState?.downSince
            ? `, first failed run ${new Date(serviceState.downSince).toISOString()}`
            : "";
          const streak = serviceState?.streak ? `, ${serviceState.streak} failed runs` : "";
          return `- ${SERVICE_NAMES[id]}${since}${streak}`;
        })
        .join("\n")
    : "- No services are currently unreachable.";
  const events = eventLog.length
    ? `\n\n### Collector events\n${eventLog
        .map((event) => `- ${new Date(event.at).toISOString()} ${eventTitle(event)}`)
        .join("\n")}`
    : "";
  return `${INCIDENT_MARKER}
The Internet Archive status collector detected repeated failures.

### Currently unreachable
${affected}

Opened: ${new Date(incident.openedAt).toISOString()}

This issue is maintained automatically. It will be updated as services join or recover and closed when every monitored service responds again.${events}`;
}

async function findOpenIncidentIssue(config, fetchImpl) {
  const issues = await githubRequest(
    config,
    fetchImpl,
    `${repoPath(config)}/issues?state=open&labels=${INCIDENT_LABEL}&per_page=100`,
  );
  if (!Array.isArray(issues)) return null;
  return (
    issues.find(
      (issue) =>
        !issue.pull_request &&
        typeof issue.body === "string" &&
        issue.body.includes(INCIDENT_MARKER) &&
        !issue.body.includes(TEST_MARKER),
    ) || null
  );
}

export async function syncIncidentIssue(data, config, fetchImpl = fetch, log = console.log) {
  const incident = data.state.incident;
  if (!incident) return { ok: true, skipped: true };
  if (!config.githubToken || !config.repository) {
    log("incident issue: GitHub token or repository not configured");
    if (incident.resolvedAt) data.state.incident = null;
    return { ok: false, skipped: true };
  }
  if (incident.suppressed && !incident.resolvedAt) {
    return { ok: true, suppressed: true };
  }

  try {
    await ensureIncidentLabel(config, fetchImpl);
    const base = repoPath(config);
    let issue = null;

    if (incident.issueNumber) {
      try {
        issue = await githubRequest(config, fetchImpl, `${base}/issues/${incident.issueNumber}`);
      } catch (error) {
        if (error.status !== 404) throw error;
        incident.issueNumber = null;
        incident.issueUrl = null;
      }
      if (issue?.state === "closed") {
        if (incident.resolvedAt) {
          data.state.incident = null;
          return { ok: true, closed: true };
        }
        // Respect a manual close. Do not reopen or replace the issue until
        // this incident has fully resolved and a later incident begins.
        incident.issueNumber = null;
        incident.issueUrl = null;
        incident.suppressed = true;
        incident.acknowledgedAt = Date.now();
        incident.pendingEvents = [];
        incident.needsSync = false;
        log("incident issue: existing issue was closed manually; suppressing a replacement");
        return { ok: true, suppressed: true };
      }
    }

    if (!issue) {
      issue = await findOpenIncidentIssue(config, fetchImpl);
      if (issue) {
        incident.issueNumber = issue.number;
        incident.issueUrl = issue.html_url;
      }
    }

    let created = false;
    if (!issue) {
      issue = await githubRequest(config, fetchImpl, `${base}/issues`, {
        method: "POST",
        body: JSON.stringify({
          title: "[IA status] Internet Archive service incident",
          body: incidentIssueBody(data, incident.pendingEvents),
          labels: [INCIDENT_LABEL],
        }),
      });
      created = true;
      incident.issueNumber = issue.number;
      incident.issueUrl = issue.html_url;
      incident.pendingEvents = [];
    }

    if (!created && incident.pendingEvents.length) {
      const events = incident.pendingEvents;
      await githubRequest(config, fetchImpl, `${base}/issues/${incident.issueNumber}/comments`, {
        method: "POST",
        body: JSON.stringify({
          body: `<!-- ia-status-events:${events.map((event) => event.id).join(",")} -->\n${events
            .map((event) => `- ${new Date(event.at).toISOString()} ${eventTitle(event)}`)
            .join("\n")}\n\nCurrently unreachable: ${
            incident.services.length
              ? incident.services.map((id) => SERVICE_NAMES[id]).join(", ")
              : "none"
          }.`,
        }),
      });
      incident.pendingEvents = [];
    }

    // Keep the issue body's affected-service list current.
    await githubRequest(config, fetchImpl, `${base}/issues/${incident.issueNumber}`, {
      method: "PATCH",
      body: JSON.stringify({ body: incidentIssueBody(data) }),
    });

    if (incident.resolvedAt) {
      await githubRequest(config, fetchImpl, `${base}/issues/${incident.issueNumber}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "closed", state_reason: "completed" }),
      });
      const issueUrl = incident.issueUrl;
      data.state.incident = null;
      log(`incident issue: closed ${issueUrl}`);
      return { ok: true, closed: true, issueUrl };
    }

    incident.needsSync = false;
    incident.lastSyncError = null;
    log(`incident issue: ${incident.issueUrl}`);
    return { ok: true, issueUrl: incident.issueUrl };
  } catch (error) {
    incident.needsSync = true;
    incident.lastSyncError = error.message;
    log(`incident issue: sync failed: ${error.message}`);
    return { ok: false, error };
  }
}

export async function runTestAlert(config, fetchImpl = fetch, log = console.log) {
  const event = {
    id: `${Date.now()}-test`,
    type: "test",
    service: null,
    at: Date.now(),
    services: [],
    issueUrl: null,
  };
  let issueUrl = null;
  const failures = [];

  if (config.githubToken && config.repository) {
    try {
      await ensureIncidentLabel(config, fetchImpl);
      const base = repoPath(config);
      const issue = await githubRequest(config, fetchImpl, `${base}/issues`, {
        method: "POST",
        body: JSON.stringify({
          title: "[test] IA status collector alert test",
          body: `${TEST_MARKER}\n${INCIDENT_MARKER}\nThis issue was opened by the collector's \`test_alert\` workflow input and should close immediately.`,
          labels: [INCIDENT_LABEL],
        }),
      });
      issueUrl = issue.html_url;
      event.issueUrl = issueUrl;
      await githubRequest(config, fetchImpl, `${base}/issues/${issue.number}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "closed", state_reason: "completed" }),
      });
      log(`test alert: opened and closed ${issueUrl}`);
    } catch (error) {
      failures.push(error);
      log(`test alert: GitHub issue test failed: ${error.message}`);
    }
  }

  const destinations = configuredDestinations(config);
  for (const destination of destinations) {
    try {
      await sendToDestination(destination, event, config, fetchImpl);
      log(`test alert: sent ${destination} test`);
    } catch (error) {
      failures.push(error);
      log(`test alert: ${destination} test failed: ${error.message}`);
    }
  }

  if (!issueUrl && !destinations.length) {
    throw new Error("test_alert has no GitHub repository or external alert destination configured");
  }
  if (failures.length) {
    throw new Error(`test_alert failed: ${failures.map((error) => error.message).join("; ")}`);
  }
  return { issueUrl, destinations };
}

function configFromEnv(env) {
  const config = {
    githubToken: env.GITHUB_TOKEN || "",
    repository: env.GITHUB_REPOSITORY || "",
    ntfyTopic: env.NTFY_TOPIC || "",
    ntfyUrl: env.NTFY_URL || "https://ntfy.sh",
    webhookUrl: env.WEBHOOK_URL || "",
    alertAfter: parseBoundedInteger(env.ALERT_AFTER, 2, 1, 10, "ALERT_AFTER"),
    samples: parseBoundedInteger(env.SAMPLES, 2, 1, 4, "SAMPLES"),
    sampleDelayMs: parseBoundedInteger(env.SAMPLE_DELAY_MS, 20000, 0, 120000, "SAMPLE_DELAY_MS"),
    captureDaysPerRun: parseBoundedInteger(
      env.CAPTURE_DAYS_PER_RUN,
      4,
      0,
      28,
      "CAPTURE_DAYS_PER_RUN",
    ),
    testAlert: /^(1|true|yes)$/i.test(env.TEST_ALERT || ""),
    dryRun: /^(1|true|yes)$/i.test(env.COLLECTOR_DRY_RUN || ""),
    allowEmptyData: /^(1|true|yes)$/i.test(env.ALLOW_EMPTY_DATA || ""),
    wroteMarker: env.COLLECTOR_WROTE_MARKER || "",
  };
  if (config.webhookUrl) {
    let url;
    try {
      url = new URL(config.webhookUrl);
    } catch {
      throw new Error("WEBHOOK_URL must be a valid URL");
    }
    if (url.protocol !== "https:") throw new Error("WEBHOOK_URL must use https");
  }
  if (config.ntfyTopic) {
    let url;
    try {
      url = new URL(config.ntfyUrl);
    } catch {
      throw new Error("NTFY_URL must be a valid URL");
    }
    if (url.protocol !== "https:" && url.hostname !== "localhost") {
      throw new Error("NTFY_URL must use https");
    }
  }
  return config;
}

function loadData(file, config) {
  if (!existsSync(file)) {
    if (config.allowEmptyData) return validateAndMigrateData({});
    throw new Error(
      `${file} does not exist; refusing to replace collector history with an empty file`,
    );
  }
  const text = readFileSync(file, "utf8");
  if (!text.trim()) throw new Error(`${file} is empty; refusing to overwrite collector history`);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; refusing to overwrite collector history`);
  }
  return validateAndMigrateData(parsed);
}

function writeDataAtomically(file, data) {
  const temporary = `${file}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(data)}\n`);
  renameSync(temporary, file);
}

export async function main(argv = process.argv.slice(2), env = process.env, fetchImpl = fetch) {
  const file = argv[0] || "data.json";
  const config = configFromEnv(env);
  const data = loadData(file, config);
  const startedAt = Date.now();
  data.state.previousRunAt = data.state.lastRunAt;
  data.state.lastRunGapMs = data.state.previousRunAt
    ? Math.max(0, startedAt - data.state.previousRunAt)
    : null;
  data.state.lastRunAt = startedAt;
  data.state.runCount = (data.state.runCount || 0) + 1;
  data.collector.coreSamplesPerRun = config.samples;
  data.collector.deepSamplesPerRun = 1;

  const thresholds = slowThresholds(data, startedAt);
  const samplesByService = Object.fromEntries(SERVICES.map((service) => [service.id, []]));
  let taken = 0;
  let deepRecorded = false;

  for (let sample = 0; sample < config.samples; sample++) {
    const servicesToProbe = deepRecorded ? CORE_SERVICES : SERVICES;
    const [controlResults, serviceResults] = await Promise.all([
      Promise.all(CONTROLS.map((control) => probe(control, fetchImpl))),
      Promise.all(servicesToProbe.map((service) => probe(service, fetchImpl))),
    ]);
    const controlOk = controlResults.some((result) => result.ok);
    if (controlOk) {
      const now = Date.now();
      const results = {};
      servicesToProbe.forEach((service, index) => {
        const result = serviceResults[index];
        results[service.id] = result;
        samplesByService[service.id].push(result);
      });
      recordSample(data, results, thresholds, now);
      data.lastSampleAt = now;
      data.state.lastControlOkAt = now;
      taken++;
      if (!deepRecorded) deepRecorded = true;
    } else {
      console.log(`sample ${sample + 1}: control probes failed; sample not recorded`);
    }
    if (sample < config.samples - 1 && config.sampleDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, config.sampleDelayMs));
    }
  }

  const runResults = {};
  for (const service of SERVICES) {
    const samples = samplesByService[service.id];
    if (!samples.length) {
      runResults[service.id] = { status: "skipped" };
    } else if (samples.every((result) => !result.ok)) {
      runResults[service.id] = {
        status: "down",
        error: samples.map((result) => result.error).filter(Boolean).join("; ") || "probe failed",
      };
    } else {
      runResults[service.id] = { status: "up" };
    }
  }

  const events = updateIncidentState(data, runResults, Date.now(), config.alertAfter);
  let testError = null;

  if (!config.dryRun) {
    await syncIncidentIssue(data, config, fetchImpl);
    // Refresh event issue links after a newly created incident issue.
    for (const event of events) {
      event.issueUrl = data.state.incident?.issueUrl || event.issueUrl || null;
    }
    await deliverExternalAlerts(data, events, config, fetchImpl);
    if (config.testAlert) {
      try {
        await runTestAlert(config, fetchImpl);
      } catch (error) {
        testError = error;
      }
    }
    if (taken > 0 && config.captureDaysPerRun > 0) {
      await updateCaptureData(data, {
        maxDays: config.captureDaysPerRun,
        fetchImpl,
      });
    }
  } else {
    console.log("dry run: incident sync, external alerts, test alert, and capture fetch skipped");
  }

  const finishedAt = Date.now();
  pruneBuckets(data, finishedAt);
  // Capture pruning also happens when capture fetching is disabled.
  const allowedCaptureDays = new Set(captureWindow(finishedAt));
  for (const day of Object.keys(data.cap.d)) {
    if (!allowedCaptureDays.has(day)) delete data.cap.d[day];
  }
  data.updated = finishedAt;
  writeDataAtomically(file, data);
  if (config.wroteMarker) {
    writeFileSync(config.wroteMarker, `${finishedAt}\n`);
  }

  const down = SERVICES.filter((service) => runResults[service.id].status === "down").map(
    (service) => service.id,
  );
  console.log(
    `samples recorded: ${taken}/${config.samples}; buckets kept: ${Object.keys(data.b).length}; ` +
      `capture days: ${Object.keys(data.cap.d).length}/${CAPTURE_DAYS}; ` +
      `down this run: ${down.length ? down.join(", ") : "none"}`,
  );
  if (testError) throw testError;
  return data;
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(`collector failed: ${error.message}`);
    process.exitCode = 1;
  });
}
