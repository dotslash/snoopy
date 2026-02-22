# Chrome Tracer

Attach to a running Chrome instance over the Chrome DevTools Protocol (CDP) and log HTTP request/response details for the first tab that has a title. Useful for debugging API calls, inspecting headers and cookies, and measuring latency.

## Prerequisites

- **Node.js** (v18+)
- **Chrome** or another Chromium-based browser
- **Playwright** (installed via `npm install`)

## 1. Start Chrome with remote debugging

Chrome must be launched with a remote debugging port so the tracer can attach.

**macOS / Linux:**

```bash
# Use an existing Chrome profile (recommended so you stay logged in)
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222

# Or with a separate profile to avoid locking your main Chrome
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-tracer-profile
```

**Windows:**

```bash
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222
```

Leave this Chrome window open and use it as usual (open tabs, navigate, trigger XHR/fetch). The tracer will attach to the first tab that has a title.

## 2. Install and run the tracer

```bash
cd chrome-tracer
npm install
npm start
```

Or run the script directly:

```bash
npx tsx trace.ts
```

You should see “Connecting to Chrome…”, then “Successfully attached to tab: …” and “Listening for XHR/Fetch responses…”. After that, every HTTP response in that tab is logged as a block (method, URL, status, headers, cookies, body lengths, E2E latency).

## CLI options

| Option        | Description |
|---------------|-------------|
| `--min-ms=N`  | Log only requests whose E2E latency is **≥ N** ms. Skips building logs for faster requests. Example: `npm start -- --min-ms=500` |
| `--server`    | Run a web server with a React log UI. **Build the UI first** with `npm run build:ui`. Then open the printed URL (e.g. `http://127.0.0.1:3000`) to see requests. Each row shows **METHOD url → status (N ms)**; click a row to expand and see full details. |
| `--port=N`    | When using `--server`, listen on port N (default: 3000). Example: `npm start -- --server --port=4000` |

**Examples:**

```bash
# Log every request (default)
npm start

# Log only requests that take at least 500 ms
npm start -- --min-ms=500

# Web UI: open http://127.0.0.1:3000 for a simple log UI (compact list, expand for full details)
npm start -- --server

# Web UI on a different port
npm start -- --server --port=4000
```

## Building the UI (React + Vite)

The log UI is a React app (TSX) in `ui/`, built with Vite into a static bundle that the Node server serves.

```bash
# Build the UI (required before using --server)
npm run build:ui

# Optional: run the UI dev server (hot reload; connect to tracer /events manually for data)
npm run dev:ui
```

After `npm run build:ui`, the output is in `dist-ui/`. When you start the tracer with `--server`, it serves these files and the `/events` SSE endpoint.

## What gets logged

For each response (or only slow ones when using `--min-ms`), the tracer prints:

- **Summary:** method, URL (protocol + host), status (color: green 2xx, yellow 3xx, red 4xx/5xx)
- **Request:** URL params, headers (cookie on a separate line), optional body length
- **Response:** headers (Set-Cookie on separate lines as name/value), body length, E2E latency (ms)

Section titles are **bold**; keys in key/value pairs are **green**. Output uses ANSI colors when the process is attached to a TTY.

## Troubleshooting

- **“Failed to connect…”**  
  Start Chrome with `--remote-debugging-port=9222` and ensure nothing else is using port 9222.

- **“No open browser contexts found”**  
  Open at least one window (and ideally a tab) in the Chrome instance you launched with remote debugging.

- **“No page with a title found”**  
  The tracer picks the first tab whose title is non-empty. Use a tab that has already loaded a page (e.g. not “New Tab” or a blank title).

- **Response body “unavailable”**  
  Some responses (redirects, 204, or certain resource types) don’t expose a body over CDP; the tracer logs `unavailable` instead of throwing.
