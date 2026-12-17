import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CAPTURE_SITES,
  SERVICES,
  captureWindow,
  countCaptureRows,
  deliverExternalAlerts,
  main,
  runTestAlert,
  syncIncidentIssue,
  updateCaptureData,
  updateIncidentState,
  validateAndMigrateData,
  webhookPayload,
} from "./collect.mjs";

function fakeResponse({ status = 200, url = "", body = "", headers = {} } = {}) {
  const response = new Response(status === 204 || status === 304 ? null : body, {
    status,
    headers,
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: response.headers,
    body: response.body,
  };
}

function jsonResponse(value, options = {}) {
  return fakeResponse({
    ...options,
    body: JSON.stringify(value),
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
}

function successfulProbeFetch(url) {
  const target = String(url);
  if (target.includes("gstatic.com")) return fakeResponse({ status: 204, url: target });
  if (target.includes("cloudflare.com")) {
    return fakeResponse({ url: target, body: "ip=203.0.113.1\nloc=US\n" });
  }
  if (target.includes("/wayback/available")) {
    return jsonResponse({ archived_snapshots: {} }, { url: target });
  }
  if (target.includes("/cdx/search/cdx")) return jsonResponse([], { url: target });
  if (target.includes("advancedsearch.php")) {
    return jsonResponse({ response: { numFound: 1 } }, { url: target });
  }
  if (target.includes("/metadata/nasa")) {
    return jsonResponse({ metadata: { identifier: "nasa" } }, { url: target });
  }
  if (target.includes("openlibrary.org")) return jsonResponse({ numFound: 1 }, { url: target });
  if (target === "https://archive.org/") {
    return fakeResponse({ url: target, body: "<title>Internet Archive</title>" });
  }
  if (target === "https://web.archive.org/") {
    return fakeResponse({ url: target, body: "<title>Wayback Machine</title>" });
  }
  if (target.includes("/web/20191231234501/")) {
    return fakeResponse({
      url: "https://web.archive.org/web/20191231234501/http://example.com/",
      body: "<h1>Example Domain</h1>",
    });
  }
  if (target.includes("/download/nasa/nasa_meta.xml")) {
    return fakeResponse({
      status: 206,
      url: "https://dn.example.archive.org/0/items/nasa/nasa_meta.xml",
      body: "<metadata><identifier>nasa</identifier></metadata>",
    });
  }
  if (target.includes("/services/img/nasa")) {
    return fakeResponse({
      url: target,
      body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
      headers: { "Content-Type": "image/jpeg" },
    });
  }
  if (target === "https://web.archive.org/save/") {
    return fakeResponse({ url: target, body: "<h1>Save Page Now</h1>" });
  }
  if (target === "https://s3.us.archive.org/") {
    return fakeResponse({
      url: target,
      body: "<ListAllMyBucketsResult><Buckets /></ListAllMyBucketsResult>",
      headers: { "Content-Type": "application/xml" },
    });
  }
  throw new Error(`unexpected fetch in test: ${target}`);
}

test("migrates v1 data and rejects malformed history", () => {
  const migrated = validateAndMigrateData({
    v: 1,
    updated: 123,
    b: { 10: { avail: [2, 1, 300, 0] } },
  });
  assert.equal(migrated.v, 2);
  assert.deepEqual(migrated.b[10].avail, [2, 1, 300, 0]);
  assert.deepEqual(migrated.cap.sites, CAPTURE_SITES);
  assert.equal(migrated.state.services.play.streak, 0);

  assert.throws(
    () => validateAndMigrateData({ v: 2, b: { nope: {} } }),
    /invalid bucket key/,
  );
  assert.throws(
    () => validateAndMigrateData({ v: 2, b: { 10: { avail: [1, 2, 0, 0] } } }),
    /invalid counters/,
  );
});

test("incident state opens at the threshold, joins, recovers, and resolves", () => {
  const data = validateAndMigrateData({});
  const down = (id) => ({ [id]: { status: "down", error: "timeout" } });
  const up = (id) => ({ [id]: { status: "up" } });

  assert.deepEqual(updateIncidentState(data, down("play"), 1000, 2), []);
  const opened = updateIncidentState(data, down("play"), 2000, 2);
  assert.equal(opened[0].type, "opened");
  assert.equal(opened[0].downSince, 1000);
  assert.equal(opened[0].streak, 2);
  assert.deepEqual(data.state.incident.services, ["play"]);

  updateIncidentState(data, down("dl"), 3000, 2);
  const joined = updateIncidentState(data, down("dl"), 4000, 2);
  assert.equal(joined[0].type, "joined");
  assert.deepEqual(data.state.incident.services, ["play", "dl"]);

  const recovered = updateIncidentState(data, up("play"), 5000, 2);
  assert.equal(recovered[0].type, "recovered");
  const resolved = updateIncidentState(data, up("dl"), 6000, 2);
  assert.equal(resolved[0].type, "resolved");
  assert.deepEqual(data.state.incident.services, []);
  assert.equal(data.state.incident.resolvedAt, 6000);
});

test("capture window and CDX counting use UTC days", () => {
  const now = Date.UTC(2026, 11, 17, 18, 0, 0);
  const window = captureWindow(now);
  assert.equal(window.length, 28);
  assert.equal(window[0], "20261214");
  assert.equal(window[27], "20261117");

  const hours = countCaptureRows(
    [
      ["timestamp"],
      ["20261214000100"],
      ["20261214005900"],
      ["20261214235959"],
    ],
    "20261214",
  );
  assert.equal(hours[0], 2);
  assert.equal(hours[23], 1);
  assert.throws(
    () => countCaptureRows([["timestamp"], ["20261215000000"]], "20261214"),
    /outside the requested day/,
  );
});

test("capture update fetches missing days newest first and prunes old days", async () => {
  const data = validateAndMigrateData({});
  data.cap.d["20200101"] = CAPTURE_SITES.map(() => Array(24).fill(0));
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(String(url));
    return jsonResponse([["timestamp"]], { url: String(url) });
  };
  const fetched = await updateCaptureData(data, {
    now: Date.UTC(2026, 11, 17, 18),
    maxDays: 2,
    fetchImpl,
    log: () => {},
    delayMs: 0,
  });
  assert.equal(fetched, 2);
  assert.ok(data.cap.d["20261214"]);
  assert.ok(data.cap.d["20261213"]);
  assert.equal(data.cap.d["20200101"], undefined);
  assert.equal(requested.length, CAPTURE_SITES.length * 2);
});

test("webhook payloads match Discord, Slack, and generic receivers", () => {
  const event = {
    type: "opened",
    service: "play",
    at: Date.UTC(2026, 11, 17),
    services: ["play"],
    issueUrl: "https://github.com/example/repo/issues/1",
  };
  assert.match(
    webhookPayload("https://discord.com/api/webhooks/1/token", event).content,
    /Wayback playback/,
  );
  assert.match(
    webhookPayload("https://hooks.slack.com/services/T/B/token", event).text,
    /Wayback playback/,
  );
  assert.equal(
    webhookPayload("https://example.com/hook", event).event,
    "opened",
  );
});

test("external alert failures remain pending by destination", async () => {
  const data = validateAndMigrateData({});
  const event = {
    id: "event-1",
    type: "opened",
    service: "play",
    at: Date.UTC(2026, 11, 17),
    services: ["play"],
    issueUrl: null,
  };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("ntfy")) return fakeResponse({ status: 500, url: String(url) });
    return fakeResponse({ status: 204, url: String(url) });
  };
  const result = await deliverExternalAlerts(
    data,
    [event],
    {
      ntfyTopic: "secret-topic",
      ntfyUrl: "https://ntfy.sh",
      webhookUrl: "https://discord.com/api/webhooks/1/token",
    },
    fetchImpl,
    () => {},
  );
  assert.equal(result.pending, 1);
  assert.deepEqual(data.state.pendingAlerts[0].remaining, ["ntfy"]);
  assert.equal(calls.length, 2);
});

