import { createClient } from '@supabase/supabase-js'
import { getSessionUser } from './store/authStore'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY

// Soft delete: the database no longer removes rows, it marks them is_deleted
// (see supabase/migrations/*_row_user_tracking_soft_delete.sql). Reads must
// therefore skip those rows. Off until VITE_SOFT_DELETE=on is set, so the app
// keeps working unchanged until the migration has been run.
const SOFT_DELETE_ON = import.meta.env.VITE_SOFT_DELETE === 'on';
// Views and log tables have no is_deleted column of their own; holidays and the
// working-day calendar are deliberately hard-deleted. The WhatsApp module uses
// deleted_at instead of is_deleted.
const NO_SOFT_DELETE = new Set([
  'whatsapp_logs',
  'whatsapp_contacts_metadata',
  'whatsapp_bulk_contacts',
  'whatsapp_templates',
  'whatsapp_conversations',
  'whatsapp_messages',
  'whatsapp_message_status_history',
  'whatsapp_broadcast_schedules',
  'vw_whatsapp_chat_inbox',
  'daily_snapshots',
  'system_audit_logs',
  'godown_stock',
  'checklist_users',
  'checklist_unique_tasks',
  'holidays',
  'working_day_calender',
  'freight_rates',
  'user_daily_activity',
]);
const isNoSoftDelete = (name) => {
  if (!name) return false;
  return NO_SOFT_DELETE.has(name) || name.startsWith('whatsapp_') || name.startsWith('vw_whatsapp_');
};
// Master data embedded in another row ("deliveries -> transporters(name)") stays
// visible even after it is soft-deleted, so history keeps showing the old name.
// Reading the master table itself still hides deleted rows.
const KEEP_WHEN_EMBEDDED = new Set(['customers', 'vendors', 'transporters', 'products', 'product_groups', 'godowns', 'ranks', 'users', 'divisions']);
const AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max']);

// Embedded resources in `select=` ("a(*,b(*))") need their own filter path
// ("a.is_deleted", "a.b.is_deleted"); alias:target!hint(...) is addressed by alias.
const KEEP = Symbol('keep');
const embedPaths = (select) => {
  const paths = [];
  const stack = [];
  let token = '';
  for (const ch of select) {
    if (ch === '(') {
      const raw = token.trim();
      const name = raw.includes(':') ? raw.split(':')[0] : raw.split('!')[0];
      const isEmbed = name && !raw.includes('.') && !AGGREGATES.has(name) && !isNoSoftDelete(name);
      // A kept (master-data) embed and everything nested in it is left unfiltered.
      const keep = stack.includes(KEEP) || (isEmbed && KEEP_WHEN_EMBEDDED.has(name));
      stack.push(keep ? KEEP : isEmbed ? name : null);
      if (isEmbed && !keep) paths.push(stack.filter(x => x && x !== KEEP).join('.'));
      token = '';
    } else if (ch === ')') {
      stack.pop();
      token = '';
    } else if (ch === ',') {
      token = '';
    } else {
      token += ch;
    }
  }
  return paths;
};

const hideDeleted = (url, method) => {
  if (!SOFT_DELETE_ON || (method !== 'GET' && method !== 'HEAD')) return url;
  const m = url.match(/\/rest\/v1\/([^/?]+)(\?|$)/);
  if (!m || isNoSoftDelete(m[1])) return url;
  // A query that already filters on is_deleted itself (e.g. .in('is_deleted', [true, false]))
  // opts out, so callers can see deleted rows when they must (number sequences, audits).
  if (/[?&]is_deleted=/.test(url)) return url;
  let extra = 'is_deleted=eq.false';
  const sel = url.match(/[?&]select=([^&]*)/);
  if (sel) {
    for (const p of embedPaths(decodeURIComponent(sel[1]))) extra += `&${p}.is_deleted=eq.false`;
  }
  return url + (url.includes('?') ? '&' : '?') + extra;
};

