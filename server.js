// Serve a app e faz de intermediário para as APIs (o stcp.pt não permite pedidos diretos do browser).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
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
const FILES = new Set(['/index.html', '/app.js', '/style.css', '/data.json', '/icon.svg']);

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

// Com REFRESH_HOURS, a rede é atualizada em segundo plano; até lá (ou se falhar) serve-se a que já existe.
let freshData = null;
function refreshData() {
  const out = join(tmpdir(), 'stcp-data.json');
  execFile(process.execPath, [fileURLToPath(new URL('./scripts/build-data.js', import.meta.url)), out], { timeout: 10 * 60_000 }, (err, stdout) => {
    if (err) return console.error('Falha ao atualizar a rede:', err.message);
    freshData = out;
    console.log(stdout.trim().split('\n').pop());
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
    const file = pathname === '/' ? '/index.html' : pathname;
    if (!FILES.has(file)) return json(404, { error: 'Não encontrado' });
    send(req, res, 200, TYPES[extname(file)], await readFile(file === '/data.json' && freshData ? freshData : new URL(`./public${file}`, import.meta.url)), 'no-cache');
  } catch (e) {
    if (e.code === 'ENOENT') return json(404, { error: 'Ficheiro em falta. Corre "npm run data".' });
    console.error(pathname, e.message);
    json(502, { error: 'A fonte de dados não respondeu' });
  }
}).listen(PORT, HOST, () => console.log(`STCP ao vivo em http://localhost:${PORT}`));
