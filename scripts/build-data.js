// Descarrega o GTFS mais recente da STCP (CC0) e gera public/data.json (ou o ficheiro indicado como argumento).
import { renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const CKAN = 'https://opendata.porto.digital/api/3/action/package_show?id=horarios-paragens-e-rotas-stcp';

async function get(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`${url} respondeu ${r.status}`);
  return r;
}

function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('ZIP inválido');
  const files = {};
  let p = buf.readUInt32LE(e + 16);
  for (let n = buf.readUInt16LE(e + 10); n > 0; n--) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    files[name.split('/').pop()] = () => (method === 0 ? raw : inflateRawSync(raw)).toString('utf8');
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return files;
}

function splitCsv(line) {
  if (!line.includes('"')) return line.split(',');
  const out = [];
  let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted && c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
    else if (c === '"') quoted = !quoted;
    else if (c === ',' && !quoted) { out.push(cur); cur = ''; }
    else cur += c;
  }
  return [...out, cur];
}

function* rows(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const head = splitCsv(lines[0]);
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const v = splitCsv(lines[i]);
    yield Object.fromEntries(head.map((h, k) => [h, v[k] ?? '']));
  }
}

// "AV. ALIADOS" -> "Av. Aliados"
const small = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'a', 'o', 'à', 'ao', 'via']);
const nice = s => s.toLowerCase().replace(/\s+/g, ' ').trim()
  .replace(/[\p{L}\d]+/gu, (w, i) => (i && small.has(w) ? w : w[0].toUpperCase() + w.slice(1)))
  .replace(/(['’])S\b/g, '$1s')
  .replace(/\bS\.Ta\b/g, 'Sta.')
  .replace(/\b(Ii|Iii|Iv|Vi|Vii|Viii|Ix|Xi|Xii|Xiii|Xxiii)\b/g, w => w.toUpperCase());

// Douglas-Peucker, tolerância em metros
function simplify(pts, tol) {
  const kx = 84_000, ky = 111_000, keep = new Set([0, pts.length - 1]), stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a], dx = (pts[b][0] - ax) * kx, dy = (pts[b][1] - ay) * ky, len2 = dx * dx + dy * dy;
    let max = tol, at = -1;
    for (let i = a + 1; i < b; i++) {
      const px = (pts[i][0] - ax) * kx, py = (pts[i][1] - ay) * ky;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > max) { max = d; at = i; }
    }
    if (at > 0) { keep.add(at); stack.push([a, at], [at, b]); }
  }
  return pts.filter((_, i) => keep.has(i));
}

const push = (map, k, v) => (map.get(k) ?? map.set(k, []).get(k)).push(v);

console.log('A procurar o GTFS mais recente...');
const pkg = await (await get(CKAN)).json();
const latest = pkg.result.resources.filter(r => /zip|gtfs/i.test(r.format + r.url))
  .sort((a, b) => b.created.localeCompare(a.created))[0];
console.log(`A descarregar: ${latest.name}`);
const files = unzip(Buffer.from(await (await get(latest.url)).arrayBuffer()));

const routes = {};
for (const r of rows(files['routes.txt']()))
  routes[r.route_id] = { name: r.route_short_name, long: nice(r.route_long_name), color: '#' + (r.route_color || '187EC2'), text: '#' + (r.route_text_color || 'FFFFFF'), order: +r.route_sort_order || 0 };

// O prefixo do trip_id ("200_0_1") identifica o padrão e também existe no feed ao vivo.
const byPattern = new Map();
for (const t of rows(files['trips.txt']())) push(byPattern, t.trip_id.split('|')[0], t);

const tripStops = new Map();
for (const s of rows(files['stop_times.txt']())) push(tripStops, s.trip_id, [+s.stop_sequence, s.stop_id]);

const shapes = new Map();
for (const s of rows(files['shapes.txt']())) push(shapes, s.shape_id, [+s.shape_pt_sequence, +s.shape_pt_lon, +s.shape_pt_lat]);

const patterns = {}, usedStops = new Map();
for (const [id, trips] of byPattern) {
  const count = new Map();
  for (const t of trips) count.set(t.shape_id, (count.get(t.shape_id) ?? 0) + 1);
  const shapeId = [...count].sort((a, b) => b[1] - a[1])[0][0];
  const trip = trips.filter(t => t.shape_id === shapeId)
    .reduce((a, b) => ((tripStops.get(b.trip_id)?.length ?? 0) > (tripStops.get(a.trip_id)?.length ?? 0) ? b : a));
  const stops = (tripStops.get(trip.trip_id) ?? []).sort((a, b) => a[0] - b[0]).map(s => s[1]);
  const line = (shapes.get(shapeId) ?? []).sort((a, b) => a[0] - b[0]).map(p => [+p[1].toFixed(5), +p[2].toFixed(5)]);
  patterns[id] = { route: trip.route_id, dir: +trip.direction_id, head: nice(trip.trip_headsign), trips: trips.length, stops, line: line.length > 2 ? simplify(line, 4) : line };
  for (const s of stops) (usedStops.get(s) ?? usedStops.set(s, new Set()).get(s)).add(trip.route_id);
}

const stops = {};
for (const s of rows(files['stops.txt']()))
  if (usedStops.has(s.stop_id)) stops[s.stop_id] = { name: nice(s.stop_name), lon: +(+s.stop_lon).toFixed(6), lat: +(+s.stop_lat).toFixed(6), routes: [...usedStops.get(s.stop_id)] };

const info = [...rows(files['feed_info.txt']())][0] ?? {};
const json = JSON.stringify({ feed: { name: latest.name, end: info.feed_end_date }, routes, stops, patterns });
const out = process.argv[2] ?? fileURLToPath(new URL('../public/data.json', import.meta.url));
writeFileSync(`${out}.tmp`, json);
renameSync(`${out}.tmp`, out); // troca atómica: o servidor nunca lê um ficheiro a meio
console.log(`${Object.keys(routes).length} linhas, ${Object.keys(stops).length} paragens, ${Object.keys(patterns).length} percursos, ${(json.length / 1e6).toFixed(1)} MB`);
