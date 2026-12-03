// ============================================================================
// Capulong Farms repository service - replaces Firestore for the Repository
// Portal (index.html). Served at https://repository.capulongfarms.org/api/*
// (Caddy -> 127.0.0.1:8083) behind Cloudflare Access. No npm packages.
// Same design as the automation service (automation-server/server.js).
//
// THE MODEL IS FIRESTORE'S, ON PURPOSE: named collections of records keyed by
// id, so index.html keeps every line of its logic; only its transport changed
// (a small adapter with the same get/set/update/delete/add/batch calls).
//
//   GET    /api/health
//   GET    /api/c/<col>                 -> { docs: [ { id, data } ] }
//   GET    /api/c/<col>/<id>            -> { exists, data }
//   PUT    /api/c/<col>/<id>[?merge=1]  set (merge=1: merge into the record)
//   PATCH  /api/c/<col>/<id>            update: merge, 404 if missing (Firestore update())
//   DELETE /api/c/<col>/<id>
//   POST   /api/c/<col>                 add -> { id }
//   POST   /api/batch  { ops: [ { op: set|merge|update|delete, col, id, data } ] }  all or nothing
//
// AUTH: every request except /api/health must carry a Cloudflare Access JWT
// (Cf-Access-Jwt-Assertion), VERIFIED here (signature, audience, issuer,
// expiry): Caddy also listens on the LAN, where a forged Host header never
// passed through Access.
//
// DATA: DATA_DIR/<col>.json, one file per collection ({ id: record }).
// Every write is read-modify-write with synchronous fs and no await in
// between, so on this single thread two writers can never interleave. Writes
// go to a temp file and are renamed in. The first write of each day also keeps
// the previous file as snapshots/<col>-<YYYY-MM-DD>.json (kept SNAPSHOT_DAYS).
// ============================================================================
'use strict';

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

const PORT      = parseInt(process.env.PORT || '8083', 10);
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';
const DATA_DIR  = process.env.DATA_DIR  || path.join(__dirname, 'data');
const CF_TEAM   = process.env.CF_ACCESS_TEAM || '';
const CF_AUD    = process.env.CF_ACCESS_AUD  || '';
const SNAPSHOT_DAYS = parseInt(process.env.SNAPSHOT_DAYS || '30', 10);
// Local development only. Refused unless bound to loopback.
const ALLOW_UNAUTHENTICATED = process.env.ALLOW_UNAUTHENTICATED === '1';
// Local development only: also serve index.html etc. from this folder.
const DEV_STATIC_DIR = ALLOW_UNAUTHENTICATED ? (process.env.DEV_STATIC_DIR || '') : '';

// An unknown collection is refused rather than created, so a typo fails loudly.
// page_data: the saved browser data of the HTML collections pages, one record per
// page (id = file name), written by the vm-storage add-on (collections/vm-storage.js).
const COLLECTIONS = new Set(['portal_records', 'repo_records', 'home_links', 'backups', 'app_settings', 'page_data']);

const MAX_BODY  = 16 * 1024 * 1024;   // backups hold a whole collection
const MAX_OPS   = 5000;
const ID_RE     = /^[A-Za-z0-9_.:-]{1,128}$/;

