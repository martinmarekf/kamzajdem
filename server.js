'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const INDEX = path.join(__dirname, 'public', 'index.html');

const AREAS = ['Praha 1', 'Praha 2', 'Praha 3', 'Praha 5', 'Praha 7', 'Praha 8', 'Praha 10'];
const NEEDS = ['gluten', 'lactose', 'nuts', 'vegetarian', 'vegan'];
const CUISINES = ['Česká', 'Italská', 'Asijská', 'Burgery', 'Vegetariánská'];
const KINDS = ['any', 'jidlo', 'kava', 'pivo'];
const MAX_MEMBERS = 12;
const MAX_GROUPS = 5000;
const TTL_MS = 7 * 24 * 3600 * 1000;

let groups = {};
try { groups = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { groups = {}; }

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DATA_FILE, JSON.stringify(groups), () => {}), 300);
}
setInterval(() => {
  const now = Date.now();
  for (const id of Object.keys(groups)) if (now - groups[id].updated > TTL_MS) delete groups[id];
  persist();
}, 3600 * 1000).unref();

function rid(n) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(n);
  let s = '';
  for (let i = 0; i < n; i++) s += alphabet[bytes[i] % alphabet.length];
  return s;
}
const publicGroup = g => ({
  id: g.id, kind: g.kind, phase: g.phase, options: g.options,
  members: g.members.map(({ token, ...m }) => m)
});
function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
const uniq = (v, i, a) => a.indexOf(v) === i;

function newMember(name) {
  return {
    id: rid(6), token: rid(24), name: name, area: 'Praha 1', dist: 5, budget: 300,
    cuisines: [], needs: [], done: false, in: false, vote: null
  };
}
function cleanName(v) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20) : '';
}
function applyFields(m, b) {
  const n = cleanName(b.name);
  if (typeof b.name === 'string' && n) m.name = n;
  if (AREAS.includes(b.area)) m.area = b.area;
  if ([2, 3, 5, 8].includes(b.dist)) m.dist = b.dist;
  if (Number.isInteger(b.budget) && b.budget >= 100 && b.budget <= 500) m.budget = b.budget;
  if (Array.isArray(b.cuisines)) m.cuisines = b.cuisines.filter(c => CUISINES.includes(c)).filter(uniq);
  if (Array.isArray(b.needs)) m.needs = b.needs.filter(x => NEEDS.includes(x)).filter(uniq);
  if (typeof b.done === 'boolean') m.done = b.done;
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(status === 413 ? { Connection: 'close' } : {})
  });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0, tooBig = false; const chunks = [];
    req.on('data', c => {
      if (tooBig) return;
      size += c.length;
      if (size > 10240) { tooBig = true; chunks.length = 0; reject(Object.assign(new Error('Příliš velký požadavek'), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return;
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch (e) { reject(Object.assign(new Error('Neplatná data'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
const fail = (status, message) => Object.assign(new Error(message), { status });

function auth(g, req) {
  const m = g.members.find(x => sameToken(x.token, req.headers['x-token']));
  if (!m) throw fail(403, 'Chybí oprávnění');
  return m;
}
function touch(g) { g.updated = Date.now(); persist(); }

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api','groups',id,...]
  const method = req.method;

  if (parts.length === 2 && method === 'POST') {
    const b = await readBody(req);
    const name = cleanName(b.name);
    if (!name) throw fail(400, 'Zadejte jméno');
    if (Object.keys(groups).length >= MAX_GROUPS) throw fail(503, 'Server je plný, zkuste to později');
    let id; do { id = rid(6); } while (groups[id]);
    const m = newMember(name);
    groups[id] = {
      id, kind: KINDS.includes(b.kind) ? b.kind : 'any', phase: 'collect', options: [],
      members: [m], created: Date.now(), updated: Date.now()
    };
    persist();
    return send(res, 201, { id, member: { id: m.id, token: m.token } });
  }

  const g = groups[parts[2]];
  if (parts[1] !== 'groups' || !g) throw fail(404, 'Skupina neexistuje');
  const sub = parts[3];

  if (!sub && method === 'GET') return send(res, 200, publicGroup(g));

  if (!sub && method === 'PUT') {
    auth(g, req);
    const b = await readBody(req);
    if (g.phase !== 'collect') throw fail(409, 'Teď to nejde změnit');
    if (KINDS.includes(b.kind)) g.kind = b.kind;
    touch(g);
    return send(res, 200, publicGroup(g));
  }

  if (sub === 'join' && method === 'POST') {
    const b = await readBody(req);
    const name = cleanName(b.name);
    if (!name) throw fail(400, 'Zadejte jméno');
    if (g.phase !== 'collect') throw fail(409, 'Hlasování už běží, připojit se nelze');
    if (g.members.length >= MAX_MEMBERS) throw fail(409, 'Skupina je plná');
    const m = newMember(name);
    g.members.push(m);
    touch(g);
    return send(res, 201, { member: { id: m.id, token: m.token } });
  }

  if (sub === 'me' && method === 'PUT') {
    const me = auth(g, req);
    const b = await readBody(req);
    if (g.phase !== 'collect') throw fail(409, 'Teď to nejde změnit');
    applyFields(me, b);
    touch(g);
    return send(res, 200, publicGroup(g));
  }

  if (sub === 'phase' && method === 'POST') {
    auth(g, req);
    const b = await readBody(req);
    if (b.phase === 'vote') {
      if (g.phase !== 'collect') throw fail(409, 'Hlasování už běží');
      const opts = Array.isArray(b.options) ? b.options.filter(Number.isInteger).filter(uniq).slice(0, 5) : [];
      if (!opts.length || !g.members.some(m => m.done)) throw fail(400, 'Není o čem hlasovat');
      g.options = opts;
      for (const m of g.members) { m.in = m.done; m.vote = null; }
      g.phase = 'vote';
    } else if (b.phase === 'done') {
      if (g.phase !== 'vote') throw fail(409, 'Hlasování neběží');
      g.phase = 'done';
    } else if (b.phase === 'collect') {
      g.phase = 'collect'; g.options = [];
      for (const m of g.members) { m.in = false; m.vote = null; }
    } else throw fail(400, 'Neplatná fáze');
    touch(g);
    return send(res, 200, publicGroup(g));
  }

  if (sub === 'vote' && method === 'POST') {
    const me = auth(g, req);
    const b = await readBody(req);
    if (g.phase !== 'vote') throw fail(409, 'Hlasování neběží');
    if (!me.in) throw fail(403, 'Do tohoto kola ses nezapojil(a)');
    if (!g.options.includes(b.placeId)) throw fail(400, 'Neplatná volba');
    me.vote = b.placeId;
    if (g.members.filter(m => m.in).every(m => m.vote)) g.phase = 'done';
    touch(g);
    return send(res, 200, publicGroup(g));
  }

  throw fail(404, 'Neznámá adresa');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method === 'GET' && (url.pathname === '/' || /^\/g\/[a-z2-9]{6}$/.test(url.pathname))) {
      const html = fs.readFileSync(INDEX);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'"
      });
      return res.end(html);
    }
    send(res, 404, { error: 'Stránka neexistuje' });
  } catch (e) {
    send(res, e.status || 500, { error: e.status ? e.message : 'Chyba serveru' });
    if (!e.status) console.error(e);
  }
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => console.log(`KamZajdem běží na http://localhost:${PORT}`));
}
module.exports = server;
