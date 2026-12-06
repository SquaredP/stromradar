// Live-Schnappschuss für das Stromradar.
//  1. Energy-Charts (Fraunhofer ISE, CC BY 4.0): Strommix, Last, Grenzflüsse, Strompreis, Netzfrequenz für Deutschland
//  2. Optional ENTSO-E Transparency (Umgebungsvariable ENTSOE_TOKEN): Strommix, Last und Grenzflüsse aller Länder
//     sowie Erzeugung je Kraftwerksblock ab 100 MW, jeweils Stundenwerte der letzten 24 h
//
// Aufruf:  node tools/live.mjs [ziel.json] [einheiten.json] [kraftwerke-link.json]
// Energy-Charts erlaubt nur 2 Abfragen pro Minute, deshalb liegen zwischen den Abfragen gut 30 s.
// Fällt ein Teil aus, übernimmt das Skript diesen Teil aus dem zuletzt veröffentlichten Stand (PAGES_URL).
import { readFile, writeFile } from 'node:fs/promises';

const [, , outArg, unitsArg, plantsArg] = process.argv;
const OUT = outArg || 'data/live.json', OUT_UNITS = unitsArg || 'data/units.json', PLANTS = plantsArg || 'data/plants/link.json';
const EC = 'https://api.energy-charts.info';
const PAGES = (process.env.PAGES_URL || 'https://squaredp.github.io/stromradar/').replace(/\/?$/, '/');
const TOKEN = (process.env.ENTSOE_TOKEN || '').trim();
const GAP = 31000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const UA = { 'user-agent': 'stromradar (github.com/SquaredP/stromradar)' };

