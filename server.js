// Serve a app e faz de intermediário para as APIs (o stcp.pt não permite pedidos diretos do browser).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PORT = +process.env.PORT || 5178;
const HOST = process.env.HOST || '127.0.0.1';
const REFRESH_HOURS = +process.env.REFRESH_HOURS || 0; // 0 = só com "npm run data"
const FIWARE = 'https://broker.fiware.urbanplatform.portodigital.pt/v2/entities?q=vehicleType==bus&limit=1000';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const FILES = new Set(['/index.html', '/app.js', '/style.css', '/data.json', '/data-unir.json', '/data-metro.json', '/data-cp.json', '/data-ev.json', '/icon.svg']);

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(12_000), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// Cache partilhada: por muitos separadores abertos, cada fonte é consultada no máximo uma vez por ttl.
const cache = new Map();
function cached(key, ttl, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  if (cache.size > 500) cache.clear();
  const value = load();
  cache.set(key, { at: Date.now(), value });
  value.catch(() => cache.delete(key));
  return value;
}

// Durante a troca de dados as fontes devolvem por instantes listas incompletas: mantém-se a anterior.
const lastFull = new Map();
function keepFull(source, list) {
  const prev = lastFull.get(source);
  if (prev && list.length < prev.list.length * 0.8 && Date.now() - prev.at < 45_000) return prev.list;
  lastFull.set(source, { list, at: Date.now() });
  return list;
}

// Porto Digital: posições novas uma vez por minuto, com número de frota e hora da leitura.
async function fromFiware() {
  const list = await getJson(FIWARE);
  return keepFull('fiware', list.flatMap(v => {
    const c = v.location?.value?.coordinates;
    const at = Date.parse(v.observationDateTime?.value);
    if (!c || !at || Date.now() - at > 10 * 60_000) return []; // ignora GPS parado há mais de 10 min
    const note = k => v.annotations?.value?.find(a => a.startsWith(`stcp:${k}:`))?.slice(k.length + 6);
    const trip = note('nr_viagem') ?? '', fleet = String(v.fleetVehicleId?.value ?? '');
    return [{ id: trip || fleet || v.id, fleet, route: note('route') ?? '', dir: +note('sentido') || 0, trip, pattern: trip.split('|')[0],
      lon: c[0], lat: c[1], bearing: v.bearing?.value ?? v.heading?.value ?? 0, at }];
  }));
}

// stcp.pt: posições novas a cada 10 segundos, identificadas pela viagem.
async function fromStcp() {
  const { vehicles: list } = await getJson('https://stcp.pt/api/network/vehicles');
  if (!list?.length) throw new Error('stcp.pt sem veículos');
  return keepFull('stcp', list.filter(v => v.latitude && v.longitude).map(v => {
    const id = String(v.vehicle_id), trip = id.includes('|') ? id : '';
    return { id, fleet: trip ? '' : id, route: String(v.route_id), dir: v.direction_id ?? 0, trip, pattern: trip.split('|')[0],
      lon: v.longitude, lat: v.latitude, bearing: v.bearing ?? 0 };
  }));
}

async function vehicles() {
  const fiware = cached('fiware', 20_000, fromFiware);
  try {
    const list = await fromStcp();
    const fleet = new Map((await fiware.catch(() => [])).map(v => [v.trip, v.fleet]));
    const unique = new Map(list.map(v => [v.id, { ...v, fleet: v.fleet || (fleet.get(v.trip) ?? '') }]));
    return { every: 10, vehicles: [...unique.values()] };
  } catch (e) {
    console.error('stcp.pt falhou, a usar o Porto Digital:', e.message);
    return { every: 60, vehicles: await fiware };
  }
}

async function arrivals(id) {
  const d = await getJson(`https://stcp.pt/api/stops/${encodeURIComponent(id)}/realtime`);
  return (d.arrivals ?? []).map(a => ({ route: a.route_short_name, color: a.route_color, text: a.route_text_color, head: a.trip_headsign,
    min: a.arrival_minutes, delay: a.delay_minutes, trip: a.trip_id })).sort((a, b) => a.min - b.min);
}

// ---------- UNIR (GO Hub da TML) ----------
const HUB = 'https://go.tmlmobilidade.pt/hub/api/v1/53JAZ';
const bare = id => String(id ?? '').replace(/^(\[\w+\])+/, ''); // "[plano][operador]A-U:5001:0:1:1540" -> "A-U:5001:0:1:1540"

