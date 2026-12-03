'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
try { require('net').setDefaultAutoSelectFamily(true); } catch (e) {}

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const INDEX = path.join(__dirname, 'public', 'index.html');
const GOOGLE_KEY = process.env.GOOGLE_PLACES_KEY || '';

const AREAS = ['Praha 1', 'Praha 2', 'Praha 3', 'Praha 4', 'Praha 5', 'Praha 6', 'Praha 7', 'Praha 8', 'Praha 9', 'Praha 10'];
const NEEDS = ['gluten', 'lactose', 'nuts', 'vegetarian', 'vegan'];
const KINDS = ['any', 'jidlo', 'kava', 'pivo'];
const VOTE_MINUTES = [1, 2, 3, 5, 10];
const MAX_OPTIONS = 5;
const inPrague = (lat, lng) => lat >= 49.9 && lat <= 50.25 && lng >= 14.1 && lng <= 14.8;
const MAX_MEMBERS = 12;
const MAX_GROUPS = 5000;
const TTL_MS = 7 * 24 * 3600 * 1000;

/* Druhy kuchyní: osm = jak je pozná OpenStreetMap, g = typy Google, q = hledaný text pro Google */
const CUISINE_DEF = {
  'Česká':            { osm: /czech|regional/,                          g: [],                                                   q: 'česká restaurace' },
  'Italská':          { osm: /italian/,                                 g: ['italian_restaurant'],                               q: 'italská restaurace' },
  'Pizza':            { osm: /pizza/,                                   g: ['pizza_restaurant'],                                 q: 'pizzerie' },
  'Asijská':          { osm: /asian|chinese|thai|korean|vietnamese|japanese|sushi|indian|ramen|noodle/, g: ['asian_restaurant', 'chinese_restaurant', 'thai_restaurant', 'korean_restaurant', 'vietnamese_restaurant', 'japanese_restaurant', 'sushi_restaurant', 'indian_restaurant', 'ramen_restaurant'], q: 'asijská restaurace' },
  'Vietnamská':       { osm: /vietnamese/,                              g: ['vietnamese_restaurant'],                            q: 'vietnamská restaurace pho' },
  'Japonská a sushi': { osm: /japanese|sushi|ramen/,                    g: ['japanese_restaurant', 'sushi_restaurant', 'ramen_restaurant'], q: 'sushi ramen' },
  'Indická':          { osm: /indian|nepal/,                            g: ['indian_restaurant'],                                q: 'indická restaurace' },
  'Mexická':          { osm: /mexican|tex-mex|burrito|taco/,            g: ['mexican_restaurant'],                               q: 'mexická restaurace' },
  'Středomořská':     { osm: /mediterranean|greek|spanish|tapas/,       g: ['mediterranean_restaurant', 'greek_restaurant', 'spanish_restaurant'], q: 'řecká středomořská restaurace' },
  'Blízký východ':    { osm: /kebab|lebanese|turkish|middle_eastern|falafel|arab|syrian/, g: ['middle_eastern_restaurant', 'lebanese_restaurant', 'turkish_restaurant'], q: 'libanonská turecká restaurace kebab' },
  'Burgery':          { osm: /burger/,                                  g: ['hamburger_restaurant'],                             q: 'burger' },
  'Steaky':           { osm: /steak|grill|barbecue|bbq/,                g: ['steak_house', 'barbecue_restaurant'],               q: 'steak house' },
  'Mořské plody':     { osm: /seafood|fish/,                            g: ['seafood_restaurant'],                               q: 'ryby mořské plody restaurace' },
  'Vegetariánská':    { osm: /vegetarian|vegan/,                        g: ['vegetarian_restaurant', 'vegan_restaurant'],        q: 'vegetariánská veganská restaurace' },
  'Snídaně a brunch': { osm: /breakfast|brunch/,                        g: ['breakfast_restaurant', 'brunch_restaurant'],        q: 'snídaně brunch' }
};
const CUISINES = Object.keys(CUISINE_DEF);

