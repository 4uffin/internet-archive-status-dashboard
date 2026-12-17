# Internet Archive status dashboard & Archive Tides

A live dashboard for the Internet Archive and the Wayback Machine, plus a forecast of the best times to archive ("Archive Tides"). It has two parts:

- **The dashboard**: a static web page. It runs its own live probes from your browser and works on its own.
- **The collector (optional)**: a scheduled GitHub Action that probes around the clock, records history, opens an incident issue when something breaks, and gives the dashboard real data to learn from.

Not affiliated with the Internet Archive.

## Files

| File | What it is |
|---|---|
| `index.html` | The dashboard: a single self-contained page. |
| `manifest.webmanifest`, `sw.js`, `icon-192.png`, `icon-512.png` | Optional. Make the dashboard installable as an app and give it an offline fallback. |
| `collect.mjs` | The collector script. |
| `collect.test.mjs`, `package.json` | Collector tests and the `npm test` / `npm run check` commands. No dependencies. |
| `.github/workflows/collect.yml` | Runs collector cycles every 5 minutes. Scheduled jobs loop for about 5 hours 40 minutes because GitHub can delay or drop scheduled runs. |
| `README.md` | This file. |

Everything can live in one repository. Layout:

```
index.html
manifest.webmanifest
sw.js
icon-192.png
icon-512.png
collect.mjs
collect.test.mjs
package.json
.github/workflows/collect.yml
README.md
```

## Quick start: dashboard only

1. Serve `index.html` (and, if you want the installable app, the four app files) from the same folder, for example with GitHub Pages. They refer to each other by relative paths. The app manifest's start page is the folder root, so keep the dashboard named `index.html`.
2. Open the page. Probes start immediately and repeat every 30 seconds while it is open.

You can also open `index.html` straight from disk. Desktop notifications and the app features need `https://` or `localhost`.

## Setting up the collector

1. Make the repo **public** and add `collect.mjs` and `.github/workflows/collect.yml` to the default branch. The test files are optional for deployment.
2. Settings → Actions → General: allow workflows, and give the workflow token read and write permission. The workflow itself requests only `contents: write` (for the `data` branch) and `issues: write` (for incident issues).
3. Optional alerts: add repository secrets `NTFY_TOPIC` and/or `WEBHOOK_URL`, plus optional variables `NTFY_URL` and `ALERT_AFTER`, as described under Alerts below.
4. Actions → "collect" → Run workflow once. This creates a `data` branch holding `data.json`. Manual runs default to one collector cycle; set `cycles` higher to keep collecting at five-minute intervals.
5. If the dashboard is served from GitHub Pages, it connects to the same repository's collector by default. The "Shared collector" box shows whether the data is stale and how much of the last 24 hours, 7 days, and 21 days is actually covered. Use "Disconnect" to stop using a collector and remember that choice, or "Use default" to return to the repository collector.
6. To use a different collector, paste its `https://raw.githubusercontent.com/<you>/<repo>/data/data.json` URL and press Load (or Enter). The dashboard remembers it.
7. Optional: press "Copy link" to get a dashboard link with that URL built in. Opening a link ending in `#collector=<url>` asks before saving the linked collector in your browser.

## Using the dashboard

Hover anything for a short explanation. Highlights:

- **Service status**: seven probes from your browser. Each card shows latency, the endpoint's typical latency, and session uptime, plus a "second opinion" from the collector. A control probe (non-Archive sites) tells "the Archive is down" apart from "you're offline". "Slow" is judged against each endpoint's own 7-day baseline, so it needs about 2 hours of saved data to learn it (until then a flat 3 s rule applies).
- **Uptime history and incidents**: kept in this browser (IndexedDB) in 10-minute buckets for 90 days, but only while the page is open. "Export history" downloads it as JSON; "Clear local history" deletes it after asking.
- **Archive Tides**: a 0–100 score (low tide to storm surge), the calmest windows ahead, a next-24-hours chart, and a 7-day heatmap. Hatching and the optional numbers keep the heatmap readable without relying on color.
- **Forecast accuracy**: tests the forecast on days it hasn't seen. Needs about 10 days of collector data.
- **Quick save**: check whether a page is already archived and open Save Page Now for it. The Archive can only reach public pages.
- **Latest uploads**: browse recent Archive items, refresh the feed manually, or enable automatic refresh at a 1-, 5-, 15-, or 30-minute interval. The setting is remembered in this browser.
- **Display settings** (top bar): theme (auto, dark, light), times in local or UTC, and scores shown or hidden.
- **Keys**: `R` refreshes; `Enter` runs Check or Load in the text boxes. Section links in the sub-bar jump around the page.
- **Alerts** (top bar): notifications when a service fails twice in a row, recovers, or the tide drops below a level you choose. These only work while the page is open; if notifications are blocked you get in-page messages instead. For alerts with the page closed, use the collector's incident issues below.
- **Install**: in a supported browser, use the install icon or menu item (iPhone: Share, then Add to Home Screen).

## What the collector probes

