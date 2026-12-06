// Kraftwerke in Europa aus powerplantmatching (PyPSA, CC BY 4.0).
// Der Datensatz führt MaStR, ENTSO-E, OPSD, JRC, OSM u. a. zusammen und enthält
// Standort, Leistung, Energieträger, Inbetriebnahme und die ENTSO-E-Kennung (EIC) großer Blöcke.
//
// Aufruf:  node tools/build-plants.mjs [quelle.csv|""] [zielordner]
// Ohne Quelle lädt das Skript die aktuelle Datei von GitHub.
// Ergebnis:
//   <ziel>/big.json              alle aktiven Anlagen ab 100 MW (immer geladen)
//   <ziel>/m/<lat>_<lon>.json    Anlagen von 10 bis 100 MW in Kacheln zu 5° × 5° (ab Zoom 6)
//   <ziel>/t/<lat>_<lon>.json    Anlagen von 1 bis 10 MW in Kacheln zu 1° × 1° (ab Zoom 9; außerhalb Deutschlands kaum Einträge)
//   <ziel>/link.json             Anlagen ab 50 MW [id, Name, Typ, MW, EIC|…, Land, lat, lon]: Zuordnung der Live-Werte und Suche
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';

const SRC = 'https://raw.githubusercontent.com/PyPSA/powerplantmatching/master/powerplants.csv';
const [, , srcArg, outArg] = process.argv;
const OUT = outArg || 'data/plants';
const BIG_MW = 100, MID_MW = 10, MIN_MW = 1;
const YEAR = new Date().getUTCFullYear();

const CC = { Albania: 'AL', Austria: 'AT', 'Bosnia and Herzegovina': 'BA', Belgium: 'BE', Bulgaria: 'BG', Switzerland: 'CH', Cyprus: 'CY',
  Czechia: 'CZ', 'Czech Republic': 'CZ', Germany: 'DE', Denmark: 'DK', Estonia: 'EE', Spain: 'ES', Finland: 'FI', France: 'FR', 'United Kingdom': 'GB',
  Greece: 'GR', Croatia: 'HR', Hungary: 'HU', Ireland: 'IE', Iceland: 'IS', Italy: 'IT', Kosovo: 'XK', Lithuania: 'LT', Luxembourg: 'LU', Latvia: 'LV',
  Moldova: 'MD', Montenegro: 'ME', 'North Macedonia': 'MK', Malta: 'MT', Netherlands: 'NL', Norway: 'NO', Poland: 'PL', Portugal: 'PT', Romania: 'RO',
  Serbia: 'RS', Sweden: 'SE', Slovenia: 'SI', Slovakia: 'SK', Ukraine: 'UA' };

/* CSV mit Anführungszeichen (Feld projectID enthält Kommas) */
function* csvRows(text) {
  let i = 0, field = '', row = [], q = false;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i += 2; continue; } q = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"') { q = true; i++; continue; }
    if (c === ',') { row.push(field); field = ''; i++; continue; }
    if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = ''; yield row; row = []; i++; continue;
    }
    field += c; i++;
  }
  if (field || row.length) { row.push(field); yield row; }
}

/* Energieträger → Schlüssel der Seite (gleiche Schlüssel wie im Menü „Typen“) */
function typeOf(fuel, tech) {
  switch (fuel) {
    case 'Lignite': return 'braun';
    case 'Hard Coal': return 'stein';
    case 'Natural Gas': return 'gas';
    case 'Oil': return 'oel';
    case 'Nuclear': return 'kern';
    case 'Hydro': return tech === 'Pumped Storage' ? 'pump' : 'wasser';
    case 'Wind': return tech === 'Offshore' ? 'windoff' : 'windon';
    case 'Solar': return 'solar';
    case 'Biogas': case 'Solid Biomass': return 'bio';
    case 'Waste': return 'muell';
    case 'Battery': return 'batt';
    default: return 'sonst';
  }
}
const TECH = { 'CCGT': 'GuD', 'OCGT': 'Gasturbine', 'Steam Turbine': 'Dampfturbine', 'Combustion Engine': 'Verbrennungsmotor',
  'Run-Of-River': 'Laufwasser', 'Reservoir': 'Speicherwasser', 'Pumped Storage': 'Pumpspeicher', 'Onshore': 'an Land',
  'Offshore': 'auf See', 'PV': 'Photovoltaik', 'Li': 'Lithium-Ionen', 'Pb': 'Blei', 'NiCd': 'Nickel-Cadmium', 'NaS': 'Natrium-Schwefel', 'CSP': 'Solarthermie' };
const SET = { PP: '', CHP: 'KWK', Store: 'Speicher' };

const num = s => { const v = parseFloat(s); return Number.isFinite(v) ? v : null; };
const r4 = v => Math.round(v * 1e4) / 1e4;
const r1 = v => Math.round(v * 10) / 10;
/* "{'11WD8GOLD1H----6'}" → ['11WD8GOLD1H----6'] ; nur ENTSO-E-Kennungen (EIC, 16 Zeichen) */
const eics = s => [...String(s || '').matchAll(/'([0-9]{2}[A-Z][A-Z0-9-]{12}[A-Z0-9-])'/g)].map(m => m[1]);
const mastr = s => { const m = String(s || '').match(/'MASTR': \{([^}]*)\}/); return m ? (m[1].match(/SEE\d+/g) || []) : []; };
/* Namen wie „Psw Goldisthal Pss“ etwas lesbarer machen */
const tidy = s => String(s || '').replace(/\s+/g, ' ').trim()
  .replace(/\b(Psw|Kw|Hkw|Gkw|Gud|Bhkw|Wka|Wea|Pv|Kwk|Gt|Bl|Kkw)\b/g, w => w.toUpperCase())
  .replace(/\bPSW\b(.*)\bPss\b/, 'PSW$1').replace(/\s+Pss$/, '');