// Dynamically detects the business stage/view where the action is taking place
// so audit logs can accurately record "Dispatch Planning", "Purchase Delivery", etc.
const getAppStage = () => {
  if (typeof window === 'undefined' || !window.location) return null;
  const path = window.location.pathname || '';
  const search = window.location.search || '';
  const params = new URLSearchParams(search);
  const tab = params.get('tab');

  if (path.includes('/purchase')) {
    if (tab === 'in-transit') return 'Purchase Delivery';
    if (tab === 'vendor-selection') return 'Vendor Approval';
    if (tab === 'approval') return 'Approval';
    if (tab === 'aawak-details') return 'Aawak Details';
    if (tab === 'purchase-complete') return 'Purchase Dashboard';
    return 'Indent';
  }
  if (path.includes('/sales')) {
    if (tab === 'dispatch-planning') return 'Dispatch Planning';
    if (tab === 'smart-dispatch') return 'Smart Dispatch';
    if (tab === 'production-planning') return 'Production Planning';
    if (tab === 'dispatch-completed') return 'Dispatch Completed';
    return 'Orders';
  }
  if (path.includes('/stock-management')) return 'Stock Management';
  if (path.includes('/master')) return 'Master Data';
  if (path.includes('/pricing')) return 'Pricing';
  if (path.includes('/settings')) return 'Settings';
  if (path.includes('/live-stock-dashboard')) return 'Live Stock';
  if (path.includes('/ultimate-ims')) return 'Ultimate IMS';
  return null;
};

// ---------------------------------------------------------------------------
// Read speed-ups (all in the fetch layer, so every service and page gets them):
//
// 1. In-flight de-duplication — when the same GET is already on its way (React
//    StrictMode mounts twice, several components ask for getAllProducts at the
//    same time, ...), the later callers share the first request instead of
//    sending another one.
// 2. A short-lived response cache (READ_CACHE_TTL_MS) for the core business
//    tables, so switching tabs / pages and coming back is instant. It is
//    emptied on ANY write made from this app (insert, update, delete, rpc, edge
//    function) — in this tab and in the user's other tabs — so the user never
//    sees their own change missing. Data written by *other* users shows up
//    after at most READ_CACHE_TTL_MS.
//    Tables that are refreshed by realtime subscriptions or polling (users,
//    WhatsApp, checklist, docs, ...) are never cached, only de-duplicated.
// ---------------------------------------------------------------------------
const READ_CACHE_TTL_MS = 20_000;
const READ_CACHE_MAX_ENTRIES = 300;
const CACHEABLE_TABLES = new Set([
  'products', 'godowns', 'godown_stock', 'godown_products',
  'product_groups', 'product_group_members', 'product_group_history',
  'transactions', 'dispatch_plans', 'sales_orders', 'sales_order_items',
  'purchase_indents', 'purchase_indent_items', 'purchase_deliveries',
  'purchase_delivery_godowns', 'purchase_delivery_deletions',
  'customers', 'vendors', 'transporters', 'ranks', 'freight_rates',
  'departments', 'designations', 'divisions',
]);
const readCache = new Map();   // key -> { at, snap }
const inflight = new Map();    // key -> Promise<snap>
let cacheGeneration = 0;

const cacheChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('vpr-read-cache') : null;
const clearLocalReadCache = () => {
  cacheGeneration += 1;
  readCache.clear();
  inflight.clear();
};
cacheChannel?.addEventListener('message', clearLocalReadCache);

// Drop every cached read (this tab and the user's other open tabs).
export const invalidateReadCache = () => {
  clearLocalReadCache();
  try { cacheChannel?.postMessage('clear'); } catch { /* ignore */ }
};

const tableOf = (url) => (url.match(/\/rest\/v1\/([^/?]+)/) || [])[1];

const snapToResponse = (snap) => new Response(
  snap.status === 204 || snap.status === 304 || snap.method === 'HEAD' ? null : snap.body,
  { status: snap.status, statusText: snap.statusText, headers: snap.headers },
);

const abortError = (signal) => signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');

// Each caller keeps its own AbortSignal even though the network request is shared.
const withSignal = (promise, signal) => {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
};