async function unirVehicles() {
  const { data } = await getJson(`${HUB}/vehicles/positions`);
  return { every: 30, vehicles: data.filter(v => v.latitude && v.longitude && Date.now() - v.created_at < 10 * 60_000).map(v => {
    const fleet = bare(v.vehicle_id);
    return { id: `unir:${v.agency_id}:${fleet}`, fleet, route: bare(v.route_id), dir: +v.direction_id || 0, trip: bare(v.trip_id), pattern: bare(v.pattern_id),
      lon: v.longitude, lat: v.latitude, bearing: v.bearing ?? 0, at: v.created_at };
  }) };
}

// As previsões vêm todas juntas, por viagem e número de ordem; aqui arrumam-se por paragem.
async function unirArrivals() {
  const [{ data }, net] = await Promise.all([getJson(`${HUB}/eta`), cached('unir-net', 10 * 60_000, async () => JSON.parse(await readFile(dataFile('/data-unir.json'))))]);
  const byStop = new Map();
  for (const e of data) {
    if (e.eta_at < Date.now() - 30_000) continue;
    const trip = bare(e.trip_id), p = net.patterns[trip.replace(/^[^:]+:(.+):\d+$/, 'rt:$1')];
    const stop = p?.stops[p.seq ? p.seq.indexOf(e.stop_sequence) : e.stop_sequence - 1], r = net.routes[p?.route];
    if (!stop || !r) continue;
    if (!byStop.has(stop)) byStop.set(stop, []);
    byStop.get(stop).push({ route: r.name, color: r.color, text: r.text, head: p.head, at: e.eta_at, delay: null, trip });
  }
  return byStop;
}

async function unirStop(id) {
  const list = (await cached('unir-eta', 15_000, unirArrivals)).get(id) ?? [];
  return list.map(({ at, ...a }) => ({ ...a, min: Math.max(0, Math.floor((at - Date.now()) / 60_000)) })).sort((a, b) => a.min - b.min);
}

