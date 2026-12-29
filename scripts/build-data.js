// Descarrega os horários da STCP, da UNIR, do Metro do Porto e da CP, e a lista de postos de carregamento, e gera um ficheiro data*.json por operador em public/ (ou na pasta indicada).
import { renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const CKAN = 'https://opendata.porto.digital/api/3/action/package_show?id=horarios-paragens-e-rotas-stcp';
// O primeiro acrescenta traçados e acentos ao ficheiro oficial da CP; o segundo é o oficial, de reserva
const CP_FILES = ['https://github.com/joaodcp/cp-gtfs-enhanced/releases/latest/download/cp_gtfs_international.zip', 'https://publico.cp.pt/gtfs/gtfs.zip'];
const METRO_PAGE = 'https://www.metrodoporto.pt/pages/337';
// Cópia compacta (0,7 MB) da lista que a Mobi.E publica no Ponto de Acesso Nacional; o original tem cerca de 180 MB
const CHARGERS = 'https://raw.githubusercontent.com/awik-git/carregadores-portugal-dados/data-chargers/chargers.json';
const HUB_PLANS = 'https://go.tmlmobilidade.pt/hub/api/v1/53JAZ/plans';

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

// Percursos: uma viagem representativa (a mais longa no traçado mais comum) por padrão
function buildPatterns(files, keyOf, name) {
  const groups = new Map();
  for (const t of rows(files['trips.txt']())) push(groups, keyOf(t), t);
  const count = new Map();
  for (const s of rows(files['stop_times.txt']())) count.set(s.trip_id, (count.get(s.trip_id) ?? 0) + 1);
  const chosen = new Map();
  for (const [id, trips] of groups) {
    const byShape = new Map();
    for (const t of trips) byShape.set(t.shape_id, (byShape.get(t.shape_id) ?? 0) + 1);
    const shape = [...byShape].sort((a, b) => b[1] - a[1])[0][0];
    const trip = trips.filter(t => t.shape_id === shape).reduce((a, b) => ((count.get(b.trip_id) ?? 0) > (count.get(a.trip_id) ?? 0) ? b : a));
    chosen.set(id, { trip, trips: trips.length });
  }
  const wanted = new Set([...chosen.values()].map(c => c.trip.trip_id)), tripStops = new Map();
  for (const s of rows(files['stop_times.txt']())) if (wanted.has(s.trip_id)) push(tripStops, s.trip_id, [+s.stop_sequence, s.stop_id]);
  const shapes = new Map();
  for (const s of rows(files['shapes.txt']())) push(shapes, s.shape_id, [+s.shape_pt_sequence, +s.shape_pt_lon, +s.shape_pt_lat]);

  const patterns = {}, usedStops = new Map();
  for (const [id, { trip, trips }] of chosen) {
    const calls = (tripStops.get(trip.trip_id) ?? []).sort((a, b) => a[0] - b[0]), stops = calls.map(c => c[1]);
    const line = (shapes.get(trip.shape_id) ?? []).sort((a, b) => a[0] - b[0]).map(p => [+p[1].toFixed(5), +p[2].toFixed(5)]);
    patterns[id] = { route: trip.route_id, dir: +trip.direction_id || 0, head: name(trip.trip_headsign), trips, stops, line: line.length > 2 ? simplify(line, 4) : line };
    if (calls.some((c, k) => c[0] !== k + 1)) patterns[id].seq = calls.map(c => c[0]); // só quando a numeração não é 1, 2, 3...
    for (const s of stops) (usedStops.get(s) ?? usedStops.set(s, new Set()).get(s)).add(trip.route_id);
  }
  const stops = {};
  for (const s of rows(files['stops.txt']()))
    if (usedStops.has(s.stop_id)) stops[s.stop_id] = { name: name(s.stop_name), lon: +(+s.stop_lon).toFixed(6), lat: +(+s.stop_lat).toFixed(6), routes: [...usedStops.get(s.stop_id)] };
  return { patterns, stops };
}

const download = async url => unzip(Buffer.from(await (await get(url)).arrayBuffer()));

async function buildStcp() {
  const pkg = await (await get(CKAN)).json();
  const latest = pkg.result.resources.filter(r => /zip|gtfs/i.test(r.format + r.url)).sort((a, b) => b.created.localeCompare(a.created))[0];
  const files = await download(latest.url), routes = {};
  for (const r of rows(files['routes.txt']()))
    routes[r.route_id] = { name: r.route_short_name, long: nice(r.route_long_name), color: '#' + (r.route_color || '187EC2'), text: '#' + (r.route_text_color || 'FFFFFF') };
  // O prefixo do trip_id ("200_0_1") identifica o padrão e também existe no feed ao vivo
  return { routes, ...buildPatterns(files, t => t.trip_id.split('|')[0], nice) };
}

// Texto escuro ou claro, conforme a cor da linha (o GTFS da UNIR põe sempre branco)
const inkFor = hex => {
  const [r, g, b] = [0, 2, 4].map(k => parseInt(hex.slice(k, k + 2), 16));
  return r * 0.299 + g * 0.587 + b * 0.114 > 140 ? '#111111' : '#FFFFFF';
};

async function buildUnir() {
  const today = +new Date().toLocaleDateString('sv', { timeZone: 'Europe/Lisbon' }).replaceAll('-', '');
  const { data } = await (await get(HUB_PLANS)).json(), current = new Map();
  // Por unidade territorial, o plano mais recente já em vigor (mesmo caducado, se ainda não houver outro)
  for (const p of data.filter(p => p.active_from <= today).sort((a, b) => a.active_from - b.active_from || a.created_at - b.created_at)) current.set(p.agency_code, p);
  const net = { routes: {}, stops: {}, patterns: {} };
  for (const plan of current.values()) {
    const files = await download(plan.operation_gtfs_normalized_url), clean = s => s.replace(/\s+/g, ' ').trim();
    for (const r of rows(files['routes.txt']())) {
      const c = /^[0-9a-f]{6}$/i.test(r.route_color) ? r.route_color : '4772FF';
      net.routes[r.route_id] = { op: 'unir', name: r.route_short_name, long: clean(r.route_long_name), color: '#' + c, text: inkFor(c) };
    }
    const { patterns, stops } = buildPatterns(files, t => t.pattern_id || t.shape_id, clean);
    Object.assign(net.patterns, patterns);
    for (const [id, s] of Object.entries(stops)) net.stops[id] = { op: 'unir', ...s, routes: [...new Set([...(net.stops[id]?.routes ?? []), ...s.routes])] };
  }
  if (!Object.keys(net.patterns).length) throw new Error('sem planos em vigor');
  return net;
}

const metres = (a, b) => Math.hypot((a[0] - b[0]) * 84_000, (a[1] - b[1]) * 111_000);

// Distância de cada estação ao longo do traçado, sempre a avançar; null se o traçado não passar nas estações
function stationsAlong(line, points) {
  const out = [];
  let from = 1, base = 0, min = 0;
  for (const p of points) {
    let best = null, acc = base;
    for (let i = from; i < line.length; i++) {
      const a = line[i - 1], b = line[i], dx = (b[0] - a[0]) * 84_000, dy = (b[1] - a[1]) * 111_000, len = Math.hypot(dx, dy);
      const t = len ? Math.max(0, Math.min(1, ((p[0] - a[0]) * 84_000 * dx + (p[1] - a[1]) * 111_000 * dy) / len ** 2)) : 0;
      const off = metres(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]), s = acc + len * t;
      if (s >= min && (!best || off < best.off - 1)) best = { off, s, i, acc };
      acc += len;
    }
    if (!best || best.off > 150) return null;
    out.push(Math.round(best.s)); from = best.i; base = best.acc; min = best.s;
  }
  return out;
}