if (ALLOW_UNAUTHENTICATED && BIND_HOST !== '127.0.0.1') {
  console.error('ALLOW_UNAUTHENTICATED=1 is only permitted on 127.0.0.1');
  process.exit(1);
}
if (!ALLOW_UNAUTHENTICATED && (!CF_TEAM || !CF_AUD)) {
  console.error('CF_ACCESS_TEAM and CF_ACCESS_AUD must be set (or ALLOW_UNAUTHENTICATED=1 locally)');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------
fs.mkdirSync(path.join(DATA_DIR, 'snapshots'), { recursive: true });

function colPath(col) { return path.join(DATA_DIR, col + '.json'); }

function loadCol(col) {
  try { return JSON.parse(fs.readFileSync(colPath(col), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}

function saveCol(col, obj) {
  const p = colPath(col);
  const day = new Date().toISOString().slice(0, 10);
  const snap = path.join(DATA_DIR, 'snapshots', `${col}-${day}.json`);
  if (fs.existsSync(p) && !fs.existsSync(snap)) { fs.copyFileSync(p, snap); pruneSnapshots(col); }
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, p);
}

function pruneSnapshots(col) {
  if (SNAPSHOT_DAYS <= 0) return;
  const dir = path.join(DATA_DIR, 'snapshots');
  const mine = fs.readdirSync(dir).filter(n => n.startsWith(col + '-') && n.endsWith('.json')).sort();
  for (const n of mine.slice(0, Math.max(0, mine.length - SNAPSHOT_DAYS))) fs.unlinkSync(path.join(dir, n));
}

function newId() {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.randomBytes(20), b => abc[b % 62]).join('');
}

function isPlainObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }

// Firestore update()/set(merge) semantics, one level deep (all this app needs).
function applyOp(cols, op) {
  const { col, id } = op;
  if (!COLLECTIONS.has(col)) throw httpErr(404, 'unknown collection ' + col);
  if (!ID_RE.test(String(id || ''))) throw httpErr(400, 'bad id');
  if (!cols[col]) cols[col] = loadCol(col);
  const c = cols[col];
  switch (op.op) {
    case 'set':
      if (!isPlainObject(op.data)) throw httpErr(400, 'data must be an object');
      c[id] = op.data; break;
    case 'merge':
      if (!isPlainObject(op.data)) throw httpErr(400, 'data must be an object');
      c[id] = Object.assign({}, c[id] || {}, op.data); break;
    case 'update':
      if (!isPlainObject(op.data)) throw httpErr(400, 'data must be an object');
      if (!c[id]) throw httpErr(404, `no record ${col}/${id}`);
      c[id] = Object.assign({}, c[id], op.data); break;
    case 'delete':
      delete c[id]; break;
    default:
      throw httpErr(400, 'unknown op ' + op.op);
  }
}

// ---------------------------------------------------------------------------
// Cloudflare Access JWT verification (RS256 against the team's published keys)
// ---------------------------------------------------------------------------
let certs = { keys: new Map(), fetchedAt: 0 };

async function refreshCerts() {
  const url = process.env.CF_ACCESS_CERTS_URL || `https://${CF_TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`;
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('certs HTTP ' + r.status);
  const j = await r.json();
  const keys = new Map();
  for (const jwk of j.keys || []) keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
  certs = { keys, fetchedAt: Date.now() };
}

function b64urlJson(s) { return JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); }

async function verifyAccessJwt(token) {
  if (!token) return { ok: false, why: 'no Access token' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, why: 'malformed token' };
  let header, claims;
  try { header = b64urlJson(parts[0]); claims = b64urlJson(parts[1]); }
  catch { return { ok: false, why: 'malformed token' }; }
  if (header.alg !== 'RS256') return { ok: false, why: 'unexpected alg' };
  if (!certs.keys.has(header.kid) && Date.now() - certs.fetchedAt > 60000) {
    try { await refreshCerts(); } catch (e) { return { ok: false, why: 'cannot fetch Access keys: ' + e.message }; }
  }
  const key = certs.keys.get(header.kid);
  if (!key) return { ok: false, why: 'unknown signing key' };
  const good = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key,
                             Buffer.from(parts[2], 'base64url'));
  if (!good) return { ok: false, why: 'bad signature' };
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(CF_AUD)) return { ok: false, why: 'wrong audience' };
  if (claims.iss !== `https://${CF_TEAM}.cloudflareaccess.com`) return { ok: false, why: 'wrong issuer' };
  if (typeof claims.exp !== 'number' || claims.exp < now - 30) return { ok: false, why: 'expired' };
  if (typeof claims.nbf === 'number' && claims.nbf > now + 30) return { ok: false, why: 'not yet valid' };
  return { ok: true, who: claims.email || ('token:' + (claims.common_name || '?')) };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
