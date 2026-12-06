// Stromnetz in Europa (Freileitungen, Kabel, Umspannwerke ab 110 kV) aus OpenStreetMap über Overpass.
// © OpenStreetMap-Mitwirkende, ODbL.
//
// Aufruf:  node tools/build-grid.mjs [zielordner] [--only DE,FR] [--sample hoechst.json,110.json,uw.json]
// Das Skript fragt Overpass Land für Land ab und legt das Ergebnis je Land unter <ziel>/src/<LAND>.json ab.
// Länder, deren Stand jünger als MAX_AGE_DAYS ist, überspringt es; nach GRID_BUDGET_MIN Minuten hört es auf
// und setzt aus dem, was da ist, die Kacheln zusammen. So füllt sich Europa auch dann, wenn ein Lauf abbricht.
// Ergebnis:
//   <ziel>/overview.json          380/400 kV und HGÜ stark vereinfacht, für kleine Zoomstufen
//   <ziel>/e/<lat>_<lon>.json     Leitungen und Umspannwerke ab 220 kV, Kacheln 5° × 5° (ab Zoom 5)
//   <ziel>/h/<lat>_<lon>.json     Leitungen und Umspannwerke 110–150 kV, Kacheln 1° × 1° (ab Zoom 8)
//   <ziel>/meta.json              Kachellisten und Stand je Land
import { readFile, writeFile, mkdir, rm, readdir, stat } from 'node:fs/promises';

const args = process.argv.slice(2);
const OUT = args[0] && !args[0].startsWith('--') ? args[0] : 'data/grid';
const opt = k => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : null; };
const COUNTRIES = (opt('only') || 'DE,AT,CH,FR,BE,NL,LU,DK,PL,CZ,SK,HU,SI,HR,IT,ES,PT,GB,IE,NO,SE,FI,EE,LV,LT,RO,BG,GR,RS,BA,ME,MK,AL,XK').split(',');
const MAX_AGE = (+process.env.MAX_AGE_DAYS || 6) * 864e5;
const BUDGET = (+process.env.GRID_BUDGET_MIN || 80) * 60000;
const SERVERS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* Spannung als Liste in Volt: "380000;110000" → [380000,110000] */
const volts = s => String(s || '').split(/[;,]/).map(v => parseInt(v, 10)).filter(v => v >= 1000);
const area = cc => `area["ISO3166-1"="${cc}"][admin_level=2]->.a;`;
const Q = {
  ehv: cc => `[out:json][timeout:900][maxsize:1073741824];${area(cc)}(way["power"~"^(line|cable)$"]["voltage"~"(^|;)([2-9][0-9]{5}|[1-9][0-9]{6})(;|$)"](area.a););out tags geom qt;`,
  hv: cc => `[out:json][timeout:900][maxsize:1073741824];${area(cc)}(way["power"~"^(line|cable)$"]["voltage"~"(^|;)1[0-9]{5}(;|$)"](area.a););out tags geom qt;`,
  subs: cc => `[out:json][timeout:600];${area(cc)}(nwr["power"~"^(substation|converter)$"]["voltage"~"(^|;)([1-9][0-9]{5}|[1-9][0-9]{6})(;|$)"](area.a););out tags center qt;`
};

async function overpass(q) {
  let last;
  for (const url of SERVERS) {
    for (let k = 0; k < 2; k++) {
      try {
        const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'stromradar (github.com/SquaredP/stromradar)' } });
        if (!r.ok) throw new Error(url + ': HTTP ' + r.status);
        const j = await r.json();
        if (j.remark && /runtime error|out of memory|timed out/i.test(j.remark)) throw new Error(url + ': ' + j.remark);
        return j;
      } catch (e) { last = e; console.warn('  Overpass:', e.message); await sleep(30000); }
    }
  }
  throw last;
}