// Corta o traçado entre a primeira e a última estação (o ficheiro partilha traçados entre linhas)
function trim(line, sd) {
  const [start, end] = [sd[0], sd.at(-1)], out = [];
  for (let i = 1, acc = 0; i < line.length; i++) {
    const a = line[i - 1], b = line[i], len = metres(a, b), at = s => [0, 1].map(k => +(a[k] + (b[k] - a[k]) * (s - acc) / len).toFixed(5));
    if (len && start >= acc && start < acc + len) out.push(at(start));
    if (acc + len > start && acc + len < end) out.push(b);
    if (len && end > acc && end <= acc + len) { out.push(at(end)); break; }
    acc += len;
  }
  return { line: out, sd: sd.map(s => s - start) };
}

// O Metro não publica tempo real: guarda-se o horário completo, para calcular partidas e posições no browser.
async function buildMetro() {
  const page = await (await get(METRO_PAGE)).text(), link = page.match(/href="([^"]+\.zip)"/i)?.[1];
  if (!link) throw new Error('ficheiro de horários não encontrado na página');
  const files = await download(new URL(link, METRO_PAGE)), id = s => `metro:${s}`, clean = s => s.replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  const seconds = t => { const [h, m, s] = t.split(':'); return h * 3600 + m * 60 + +s; };
  const stops = {}, routes = {}, patterns = {}, calls = new Map(), shapes = new Map();
  for (const s of rows(files['stops.txt']())) stops[id(s.stop_id)] = { op: 'metro', name: clean(s.stop_name), lon: +(+s.stop_lon).toFixed(6), lat: +(+s.stop_lat).toFixed(6), routes: [] };
  for (const s of rows(files['stop_times.txt']())) push(calls, s.trip_id, [+s.stop_sequence, id(s.stop_id), seconds(s.departure_time || s.arrival_time)]);
  for (const s of rows(files['shapes.txt']())) push(shapes, s.shape_id, [+s.shape_pt_sequence, +s.shape_pt_lon, +s.shape_pt_lat]);

  const profiles = [], services = [], trips = [], keys = new Map(), index = (list, v) => { const k = JSON.stringify(v); let i = keys.get(k); if (i == null) { i = list.push(v) - 1; keys.set(k, i); } return i; };
  for (const t of rows(files['trips.txt']())) {
    const c = (calls.get(t.trip_id) ?? []).sort((a, b) => a[0] - b[0]);
    if (c.length < 2) continue;
    const seq = c.map(x => x[1]), route = id(t.route_id), key = `${route}:${t.direction_id}:${stops[seq[0]].name}>${stops[seq.at(-1)].name}:${seq.length}`;
    if (!patterns[key]) {
      const points = seq.map(s => [stops[s].lon, stops[s].lat]);
      let line = (shapes.get(t.shape_id) ?? []).sort((a, b) => a[0] - b[0]).map(p => [+p[1].toFixed(5), +p[2].toFixed(5)]), sd = stationsAlong(line, points);
      if (!sd) { line = points; sd = stationsAlong(line, points); }
      ({ line, sd } = trim(line, sd));
      patterns[key] = { route, dir: +t.direction_id || 0, head: clean(t.trip_headsign) || stops[seq.at(-1)].name, trips: 0, stops: seq, line, sd };
      for (const s of seq) if (!stops[s].routes.includes(route)) stops[s].routes.push(route);
    }
    patterns[key].trips++;
    trips.push([key, index(services, t.service_id), c[0][2], index(profiles, c.map(x => x[2] - c[0][2]))]);
  }
  for (const r of rows(files['routes.txt']())) {
    const own = Object.values(patterns).filter(p => p.route === id(r.route_id)).sort((a, b) => b.trips - a.trips)[0];
    if (own) routes[id(r.route_id)] = { op: 'metro', name: r.route_short_name, long: `${stops[own.stops[0]].name} - ${stops[own.stops.at(-1)].name}`, color: '#' + r.route_color, text: inkFor(r.route_color) };
  }
  for (const s of Object.keys(stops)) if (!stops[s].routes.length) delete stops[s];

  return { routes, stops, patterns, timetable: { ...serviceDays(files, services, 400), profiles, trips } };
}