test("GitHub incident sync creates, updates, and closes one issue", async () => {
  const data = validateAndMigrateData({});
  updateIncidentState(data, { play: { status: "down", error: "timeout" } }, 1000, 1);
  const calls = [];
  let issueState = "open";
  const fetchImpl = async (url, options = {}) => {
    const target = String(url);
    const method = options.method || "GET";
    calls.push(`${method} ${target}`);
    if (target.endsWith("/labels/ia-incident")) return fakeResponse({ status: 404, url: target });
    if (target.endsWith("/labels") && method === "POST") {
      return jsonResponse({ name: "ia-incident" }, { status: 201, url: target });
    }
    if (target.includes("/issues?state=open")) return jsonResponse([], { url: target });
    if (target.endsWith("/issues") && method === "POST") {
      return jsonResponse(
        { number: 42, html_url: "https://github.com/example/repo/issues/42", state: "open" },
        { status: 201, url: target },
      );
    }
    if (target.endsWith("/issues/42") && method === "GET") {
      return jsonResponse(
        { number: 42, html_url: "https://github.com/example/repo/issues/42", state: issueState },
        { url: target },
      );
    }
    if (target.endsWith("/issues/42") && method === "PATCH") {
      const body = JSON.parse(options.body);
      if (body.state) issueState = body.state;
      return jsonResponse(
        { number: 42, html_url: "https://github.com/example/repo/issues/42", state: issueState },
        { url: target },
      );
    }
    if (target.endsWith("/issues/42/comments") && method === "POST") {
      return jsonResponse({ id: 1 }, { status: 201, url: target });
    }
    throw new Error(`unexpected GitHub fetch: ${method} ${target}`);
  };
  const config = { githubToken: "token", repository: "example/repo" };

  const opened = await syncIncidentIssue(data, config, fetchImpl, () => {});
  assert.equal(opened.ok, true);
  assert.equal(data.state.incident.issueNumber, 42);

  updateIncidentState(data, { play: { status: "up" } }, 2000, 1);
  const closed = await syncIncidentIssue(data, config, fetchImpl, () => {});
  assert.equal(closed.closed, true);
  assert.equal(data.state.incident, null);
  assert.equal(issueState, "closed");
  assert.ok(calls.some((call) => call.includes("/comments")));
});