/* Otevírací doba jako seznam intervalů v minutách od pondělí 00:00 (0–10080). null = neznámá */
const WEEK = 10080;
const OSM_DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
function pushIv(iv, s, e) {
  if (e <= WEEK) iv.push([s, e]);
  else { iv.push([s, WEEK]); iv.push([0, e - WEEK]); }
}
function parseOsmHours(text) {
  if (!text) return null;
  const s = text.trim();
  if (s === '24/7') return [[0, WEEK]];
  const week = Array(7).fill(null);
  let any = false;
  for (let rule of s.split(';')) {
    rule = rule.trim();
    if (!rule || /^PH\b/.test(rule)) continue;
    const m = rule.match(/^((?:Mo|Tu|We|Th|Fr|Sa|Su)(?:-(?:Mo|Tu|We|Th|Fr|Sa|Su))?(?:,(?:Mo|Tu|We|Th|Fr|Sa|Su)(?:-(?:Mo|Tu|We|Th|Fr|Sa|Su))?)*)?\s*(.*)$/);
    if (!m) return null;
    const days = [];
    if (!m[1]) days.push(0, 1, 2, 3, 4, 5, 6);
    else for (const part of m[1].split(',')) {
      const [a, b] = part.split('-').map(d => OSM_DAYS.indexOf(d));
      if (b === undefined) days.push(a);
      else for (let i = a; ; i = (i + 1) % 7) { days.push(i); if (i === b) break; }
    }
    const times = m[2].trim();
    const ranges = [];
    if (!/^(off|closed)$/i.test(times)) {
      for (const t of times.split(',')) {
        const tm = t.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\+?$/);
        if (!tm) return null;
        const a = +tm[1] * 60 + +tm[2];
        let b = +tm[3] * 60 + +tm[4];
        if (b <= a) b += 1440;
        ranges.push([a, b]);
      }
    }
    for (const d of days) week[d] = ranges;
    any = true;
  }
  if (!any) return null;
  const iv = [];
  week.forEach((r, d) => { for (const [a, b] of r || []) pushIv(iv, d * 1440 + a, d * 1440 + b); });
  return iv;
}
function googleHours(periods) {
  if (!Array.isArray(periods) || !periods.length) return null;
  const iv = [];
  for (const p of periods) {
    if (!p.open) continue;
    if (!p.close) return [[0, WEEK]];
    const s = ((p.open.day + 6) % 7) * 1440 + (p.open.hour || 0) * 60 + (p.open.minute || 0);
    let e = ((p.close.day + 6) % 7) * 1440 + (p.close.hour || 0) * 60 + (p.close.minute || 0);
    if (e <= s) e += WEEK;
    pushIv(iv, s, e);
  }
  return iv.length ? iv : null;
}
const G_PRICE = { PRICE_LEVEL_FREE: 1, PRICE_LEVEL_INEXPENSIVE: 1, PRICE_LEVEL_MODERATE: 2, PRICE_LEVEL_EXPENSIVE: 3, PRICE_LEVEL_VERY_EXPENSIVE: 4 };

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
  id: g.id, kind: g.kind, when: g.when || null, phase: g.phase, options: g.options, deadline: g.deadline || null, now: Date.now(),
  members: g.members.map(({ token, ...m }) => m)
});
function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
const uniq = (v, i, a) => a.indexOf(v) === i;
const str = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').trim().slice(0, n) : '';