// Serviços de cada dia; um dia que não conste aqui não tem horário publicado
function serviceDays(files, services, limit) {
  const calendar = [...rows(files['calendar.txt']())], extra = new Map(), days = {};
  for (const e of rows(files['calendar_dates.txt']())) push(extra, e.date, e);
  const week = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'], end = [...calendar.map(c => c.end_date), ...extra.keys()].sort().at(-1);
  for (let d = new Date(Date.now() - 2 * 86_400_000), n = 0; n < limit; n++, d = new Date(+d + 86_400_000)) {
    const date = d.toISOString().slice(0, 10).replaceAll('-', '');
    if (date > end) break;
    const on = new Set(calendar.filter(c => c[week[d.getUTCDay()]] === '1' && c.start_date <= date && c.end_date >= date).map(c => c.service_id));
    for (const e of extra.get(date) ?? []) e.exception_type === '1' ? on.add(e.service_id) : on.delete(e.service_id);
    const list = services.flatMap((s, i) => (on.has(s) ? [i] : []));
    if (list.length) days[date] = list;
  }
  return { end, days };
}

// Comboios que param na zona do Porto, com o percurso completo
const nearPorto = s => s && +s.stop_lat > 40.95 && +s.stop_lat < 41.45 && +s.stop_lon < -8.2;
const CP_URBAN = [['Braga', /braga|famalic/i], ['Guimarães', /guimar/i], ['Marco', /marco|penafiel|ca[íi]de|valongo|paredes|cete/i], ['Aveiro', /aveiro|ovar|espinho|granja/i], ['Leixões', /le[çc]a|leix/i]];
const CP_TYPES = { AP: ['Alfa', 'Alfa Pendular', '#7A1F2B'], IC: ['IC', 'Intercidades', '#0B5CAD'], IR: ['IR', 'InterRegional', '#B35A00'], R: ['R', 'Regional', '#5B6770'] };
async function buildCp() {
  let files;
  for (const url of CP_FILES) { try { files = await download(url); break; } catch (e) { console.error(`CP: ${e.message}`); } }
  if (!files) throw new Error('horários indisponíveis');
  const id = s => `cp:${s}`, clean = s => s.replace(/\s+/g, ' ').trim(), seconds = t => { const [h, m, s] = t.split(':'); return h * 3600 + m * 60 + +s; };
  const all = new Map(), kind = new Map(), calls = new Map(), shapes = new Map();
  for (const s of rows(files['stops.txt']())) all.set(s.stop_id, s);
  for (const r of rows(files['routes.txt']())) kind.set(r.route_id, r.route_short_name);
  for (const s of rows(files['stop_times.txt']())) push(calls, s.trip_id, [+s.stop_sequence, s.stop_id, seconds(s.departure_time || s.arrival_time), seconds(s.arrival_time || s.departure_time)]);
  const trips = [...rows(files['trips.txt']())].filter(t => (calls.get(t.trip_id)?.length ?? 0) > 1 && calls.get(t.trip_id).some(c => nearPorto(all.get(c[1]))));
  const wanted = new Set(trips.map(t => t.shape_id).filter(Boolean));
  if (files['shapes.txt']) for (const s of rows(files['shapes.txt']())) if (wanted.has(s.shape_id)) push(shapes, s.shape_id, [+s.shape_pt_sequence, +s.shape_pt_lon, +s.shape_pt_lat]);
  for (const [k, pts] of shapes) shapes.set(k, simplify(pts.sort((a, b) => a[0] - b[0]).map(p => [+p[1].toFixed(5), +p[2].toFixed(5)]), 12));

  const stops = {}, routes = {}, patterns = {}, profiles = [], services = [], out = [], keys = new Map(), known = new Map();
  const index = (list, v) => { const k = JSON.stringify(v); let i = keys.get(k); if (i == null) { i = list.push(v) - 1; keys.set(k, i); } return i; };
  for (const t of trips) {
    const c = calls.get(t.trip_id).sort((a, b) => a[0] - b[0]), seq = c.map(x => id(x[1])), first = all.get(c[0][1]).stop_name, last = all.get(c.at(-1)[1]).stop_name, type = kind.get(t.route_id);
    const urban = type === 'U' && CP_URBAN.find(([, re]) => re.test(first) || re.test(last));
    const [name, long, hue] = urban ? [urban[0], `Urbanos do Porto, linha de ${urban[0]}`, '#00843D'] : CP_TYPES[type] ?? [type || 'CP', type === 'U' ? 'Urbanos do Porto' : 'CP', '#00843D'];
    const route = id(name), text = `${route}|${seq.join()}`;
    routes[route] ??= { op: 'cp', name, short: type || 'CP', long, color: hue, text: '#FFFFFF' };
    let key = known.get(text);
    if (!key) {
      known.set(text, key = `cp:${known.size}`);
      for (const x of c) { const s = all.get(x[1]); stops[id(x[1])] ??= { op: 'cp', name: clean(s.stop_name), lon: +(+s.stop_lon).toFixed(6), lat: +(+s.stop_lat).toFixed(6), routes: [] }; }
      const points = seq.map(s => [stops[s].lon, stops[s].lat]);
      let line = shapes.get(t.shape_id) ?? points, sd = stationsAlong(line, points);
      if (!sd) { line = points; sd = stationsAlong(line, points); }
      patterns[key] = { route, dir: 0, head: clean(last), trips: 0, stops: seq, ...trim(line, sd) };
    }
    for (const s of seq) if (!stops[s].routes.includes(route)) stops[s].routes.push(route);
    patterns[key].trips++;
    out.push([key, index(services, t.service_id), c[0][2], index(profiles, c.map((x, i) => (i === c.length - 1 ? x[3] : x[2]) - c[0][2])), t.trip_id, t.trip_short_name]);
  }
  // Os horários da CP vão até um ano à frente; como se atualizam todos os dias, bastam 30
  return { routes, stops, patterns, timetable: { ...serviceDays(files, services, 32), profiles, trips: out } };
}