let lastEC = 0;
async function ec(path) {
  for (let k = 0; k < 3; k++) {
    const wait = lastEC + GAP - Date.now(); if (wait > 0) await sleep(wait);
    lastEC = Date.now();
    try {
      const r = await fetch(EC + path, { headers: { accept: 'application/json', ...UA } });
      if (r.status === 429) { console.warn('Energy-Charts 429', path); await sleep(65000); continue; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { console.warn('Energy-Charts', path, e.message); if (k === 2) throw e; }
  }
  throw new Error('Energy-Charts: zu viele Anfragen');
}
/* v2 hüllt die Daten in ein „data“-Objekt; v1 nicht. Beides annehmen. */
const unwrap = j => (j && j.data && !Array.isArray(j.data) && (j.data.unix_seconds || j.data.production_types || j.data.countries)) ? j.data : j;
const nums = a => (a || []).map(v => typeof v === 'number' && isFinite(v) ? Math.round(v * 10) / 10 : null);

async function mix() {
  const j = unwrap(await ec('/public_power?country=de'));
  if (!Array.isArray(j.unix_seconds) || !Array.isArray(j.production_types)) throw new Error('public_power: unbekanntes Format');
  const s = {};
  for (const p of j.production_types) if (p && p.name) s[p.name] = nums(p.data);
  return { t: j.unix_seconds, s };
}
async function flows(mixPart) {
  const j = unwrap(await ec('/cbpf?country=de'));
  const list = j.countries || j.production_types;
  if (!Array.isArray(j.unix_seconds) || !Array.isArray(list)) throw new Error('cbpf: unbekanntes Format');
  const c = {};
  for (const x of list) if (x && x.name && !/^sum$/i.test(x.name)) c[x.name] = nums(x.data);
  // Einheit: Energy-Charts liefert Grenzflüsse je nach Version in GW oder MW. Grenzflüsse liegen bei bis zu ~6 GW.
  let mx = 0; for (const a of Object.values(c)) for (const v of a) if (v != null) mx = Math.max(mx, Math.abs(v));
  const f = mx > 0 && mx < 100 ? 1000 : 1;
  if (f !== 1) for (const k in c) c[k] = c[k].map(v => v == null ? null : Math.round(v * f));
  // Vorzeichen: Die Seite rechnet Import positiv. Abgleich mit „Cross border electricity trading“ aus public_power,
  // das als Erzeugungsart mitläuft (Import positiv). Läuft die Summe der Grenzflüsse gegenläufig, Vorzeichen drehen.
  let sign = 1;
  const trade = mixPart && Object.entries(mixPart.s).find(([k]) => /cross.?border/i.test(k));
  if (trade) {
    const at = new Map(mixPart.t.map((t, i) => [t, trade[1][i]]));
    let dot = 0;
    j.unix_seconds.forEach((t, i) => {
      const tv = at.get(t); if (tv == null) return;
      let sum = 0; for (const a of Object.values(c)) sum += a[i] || 0;
      dot += sum * tv;
    });
    if (dot < 0) sign = -1;
  }
  if (sign < 0) for (const k in c) c[k] = c[k].map(v => v == null ? null : -v);
  return { t: j.unix_seconds, c, unit: 'MW', importPositive: true, signFlipped: sign < 0 };
}
async function price() {
  const j = unwrap(await ec('/price?bzn=DE-LU'));
  if (!Array.isArray(j.unix_seconds) || !Array.isArray(j.price)) throw new Error('price: unbekanntes Format');
  const lic = String(j.license_info || j.license || '');
  // Nur weitergeben, wenn frei lizenziert (SMARD / CC BY). EPEX-Preise dürfen nicht weiterverbreitet werden.
  if (lic && !/CC\s*BY|smard|bundesnetzagentur/i.test(lic)) throw new Error('price: Lizenz erlaubt keine Weitergabe (' + lic + ')');
  return { t: j.unix_seconds, v: nums(j.price), unit: j.unit || 'EUR/MWh', license: lic };
}
async function freq() {
  const end = Math.floor(Date.now() / 1000), start = end - 3600;
  const j = unwrap(await ec(`/frequency?region=DE-Freiburg&start=${start}&end=${end}`));
  if (!Array.isArray(j.data)) throw new Error('frequency: unbekanntes Format');
  const t = j.unix_seconds || [], d = j.data;
  // auf 10-Sekunden-Mittel verdichten, Minimum und Maximum der Stunde behalten
  const out = [], step = 10; let min = Infinity, max = -Infinity, last = null, lastT = null;
  for (let i = 0; i < d.length; i++) {
    const v = d[i], ts = t[i] ?? (start + i); if (typeof v !== 'number') continue;
    const hz = v > 1000 ? v / 1000 : v;               // mHz oder Hz
    min = Math.min(min, hz); max = Math.max(max, hz); last = hz; lastT = ts;
    const b = Math.floor((ts - start) / step);
    (out[b] ||= []).push(hz);
  }
  if (last == null) throw new Error('frequency: keine Werte');
  const v = Array.from({ length: Math.ceil(3600 / step) }, (_, i) => out[i] ? Math.round(out[i].reduce((a, b) => a + b, 0) / out[i].length * 1000) / 1000 : null);
  return { t0: start, step, v, min: +min.toFixed(3), max: +max.toFixed(3), last: +last.toFixed(3), lastT };
}

/* ---------- ENTSO-E Transparency (optional, Secret ENTSOE_TOKEN) ---------- */
// Länder-Kennungen (EIC); Deutschland als Land, für Blockdaten die vier Regelzonen.
const CTY = { AL: '10YAL-KESH-----5', AT: '10YAT-APG------L', BA: '10YBA-JPCC-----D', BE: '10YBE----------2', BG: '10YCA-BULGARIA-R', CH: '10YCH-SWISSGRIDZ',
  CZ: '10YCZ-CEPS-----N', DE: '10Y1001A1001A83F', DK: '10Y1001A1001A65H', EE: '10Y1001A1001A39I', ES: '10YES-REE------0', FI: '10YFI-1--------U',
  FR: '10YFR-RTE------C', GB: '10YGB----------A', GR: '10YGR-HTSO-----Y', HR: '10YHR-HEP------M', HU: '10YHU-MAVIR----U', IE: '10YIE-1001A00010',
  IT: '10YIT-GRTN-----B', LT: '10YLT-1001A0008Q', LU: '10YLU-CEGEDEL-NQ', LV: '10YLV-1001A00074', ME: '10YCS-CG-TSO---S', MK: '10YMK-MEPSO----8',
  NL: '10YNL----------L', NO: '10YNO-0--------C', PL: '10YPL-AREA-----S', PT: '10YPT-REN------W', RO: '10YRO-TEL------P', RS: '10YCS-SERBIATSOV',
  SE: '10YSE-1--------K', SI: '10YSI-ELES-----O', SK: '10YSK-SEPS-----K' };
const DE_AREAS = ['10YDE-RWENET---I', '10YDE-EON------1', '10YDE-ENBW-----N', '10YDE-VE-------2'];
/* Nachbarn (jede Grenze einmal); Flüsse werden in beide Richtungen abgefragt */
const BORDERS = ['AT-CH', 'AT-CZ', 'AT-DE', 'AT-HU', 'AT-IT', 'AT-SI', 'BE-FR', 'BE-LU', 'BE-NL', 'BE-DE', 'BE-GB', 'BG-GR', 'BG-MK', 'BG-RO', 'BG-RS',
  'CH-DE', 'CH-FR', 'CH-IT', 'CZ-DE', 'CZ-PL', 'CZ-SK', 'DE-DK', 'DE-FR', 'DE-LU', 'DE-NL', 'DE-PL', 'DE-SE', 'DE-NO', 'DK-NO', 'DK-SE', 'DK-NL', 'DK-GB',
  'EE-FI', 'EE-LV', 'ES-FR', 'ES-PT', 'FI-NO', 'FI-SE', 'FR-IT', 'FR-GB', 'GB-NL', 'GB-NO', 'GB-IE', 'GR-AL', 'GR-IT', 'GR-MK', 'HR-BA', 'HR-HU', 'HR-RS',
  'HR-SI', 'HU-RO', 'HU-RS', 'HU-SK', 'HU-SI', 'IT-SI', 'IT-ME', 'LT-LV', 'LT-PL', 'LT-SE', 'ME-BA', 'ME-RS', 'ME-AL', 'MK-RS', 'MK-AL', 'NL-NO', 'NO-SE',
  'PL-SK', 'PL-SE', 'RO-RS', 'RS-BA', 'RS-AL'];
const PSR = { B01: 'bio', B02: 'braun', B03: 'stein', B04: 'gas', B05: 'stein', B06: 'oel', B07: 'oel', B08: 'sonst', B09: 'sonst', B10: 'pump', B11: 'wasser',
  B12: 'wasser', B13: 'wasser', B14: 'kern', B15: 'sonst', B16: 'solar', B17: 'muell', B18: 'windoff', B19: 'windon', B20: 'sonst', B25: 'batt' };
const ymdh = d => d.toISOString().replace(/[-:T]/g, '').slice(0, 12);
const tag = (s, n) => { const m = s.match(new RegExp('<' + n + '[^>]*>([^<]*)</' + n + '>')); return m ? m[1].trim() : null; };
const durMin = r => { const m = /PT(\d+)M/.exec(r || ''); const h = /PT(\d+)H/.exec(r || ''); return m ? +m[1] : h ? +h[1] * 60 : 60; };
/* Zeitreihen aus einem ENTSO-E-XML-Dokument: Kennung, Art, Verbrauch?, Punkte als [ms, Wert] */
function series(xml) {
  const out = [];
  for (const ts of xml.split('<TimeSeries>').slice(1)) {
    const psr = ts.split('<PowerSystemResources>')[1] || '';
    const pts = [];
    for (const per of ts.split('<Period>').slice(1)) {
      const start = Date.parse(tag(per, 'start')), res = durMin(tag(per, 'resolution'));
      for (const pt of per.split('<Point>').slice(1)) {
        const pos = +tag(pt, 'position'), q = +tag(pt, 'quantity');
        if (isFinite(pos) && isFinite(q)) pts.push([start + (pos - 1) * res * 60000, q]);
      }
    }
    out.push({ unit: psr ? tag(psr, 'mRID') : null, name: psr ? tag(psr, 'name') : null, psr: tag(ts, 'psrType'),
      cons: /outBiddingZone_Domain\.mRID/.test(ts) && !/inBiddingZone_Domain\.mRID/.test(ts), pts });
  }
  return out;
}
/* Punkte auf Stundenmittel der letzten n Stunden ab t0 verdichten */
function hourly(pts, t0, n) {
  const s = new Array(n).fill(0), c = new Array(n).fill(0);
  for (const [t, q] of pts) { const h = Math.floor((t - t0) / 3600000); if (h >= 0 && h < n) { s[h] += q; c[h]++; } }
  return s.map((v, i) => c[i] ? Math.round(v / c[i]) : null);
}
const addArr = (a, b, f = 1) => a.map((v, i) => v == null && b[i] == null ? null : (v || 0) + f * (b[i] || 0));
let lastEntsoe = 0;
async function entsoeGet(params) {
  const wait = lastEntsoe + 250 - Date.now(); if (wait > 0) await sleep(wait);
  lastEntsoe = Date.now();
  const url = 'https://web-api.tp.entsoe.eu/api?securityToken=' + encodeURIComponent(TOKEN) + '&' + new URLSearchParams(params);
  for (let k = 0; k < 2; k++) {
    try {
      const r = await fetch(url, { headers: UA }); const txt = await r.text();
      if (r.status === 429) { await sleep(10000); continue; }
      if (!r.ok) { const why = (tag(txt, 'text') || '').slice(0, 120); if (/No matching data/i.test(why)) return ''; throw new Error('HTTP ' + r.status + ' ' + why); }
      return txt;
    } catch (e) { if (k) throw e; await sleep(2000); }
  }
  return '';
}
const HOURS = 24;
const window24 = () => { const t0 = Math.floor(Date.now() / 3600000) * 3600000 - (HOURS - 1) * 3600000; return { t0, s: ymdh(new Date(t0)), e: ymdh(new Date(t0 + HOURS * 3600000)) }; };

/* Strommix (A75), Last (A65) und physikalische Flüsse (A11) für alle Länder, Stundenwerte der letzten 24 h */
async function europe() {
  const { t0, s, e } = window24();
  const c = {}, f = {}, fails = [];
  for (const [cc, eic] of Object.entries(CTY)) {
    try {
      const gen = {};
      for (const ts of series(await entsoeGet({ documentType: 'A75', processType: 'A16', in_Domain: eic, periodStart: s, periodEnd: e }))) {
        const k = PSR[ts.psr] || 'sonst', v = hourly(ts.pts, t0, HOURS);
        gen[k] = addArr(gen[k] || new Array(HOURS).fill(null), v, ts.cons ? -1 : 1);
      }
      const ld = series(await entsoeGet({ documentType: 'A65', processType: 'A16', outBiddingZone_Domain: eic, periodStart: s, periodEnd: e }));
      const load = ld.length ? hourly(ld.flatMap(x => x.pts), t0, HOURS) : null;
      if (Object.keys(gen).length || load) c[cc] = { gen, load };
    } catch (err) { fails.push(cc + ': ' + err.message); }
  }
  for (const b of BORDERS) {
    const [a, z] = b.split('-');
    try {
      const ab = series(await entsoeGet({ documentType: 'A11', in_Domain: CTY[z], out_Domain: CTY[a], periodStart: s, periodEnd: e }));
      const ba = series(await entsoeGet({ documentType: 'A11', in_Domain: CTY[a], out_Domain: CTY[z], periodStart: s, periodEnd: e }));
      if (!ab.length && !ba.length) continue;
      const v1 = hourly(ab.flatMap(x => x.pts), t0, HOURS), v2 = hourly(ba.flatMap(x => x.pts), t0, HOURS);
      f[a + '>' + z] = v1.map((v, i) => v == null && v2[i] == null ? null : (v || 0) - (v2[i] || 0));   // positiv: a → z
    } catch (err) { fails.push(b + ': ' + err.message); }
  }
  if (fails.length) console.warn('ENTSO-E Lücken:', fails.slice(0, 12).join(' · '), fails.length > 12 ? '…' : '');
  console.log(`ENTSO-E Europa: ${Object.keys(c).length} Länder, ${Object.keys(f).length} Grenzen`);
  if (!Object.keys(c).length) throw new Error('ENTSO-E: keine Länderdaten');
  return { t0: t0 / 1000, step: 3600, c, f };
}

const normName = s => String(s || '').normalize('NFD').toLowerCase().replace(/[̀-ͯ]/g, '')
  .replace(/ß/g, 'ss')
  .replace(/\b(kraftwerk|heizkraftwerk|kw|hkw|gkw|psw|pumpspeicherwerk|pumpspeicherkraftwerk|block|bl|unit|gud|ccgt|ocgt|kwk|kkw|gmbh|ag|co|kg|nord|sud|west|ost|mitte|stadtwerke|energie|power|plant|gasturbine|turbine|dampf|anlage|park|werk|centrale|central|centrale|station|cnpe|tg|tv|cc)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
/* ENTSO-E-Blöcke Kraftwerken zuordnen: zuerst über die EIC aus powerplantmatching, sonst über den Namen im selben Land */
function linkUnits(units, plants) {
  const byEic = new Map(), byWord = new Map();
  for (const p of plants) {   // link.json: [id, Name, Typ, MW, EIC|…, Land]
    for (const e of String(p[4] || '').split('|').filter(Boolean)) byEic.set(e, p[0]);
    for (const w of normName(p[1]).split(' ').filter(w => w.length >= 4 && !/^\d+$/.test(w))) {
      const k = p[5] + ':' + w; if (!byWord.has(k)) byWord.set(k, []); byWord.get(k).push(p);
    }
  }
  const link = {};
  let viaEic = 0, viaName = 0;
  for (const [eic, u] of Object.entries(units)) {
    let pid = byEic.get(eic);
    if (pid) viaEic++;
    else {
      const words = normName(u.n).split(' ').filter(w => w.length >= 4 && !/^\d+$/.test(w));
      const cand = words.flatMap(w => byWord.get(u.cc + ':' + w) || []);
      if (cand.length) { cand.sort((a, b) => b[3] - a[3]); pid = cand[0][0]; viaName++; }
    }
    if (pid) (link[pid] ||= []).push(eic);
  }
  console.log(`ENTSO-E Blöcke: ${Object.keys(units).length}, ${viaEic} über EIC, ${viaName} über Namen zugeordnet`);
  return link;
}
/* Erzeugung je Block ab 100 MW (Art. 16.1.A, A73), letzte 24 h als Stundenwerte */
async function units() {
  const { t0, s, e } = window24();
  const u = {};
  const domains = Object.entries(CTY).flatMap(([cc, eic]) => cc === 'DE' ? DE_AREAS.map(a => [cc, a]) : [[cc, eic]]);
  for (const [cc, dom] of domains) {
    try {
      for (const ts of series(await entsoeGet({ documentType: 'A73', processType: 'A16', in_Domain: dom, periodStart: s, periodEnd: e }))) {
        if (!ts.unit) continue;
        const v = hourly(ts.pts, t0, HOURS), x = u[ts.unit] ||= { n: ts.name, cc, ty: PSR[ts.psr] || 'sonst', v: new Array(HOURS).fill(null) };
        x.v = addArr(x.v, v, ts.cons ? -1 : 1);
      }
    } catch (err) { console.warn('ENTSO-E Blöcke', cc, err.message); }
  }
  for (const k in u) if (!u[k].v.some(v => v != null)) delete u[k];
  if (!Object.keys(u).length) throw new Error('ENTSO-E: keine Blockdaten');
  let plants = [];
  try { plants = JSON.parse(await readFile(PLANTS, 'utf8')); } catch (err) { console.warn('Kraftwerksliste fehlt:', err.message); }
  return { at: new Date().toISOString(), t0: t0 / 1000, step: 3600, u, link: linkUnits(u, plants) };
}

async function previous(name) {
  try { const r = await fetch(PAGES + 'data/' + name, { headers: UA }); return r.ok ? await r.json() : null; } catch (e) { return null; }
}

async function main() {
  const prev = await previous('live.json');
  const out = { at: new Date().toISOString(), src: 'Energy-Charts / Fraunhofer ISE (CC BY 4.0)', err: {} };
  const part = async (k, fn) => {
    try { out[k] = await fn(); out[k].at = new Date().toISOString(); }
    catch (e) { out.err[k] = e.message; if (prev && prev[k]) { out[k] = prev[k]; out[k].stale = true; } console.warn('Teil', k, 'fehlgeschlagen:', e.message); }
  };
  await part('mix', mix);
  await part('flows', () => flows(out.mix));
  await part('price', price);
  await part('freq', freq);
  if (TOKEN) await part('eu', europe);
  if (!out.mix && !out.freq && !out.eu) throw new Error('Weder Strommix noch Frequenz verfügbar');
  await writeFile(OUT, JSON.stringify(out));
  console.log('live.json:', Object.keys(out).filter(k => !['at', 'src', 'err'].includes(k)).join(', '), Object.keys(out.err).length ? 'Fehler: ' + JSON.stringify(out.err) : '');
  if (out.mix) console.log('Strommix-Reihen:', Object.keys(out.mix.s).join(' | '));
  if (out.flows) console.log('Grenzflüsse:', Object.keys(out.flows.c).join(' | '), out.flows.signFlipped ? '(Vorzeichen gedreht)' : '');

  if (TOKEN) {
    // Blockdaten einmal pro Stunde (Minute < 15), sonst den veröffentlichten Stand weitergeben
    const p = await previous('units.json');
    const due = !p || !p.u || !Object.keys(p.u).length || new Date().getUTCMinutes() < 15 || Date.now() - Date.parse(p.at || 0) > 75 * 60000;
    try { await writeFile(OUT_UNITS, JSON.stringify(due ? await units() : p)); }
    catch (e) { console.warn(e.message); await writeFile(OUT_UNITS, JSON.stringify(p || { u: {}, link: {} })); }
  } else {
    console.log('Kein ENTSOE_TOKEN: Erzeugung je Kraftwerk entfällt.');
    await writeFile(OUT_UNITS, JSON.stringify({ u: {}, link: {}, none: 'Kein ENTSO-E-Schlüssel eingerichtet' }));
  }
}
main().catch(e => { console.error(e); process.exit(1); });