function httpErr(status, msg) { return Object.assign(new Error(msg), { status }); }

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(obj === undefined ? '' : JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
    req.on('end', () => {
      if (size > MAX_BODY) return reject(httpErr(413, 'body too large'));
      const text = Buffer.concat(chunks).toString('utf8');   // decode once: no split multi-byte chars
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(httpErr(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.txt': 'text/plain' };
function serveDevStatic(req, res, pathname) {
  const rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  const p = path.resolve(DEV_STATIC_DIR, '.' + rel);
  if (!p.startsWith(path.resolve(DEV_STATIC_DIR))) return send(res, 404, { error: 'not found' });
  fs.readFile(p, (err, buf) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': STATIC_TYPES[path.extname(p)] || 'application/octet-stream' });
    res.end(buf);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

  if (parts[0] !== 'api') {
    if (DEV_STATIC_DIR) return serveDevStatic(req, res, url.pathname);
    return send(res, 404, { error: 'not found' });
  }
  if (parts[1] === 'health' && parts.length === 2) return send(res, 200, { ok: true, collections: [...COLLECTIONS] });

  if (!ALLOW_UNAUTHENTICATED) {
    const v = await verifyAccessJwt(req.headers['cf-access-jwt-assertion']);
    if (!v.ok) return send(res, 401, { error: 'unauthorised', why: v.why });
  }

  // --- batch: all ops validated and applied in memory, then every touched file written
  if (parts[1] === 'batch' && parts.length === 2 && req.method === 'POST') {
    const body = await readBody(req);
    const ops = body.ops;
    if (!Array.isArray(ops) || ops.length > MAX_OPS) return send(res, 400, { error: 'ops must be an array (max ' + MAX_OPS + ')' });
    // ---- read-modify-write: no await from here to the last write ----
    const cols = {};
    for (const op of ops) applyOp(cols, op);
    for (const [col, obj] of Object.entries(cols)) saveCol(col, obj);
    // ---- end ----
    return send(res, 200, { ok: true, applied: ops.length });
  }

  if (parts[1] !== 'c' || !parts[2]) return send(res, 404, { error: 'not found' });
  const col = parts[2];
  if (!COLLECTIONS.has(col)) return send(res, 404, { error: 'unknown collection ' + col });

  if (parts.length === 3) {
    if (req.method === 'GET') {
      const c = loadCol(col);
      return send(res, 200, { docs: Object.entries(c).map(([id, data]) => ({ id, data })) });
    }
    if (req.method === 'POST') {
      const data = await readBody(req);
      const id = newId();
      const cols = {};
      applyOp(cols, { op: 'set', col, id, data });
      saveCol(col, cols[col]);
      return send(res, 200, { ok: true, id });
    }
    return send(res, 405, { error: 'method not allowed' });
  }

  if (parts.length === 4) {
    const id = parts[3];
    if (!ID_RE.test(id)) return send(res, 400, { error: 'bad id' });
    if (req.method === 'GET') {
      const d = loadCol(col)[id];
      return send(res, 200, d ? { exists: true, data: d } : { exists: false });
    }
    const op = req.method === 'PUT' ? (url.searchParams.get('merge') === '1' ? 'merge' : 'set')
             : req.method === 'PATCH' ? 'update'
             : req.method === 'DELETE' ? 'delete' : null;
    if (!op) return send(res, 405, { error: 'method not allowed' });
    const data = op === 'delete' ? undefined : await readBody(req);
    // Optional guard (used by vm-storage.js): X-Base-SavedAt names the version the
    // writer started from; refuse with 409 if the record has changed since, so a
    // stale tab can never overwrite newer data. "none" = the record must not exist.
    const base = req.headers['x-base-savedat'];
    if (base !== undefined) {
      const cur = loadCol(col)[id];
      const curAt = cur && typeof cur.savedAt === 'string' ? cur.savedAt : (cur ? '?' : 'none');
      if (curAt !== base) return send(res, 409, { error: 'changed since', savedAt: curAt });
    }
    const cols = {};
    applyOp(cols, { op, col, id, data });
    saveCol(col, cols[col]);
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    if (e.status) return send(res, e.status, { error: e.message });
    console.error(new Date().toISOString(), req.method, req.url, e);
    send(res, 500, { error: 'internal error' });
  });
});

server.listen(PORT, BIND_HOST, () => {
  console.log(`repository service on ${BIND_HOST}:${PORT}, data in ${DATA_DIR}` +
              (ALLOW_UNAUTHENTICATED ? '  [UNAUTHENTICATED - local dev]' : `, Access team ${CF_TEAM}`));
  if (!ALLOW_UNAUTHENTICATED) refreshCerts().catch(e => console.error('Access keys not fetched yet:', e.message));
});
