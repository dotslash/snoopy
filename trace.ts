import { createServer } from 'node:http';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { chromium, type BrowserContext, type Page, type Request, type Response } from 'playwright';

function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function getExistingDbFiles(): Array<{ path: string; mtime: number }> {
  const dir = os.homedir();
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.startsWith('.snoopy_logs.') && f.endsWith('.db'))
    .map((f) => {
      const full = path.join(dir, f);
      return { path: full, mtime: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  return files;
}

async function promptDbPath(): Promise<string> {
  const existing = getExistingDbFiles();
  console.log('\n--- Log database ---');
  const choice = await prompt('(n)ew session or (e)xisting file? [n/e] ');
  if (choice.toLowerCase() !== 'e' && choice.toLowerCase() !== 'existing') {
    return path.join(os.homedir(), `.snoopy_logs.${Date.now()}.db`);
  }
  if (existing.length === 0) {
    const custom = await prompt('No existing .snoopy_logs.*.db in home. Enter full path to .db file: ');
    return custom || path.join(os.homedir(), `.snoopy_logs.${Date.now()}.db`);
  }
  console.log('\nExisting sessions (newest first):');
  existing.forEach((f, i) => {
    const name = path.basename(f.path);
    console.log(`  ${i + 1}. ${name}`);
  });
  console.log(`  ${existing.length + 1}. Enter custom path`);
  const num = await prompt(`Pick 1-${existing.length + 1}: `);
  const idx = Number(num);
  if (Number.isFinite(idx) && idx >= 1 && idx <= existing.length) {
    return existing[idx - 1].path;
  }
  if (Number.isFinite(idx) && idx === existing.length + 1) {
    const custom = await prompt('Path to .db file: ');
    return custom || path.join(os.homedir(), `.snoopy_logs.${Date.now()}.db`);
  }
  return path.join(os.homedir(), `.snoopy_logs.${Date.now()}.db`);
}

type TabInfo = { index: number; title: string; page: Page };

async function listTabs(contexts: BrowserContext[]): Promise<TabInfo[]> {
  const tabs: TabInfo[] = [];
  let index = 0;
  for (const context of contexts) {
    for (const page of context.pages()) {
      index++;
      const title = (await page.title()) || '(no title)';
      tabs.push({ index, title, page });
    }
  }
  return tabs;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, 'dist-ui');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
};

const CDP_URL = 'http://127.0.0.1:9222';

/** Parse --min-ms=N from process.argv. Only log requests with E2E latency >= N ms. */
function parseMinMsFromArgs(): number | undefined {
  const arg = process.argv.find((a) => a.startsWith('--min-ms='));
  if (!arg) return undefined;
  const n = Number(arg.slice('--min-ms='.length));
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Parse --server and --port=N. When --server, run web UI. */
function parseServerFromArgs(): { server: boolean; port: number } {
  const server = process.argv.includes('--server');
  const portArg = process.argv.find((a) => a.startsWith('--port='));
  const port = portArg ? Number(portArg.slice('--port='.length)) : 3000;
  return {
    server,
    port: Number.isFinite(port) && port > 0 ? port : 3000,
  };
}

/** Strip ANSI escape codes for plain-text display in browser. */
function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

type LogEntry = {
  id: number;
  method: string;
  url: string; // URL without query params (origin + pathname)
  status: number;
  ms: number;
  ts: number; // timestamp ms
  lines: string[];
  reqBodySize: number; // request body bytes, 0 if none
  respBodySize: number; // response body bytes, -1 if unavailable
};

function createLogServer(port: number, dbPath?: string): {
  pushEntry: (entry: Omit<LogEntry, 'id'>) => void;
  close: () => void;
} {
  const resolvedPath = dbPath ?? path.join(os.homedir(), `.snoopy_logs.${Date.now()}.db`);
  const db = new Database(resolvedPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      method TEXT NOT NULL,
      url TEXT NOT NULL,
      status INTEGER NOT NULL,
      ms REAL NOT NULL,
      ts INTEGER NOT NULL,
      lines TEXT NOT NULL,
      req_body_size INTEGER NOT NULL DEFAULT 0,
      resp_body_size INTEGER NOT NULL DEFAULT -1
    )
  `);
  // Migrate old tables that don't have size columns
  try {
    const info = db.prepare('PRAGMA table_info(logs)').all() as Array<{ name: string }>;
    const hasReqSize = info.some((c) => c.name === 'req_body_size');
    if (!hasReqSize) {
      db.exec('ALTER TABLE logs ADD COLUMN req_body_size INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE logs ADD COLUMN resp_body_size INTEGER NOT NULL DEFAULT -1');
    }
  } catch {
    // already migrated or fresh table
  }
  const insertStmt = db.prepare(
    'INSERT INTO logs (method, url, status, ms, ts, lines, req_body_size, resp_body_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const selectAllStmt = db.prepare(
    'SELECT id, method, url, status, ms, ts, lines, req_body_size AS reqBodySize, resp_body_size AS respBodySize FROM logs ORDER BY id'
  );

  const sseClients: { res: import('node:http').ServerResponse }[] = [];

  function sendEvent(res: import('node:http').ServerResponse, payload: string) {
    try {
      res.write(`data: ${payload}\n\n`);
    } catch {
      // client may have disconnected
    }
  }

  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    const pathname = url.split('?')[0] ?? '/';

    if (pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      // Send all existing logs to this new client first
      const rows = selectAllStmt.all() as Array<{
        id: number;
        method: string;
        url: string;
        status: number;
        ms: number;
        ts: number;
        lines: string;
        reqBodySize: number;
        respBodySize: number;
      }>;
      for (const row of rows) {
        const payload = JSON.stringify({
          id: row.id,
          method: row.method,
          url: row.url,
          status: row.status,
          ms: row.ms,
          ts: row.ts,
          lines: JSON.parse(row.lines) as string[],
          reqBodySize: row.reqBodySize ?? 0,
          respBodySize: row.respBodySize ?? -1,
        });
        sendEvent(res, payload);
      }
      sseClients.push({ res });
      req.on('close', () => {
        const i = sseClients.findIndex((c) => c.res === res);
        if (i !== -1) sseClients.splice(i, 1);
      });
      return;
    }

    const safePath = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '').replace(/\.\./g, '');
    const filePath = path.join(UI_DIR, safePath);
    if (!existsSync(filePath)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const data = readFileSync(filePath);
      const ext = path.extname(filePath);
      const contentType = MIME[ext] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  });

  function pushEntry(entry: Omit<LogEntry, 'id'>) {
    const linesClean = entry.lines.map(stripAnsi);
    const result = insertStmt.run(
      entry.method,
      entry.url,
      entry.status,
      entry.ms,
      entry.ts,
      JSON.stringify(linesClean),
      entry.reqBodySize,
      entry.respBodySize
    );
    const id = Number(result.lastInsertRowid);
    const payload = JSON.stringify({
      id,
      method: entry.method,
      url: entry.url,
      status: entry.status,
      ms: entry.ms,
      ts: entry.ts,
      lines: linesClean,
      reqBodySize: entry.reqBodySize,
      respBodySize: entry.respBodySize,
    });
    for (const { res } of sseClients) {
      sendEvent(res, payload);
    }
  }

  server.listen(port);
  console.log(`Logs DB: ${resolvedPath}`);
  return {
    pushEntry,
    close: () => {
      server.close();
      db.close();
    },
  };
}

// ANSI styles (no-op if not a TTY; caller can force by passing true)
const style: Record<string, (s: string) => string> = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  blue: (s: string) => `\x1b[34m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
};

// --- Helpers: format map-like data as "key: value" lines ---

function logSection(lines: string[], title: string, entries: [string, string][]): void {
  lines.push(`${style.bold(title)}:`);
  for (const [key, value] of entries) {
    lines.push(`  ${style.green(key)}: ${value}`);
  }
}

/** Parse "name1=value1; name2=value2" into [[name1, value1], [name2, value2]]. */
function parseCookieString(cookieHeader: string): [string, string][] {
  return cookieHeader
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf('=');
      if (eq === -1) return [part, ''] as [string, string];
      return [part.slice(0, eq), part.slice(eq + 1)] as [string, string];
    });
}

/** Parse a Set-Cookie value "name=value; Path=/; HttpOnly" into [name, value]. */
function parseSetCookieValue(setCookieValue: string): [string, string] {
  const first = setCookieValue.split(';')[0]?.trim() ?? '';
  const eq = first.indexOf('=');
  if (eq === -1) return [first, ''];
  return [first.slice(0, eq), first.slice(eq + 1)];
}

function separateCookieFromHeaders(headers: Record<string, string>): {
  headersNoCookie: Record<string, string>;
  cookie: string | undefined;
} {
  const cookieKey = Object.keys(headers).find((k) => k.toLowerCase() === 'cookie');
  const cookie = cookieKey !== undefined ? headers[cookieKey] : undefined;
  const headersNoCookie = { ...headers };
  if (cookieKey !== undefined) delete headersNoCookie[cookieKey];
  return { headersNoCookie, cookie };
}

function parseResponseHeaders(
  headersArray: Array<{ name: string; value: string }>
): { headers: Record<string, string>; setCookies: string[] } {
  const headers: Record<string, string> = {};
  const setCookies: string[] = [];
  for (const { name, value } of headersArray) {
    const lower = name.toLowerCase();
    if (lower === 'set-cookie') {
      setCookies.push(value);
    } else {
      headers[lower] = value;
    }
  }
  return { headers, setCookies };
}

function getRequestBodyLength(request: Request): number {
  return request.postDataBuffer()?.length ?? request.postData()?.length ?? 0;
}

async function getResponseBodyLength(response: Response): Promise<number | 'unavailable'> {
  try {
    return (await response.body()).length;
  } catch {
    return 'unavailable';
  }
}

// --- Build one log block for a single response ---

async function buildResponseLog(response: Response): Promise<{
  lines: string[];
  e2eLatencyMs: number;
  method: string;
  url: string;
  status: number;
  reqBodySize: number;
  respBodySize: number;
}> {
  const lines: string[] = [];
  const request = response.request();
  const url = new URL(response.url());
  const urlDisplay = url.origin + url.pathname;
  const method = request.method();
  const status = response.status();

  // Summary line (URL without query params)
  const statusColor =
    status >= 200 && status < 300 ? style.green :
    status >= 300 && status < 400 ? style.yellow :
    style.red;
  lines.push(
    `\n--- ${style.bold(method)} ${urlDisplay} -> ${statusColor(String(status))} ---`
  );

  // Request: URL params
  const urlParams = Array.from(url.searchParams.entries());
  if (urlParams.length > 0) {
    logSection(lines, 'Request params', urlParams);
  }

  // Request: headers (cookie separated)
  const reqHeaders = await request.allHeaders();
  const { headersNoCookie, cookie } = separateCookieFromHeaders(reqHeaders);
  logSection(lines, 'Request headers', Object.entries(headersNoCookie));
  if (cookie !== undefined) {
    logSection(lines, 'Request cookies', parseCookieString(cookie));
  }

  // Request: body length
  const requestBodyLength = getRequestBodyLength(request);
  if (requestBodyLength > 0) {
    lines.push(`${style.bold('Request body length')}: ${requestBodyLength}`);
  }

  // Response: headers (set-cookie separated)
  const resHeadersArray = await response.headersArray();
  const { headers: resHeaders, setCookies } = parseResponseHeaders(resHeadersArray);
  logSection(lines, 'Response headers', Object.entries(resHeaders));
  if (setCookies.length > 0) {
    const setCookieEntries = setCookies.map(parseSetCookieValue);
    logSection(lines, 'Response set-cookie', setCookieEntries);
  }

  // Response: body length & timing
  const responseBodyLength = await getResponseBodyLength(response);
  lines.push(`${style.bold('Response body length')}: ${responseBodyLength}`);

  const timing = request.timing();
  const e2eLatencyMs = timing.responseEnd >= 0 ? timing.responseEnd : -1;
  lines.push(`${style.bold('E2E latency')}: ${e2eLatencyMs}ms`);

  const respSizeNum = responseBodyLength === 'unavailable' ? -1 : responseBodyLength;
  return {
    lines,
    e2eLatencyMs,
    method,
    url: urlDisplay,
    status,
    reqBodySize: requestBodyLength,
    respBodySize: respSizeNum,
  };
}

// --- Main ---

async function findFirstPageWithTitle(contexts: BrowserContext[]): Promise<Page | null> {
  let page: Page | null = null;
  for (const context of contexts) {
    for (const p of context.pages()) {
      const title = await p.title();
      console.log(`Page Title: ${title}`);
      if (!page && title) {
        page = p;
        console.log(`Will attempt to attach to page: ${title}`);
      }
    }
  }
  return page;
}

(async () => {
  const minMs = parseMinMsFromArgs();
  const { server: serverMode, port } = parseServerFromArgs();

  if (minMs !== undefined) {
    console.log(`Only logging requests slower than ${minMs}ms (--min-ms=${minMs})`);
  }
  let logServer: ReturnType<typeof createLogServer> | null = null;
  let dbPath: string | undefined;
  if (serverMode) {
    dbPath = await promptDbPath();
    logServer = createLogServer(port, dbPath);
    console.log(`Log UI: http://127.0.0.1:${port}`);
  }
  console.log('Connecting to Chrome...');

  try {
    const browser = await chromium.connectOverCDP(CDP_URL);
    const contexts = browser.contexts();

    if (contexts.length === 0) {
      console.log('No open browser contexts found.');
      process.exit(1);
    }

    let page: Page;
    if (serverMode) {
      const tabs = await listTabs(contexts);
      if (tabs.length === 0) {
        console.log('No tabs found.');
        process.exit(1);
      }
      console.log('\n--- Tabs ---');
      tabs.forEach((t) => console.log(`  ${t.index}. ${t.title}`));
      const which = await prompt(`Which tab to snoop (1-${tabs.length})? `);
      const idx = Number(which);
      if (!Number.isFinite(idx) || idx < 1 || idx > tabs.length) {
        console.log('Invalid choice.');
        process.exit(1);
      }
      page = tabs[idx - 1].page;
    } else {
      const found = await findFirstPageWithTitle(contexts);
      if (!found) {
        console.log('No page with a title found.');
        process.exit(1);
      }
      page = found;
    }

    console.log(`Successfully attached to tab: "${await page.title()}"`);

    page.on('requestfinished', async (request) => {
      const response = await request.response();
      if (!response) return;

      if (minMs !== undefined) {
        const timing = request.timing();
        const e2eLatencyMs = timing.responseEnd >= 0 ? timing.responseEnd : -1;
        if (e2eLatencyMs < 0 || e2eLatencyMs < minMs) return;
      }
      const { lines, e2eLatencyMs, method, url: urlDisplay, status, reqBodySize, respBodySize } =
        await buildResponseLog(response);
      if (!logServer) {
        console.log(lines.join('\n'));
      }
      if (logServer) {
        logServer.pushEntry({
          method,
          url: urlDisplay,
          status,
          ms: e2eLatencyMs,
          ts: Date.now(),
          lines,
          reqBodySize,
          respBodySize,
        });
      }
    });

    console.log('\nListening for XHR/Fetch responses... Press Ctrl+C to stop.');
  } catch (error) {
    logServer?.close();
    console.error(
      'Failed to connect. Is Chrome running with --remote-debugging-port=9222?',
      error instanceof Error ? error.message : error
    );
  }
})();