const dir = process.argv[2] ?? fileURLToPath(new URL('../public', import.meta.url));
// Postos de carregamento de todo o país. Os do mesmo operador a menos de 40 m juntam-se num só local.
const PLUGS = { T2: 'Tipo 2', CCS: 'CCS', CHA: 'CHAdeMO', SCH: 'Doméstica', IND: 'Industrial', OTH: 'Outra' };
async function buildChargers() {
  const { sites, publishedAt } = await (await get(CHARGERS)).json();
  if (!(sites?.length > 5000)) throw new Error(`lista incompleta (${sites?.length} postos)`);
  const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim(), cells = new Map(), out = [];
  for (const s of sites) {
    if (!(s.lat > 30 && s.lat < 43 && s.lon > -32 && s.lon < -6)) continue;
    const net = s.id.startsWith('TSL-') ? 'tesla' : s.id.startsWith('CNT-') ? 'continente' : 'mobie';
    const op = net === 'tesla' ? 'Tesla' : net === 'continente' ? 'Continente' : clean(s.op).replace(/[\s,]+(Unipessoal[\s,]*)?(S\.?A\.?|L(imita)?da\.?)$/i, '') || 'Operador não indicado';
    const points = s.pts.map(p => [`${s.id}|${p.id}`, Math.max(0, ...p.c.map(c => c.p)), [...new Set(p.c.map(c => PLUGS[c.t] ?? PLUGS.OTH))].join(' / ')]);
    const cx = Math.floor(s.lon * 1000), cy = Math.floor(s.lat * 1000);
    let place;
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const p of cells.get(`${x}:${y}`) ?? [])
      if (!place && p.op === op && Math.hypot((p.lon - s.lon) * 84_000, (p.lat - s.lat) * 111_000) < 40) place = p;
    if (place) { place.points.push(...points); continue; }
    const addr = clean(s.addr), city = clean(s.city), code = /^[A-Z0-9]*\d{4,}[A-Z0-9]*$|^[A-Z]{2,5}-\d+$/.test(clean(s.name)) || !s.name;
    const name = net === 'tesla' ? `Supercharger ${clean(s.name).replace(/, Portugal/, '')}` : net === 'continente' ? `Continente${city ? ` ${city}` : ''}` : code ? addr || clean(s.name) : clean(s.name).replace(/\s+#?\d{1,2}$/, '');
    place = { id: s.id, net, op, name, addr: addr === name ? '' : addr, city, lon: +s.lon.toFixed(6), lat: +s.lat.toFixed(6), points };
    push(cells, `${cx}:${cy}`, place);
    out.push(place);
  }
  return { at: publishedAt, sites: out };
}

async function save(file, label, build) {
  try {
    const net = await build(), json = JSON.stringify(net), out = join(dir, file);
    writeFileSync(`${out}.tmp`, json);
    renameSync(`${out}.tmp`, out); // troca atómica: o servidor nunca lê um ficheiro a meio
    console.log(net.sites ? `${label}: ${net.sites.length} locais, ${(json.length / 1e6).toFixed(1)} MB` : `${label}: ${Object.keys(net.routes).length} linhas, ${Object.keys(net.stops).length} paragens, ${Object.keys(net.patterns).length} percursos, ${(json.length / 1e6).toFixed(1)} MB`);
  } catch (e) { console.error(`${label} falhou: ${e.message}`); process.exitCode = 1; }
}
await save('data.json', 'STCP', buildStcp);
await save('data-unir.json', 'UNIR', buildUnir);
await save('data-metro.json', 'Metro', buildMetro);
await save('data-cp.json', 'CP', buildCp);
await save('data-ev.json', 'Carregamento', buildChargers);