function newMember(name) {
  return {
    id: rid(6), token: rid(24), name: name, area: 'Praha 1', loc: null, dist: 3, price: 0,
    cuisines: [], needs: [], done: false, in: false, votes: [], voted: false
  };
}
function cleanName(v) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20) : '';
}
function applyFields(m, b) {
  const n = cleanName(b.name);
  if (typeof b.name === 'string' && n) m.name = n;
  if (AREAS.includes(b.area)) m.area = b.area;
  if ([1, 2, 3, 5, 8].includes(b.dist)) m.dist = b.dist;
  if (Array.isArray(b.cuisines)) m.cuisines = b.cuisines.filter(c => CUISINES.includes(c)).filter(uniq);
  if (Array.isArray(b.needs)) m.needs = b.needs.filter(x => NEEDS.includes(x)).filter(uniq);
  if (typeof b.done === 'boolean') m.done = b.done;
  if ([0, 1, 2, 3].includes(b.price)) m.price = b.price;
  if (b.loc === null) m.loc = null;
  else if (b.loc && typeof b.loc === 'object') {
    const lat = +b.loc.lat, lng = +b.loc.lng;
    if (!inPrague(lat, lng)) throw fail(400, 'Poloha je mimo Prahu');
    m.loc = { lat: Math.round(lat * 1000) / 1000, lng: Math.round(lng * 1000) / 1000 }; // zaokrouhleno na cca 100 m
  }
}
function cleanOption(o) {
  if (!o || typeof o !== 'object') return null;
  const id = str(String(o.id == null ? '' : o.id), 300);
  const lat = +o.lat, lng = +o.lng;
  if (!id || !isFinite(lat) || !isFinite(lng)) return null;
  const url = str(o.url, 500), web = str(o.web, 200);
  return {
    id, name: str(o.name, 80) || 'Podnik', lat, lng,
    street: str(o.street, 80), hours: str(o.hours, 90),
    cat: Array.isArray(o.cat) ? o.cat.filter(c => CUISINES.includes(c)).slice(0, 5) : [],
    rating: typeof o.rating === 'number' && o.rating >= 0 && o.rating <= 5 ? Math.round(o.rating * 10) / 10 : null,
    count: Number.isInteger(o.count) && o.count >= 0 ? o.count : null,
    url: /^https:\/\/(www\.)?(google\.[a-z.]+\/maps|maps\.google\.[a-z.]+\/)/.test(url) ? url : '',
    web: /^https?:\/\//.test(web) ? web : '',
    badges: Array.isArray(o.badges) ? o.badges.filter(x => typeof x === 'string').slice(0, 6).map(x => str(x, 60)) : [],
    dist: typeof o.dist === 'number' && isFinite(o.dist) ? Math.round(o.dist * 10) / 10 : null,
    dists: str(o.dists, 200),
    price: [1, 2, 3, 4].includes(o.price) ? o.price : null
  };
}
/* hlasování skončí, když vyprší čas */
function checkDeadline(g) {
  if (g.phase === 'vote' && g.deadline && Date.now() >= g.deadline) { g.phase = 'done'; touch(g); }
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
function sendJsonMaybeGzip(req, res, json, gz, cache) {
  const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Accept-Encoding',
    ...(gzip ? { 'Content-Encoding': 'gzip' } : {})
  });
  res.end(gzip ? (gz || zlib.gzipSync(json)) : json);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0, tooBig = false; const chunks = [];
    req.on('data', c => {
      if (tooBig) return;
      size += c.length;
      if (size > 20480) { tooBig = true; chunks.length = 0; reject(Object.assign(new Error('Příliš velký požadavek'), { status: 413 })); return; }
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

/* ---------- podniky z OpenStreetMap (zdarma, bez klíče) ---------- */
const PLACES_FILE = process.env.PLACES_FILE || path.join(__dirname, 'places-cache.json');
const PLACES_TTL = 24 * 3600 * 1000;
const BBOX = '49.94,14.22,50.18,14.71'; // Praha
const OVERPASS = process.env.OVERPASS_URL
  ? [process.env.OVERPASS_URL]
  : [
      'https://overpass-api.de/api/interpreter',
      'https://overpass.private.coffee/api/interpreter',
      'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter'
    ];
const KIND_OF = { restaurant: 'jidlo', fast_food: 'jidlo', cafe: 'kava', pub: 'pivo', bar: 'pivo', biergarten: 'pivo' };
let osmCache = null;   // { fetched, json, gz }
let osmLoading = null;

function setOsm(list, fetched) {
  const json = JSON.stringify({ source: 'osm', fetched, places: list });
  osmCache = { fetched, json: Buffer.from(json), gz: zlib.gzipSync(json) };
}
try { const c = JSON.parse(fs.readFileSync(PLACES_FILE, 'utf8')); if (c.version === 3) setOsm(c.places, c.fetched); } catch (e) {}

function dietValue(v) {
  if (v === 'only') return 'only';
  if (v === 'yes' || v === 'limited') return 'yes';
  if (v === 'no') return 'no';
  return null;
}
function convertOsm(el) {
  const t = el.tags || {};
  const kind = KIND_OF[t.amenity];
  if (!kind || !t.name) return null;
  const lat = el.lat != null ? el.lat : el.center && el.center.lat;
  const lng = el.lon != null ? el.lon : el.center && el.center.lon;
  if (lat == null || lng == null) return null;
  const cu = (t.cuisine || '').toLowerCase();
  const cat = CUISINES.filter(c => CUISINE_DEF[c].osm.test(cu));
  const acc = {};
  const pairs = [['vegetarian', 'diet:vegetarian'], ['vegan', 'diet:vegan'], ['gluten', 'diet:gluten_free'], ['lactose', 'diet:lactose_free']];
  for (const [k, tag] of pairs) { const v = dietValue(t[tag]); if (v) acc[k] = v; }
  if ((acc.vegetarian === 'only' || acc.vegan === 'only') && !cat.includes('Vegetariánská')) cat.push('Vegetariánská');
  const street = [t['addr:street'] || t['addr:place'], t['addr:housenumber'] || t['addr:conscriptionnumber']].filter(Boolean).join(' ');
  const web = t.website || t['contact:website'] || '';
  return {
    id: 'o' + el.type[0] + el.id, name: String(t.name).slice(0, 60), kind, cat,
    lat: +(+lat).toFixed(5), lng: +(+lng).toFixed(5), street: street.slice(0, 60),
    hours: (t.opening_hours || '').slice(0, 80), iv: parseOsmHours(t.opening_hours),
    web: /^https?:\/\//.test(web) ? web.slice(0, 200) : '', acc
  };
}
async function fetchOsm() {
  const q = `[out:json][timeout:120];nwr["amenity"~"^(restaurant|fast_food|cafe|pub|bar|biergarten)$"]["name"](${BBOX});out center tags;`;
  let lastErr;
  for (const url of OVERPASS) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'KamZajdem/0.3 (skolni projekt)' },
        body: 'data=' + encodeURIComponent(q),
        signal: AbortSignal.timeout(150000)
      });
      const text = await r.text();
      if (!r.ok || text.trimStart()[0] !== '{') throw new Error('odpověď ' + r.status + ': ' + text.replace(/\s+/g, ' ').slice(0, 160));
      const d = JSON.parse(text);
      const list = (d.elements || []).map(convertOsm).filter(Boolean);
      if (list.length < 50) throw new Error('Přišlo jen ' + list.length + ' podniků');
      const fetched = Date.now();
      setOsm(list, fetched);
      fs.writeFile(PLACES_FILE, JSON.stringify({ version: 3, fetched, places: list }), () => {});
      console.log(`Načteno ${list.length} podniků z OpenStreetMap`);
      return;
    } catch (e) {
      lastErr = e;
      console.error('Načítání podniků selhalo:', url, e.message, e.cause ? '(' + (e.cause.code || e.cause.message) + ')' : '');
    }
  }
  throw lastErr;
}
let osmRetry = null, osmRetryDelay = 30000;
function ensureOsm() {
  const fresh = osmCache && Date.now() - osmCache.fetched < PLACES_TTL;
  if (!fresh && !osmLoading) {
    osmLoading = fetchOsm()
      .then(() => { osmRetryDelay = 30000; })
      .catch(() => {
        // nepovedlo se: zkusíme to znovu sami za chvíli (30 s, 1 min, 2 min … max 10 min)
        if (!osmRetry) {
          console.log(`Zkusím podniky načíst znovu za ${Math.round(osmRetryDelay / 1000)} s`);
          osmRetry = setTimeout(() => { osmRetry = null; ensureOsm(); }, osmRetryDelay);
          osmRetry.unref();
          osmRetryDelay = Math.min(osmRetryDelay * 2, 600000);
        }
      })
      .finally(() => { osmLoading = null; });
  }
  return osmCache ? Promise.resolve() : osmLoading;
}