const cachedRead = (url, init, userId) => {
  const h = init.headers;
  const key = [init.method, url, h.get('Accept') || '', h.get('Prefer') || '', h.get('Accept-Profile') || '', h.get('Range') || '', userId || ''].join('|');
  const cacheable = CACHEABLE_TABLES.has(tableOf(url));

  if (cacheable) {
    const hit = readCache.get(key);
    if (hit && Date.now() - hit.at < READ_CACHE_TTL_MS) return Promise.resolve(snapToResponse(hit.snap));
    if (hit) readCache.delete(key);
  }

  let shared = inflight.get(key);
  if (!shared) {
    const gen = cacheGeneration;
    const { signal: _signal, ...rest } = init;
    shared = fetch(url, rest)
      .then(async (res) => ({
        method: init.method,
        status: res.status,
        statusText: res.statusText,
        headers: [...res.headers.entries()],
        body: await res.text(),
      }))
      .then((snap) => {
        // Only keep it if no write happened while it was on its way.
        if (cacheable && snap.status >= 200 && snap.status < 300 && gen === cacheGeneration) {
          if (readCache.size >= READ_CACHE_MAX_ENTRIES) readCache.delete(readCache.keys().next().value);
          readCache.set(key, { at: Date.now(), snap });
        }
        return snap;
      })
      .finally(() => { if (inflight.get(key) === shared) inflight.delete(key); });
    inflight.set(key, shared);
  }
  return withSignal(shared, init.signal).then(snapToResponse);
};

// Tells the database which app user is making each data request, so its
// triggers can record who created / edited / deleted a row. VPR logs in through
// its own `users` table, not Supabase Auth, so the user rides along as request
// headers. Read fresh from sessionStorage on every call; only data (REST)
// requests are touched, and any failure here just sends the request unchanged.
const withAppUser = (input, init = {}) => {
  try {
    const url = typeof input === 'string' ? input : input?.url;
    if (url && url.includes('/rest/v1/')) {
      const method = String(init.method || (typeof input === 'string' ? 'GET' : input.method) || 'GET').toUpperCase();
      const target = typeof input === 'string' ? hideDeleted(url, method) : input;
      const u = getSessionUser();
      const headers = new Headers(init.headers || (typeof input === 'string' ? undefined : input.headers));

      if (u?.user_id) headers.set('x-app-user-id', encodeURIComponent(u.user_id));
      if (u?.username) headers.set('x-app-username', encodeURIComponent(u.username));

      if (!headers.has('x-app-stage')) {
        const stage = getAppStage();
        if (stage) headers.set('x-app-stage', encodeURIComponent(stage));
      }

      if (method === 'GET' || method === 'HEAD') {
        return cachedRead(target, { ...init, method, headers }, u?.user_id);
      }
      // Any write (insert / update / delete / rpc) can change what a read returns.
      invalidateReadCache();
      return fetch(target, { ...init, headers });
    }
    // Edge functions and storage writes can change table data too.
    if (url && (url.includes('/functions/v1/') || (url.includes('/storage/v1/') && String(init.method || 'GET').toUpperCase() !== 'GET'))) {
      invalidateReadCache();
    }
  } catch {
    // fall through to the plain request
  }
  return fetch(input, init);
};

export const supabase = createClient(supabaseUrl, supabaseKey, { global: { fetch: withAppUser } })

// PostgREST (Supabase's query API) caps every request at a server-side max
// row count — 1000 by default — no matter how many rows actually match the
// filter, and it does this silently: no error, just a truncated result. Any
// query that can grow past that (the transactions ledger chiefly, but also
// godown_stock once products × godowns crosses 1000) must page through with
// `.range()` until a page comes back short of PAGE_SIZE, or the app quietly
// drops rows once the table grows — exactly the "today's opening doesn't
// match yesterday's closing" bug this fixes.
//
// `buildQuery` must be a function that returns a FRESH query builder each
// call (e.g. `() => supabase.from('transactions').select('*').eq(...)`),
// not an already-built/awaited query — each page needs its own builder.
const PAGE_SIZE = 1000;
// How many requests one helper call keeps on the wire at once.
const PARALLEL_REQUESTS = 6;

// Runs async tasks with at most `limit` running at a time; results keep input order.
export const runLimited = async (tasks, limit = PARALLEL_REQUESTS) => {
  const results = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
};

// Asks PostgREST for the exact total along with the first page, so every
// remaining page can be requested at once instead of one after another.
const withExactCount = (query) => {
  try {
    const prefer = query.headers?.get?.('Prefer') || '';
    if (!/count=/.test(prefer) && typeof query.setHeader === 'function') {
      query.setHeader('Prefer', prefer ? `${prefer}, count=exact` : 'count=exact');
    }
  } catch { /* without a count we fall back to fetching in waves */ }
  return query;
};

