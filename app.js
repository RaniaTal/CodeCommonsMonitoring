"use strict";
// Live ingestion progress page: fetches stats.json and draws two charts.
//
// What this page reads: stats.json, written by aggregate_batch_stats.py
// (write_json) and published by PUBLISH_STATS. Shape, all counters cumulative:
//   {generated_at, total_origins, rows: [{timestamp, batch_id, kind,
//     download_success, download_failed, download_skipped,
//     ingest_success, ingest_failed, cumulative_bytes}, ...]}
// Documented in README.md next to this file.
//
// Security model: the JSON is untrusted (the publishing token can write it).
// render() therefore only plots numbers and timestamp-shaped strings, and text
// shown in the page is always set with textContent. This script is loaded from
// the same origin so the Content Security Policy in index.html can forbid
// inline scripts.
//
// The data URL comes from <meta name="stats-url">, which the deploy workflow
// fills in with
//   https://raw.githubusercontent.com/<owner>/<repo>/<data branch>/stats.json
//
// Which data is shown:
//   (no parameter)          the deployed data URL, normally the `data` branch
//   ?data-branch=<branch>   the same repo's <branch>, e.g. one branch per
//                           pipeline (see README, "Several pipelines at once")
//   ?src=<url>              another stats.json: only inside this repo's raw URL
//                           space, or anything when the page is served from
//                           localhost (local preview). Wins over ?data-branch.
const BAKED_URL = document.querySelector('meta[name="stats-url"]').content;
const POLL_MS = 60_000;

const RAW_RE = /^(https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/)(.+)\/stats\.json$/;
const BRANCH_RE = /^[A-Za-z0-9._\/-]{1,200}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const encodeBranch = b => b.split("/").map(encodeURIComponent).join("/");
const decodeBranch = b => {
  try { return b.split("/").map(decodeURIComponent).join("/"); } catch (_) { return b; }
};

// Returns {url, branch} (branch may be null if unknown) or {error}.
function resolveSource(params) {
  const baked = RAW_RE.exec(BAKED_URL);
  const src = params.get("src");
  if (src) {
    const m = RAW_RE.exec(src);
    const sameRepo = m !== null && baked !== null && m[1] === baked[1];
    if (!sameRepo && !LOCAL_HOSTS.includes(location.hostname)) {
      return { error: "?src is only accepted for this repository's stats.json" };
    }
    return { url: src, branch: m ? decodeBranch(m[2]) : null, note: "custom URL (?src)" };
  }
  const wanted = params.get("data-branch");
  if (wanted) {
    if (!BRANCH_RE.test(wanted) || wanted.includes("..") ||
        wanted.startsWith("/") || wanted.endsWith("/")) {
      return { error: "Invalid ?data-branch value (allowed: letters, digits, . _ - /)" };
    }
    if (!baked) {
      return { error: "?data-branch needs the deployed data URL, which this copy of the page does not have" };
    }
    return { url: baked[1] + encodeBranch(wanted) + "/stats.json", branch: wanted };
  }
  return { url: BAKED_URL, branch: baked ? decodeBranch(baked[2]) : null, note: "unknown" };
}

const SOURCE = resolveSource(new URLSearchParams(location.search));

function showSource() {
  const el = document.getElementById("source");
  if (SOURCE.error) return;
  el.textContent = "";
  el.append(SOURCE.branch ? "Data branch: " : "Data source: ");
  const code = document.createElement("code");
  code.textContent = SOURCE.branch || SOURCE.note;
  el.append(code);
  if (SOURCE.branch) document.title = "GitHub ingestion progress — " + SOURCE.branch;
}

const SERIES = [
  ["download_success", "Downloaded: success"],
  ["download_failed", "Downloaded: failed"],
  ["download_skipped", "Downloaded: skipped (pending retry)"],
  ["ingest_success", "Ingested: success"],
  ["ingest_failed", "Ingested: failed"],
];

function humanBytes(n) {
  for (const u of ["B", "KB", "MB", "GB", "TB"]) {
    if (Math.abs(n) < 1024) return n.toFixed(1) + " " + u;
    n /= 1024;
  }
  return n.toFixed(1) + " PB";
}

// Untrusted-input guards: numbers only, and timestamps only if they look like
// ISO 8601 (anything else could reach Plotly's text rendering).
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const stamp = (r, i) => (ISO_RE.test(String(r.timestamp)) ? String(r.timestamp) : "row " + (i + 1));

function render(data) {
  const rows = (Array.isArray(data.rows) ? data.rows : []).slice(0, 100000);
  const x = rows.map(stamp);
  const traces = SERIES.map(([key, name]) => ({
    x, y: rows.map(r => num(r[key])), name, mode: "lines+markers", type: "scatter",
  }));
  data.total_origins = num(data.total_origins);
  const shapes = [], annotations = [];
  if (data.total_origins) {
    shapes.push({ type: "line", xref: "paper", x0: 0, x1: 1,
                  y0: data.total_origins, y1: data.total_origins,
                  line: { dash: "dash", color: "black" } });
    annotations.push({ xref: "paper", x: 0, y: data.total_origins, yanchor: "bottom",
                       showarrow: false,
                       text: "Total origins to process: " + data.total_origins });
  }
  Plotly.react("origins", traces, {
    title: "Origin progress (cumulative)", yaxis: { title: "Origins" },
    shapes, annotations, legend: { orientation: "h", y: 1.15 },
  });

  const bytes = rows.map(r => num(r.cumulative_bytes));
  Plotly.react("disk", [{
    x, y: bytes, name: "ORC/Parquet bytes written", mode: "lines+markers", type: "scatter",
    text: bytes.map(humanBytes), hovertemplate: "%{x}<br>%{text}<extra></extra>",
  }], { title: "ORC/Parquet disk usage (cumulative)", yaxis: { title: "Bytes" } });
}

async function refresh() {
  const status = document.getElementById("status");
  try {
    if (typeof Plotly === "undefined") {
      throw new Error("Plotly did not load (blocked, offline or integrity check failed)");
    }
    // The query string defeats the raw.githubusercontent.com CDN cache key
    // only partially: expect up to ~5 minutes of lag.
    const resp = await fetch(SOURCE.url + "?t=" + Date.now(), { cache: "no-store" });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const data = await resp.json();
    render(data);
    status.className = "";
    status.textContent = "Data generated " + String(data.generated_at) +
      " · page refreshed " + new Date().toLocaleTimeString();
  } catch (err) {
    status.className = "error";
    status.textContent = "Could not load stats: " + err.message + " (will retry)";
  }
}

showSource();
if (SOURCE.error) {
  const status = document.getElementById("status");
  status.className = "error";
  status.textContent = SOURCE.error;
} else {
  refresh();
  setInterval(refresh, POLL_MS);
}
