import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type LogEntry = {
  id: number;
  method: string;
  url: string;
  status: number;
  ms: number;
  ts: number;
  lines: string[];
  reqBodySize?: number; // request body bytes, 0 if none; -1 not used for req
  respBodySize?: number; // response body bytes, -1 if unavailable
};

function formatTs(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 12);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return kb % 1 === 0 ? `${kb}KB` : `${kb.toFixed(1)}KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return mb % 1 === 0 ? `${mb}MB` : `${mb.toFixed(1)}MB`;
  }
  const gb = bytes / (1024 * 1024 * 1024);
  return gb % 1 === 0 ? `${gb}GB` : `${gb.toFixed(1)}GB`;
}

function fuzzyMatch(text: string, query: string): boolean {
  if (!query.trim()) return true;
  const t = (text || '').toLowerCase();
  const q = query.trim().toLowerCase();
  return t.includes(q) || q.split(/\s+/).every((word) => t.includes(word));
}

type SortOption = 'timeDesc' | 'timeAsc' | 'latencyDesc' | 'latencyAsc';

const STATUS_BUCKETS = ['1xx', '2xx', '3xx', '429', '4xx', '503', '5xx', 'unknown'] as const;
type StatusBucket = (typeof STATUS_BUCKETS)[number];

function getStatusBucket(status: number): StatusBucket {
  if (status >= 100 && status < 200) return '1xx';
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 300 && status < 400) return '3xx';
  if (status === 429) return '429';
  if (status >= 400 && status < 500) return '4xx';
  if (status === 503) return '503';
  if (status >= 500 && status < 600) return '5xx';
  return 'unknown';
}

export default function App() {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [filterUrl, setFilterUrl] = useState('');
  const [selectedBuckets, setSelectedBuckets] = useState<Set<StatusBucket>>(
    () => new Set(STATUS_BUCKETS)
  );
  const [latencyMin, setLatencyMin] = useState<string>('');
  const [latencyMax, setLatencyMax] = useState<string>('');
  const [reqSizeMin, setReqSizeMin] = useState<string>('');
  const [reqSizeMax, setReqSizeMax] = useState<string>('');
  const [respSizeMin, setRespSizeMin] = useState<string>('');
  const [respSizeMax, setRespSizeMax] = useState<string>('');
  const [sortBy, setSortBy] = useState<SortOption>('timeDesc');

  useEffect(() => {
    const ev = new EventSource('/events');
    ev.onmessage = (e) => {
      const d = JSON.parse(e.data) as LogEntry;
      setEntries((prev) => [...prev, d]);
    };
    return () => ev.close();
  }, []);

  const [statusDropdownOpen, setStatusDropdownOpen] = useState(false);
  const statusDropdownRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!statusDropdownOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (statusDropdownRef.current?.contains(e.target as Node)) return;
      setStatusDropdownOpen(false);
    };
    document.addEventListener('click', onDocClick);
    return () => document.removeEventListener('click', onDocClick);
  }, [statusDropdownOpen]);

  const toggleBucket = useCallback((bucket: StatusBucket) => {
    setSelectedBuckets((prev) => {
      const next = new Set(prev);
      if (next.has(bucket)) next.delete(bucket);
      else next.add(bucket);
      return next;
    });
  }, []);

  const filteredAndSorted = useMemo(() => {
    const minMs = latencyMin === '' ? -Infinity : Number(latencyMin);
    const maxMs = latencyMax === '' ? Infinity : Number(latencyMax);
    const minReq = reqSizeMin === '' ? -Infinity : Number(reqSizeMin);
    const maxReq = reqSizeMax === '' ? Infinity : Number(reqSizeMax);
    const minResp = respSizeMin === '' ? -Infinity : Number(respSizeMin);
    const maxResp = respSizeMax === '' ? Infinity : Number(respSizeMax);
    const filtered = entries.filter((e) => {
      if (!fuzzyMatch(e.url, filterUrl)) return false;
      if (!selectedBuckets.has(getStatusBucket(e.status))) return false;
      if (e.ms < minMs || e.ms > maxMs) return false;
      const req = e.reqBodySize ?? 0;
      if (req < minReq || req > maxReq) return false;
      const resp = e.respBodySize ?? -1;
      if (resp >= 0 && (resp < minResp || resp > maxResp)) return false;
      if (resp < 0 && (minResp > -Infinity || maxResp < Infinity)) return false; // exclude unavailable when range set
      return true;
    });
    const sorted = [...filtered].sort((a, b) => {
      if (sortBy === 'timeDesc') return b.ts - a.ts;
      if (sortBy === 'timeAsc') return a.ts - b.ts;
      if (sortBy === 'latencyDesc') return b.ms - a.ms;
      if (sortBy === 'latencyAsc') return a.ms - b.ms;
      return 0;
    });
    return sorted;
  }, [entries, filterUrl, selectedBuckets, latencyMin, latencyMax, reqSizeMin, reqSizeMax, respSizeMin, respSizeMax, sortBy]);

  return (
    <>
      <h1>Snoopy – Request log</h1>
      <div className="toolbar">
        <label>
          URL{' '}
          <input
            type="text"
            value={filterUrl}
            onChange={(e) => setFilterUrl(e.target.value)}
            placeholder="Filter by URL (fuzzy)"
          />
        </label>
        <span className="status-dropdown-wrap" ref={statusDropdownRef}>
          <label style={{ marginRight: 4 }}>Status</label>
          <button
            type="button"
            className="status-dropdown-trigger"
            onClick={() => setStatusDropdownOpen((o) => !o)}
            aria-expanded={statusDropdownOpen}
          >
            {selectedBuckets.size === STATUS_BUCKETS.length
              ? 'All'
              : [...selectedBuckets].sort().join(', ')}
            <span className="status-dropdown-chevron">{statusDropdownOpen ? '▾' : '▸'}</span>
          </button>
          {statusDropdownOpen && (
            <div className="status-dropdown-panel">
              {STATUS_BUCKETS.map((bucket) => (
                <label key={bucket} className="status-dropdown-option">
                  <input
                    type="checkbox"
                    checked={selectedBuckets.has(bucket)}
                    onChange={() => toggleBucket(bucket)}
                  />
                  <span>{bucket}</span>
                </label>
              ))}
            </div>
          )}
        </span>
        <label>
          Latency (ms){' '}
          <input
            type="number"
            value={latencyMin}
            onChange={(e) => setLatencyMin(e.target.value)}
            placeholder="min"
          />{' '}
          –{' '}
          <input
            type="number"
            value={latencyMax}
            onChange={(e) => setLatencyMax(e.target.value)}
            placeholder="max"
          />
        </label>
        <label>
          Request size (B){' '}
          <input
            type="number"
            min={0}
            value={reqSizeMin}
            onChange={(e) => setReqSizeMin(e.target.value)}
            placeholder="min"
          />{' '}
          –{' '}
          <input
            type="number"
            min={0}
            value={reqSizeMax}
            onChange={(e) => setReqSizeMax(e.target.value)}
            placeholder="max"
          />
        </label>
        <label>
          Response size (B){' '}
          <input
            type="number"
            min={0}
            value={respSizeMin}
            onChange={(e) => setRespSizeMin(e.target.value)}
            placeholder="min"
          />{' '}
          –{' '}
          <input
            type="number"
            min={0}
            value={respSizeMax}
            onChange={(e) => setRespSizeMax(e.target.value)}
            placeholder="max"
          />
        </label>
        <label>
          Sort{' '}
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortOption)}
          >
            <option value="timeDesc">Newest first</option>
            <option value="timeAsc">Oldest first</option>
            <option value="latencyDesc">Slowest first</option>
            <option value="latencyAsc">Fastest first</option>
          </select>
        </label>
      </div>
      <div id="list">
        {filteredAndSorted.map((d) => (
          <LogEntryRow key={d.id} entry={d} formatTs={formatTs} />
        ))}
      </div>
    </>
  );
}

function LogEntryRow({
  entry,
  formatTs,
}: {
  entry: LogEntry;
  formatTs: (ms: number) => string;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className={`entry ${expanded ? 'expanded' : ''}`}>
      <div className="summary" onClick={() => setExpanded((e) => !e)}>
        <span className="chevron">▶</span>
        <span className="ts">{formatTs(entry.ts)}</span>
        <span className="method">{entry.method}</span>
        <span className="url" title={entry.url}>
          {entry.url}
        </span>
        → <span className="status">{entry.status}</span>{' '}
        <span className="ms">({entry.ms} ms)</span>
        {(entry.reqBodySize ?? 0) > 0 && (
          <span className="body-size" title={`Request body: ${entry.reqBodySize} bytes`}>
            ↑{formatBytes(entry.reqBodySize!)}
          </span>
        )}
        {(entry.respBodySize ?? -1) >= 0 && (
          <span className="body-size" title={`Response body: ${entry.respBodySize} bytes`}>
            ↓{formatBytes(entry.respBodySize!)}
          </span>
        )}
      </div>
      <div className="detail">
        <pre>{entry.lines.join('\n')}</pre>
      </div>
    </div>
  );
}