const fetchPage = async (buildQuery, from, to) => {
  const { data, error, count } = await buildQuery().range(from, to);
  if (error) throw error;
  return { data: data || [], count };
};

// Remembers how many pages a query needed last time (kept across reloads), so
// next time every page is requested in the same moment as the first one,
// instead of waiting for the first page's count before asking for the rest.
const PAGE_HINTS_KEY = 'vpr-page-hints';
const PAGE_HINTS_MAX = 300;
const pageHints = (() => {
  try { return new Map(Object.entries(JSON.parse(localStorage.getItem(PAGE_HINTS_KEY) || '{}'))); }
  catch { return new Map(); }
})();
let saveHintsTimer = null;
const rememberPages = (key, pages) => {
  if (!key) return;
  if (pages <= 1) { if (!pageHints.delete(key)) return; }
  else {
    if (pageHints.get(key) === pages) return;
    pageHints.delete(key);
    pageHints.set(key, pages);
    while (pageHints.size > PAGE_HINTS_MAX) pageHints.delete(pageHints.keys().next().value);
  }
  clearTimeout(saveHintsTimer);
  saveHintsTimer = setTimeout(() => {
    try { localStorage.setItem(PAGE_HINTS_KEY, JSON.stringify(Object.fromEntries(pageHints))); } catch { /* ignore */ }
  }, 500);
};
const queryKey = (buildQuery) => {
  try {
    const q = buildQuery();
    return q?.url ? `${q.method || 'GET'} ${String(q.url)}` : null;
  } catch { return null; }
};

// Paging with .range() is only correct when the sort order is total: with
// `order=created_at` alone, rows sharing a created_at (bulk inserts) can swap
// places between page requests, so one row shows up twice and another not at
// all. Every paged read therefore ends its ORDER BY with the table's primary
// key. That never changes the visible order — it only settles ties.
const TIE_BREAKERS = {
  transactions: ['txn_id'], products: ['product_id'], purchase_deliveries: ['delivery_id'],
  dispatch_plans: ['plan_id'], purchase_indent_items: ['item_id'], sales_order_items: ['item_id'],
  product_groups: ['group_id'], godowns: ['godown_id'], sales_orders: ['order_id'],
  purchase_indents: ['indent_id'], godown_stock: ['product_id', 'godown_id'], users: ['user_id'],
  vendors: ['vendor_id'], customers: ['customer_id'], transporters: ['transporter_id'],
  ranks: ['rank_id'], purchase_delivery_deletions: ['deletion_id'],
  purchase_delivery_godowns: ['id'], product_group_members: ['id'], product_group_history: ['id'],
  godown_products: ['id'], departments: ['id'], designations: ['id'], system_audit_logs: ['id'],
  user_daily_activity: ['id'], holidays: ['id'], working_day_calender: ['id'],
  checklist: ['id'], delegation: ['id'],
};
const stableOrder = (buildQuery) => () => {
  const q = buildQuery();
  try {
    const url = q?.url;
    const cols = url && TIE_BREAKERS[tableOf(String(url))];
    if (cols && typeof q.order === 'function') {
      const current = (url.searchParams.get('order') || '').split(',').map(s => s.split('.')[0]);
      for (const c of cols) if (!current.includes(c)) q.order(c, { ascending: true });
    }
  } catch { /* leave the query as it is */ }
  return q;
};