async function main() {
  const text = srcArg ? await readFile(srcArg, 'utf8') : await (async () => {
    const r = await fetch(SRC); if (!r.ok) throw new Error('powerplantmatching: HTTP ' + r.status); return r.text();
  })();
  const it = csvRows(text);
  const head = it.next().value, ix = Object.fromEntries(head.map((h, i) => [h, i]));
  for (const k of ['Name', 'Fueltype', 'Technology', 'Set', 'Country', 'Capacity', 'DateIn', 'DateOut', 'lat', 'lon', 'EIC', 'projectID', 'StorageCapacity_MWh'])
    if (!(k in ix)) throw new Error('Spalte fehlt: ' + k);
  const big = [], mid = new Map(), tiles = new Map(), link = [], stat = {};
  let n = 0, gone = 0, planned = 0;
  const ids = new Set();
  for (const r of it) {
    const cc = CC[r[ix.Country]]; if (!cc) continue;
    const mw = num(r[ix.Capacity]), lat = num(r[ix.lat]), lon = num(r[ix.lon]);
    if (mw == null || mw < MIN_MW || lat == null || lon == null) continue;
    const out = num(r[ix.DateOut]);
    if (out != null && out < YEAR) { gone++; continue; }       // bereits stillgelegt
    const ein = num(r[ix.DateIn]), sto = num(r[ix.StorageCapacity_MWh]);
    if (ein != null && ein > YEAR) { planned++; continue; }     // erst geplant oder im Bau
    const t = typeOf(r[ix.Fueltype], r[ix.Technology]);
    const tech = [TECH[r[ix.Technology]] || '', SET[r[ix.Set]] || ''].filter(Boolean).join(', ');
    const pid = r[ix.projectID];
    // Kennung möglichst stabil über Datenstände hinweg: erste MaStR-Nummer, sonst erste EIC, sonst Ort und Name
    const eic = eics(r[ix.EIC] + ' ' + pid).filter((v, i, a) => a.indexOf(v) === i), ms = mastr(pid)[0] || '';
    const name = tidy(r[ix.Name]) || 'Ohne Namen';
    let id = ms || eic[0] || cc + (lat.toFixed(3) + lon.toFixed(3)).replace(/\D/g, '') + name.slice(0, 6).replace(/\W/g, '');
    if (ids.has(id)) { let k = 2; while (ids.has(id + '-' + k)) k++; id += '-' + k; }
    ids.add(id);
    // [id, Name, Typ, MW, lat, lon, Inbetriebnahme, Stilllegung, EIC|…, Technik, Speicher MWh, MaStR-Nr., Land]
    const rec = [id, name, t, r1(mw), r4(lat), r4(lon), ein ? Math.round(ein) : 0, out ? Math.round(out) : 0, eic.join('|'), tech, sto ? Math.round(sto) : 0, ms, cc];
    stat[t] = (stat[t] || 0) + mw; n++;
    if (mw >= 50) link.push([id, name, t, r1(mw), eic.join('|'), cc, r4(lat), r4(lon)]);
    const add = (m, k) => { if (!m.has(k)) m.set(k, []); m.get(k).push(rec); };
    if (mw >= BIG_MW) big.push(rec);
    else if (mw >= MID_MW) add(mid, Math.floor(lat / 5) * 5 + '_' + Math.floor(lon / 5) * 5);
    else add(tiles, Math.floor(lat) + '_' + Math.floor(lon));
  }
  big.sort((a, b) => b[3] - a[3]);
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT + '/t', { recursive: true }); await mkdir(OUT + '/m', { recursive: true });
  const meta = { at: new Date().toISOString(), src: 'powerplantmatching (PyPSA), CC BY 4.0', minMW: MIN_MW, midMW: MID_MW, bigMW: BIG_MW, mid: [...mid.keys()].sort(), tiles: [...tiles.keys()].sort() };
  await writeFile(OUT + '/big.json', JSON.stringify({ meta, p: big }));
  for (const [k, list] of mid) await writeFile(OUT + '/m/' + k + '.json', JSON.stringify(list));
  for (const [k, list] of tiles) await writeFile(OUT + '/t/' + k + '.json', JSON.stringify(list));
  await writeFile(OUT + '/link.json', JSON.stringify(link));
  console.log(`Kraftwerke: ${n} aktiv (${big.length} ab ${BIG_MW} MW, ${mid.size} + ${tiles.size} Kacheln), ${gone} stillgelegte und ${planned} geplante übersprungen`);
  console.log('Installierte Leistung je Typ (GW):', Object.fromEntries(Object.entries(stat).map(([k, v]) => [k, Math.round(v / 100) / 10])));
}
main().catch(e => { console.error(e); process.exit(1); });