/* ---------- podniky z Google Maps (potřebuje klíč GOOGLE_PLACES_KEY) ---------- */
const G_BASE = process.env.GOOGLE_PLACES_URL || 'https://places.googleapis.com/v1/places:';
const G_FIELDS = 'places.id,places.displayName,places.location,places.rating,places.userRatingCount,places.shortFormattedAddress,places.googleMapsUri,places.types,places.websiteUri,places.servesVegetarianFood,places.currentOpeningHours.openNow,places.regularOpeningHours.periods,places.priceLevel,places.businessStatus';
const G_KIND_TYPES = { jidlo: ['restaurant'], kava: ['cafe', 'coffee_shop'], pivo: ['bar', 'pub'] };
const gCache = new Map(); // krátkodobá paměť, ať se neplatí za stejné hledání pořád dokola
const G_CACHE_MS = 15 * 60 * 1000;

async function gRequest(method, body) {
  const key = method + JSON.stringify(body);
  const hit = gCache.get(key);
  if (hit && Date.now() - hit.t < G_CACHE_MS) return hit.data;
  const r = await fetch(G_BASE + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': GOOGLE_KEY, 'X-Goog-FieldMask': G_FIELDS },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google odpověděl ' + r.status + ': ' + (data.error && data.error.message || ''));
  if (gCache.size > 500) gCache.clear();
  gCache.set(key, { t: Date.now(), data });
  return data;
}
function convertGoogle(p, kind, cuisine) {
  if (!p || !p.id || !p.location || !p.displayName) return null;
  if (p.businessStatus && p.businessStatus !== 'OPERATIONAL') return null;
  const types = p.types || [];
  const cat = CUISINES.filter(c => CUISINE_DEF[c].g.some(t => types.includes(t)));
  if (cuisine && !cat.includes(cuisine)) cat.push(cuisine);
  const acc = {};
  if (p.servesVegetarianFood === true) acc.vegetarian = 'yes';
  return {
    id: 'g' + p.id, name: String(p.displayName.text || '').slice(0, 60), kind, cat,
    lat: p.location.latitude, lng: p.location.longitude,
    street: (p.shortFormattedAddress || '').slice(0, 80),
    hours: '',
    web: /^https?:\/\//.test(p.websiteUri || '') ? p.websiteUri.slice(0, 200) : '',
    url: p.googleMapsUri || '',
    rating: typeof p.rating === 'number' ? p.rating : null,
    count: Number.isInteger(p.userRatingCount) ? p.userRatingCount : null,
    iv: googleHours(p.regularOpeningHours && p.regularOpeningHours.periods),
    price: G_PRICE[p.priceLevel] || null,
    acc
  };
}
async function googlePlaces(q) {
  const circle = { center: { latitude: q.lat, longitude: q.lng }, radius: q.radius };
  const kinds = q.kind === 'any' ? ['jidlo', 'kava', 'pivo'] : [q.kind];
  const jobs = kinds.map(k => gRequest('searchNearby', {
    includedTypes: G_KIND_TYPES[k], maxResultCount: 20, rankPreference: 'POPULARITY', languageCode: 'cs',
    locationRestriction: { circle }
  }).then(r => ({ r, kind: k })));
  if (q.kind === 'jidlo' || q.kind === 'any') {
    for (const c of q.cuisines) jobs.push(gRequest('searchText', {
      textQuery: CUISINE_DEF[c].q + ' Praha', pageSize: 20, languageCode: 'cs', locationBias: { circle }
    }).then(r => ({ r, kind: 'jidlo', cuisine: c })));
  }
  const results = await Promise.allSettled(jobs);
  const map = new Map();
  for (const x of results) {
    if (x.status !== 'fulfilled') { console.error('Google:', x.reason.message); continue; }
    for (const p of x.value.r.places || []) {
      const conv = convertGoogle(p, x.value.kind, x.value.cuisine);
      if (!conv) continue;
      const prev = map.get(conv.id);
      if (prev) { for (const c of conv.cat) if (!prev.cat.includes(c)) prev.cat.push(c); }
      else map.set(conv.id, conv);
    }
  }
  if (!map.size && results.every(x => x.status === 'rejected')) throw results[0].reason;
  return [...map.values()];
}