// ---------- Metro do Porto ----------
// O estado das linhas só existe na página inicial do site: pares "percurso" / "Ok"
const METRO_LINES = [['A', /matosinhos/i], ['B', /p[óo]voa/i], ['C', /ismai|maia/i], ['D', /vila d|ov[íi]dio/i], ['E', /aeroporto/i], ['F', /f[âa]nzeres/i]];
async function metroStatus() {
  const r = await fetch('https://www.metrodoporto.pt/', { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = (await r.text()).replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ').replace(/&#39;|&rsquo;/g, "'").replace(/&amp;/g, '&');
  const parts = text.split('\n').map(l => l.trim()).filter(Boolean), at = parts.indexOf('Estado das Linhas'), lines = [];
  for (let i = at + 1; at >= 0 && i < Math.min(parts.length - 1, at + 30) && lines.length < 6; i++) {
    const line = parts[i].includes(' - ') && METRO_LINES.find(([id, re]) => re.test(parts[i]) && !lines.some(l => l.line === id));
    if (line) { lines.push({ line: line[0], ok: /^ok\b/i.test(parts[i + 1]), text: parts[i + 1].slice(0, 200) }); i++; }
  }
  if (lines.length !== 6) throw new Error('estado das linhas não reconhecido');
  return lines;
}

// ---------- CP ----------
// Atrasos em GTFS-RT (feed comunitário, não oficial). Leitor mínimo de protobuf: campo -> lista de valores.
const CP_DELAYS = 'https://rt.gtfs.baguette.pirnet.si/gtfs-rt/cp/trip_updates.pb';
function proto(b) {
  const out = {};
  let p = 0;
  const varint = () => { let r = 0n, s = 0n, c; do { if (p >= b.length) throw new Error('protobuf inválido'); c = b[p++]; r |= BigInt(c & 127) << s; s += 7n; } while (c & 128); return Number(BigInt.asIntN(64, r)); };
  while (p < b.length) {
    const tag = varint(), wire = tag & 7;
    let v;
    if (wire === 0) v = varint();
    else if (wire === 2) { const n = varint(); v = b.subarray(p, p + n); p += n; }
    else if (wire === 5) { v = b.readFloatLE(p); p += 4; }
    else if (wire === 1) { v = b.readDoubleLE(p); p += 8; }
    else throw new Error('protobuf inválido');
    (out[tag >>> 3] ??= []).push(v);
  }
  return out;
}

async function cpDelays() {
  const r = await fetch(CP_DELAYS, { signal: AbortSignal.timeout(12_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const feed = proto(Buffer.from(await r.arrayBuffer())), at = proto(feed[1][0])[3]?.[0] * 1000, trips = {};
  if (!(Date.now() - at < 10 * 60_000)) throw new Error('atrasos da CP desatualizados');
  const delayOf = e => e && proto(e)[1]?.[0];
  for (const e of feed[2] ?? []) {
    const update = proto(e)[3];
    if (!update) continue;
    const u = proto(update[0]), t = proto(u[1][0]), stops = {};
    for (const s of u[2] ?? []) { const x = proto(s), d = delayOf(x[3]?.[0]) ?? delayOf(x[2]?.[0]); if (d != null && x[4]) stops[`cp:${x[4][0]}`] = d; }
    trips[t[1][0].toString()] = { date: t[3]?.[0].toString(), cancelled: t[4]?.[0] === 3, stops };
  }
  // Quando a CP falha, o feed continua a chegar, mas vazio
  if (!Object.keys(trips).length) throw new Error('a CP não está a comunicar atrasos');
  return { at, trips };
}

// ---------- Postos de carregamento (Mobi.E, Tesla e Continente) ----------
// Estado de cada tomada: A livre, C ocupada, O avariada, P por abrir, U desconhecido; depois €/kWh, €/min e € por sessão.
// O original tem 38 MB, por isso usa-se uma cópia compacta e só se recorre a ele quando a cópia falha ou está parada.
const EV_COPY = 'https://raw.githubusercontent.com/awik-git/carregadores-portugal-dados/data-status/status.json';
const EV_ORIGINAL = 'https://pgm.mobie.pt/integration/nap/evActualStatus';
const EV_STATES = { available: 'A', charging: 'C', occupied: 'C', reserved: 'C', outOfOrder: 'O', inoperative: 'O', blocked: 'O', faulted: 'O', planned: 'P' };
const EV_FEES = ['pricePerDeliveryUnit', 'pricePerChargingTime', 'flatRate'];

async function evCopy() {
  const { publishedAt, points } = await getJson(EV_COPY), at = Date.parse(publishedAt);
  if (!(Date.now() - at < 45 * 60_000) || Object.keys(points ?? {}).length < 5000) throw new Error('cópia parada ou incompleta');
  return { at, points };
}

async function evOriginal() {
  const r = await fetch(EV_ORIGINAL, { signal: AbortSignal.timeout(90_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const xml = await r.text(), points = {}, tag = /<(\/?)(?:\w+:)?(energyInfrastructureSiteStatus|refillPointStatus|reference|status|energyPricingPolicy|pricingPolicy|minimumDeliveryFee|additionalInformation)\b([^>]*)>([^<]*)/g;
  let site = '', point = null, policy = '', fee = null, extra = false;
  for (let m; (m = tag.exec(xml));) {
    const [, end, name, attrs, value] = m;
    if (end) {
      if (name === 'energyPricingPolicy' && point && fee != null && !extra) { const k = EV_FEES.indexOf(policy) + 1; if (k) point[k] ??= fee; }
      else if (name === 'refillPointStatus') point = null;
      else if (name === 'energyInfrastructureSiteStatus') site = '';
    } else if (name === 'refillPointStatus') point = ['U', null, null, null];
    else if (name === 'reference') {
      const id = attrs.match(/\bid="([^"]*)"/)?.[1];
      if (point) points[`${site}|${id}`] ??= point; else site ||= id;
    } else if (name === 'status' && point) point[0] = EV_STATES[value.trim()] ?? 'U';
    else if (name === 'energyPricingPolicy') { policy = ''; fee = null; extra = false; }
    else if (name === 'pricingPolicy') policy = value.trim();
    else if (name === 'minimumDeliveryFee') fee = parseFloat(value);
    else if (name === 'additionalInformation') extra = true; // estacionamento, não carregamento
  }
  const at = Date.parse(xml.slice(0, 5000).match(/<publicationTime>([^<]+)/)?.[1]);
  if (Object.keys(points).length < 5000) throw new Error('estado incompleto');
  return { at, points };
}

const evStatus = () => evCopy().catch(e => { console.error('Cópia do estado dos postos falhou, a usar o original:', e.message); return evOriginal(); });
const evSites = () => cached('ev-sites', 10 * 60_000, async () => new Map(JSON.parse(await readFile(dataFile('/data-ev.json'))).sites.map(s => [s.id, s])));
const evLive = () => cached('ev', 2 * 60_000, evStatus);
async function evStates() {
  const [{ at, points }, sites] = await Promise.all([evLive(), evSites()]), states = {};
  for (const [id, s] of sites) states[id] = s.points.map(p => points[p[0]]?.[0] ?? 'U').join('');
  return { at, states };
}
async function evSite(id) {
  const [{ at, points }, sites] = await Promise.all([evLive(), evSites()]), s = sites.get(id);
  return s && { at, points: s.points.map(p => points[p[0]]?.slice(0, 4) ?? ['U', null, null, null]) };
}

// Com REFRESH_HOURS, a rede é atualizada em segundo plano; até lá (ou se falhar) serve-se a que já existe.
const freshDir = join(tmpdir(), 'stcp-ao-vivo');
const dataFile = file => (REFRESH_HOURS && existsSync(join(freshDir, file)) ? join(freshDir, file) : new URL(`./public${file}`, import.meta.url));
function refreshData() {
  mkdirSync(freshDir, { recursive: true });
  execFile(process.execPath, [fileURLToPath(new URL('./scripts/build-data.js', import.meta.url)), freshDir], { timeout: 10 * 60_000 }, (err, stdout, stderr) => {
    if (err) console.error('Falha ao atualizar a rede:', stderr.trim() || err.message);
    if (stdout) console.log(stdout.trim());
    cache.delete('unir-net');
    cache.delete('ev-sites');
  });
}
if (REFRESH_HOURS) { refreshData(); setInterval(refreshData, REFRESH_HOURS * 3_600_000); }

function send(req, res, status, type, body, cacheControl = 'no-store') {
  const headers = { 'content-type': `${type}; charset=utf-8`, 'cache-control': cacheControl, 'x-content-type-options': 'nosniff' };
  if (body.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) { body = gzipSync(body); headers['content-encoding'] = 'gzip'; }
  res.writeHead(status, headers).end(body);
}

createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const json = (status, data) => send(req, res, status, 'application/json', JSON.stringify(data));
  try {
    if (pathname === '/api/vehicles') return json(200, { now: Date.now(), ...await cached('v', 4_000, vehicles) });
    const stop = pathname.match(/^\/api\/stops\/([\w.-]{1,12})$/)?.[1];
    if (stop) return json(200, { arrivals: await cached(`s:${stop}`, 12_000, () => arrivals(stop)) });
    if (pathname === '/api/unir/vehicles') return json(200, { now: Date.now(), ...await cached('unir', 9_000, unirVehicles) });
    const unir = pathname.match(/^\/api\/unir\/stops\/([\w.%:-]{1,60})$/)?.[1];
    if (unir) return json(200, { arrivals: await unirStop(decodeURIComponent(unir)) });
    if (pathname === '/api/ev') return json(200, { now: Date.now(), ...await evStates() });
    const ev = pathname.match(/^\/api\/ev\/([\w.%-]{1,80})$/)?.[1];
    if (ev) { const s = await evSite(decodeURIComponent(ev)); return s ? json(200, { now: Date.now(), ...s }) : json(404, { error: 'Não encontrado' }); }
    if (pathname === '/api/cp/delays') return json(200, await cached('cp', 25_000, cpDelays));
    if (pathname === '/api/metro/status') return json(200, { lines: await cached('metro', 3 * 60_000, metroStatus) });
    const file = pathname === '/' ? '/index.html' : pathname;
    if (!FILES.has(file)) return json(404, { error: 'Não encontrado' });
    send(req, res, 200, TYPES[extname(file)], await readFile(file.startsWith('/data') ? dataFile(file) : new URL(`./public${file}`, import.meta.url)), file.startsWith('/data') ? 'max-age=3600' : 'no-cache');
  } catch (e) {
    if (e.code === 'ENOENT') return json(404, { error: 'Ficheiro em falta. Corre "npm run data".' });
    console.error(pathname, e.message);
    json(502, { error: 'A fonte de dados não respondeu' });
  }
}).listen(PORT, HOST, () => console.log(`STCP ao vivo em http://localhost:${PORT}`));