// Pages [start, end] (end inclusive, Infinity = all) in parallel.
// Returns { data, count } where count is the exact total when PostgREST gave it.
const fetchPagesParallel = async (rawBuildQuery, start = 0, end = Infinity) => {
  const buildQuery = stableOrder(rawBuildQuery);
  const key = start === 0 && end === Infinity ? queryKey(buildQuery) : null;
  const hinted = key ? pageHints.get(key) || 1 : 1;

  const firstEnd = Math.min(start + PAGE_SIZE - 1, end);
  const firstReq = withExactCount(buildQuery()).range(start, firstEnd);
  // Pages we expect to exist (from the last run), requested together with the first.
  const early = [];
  for (let p = 1; p < hinted; p++) {
    const from = start + p * PAGE_SIZE;
    if (from > end) break;
    early.push(() => fetchPage(buildQuery, from, Math.min(from + PAGE_SIZE - 1, end)));
  }
  const [firstRes, earlyPages] = await Promise.all([firstReq, runLimited(early)]);
  const { data: first, error, count } = firstRes;
  if (error) throw error;
  let rows = first || [];
  if (rows.length < PAGE_SIZE || firstEnd >= end) {
    rememberPages(key, 1);
    return { data: rows, count };
  }
  let fetchedUpTo = firstEnd;
  for (const p of earlyPages) {
    rows = rows.concat(p.data);
    fetchedUpTo += PAGE_SIZE;
    if (p.data.length < PAGE_SIZE) {
      rememberPages(key, Math.ceil(rows.length / PAGE_SIZE) || 1);
      return { data: rows, count };
    }
  }

  if (typeof count === 'number') {
    const last = Math.min(count - 1, end);
    const tasks = [];
    for (let from = fetchedUpTo + 1; from <= last; from += PAGE_SIZE) {
      const to = Math.min(from + PAGE_SIZE - 1, end);
      tasks.push(() => fetchPage(buildQuery, from, to));
    }
    const pages = await runLimited(tasks);
    for (const p of pages) rows = rows.concat(p.data);
    // Rows added between the count and the last page: pick up any tail.
    const lastPage = pages[pages.length - 1];
    if (lastPage && lastPage.data.length === PAGE_SIZE && last + 1 <= end) {
      const tail = await fetchPagesParallel(buildQuery, last + 1, end);
      rows = rows.concat(tail.data);
    }
    rememberPages(key, Math.ceil(rows.length / PAGE_SIZE) || 1);
    return { data: rows, count };
  }

  // No count available: fetch in parallel waves until a page comes back short.
  let from = fetchedUpTo + 1;
  for (;;) {
    const tasks = [];
    for (let k = 0; k < PARALLEL_REQUESTS && from <= end; k++, from += PAGE_SIZE) {
      const f = from;
      tasks.push(() => fetchPage(buildQuery, f, Math.min(f + PAGE_SIZE - 1, end)));
    }
    if (tasks.length === 0) break;
    const pages = await runLimited(tasks);
    let done = false;
    for (const p of pages) {
      rows = rows.concat(p.data);
      if (p.data.length < PAGE_SIZE) { done = true; break; }
    }
    if (done) break;
  }
  rememberPages(key, Math.ceil(rows.length / PAGE_SIZE) || 1);
  return { data: rows, count: undefined };
};

export const fetchAllRows = async (buildQuery) => (await fetchPagesParallel(buildQuery)).data;

// Supabase's API gateway rejects a request with a bare 400 "Bad Request" once
// its URL gets too long — an `.in()` filter built from every id in a growing
// table (e.g. every approved indent item) crosses that line as data grows.
// Split the id list into bounded chunks, page each chunk's result with
// fetchAllRows (so no chunk is silently capped at 1000 rows), and merge.
// The chunks are fetched in parallel.
//
// `buildQuery(chunk)` must return a FRESH, un-awaited query builder.
const IN_CHUNK_SIZE = 150;

export const fetchAllRowsInChunks = async (ids, buildQuery) => {
  const tasks = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + IN_CHUNK_SIZE);
    tasks.push(() => fetchAllRows(() => buildQuery(chunk)));
  }
  return (await runLimited(tasks)).flat();
};

// Same as fetchAllRows, but for a query built with `{ count: 'exact' }` where
// the caller also needs the total matching-row count (e.g. for a "total
// products" figure).
export const fetchAllRowsWithCount = async (buildQuery) => {
  const { data, count } = await fetchPagesParallel(buildQuery);
  return { data, count: typeof count === 'number' ? count : data.length };
};

// Fetches an arbitrary inclusive range `[from, to]` (potentially wider than
// Supabase's 1000-row per-request cap) along with the exact total count.
export const fetchRangeRowsWithCount = async (buildQuery, from, to) => {
  const start = Math.max(0, Number(from) || 0);
  const end = Number(to);
  if (!Number.isFinite(end) || end < start) {
    const { count, error } = await buildQuery().range(0, 0);
    if (error) throw error;
    return { data: [], count: count ?? 0 };
  }
  const { data, count } = await fetchPagesParallel(buildQuery, start, end);
  return { data, count: typeof count === 'number' ? count : data.length };
};