function auth(g, req) {
  const m = g.members.find(x => sameToken(x.token, req.headers['x-token']));
  if (!m) throw fail(403, 'Chybí oprávnění');
  return m;
}
function touch(g) { g.updated = Date.now(); persist(); }

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api','groups',id,...]
  const method = req.method;

  if (parts[1] === 'places' && parts.length === 2 && method === 'GET') {
    if (GOOGLE_KEY) {
      const sp = url.searchParams;
      const lat = +sp.get('lat'), lng = +sp.get('lng'), radius = +sp.get('radius');
      const kind = KINDS.includes(sp.get('kind')) ? sp.get('kind') : 'any';
      const cuisines = (sp.get('cuisines') || '').split(',').filter(c => CUISINES.includes(c)).filter(uniq).slice(0, 4);
      if (lat >= 49.9 && lat <= 50.25 && lng >= 14.1 && lng <= 14.8 && radius >= 500 && radius <= 10000) {
        try {
          const places = await googlePlaces({ lat, lng, radius: Math.round(radius), kind, cuisines });
          const json = JSON.stringify({ source: 'google', places });
          return sendJsonMaybeGzip(req, res, json, null, 'no-store');
        } catch (e) { console.error('Google selhal, používám OpenStreetMap:', e.message); }
      }
    }
    await ensureOsm();
    if (!osmCache) throw fail(503, 'Podniky se teď nepodařilo načíst');
    return sendJsonMaybeGzip(req, res, osmCache.json, osmCache.gz, 'public, max-age=3600');
  }

  if (parts[1] === 'map' && parts.length === 2 && method === 'GET') {
    if (!GOOGLE_KEY) throw fail(404, 'Mapa není k dispozici');
    const pts = (s, max) => (s || '').split(';').filter(Boolean).slice(0, max).map(x => x.split(',').map(Number))
      .filter(([a, b]) => inPrague(a, b)).map(([a, b]) => a.toFixed(5) + ',' + b.toFixed(5));
    const places = pts(url.searchParams.get('p'), MAX_OPTIONS);
    const people = pts(url.searchParams.get('m'), MAX_MEMBERS);
    if (!places.length) throw fail(400, 'Chybí místa');
    const q = new URLSearchParams({ size: '640x360', scale: '2', language: 'cs', key: GOOGLE_KEY });
    places.forEach((pt, i) => q.append('markers', `color:0x7A1F3D|label:${i + 1}|${pt}`));
    if (people.length) q.append('markers', 'size:small|color:0x2B6CB0|' + people.join('|'));
    const key = q.toString();
    let hit = gCache.get('map' + key);
    if (!hit || Date.now() - hit.t > G_CACHE_MS) {
      const r = await fetch((process.env.GOOGLE_STATIC_URL || 'https://maps.googleapis.com/maps/api/staticmap') + '?' + key, { signal: AbortSignal.timeout(15000) });
      const type = r.headers.get('content-type') || '';
      if (!r.ok || !type.startsWith('image/')) { console.error('Mapa Google selhala:', r.status); throw fail(502, 'Mapa se nenačetla'); }
      hit = { t: Date.now(), data: Buffer.from(await r.arrayBuffer()), type };
      gCache.set('map' + key, hit);
    }
    res.writeHead(200, { 'Content-Type': hit.type, 'Cache-Control': 'private, max-age=900', 'X-Content-Type-Options': 'nosniff' });
    return res.end(hit.data);
  }

  if (parts[1] === 'groups' && parts.length === 2 && method === 'POST') {
    const b = await readBody(req);
    const name = cleanName(b.name);
    if (!name) throw fail(400, 'Zadejte jméno');
    if (Object.keys(groups).length >= MAX_GROUPS) throw fail(503, 'Server je plný, zkuste to později');
    let id; do { id = rid(6); } while (groups[id]);
    const m = newMember(name);
    groups[id] = {
      id, kind: KINDS.includes(b.kind) ? b.kind : 'any', when: null, phase: 'collect', options: [], deadline: null,
      members: [m], created: Date.now(), updated: Date.now()
    };
    persist();
    return send(res, 201, { id, member: { id: m.id, token: m.token } });
  }

  const g = groups[parts[2]];
  if (parts[1] !== 'groups' || !g) throw fail(404, 'Skupina neexistuje');
  const sub = parts[3];
  checkDeadline(g);

  if (!sub && method === 'GET') return send(res, 200, publicGroup(g));

  if (!sub && method === 'PUT') {
    auth(g, req);
    const b = await readBody(req);
    if (g.phase !== 'collect') throw fail(409, 'Teď to nejde změnit');
    if (KINDS.includes(b.kind)) g.kind = b.kind;
    if (b.when === null) g.when = null;
    else if (typeof b.when === 'number') {
      if (b.when < Date.now() - 3600 * 1000 || b.when > Date.now() + 8 * 24 * 3600 * 1000) throw fail(400, 'Vyberte čas v nejbližších dnech');
      g.when = b.when;
    }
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
      const opts = Array.isArray(b.options) ? b.options.map(cleanOption).filter(Boolean) : [];
      const seen = new Set();
      const unique = opts.filter(o => !seen.has(o.id) && seen.add(o.id)).slice(0, MAX_OPTIONS);
      if (!unique.length || !g.members.some(m => m.done)) throw fail(400, 'Není o čem hlasovat');
      const minutes = VOTE_MINUTES.includes(b.minutes) ? b.minutes : 2;
      g.options = unique;
      g.deadline = Date.now() + minutes * 60 * 1000;
      for (const m of g.members) { m.in = m.done; m.votes = []; m.voted = false; }
      g.phase = 'vote';
    } else if (b.phase === 'done') {
      if (g.phase !== 'vote') throw fail(409, 'Hlasování neběží');
      g.phase = 'done';
    } else if (b.phase === 'collect') {
      g.phase = 'collect'; g.options = []; g.deadline = null;
      for (const m of g.members) { m.in = false; m.votes = []; m.voted = false; }
    } else throw fail(400, 'Neplatná fáze');
    touch(g);
    return send(res, 200, publicGroup(g));
  }

  if (sub === 'vote' && method === 'POST') {
    const me = auth(g, req);
    const b = await readBody(req);
    if (g.phase !== 'vote') throw fail(409, 'Hlasování už skončilo');
    if (!me.in) throw fail(403, 'Do tohoto kola ses nezapojil(a)');
    if (!Array.isArray(me.votes)) me.votes = [];
    if (b.placeId != null) {
      const id = String(b.placeId);
      if (!g.options.some(o => o.id === id)) throw fail(400, 'Neplatná volba');
      const i = me.votes.indexOf(id);
      if (i < 0) me.votes.push(id); else me.votes.splice(i, 1);
    }
    if (typeof b.confirm === 'boolean') me.voted = b.confirm && me.votes.length > 0;
    if (!me.votes.length) me.voted = false;
    if (g.members.filter(m => m.in).every(m => m.voted)) g.phase = 'done';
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
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; frame-ancestors 'none'"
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
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`KamZajdem běží na http://localhost:${PORT}`);
    console.log(GOOGLE_KEY ? 'Podniky: Google Maps (záloha OpenStreetMap)' : 'Podniky: OpenStreetMap (Google klíč není nastavený)');
  });
  ensureOsm();
}
module.exports = server;