test("test alert opens and closes an issue and sends ntfy", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const target = String(url);
    const method = options.method || "GET";
    calls.push(`${method} ${target}`);
    if (target.includes("ntfy.sh")) return fakeResponse({ url: target, body: "{}" });
    if (target.endsWith("/labels/ia-incident")) {
      return jsonResponse({ name: "ia-incident" }, { url: target });
    }
    if (target.endsWith("/issues") && method === "POST") {
      return jsonResponse(
        { number: 7, html_url: "https://github.com/example/repo/issues/7" },
        { status: 201, url: target },
      );
    }
    if (target.endsWith("/issues/7") && method === "PATCH") {
      return jsonResponse({ number: 7, state: "closed" }, { url: target });
    }
    throw new Error(`unexpected fetch: ${method} ${target}`);
  };
  const result = await runTestAlert(
    {
      githubToken: "token",
      repository: "example/repo",
      ntfyTopic: "secret-topic",
      ntfyUrl: "https://ntfy.sh",
    },
    fetchImpl,
    () => {},
  );
  assert.equal(result.issueUrl, "https://github.com/example/repo/issues/7");
  assert.ok(calls.some((call) => call.startsWith("POST https://ntfy.sh/")));
});

test("main records core twice, deep once, and writes v2 data", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ia-collector-test-"));
  const file = join(directory, "data.json");
  const marker = join(directory, "wrote");
  writeFileSync(file, "{}");
  const counts = new Map();
  const fetchImpl = async (url, options) => {
    counts.set(String(url), (counts.get(String(url)) || 0) + 1);
    return successfulProbeFetch(url, options);
  };
  const data = await main(
    [file],
    {
      SAMPLE_DELAY_MS: "0",
      CAPTURE_DAYS_PER_RUN: "0",
      COLLECTOR_WROTE_MARKER: marker,
    },
    fetchImpl,
  );
  assert.equal(data.v, 2);
  assert.equal(data.state.runCount, 1);
  assert.equal(data.state.lastRunGapMs, null);
  assert.equal(data.collector.services.length, SERVICES.length);
  const bucket = Object.values(data.b)[0];
  assert.equal(bucket.avail[0], 2);
  assert.equal(bucket.play[0], 1);
  assert.equal(bucket.s3[0], 1);
  assert.ok(readFileSync(marker, "utf8").trim());
  assert.equal(JSON.parse(readFileSync(file, "utf8")).v, 2);
});

test("workflow grants issue access and exposes test_alert", () => {
  const workflow = readFileSync(
    new URL("./.github/workflows/collect.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /contents: write/);
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /test_alert:/);
  assert.match(workflow, /cycles:/);
  assert.match(workflow, /cron: "2-59\/5 \* \* \* \*"/);
  assert.match(workflow, /actions\/checkout@v7/);
  assert.match(workflow, /actions\/setup-node@v7/);
  assert.match(workflow, /node-version: 24/);
  assert.match(workflow, /timeout-minutes: 355/);
  assert.match(workflow, /cycles=68/);
  assert.match(workflow, /NTFY_TOPIC: \$\{\{ secrets\.NTFY_TOPIC \}\}/);
  assert.match(workflow, /WEBHOOK_URL: \$\{\{ secrets\.WEBHOOK_URL \}\}/);
  assert.match(workflow, /refusing to overwrite collector history/);
});