/* Douglas-Peucker in Grad (Länge mit cos(Breite) gestaucht); 0,0002° ≈ 20 m */
function simplify(pts, tol) {
  if (pts.length <= 2) return pts;
  const k = Math.cos(pts[0][0] * Math.PI / 180), keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [a, b] = st.pop();
    const ax = pts[a][1] * k, ay = pts[a][0], bx = pts[b][1] * k, by = pts[b][0];
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pts[i][1] * k, py = pts[i][0];
      let t = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0; t = Math.max(0, Math.min(1, t));
      const ex = ax + t * dx - px, ey = ay + t * dy - py, d = ex * ex + ey * ey;
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol * tol) { keep[bi] = 1; st.push([a, bi], [bi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}
const rnd = (v, d) => Math.round(v * 10 ** d) / 10 ** d;
/* Klasse: 380 (ab 300 kV, also 380/400 kV), 220 (200–299 kV), 110 (60–199 kV), dc (Hochspannungs-Gleichstrom) */
function cls(t) {
  const v = Math.max(0, ...volts(t.voltage));
  if (t.frequency === '0' || /\b(HGÜ|HVDC|HVDC-Leitung)\b|NordLink|BritNed|Baltic Cable|Kontek|Ultranet|SuedLink|SuedOstLink|NorNed|IFA|ElecLink|Viking Link|North Sea Link|COBRAcable|NemoLink|SAPEI|Estlink|NordBalt|SwePol|LitPol/i.test(t.name || '')) return 'dc';
  return v >= 300000 ? '380' : v >= 200000 ? '220' : v >= 60000 ? '110' : null;
}
const nz = v => v == null || v === '' ? undefined : v;
function line(w) {
  const t = w.tags || {}, c = cls(t);
  if (!c || !w.geometry || w.geometry.length < 2) return null;
  const pts = simplify(w.geometry.filter(Boolean).map(g => [g.lat, g.lon]), c === '110' ? 0.0003 : 0.0002);
  const vs = [...new Set(volts(t.voltage))].sort((a, b) => b - a).map(v => Math.round(v / 1000));
  // [Klasse, Kabel?, Koordinaten flach, Eigenschaften]
  return [c, t.power === 'cable' || t.location === 'underground' || t.location === 'underwater' ? 1 : 0, pts.flatMap(p => [rnd(p[0], 4), rnd(p[1], 4)]),
    { id: w.id, n: nz(t.name), op: nz(t.operator), kv: vs, ci: nz(t.circuits), ca: nz(t.cables), r: nz(t.ref) }];
}
function sub(e) {
  const t = e.tags || {}, lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
  if (lat == null) return null;
  const vs = [...new Set(volts(t.voltage))].sort((a, b) => b - a).map(v => Math.round(v / 1000));
  if (!vs.length || vs[0] < 60) return null;
  // [lat, lon, höchste kV, Eigenschaften]
  return [rnd(lat, 4), rnd(lon, 4), vs[0], { id: e.type[0] + e.id, n: nz(t.name), op: nz(t.operator), kv: vs, cv: t.power === 'converter' ? 1 : undefined }];
}

async function country(cc, sample) {
  const get = async (k, i) => sample ? JSON.parse(await readFile(sample[i], 'utf8')) : (await sleep(8000), overpass(Q[k](cc)));
  const t0 = Date.now();
  const ehvRaw = await get('ehv', 0), hvRaw = await get('hv', 1), subRaw = await get('subs', 2);
  const lines = [], seen = new Set();
  for (const w of [...(ehvRaw.elements || []), ...(hvRaw.elements || [])]) {
    if (seen.has(w.id)) continue; seen.add(w.id);
    const l = line(w); if (l) lines.push(l);
  }
  const subs = (subRaw.elements || []).map(sub).filter(Boolean);
  const nE = lines.filter(l => l[0] !== '110').length;
  console.log(`  ${cc}: ${nE} Leitungen ab 220 kV, ${lines.length - nE} mit 110–150 kV, ${subs.length} Umspannwerke (${Math.round((Date.now() - t0) / 1000)} s)`);
  if (!nE && !['LU', 'XK', 'ME', 'AL', 'MK'].includes(cc)) throw new Error(cc + ': keine Höchstspannungsleitungen, Antwort unvollständig?');
  return { at: new Date().toISOString(), lines, subs };
}

async function main() {
  const started = Date.now();
  await mkdir(OUT + '/src', { recursive: true });
  const sample = opt('sample') ? opt('sample').split(',') : null;
  for (const cc of COUNTRIES) {
    const f = OUT + '/src/' + cc + '.json';
    try { const s = await stat(f); if (!sample && Date.now() - s.mtimeMs < MAX_AGE) continue; } catch (e) { }
    if (Date.now() - started > BUDGET) { console.log('Zeitbudget erreicht, Rest beim nächsten Lauf.'); break; }
    try { await writeFile(f, JSON.stringify(await country(cc, sample))); }
    catch (e) { console.warn('  ' + cc + ' fehlgeschlagen, alter Stand bleibt:', e.message); }
  }
  // Zusammensetzen: doppelte Leitungen an Grenzen über die OSM-Kennung aussortieren
  const lines = new Map(), subs = new Map(), stand = {};
  for (const fn of (await readdir(OUT + '/src')).filter(f => f.endsWith('.json'))) {
    const j = JSON.parse(await readFile(OUT + '/src/' + fn, 'utf8'));
    stand[fn.slice(0, -5)] = j.at;
    for (const l of j.lines) lines.set(l[3].id, l);
    for (const s of j.subs) subs.set(s[3].id, s);
  }
  for (const d of ['e', 'h']) { await rm(OUT + '/' + d, { recursive: true, force: true }); await mkdir(OUT + '/' + d, { recursive: true }); }
  const E = new Map(), H = new Map(), overview = [];
  const put = (m, k, kind, x) => { if (!m.has(k)) m.set(k, { l: [], s: [] }); m.get(k)[kind].push(x); };
  for (const l of lines.values()) {
    const f = l[2], mid = Math.floor(f.length / 4) * 2, la = f[mid], lo = f[mid + 1];
    if (l[0] === '110') put(H, Math.floor(la) + '_' + Math.floor(lo), 'l', l);
    else put(E, Math.floor(la / 5) * 5 + '_' + Math.floor(lo / 5) * 5, 'l', l);
    if (l[0] === '380' || l[0] === 'dc') {
      const pts = []; for (let i = 0; i < f.length; i += 2) pts.push([f[i], f[i + 1]]);
      const s = simplify(pts, 0.008);
      overview.push([l[0], l[1], s.flatMap(p => [rnd(p[0], 3), rnd(p[1], 3)])]);
    }
  }
  for (const s of subs.values()) {
    if (s[2] >= 200) put(E, Math.floor(s[0] / 5) * 5 + '_' + Math.floor(s[1] / 5) * 5, 's', s);
    else put(H, Math.floor(s[0]) + '_' + Math.floor(s[1]), 's', s);
  }
  for (const [k, v] of E) await writeFile(OUT + '/e/' + k + '.json', JSON.stringify(v));
  for (const [k, v] of H) await writeFile(OUT + '/h/' + k + '.json', JSON.stringify(v));
  await writeFile(OUT + '/overview.json', JSON.stringify(overview));
  await writeFile(OUT + '/meta.json', JSON.stringify({ at: new Date().toISOString(), src: '© OpenStreetMap-Mitwirkende, ODbL', e: [...E.keys()].sort(), h: [...H.keys()].sort(), stand }));
  console.log(`Netz: ${lines.size} Leitungen, ${subs.size} Umspannwerke aus ${Object.keys(stand).length} Ländern; ${E.size} + ${H.size} Kacheln, Übersicht ${overview.length} Leitungen`);
  if (!lines.size) process.exit(1);
}
main().catch(e => { console.error(e); process.exit(1); });