- **Core (also probed from your browser)**: Availability API, CDX index, Advanced Search, Metadata API, Open Library, and the archive.org and web.archive.org sites.
- **Deeper checks (collector only, since browsers can't verify content across sites)**: Wayback playback (renders a fixed snapshot of example.com and checks its content), item download (reads the first 1 KB of a small metadata file from a storage node), the thumbnail service (checks the image type and file signature), and reachability of the Save Page Now form and S3 upload front door. The collector never saves a page or uploads anything: Save Page Now is checked with a GET on the form itself, and S3 with a read-only GET on the front door.
- The seven core services are probed in 2 samples per run. The five deeper checks run once per run, in the first sample whose control probes pass. That is 19 Archive requests per run, plus the control probes and any capture-history backfill below. Keep it polite and don't shorten the interval much.

## Alerts that work with the dashboard closed

The workflow opens a GitHub Issue (label `ia-incident`) when a service fails every sample in 2 runs in a row (about 10 minutes at the configured cadence), adds a comment as services join or recover, and closes it when everything responds again. Incident state is stored in `data.json`, so the dashboard can link to the open issue. If you close an incident issue manually, the collector treats that as an acknowledgement and does not reopen or replace it until the incident has fully resolved and a later incident begins.

- **Email**: on the repo, Watch → Custom → Issues. The issue list doubles as an incident history.
- **Phone or chat (optional)**: add a repository secret `NTFY_TOPIC` (an unguessable topic name, then subscribe in the ntfy app) and/or `WEBHOOK_URL` (a Discord or Slack incoming webhook; other HTTPS webhooks receive a JSON payload with `text`, `title`, `message`, `event`, `service`, `services`, `issueUrl`, and `at`). Optional repository variables: `NTFY_URL` for a self-hosted ntfy, `ALERT_AFTER` to change the threshold. The threshold counts collector runs, not minutes; alert messages and incident issues include the first failed run so sparse schedules do not make an outage look shorter than the evidence supports.
- **Test it**: Actions → "collect" → Run workflow → tick `test_alert`. It sends a test message to any configured ntfy topic or webhook and opens then closes a test issue.
- Alerts are suppressed when the runner's own control probes fail, so a GitHub-side network blip doesn't page you. A run with failed controls does not advance or reset failure streaks.
- If GitHub, ntfy, or the webhook is temporarily unavailable, probe data is still recorded. Incident synchronization and failed external deliveries are retried on later runs.

## Capture-activity signal

The collector also records how many captures the Archive indexes at each UTC hour for a handful of heavily archived pages (BBC, Reddit, NYT, Wikipedia's main page, CNN, Washington Post), via the public CDX API. It fetches up to four missing days per collector cycle, newest first, so the 28-day history can backfill quickly during a scheduled loop, and then adds one day per day. A day becomes eligible once its end is at least 48 hours old because the CDX index lags behind the crawl. If any site fails for a day, that partial day is not stored and backfill stops for that cycle.

This is a rough proxy: it mostly reflects the Archive's own crawl and save activity, not user traffic. The dashboard tests it against measured latency on days it hasn't seen, and the tide only gives it weight (20%) if it agrees.

## How the tide score works

It starts from a typical global traffic rhythm (US evenings and European afternoons are the busy swells), then blends in live latency (each endpoint compared with its own baseline) and measured hour-of-week patterns: the collector's 24/7 profile if connected, otherwise what this browser has seen. The Archive publishes no load figures, so this is an estimate, and latency is only a proxy for load. The "Forecast accuracy" panel shows how well it has actually done.

## Privacy and network use

The dashboard has no backend of its own. Its requests go to archive.org, web.archive.org, openlibrary.org, two connectivity-check hosts (gstatic.com and cloudflare.com), and the collector URL you provide, if any. History and settings stay in your browser's storage.

The collector runs in GitHub Actions. Its requests go to the Archive endpoints above, the same two control hosts, the GitHub API for incident issues, and your ntfy server or webhook only if you configure them. Alert secrets stay in GitHub Actions secrets and are not written to `data.json` or the logs.

## Notes and limits

- Collector data is kept for 21 days in 10-minute buckets (capture data for 28 days). Each run force-pushes one commit to the `data` branch, so the repo doesn't grow. The current format is version 2; version 1 data is migrated in place without discarding buckets.
- If the previous `data` branch cannot be loaded, or `data.json` is malformed, the workflow fails instead of replacing the history with an empty file. Empty data is used only when the `data` branch is confirmed absent.
- Scheduled runs are best-effort. GitHub can delay or drop them under load, so the cron is offset from the top of the hour and each scheduled job loops through 68 collector cycles, publishing after each one. A later scheduled run queues behind the current job. This greatly reduces gaps, but it cannot guarantee coverage if GitHub creates no run for longer than the loop or pauses schedules on an inactive repository. The dashboard labels collector data stale after 20 minutes without a recorded sample and shows actual bucket coverage.
- `raw.githubusercontent.com` caches for a few minutes, so the dashboard can be about 5 to 10 minutes behind the collector.
- Probes run from GitHub's datacenters, so absolute latencies differ from yours. The dashboard only compares each endpoint with its own normal, so that's fine.
- The collector profile needs roughly a week of data before it takes over from the traffic model, and the accuracy panel needs about 10 days.

## Collector development

The collector has no dependencies. With Node.js 24 or newer:

```
npm run check
npm test
```

The tests use mocked Archive, GitHub, ntfy, and webhook responses. They do not save pages, upload files, or send real alerts.

## Troubleshooting

- **"Couldn't load that URL" in the collector box**: use the raw `data.json` URL on the `data` branch, make sure the repo is public, and run the workflow once first.
- **Page looks out of date after an update**: hard refresh (Ctrl/Cmd+Shift+R).
- **No notifications**: they need permission and `https://` or `localhost`. Otherwise you get in-page messages only.
- **Banner says "offline"**: the control sites didn't answer either, so the check wasn't recorded. Check your connection or any ad or privacy blocker.
- **Unexpected "outage" while the Archive seems fine**: look at the card's second-opinion line. If the collector can reach it, the problem is likely your route or a browser extension.
