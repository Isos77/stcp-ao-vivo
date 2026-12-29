const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const plain = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const fc = features => ({ type: 'FeatureCollection', features });
const point = (lon, lat, properties) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties });
const color = c => (/^#[0-9a-f]{6}$/i.test(c) ? c : '#187EC2');

const dark = document.documentElement.dataset.theme === 'dark';
// O mapa de base muda com o tema, por isso recarrega-se a página
$('#theme select').value = window.theme;
$('#theme select').addEventListener('change', e => {
  try { localStorage.setItem('theme', e.target.value); } catch {}
  location.reload();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (window.theme === 'auto') location.reload(); });
const mobile = matchMedia('(max-width: 640px)');
const content = $('#content');

let net, buses = [], clockSkew = 0;
const feeds = { // cada operador atualiza ao seu ritmo e falha de forma independente
  stcp: { label: 'STCP', url: '/api/vehicles', poll: 5_000, list: [], ok: 0, tried: 0 },
  unir: { label: 'UNIR', url: '/api/unir/vehicles', poll: 10_000, list: [], ok: 0, tried: 0 },
  // sem posições reais: calculadas pelo horário e, na CP, pelos atrasos comunicados
  metro: { label: 'Metro', poll: 5_000, list: [], ok: 0, tried: 0 },
  cp: { label: 'CP', poll: 5_000, list: [], ok: 0, tried: 0 },
};
let mode = 'all';
try { mode = localStorage.getItem('op') ?? mode; } catch {}
if (!feeds[mode] && mode !== 'none') mode = 'all'; // 'none': só postos de carregamento
const shows = op => mode === 'all' || mode === op;
const opOf = x => x?.op ?? 'stcp';
let view = { type: 'home' }, viewToken = 0;
let favs = [];
try { favs = JSON.parse(localStorage.getItem('favs')) ?? []; } catch {}

const map = new maplibregl.Map({
  container: 'map', center: [-8.615, 41.158], zoom: 12.5, attributionControl: { compact: true, customAttribution: 'Transportes: STCP, Porto Digital, UNIR/TMP via GO Hub da TML (CC BY 4.0), Metro do Porto, CP. Carregamento: Mobi.E / NAP Portugal' }, fadeDuration: 0,
  style: `https://tiles.openfreemap.org/styles/${dark ? 'dark' : 'positron'}`,
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true }), 'top-right');

// ---------- Rede ----------
const route = id => net.routes[id] ?? { name: id, long: '', color: '#187EC2', text: '#FFFFFF', order: 999 };
const badge = r => `<span class="badge" style="--c:${color(r.color)};--t:${color(r.text)}">${esc(r.name)}</span>`;
// Percurso principal quando a viagem do autocarro não consta do horário publicado
const mainPattern = (routeId, dir) => Object.values(net.patterns).filter(p => p.route === routeId && p.dir === dir).sort((a, b) => b.trips - a.trips)[0];
const patternOf = b => net.patterns[b.pattern] ?? mainPattern(b.route, b.dir);

const dist = (a, b) => Math.hypot((a[0] - b[0]) * 84_000, (a[1] - b[1]) * 111_000);
function nextStops(bus) {
  const ids = patternOf(bus)?.stops.filter(s => net.stops[s]) ?? [];
  const at = ids.map(s => [net.stops[s].lon, net.stops[s].lat]), me = [bus.lon, bus.lat];
  let best = 0, min = Infinity;
  for (let i = 1; i < ids.length; i++) { // troço onde o desvio em relação ao trajeto direto é menor
    const extra = dist(at[i - 1], me) + dist(me, at[i]) - dist(at[i - 1], at[i]);
    if (extra < min) { min = extra; best = i; }
  }
  return ids.slice(best, best + 6);
}

// ---------- Postos de carregamento ----------
const EV_NETS = { mobie: 'Mobi.E', tesla: 'Tesla', continente: 'Continente' };
const EV_COLORS = { free: '#1b7f45', busy: '#b85c00', off: '#6b7682' };
let evOn = new Set(), evSites = null, evLive = null, evAsked = 0, evLoading = null;
try { evOn = new Set((JSON.parse(localStorage.getItem('ev')) ?? []).filter(n => EV_NETS[n])); } catch {}
const evNeeded = () => evOn.size > 0 || view.type === 'ev' || favs.some(id => id.startsWith('ev:'));
const evFresh = () => evLive && Date.now() + clockSkew - evLive.at < 60 * 60_000; // estado com mais de uma hora já não serve

async function loadEv() {
  if (!evNeeded()) return;
  evLoading ??= loadJson('/data-ev.json').then(d => { evSites = new Map(d.sites.map(s => [s.id, s])); drawEv(); }).catch(e => { evLoading = null; console.error(e); });
  await evLoading;
  if (Date.now() - evAsked < 120_000) return;
  evAsked = Date.now();
  try { const r = await fetch('/api/ev'); if (!r.ok) throw new Error(r.status); evLive = await r.json(); }
  catch (e) { evAsked -= 90_000; console.warn('Estado dos postos indisponível', e); }
  drawEv();
}
function evCount(s) {
  const st = (evFresh() && evLive.states[s.id]) || 'U'.repeat(s.points.length), n = c => st.split(c).length - 1;
  return { free: n('A'), busy: n('C'), off: n('O') + n('P'), unknown: n('U'), total: s.points.length };
}
const evState = c => (c.free ? 'free' : c.busy ? 'busy' : 'off');
const evText = c => (c.free ? `${c.free} de ${c.total} ${c.total === 1 ? 'livre' : 'livres'}` : c.busy ? 'Sem tomadas livres' : c.unknown ? 'Estado desconhecido' : 'Fora de serviço');
const evKw = kw => (kw ? `${String(kw).replace('.', ',')} kW` : 'Potência não indicada');

const saveEv = () => { try { localStorage.setItem('ev', JSON.stringify([...evOn])); } catch {} };
function drawEv() {
  if (!evSites || !map.getSource('ev')) return;
  map.getSource('ev').setData(fc([...evSites.values()].filter(s => evOn.has(s.net) || (view.type === 'ev' && view.id === s.id)).map(s => {
    const c = evCount(s);
    return point(s.lon, s.lat, { id: s.id, icon: `ev-${s.net}-${evState(c)}`, label: `${c.free}/${c.total}`, on: view.type === 'ev' && view.id === s.id });
  })));
}

// ---------- Mapa ----------
function visibleBuses() {
  const r = view.type === 'line' ? view.id : view.type === 'bus' ? view.route : null;
  return r ? buses.filter(b => b.route === r) : buses;
}

// Cada autocarro desliza da posição onde está desenhado até à última recebida, seguindo o percurso
// da linha. Chega lá mais ou menos quando vem a posição seguinte, por isso nunca passa à frente do GPS.
const tracks = new Map();
const still = matchMedia('(prefers-reduced-motion: reduce)');

function measured(p) { // distância acumulada, em metros, em cada ponto do percurso
  if (!p.at) { p.at = [0]; for (let i = 1; i < p.line.length; i++) p.at.push(p.at[i - 1] + dist(p.line[i - 1], p.line[i])); }
  return p;
}

// Ponto do percurso mais próximo; "near" desempata quando a linha passa duas vezes na mesma rua
function project(p, pos, near) {
  let best = null;
  for (let i = 1; i < p.line.length; i++) {
    const a = p.line[i - 1], b = p.line[i], dx = (b[0] - a[0]) * 84_000, dy = (b[1] - a[1]) * 111_000, len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((pos[0] - a[0]) * 84_000 * dx + (pos[1] - a[1]) * 111_000 * dy) / len2)) : 0;
    const off = dist(pos, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]), s = p.at[i - 1] + Math.sqrt(len2) * t;
    const cost = off + (near == null ? 0 : Math.abs(s - near) * 0.05);
    if (!best || cost < best.cost) best = { s, off, cost };
  }
  return best && best.off < 40 ? best.s : null;
}

function along(p, s) {
  let lo = 1, hi = p.at.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (p.at[mid] < s) lo = mid + 1; else hi = mid; }
  const a = p.line[lo - 1], b = p.line[lo], k = Math.min(1, Math.max(0, (s - p.at[lo - 1]) / (p.at[lo] - p.at[lo - 1] || 1)));
  return { pos: [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k], bearing: (Math.atan2((b[0] - a[0]) * 84_000, (b[1] - a[1]) * 111_000) * 180 / Math.PI + 360) % 360 };
}

function place(t, now) {
  const k = Math.min(1, (now - t.start) / t.ms);
  if (t.path && t.s1 != null) { t.s = t.s0 + (t.s1 - t.s0) * k; return along(t.path, t.s); }
  t.s = null;
  return { pos: [t.from[0] + (t.to[0] - t.from[0]) * k, t.from[1] + (t.to[1] - t.from[1]) * k], bearing: t.bearing };
}

function track() {
  const now = performance.now(), ids = new Set(buses.map(b => b.id));
  for (const id of tracks.keys()) if (!ids.has(id)) tracks.delete(id);
  for (const b of buses) {
    if (b.est) continue;
    const every = b.every;
    const gps = [b.lon, b.lat], old = tracks.get(b.id);
    if (old && dist(old.gps, gps) < 1) { if (now - old.changed > every * 2500) old.speed = 0; continue; }
    const path = net.patterns[b.pattern]?.line.length > 1 ? measured(net.patterns[b.pattern]) : null;
    const here = old && place(old, now), jump = !old || still.matches || dist(here.pos, gps) > 1500;
    let s1 = path ? project(path, gps, old?.s) : null, s0 = s1;
    if (!jump && s1 != null) {
      s0 = old.path === path && old.s != null ? old.s : project(path, here.pos, s1);
      if (s0 != null && s1 < s0 && s0 - s1 < 60) s1 = s0; // oscilação do GPS: espera em vez de recuar
      if (s0 == null || s1 < s0 || s1 - s0 > 1500) s0 = s1 = null; // fora do percurso: segue a direito
    }
    // A velocidade usa as posições recebidas, não a animação
    const seconds = old ? (now - old.changed) / 1000 : 0;
    const speed = old && !jump ? Math.round(dist(old.gps, gps) / Math.max(seconds, every * 0.8) * 3.6) : null;
    tracks.set(b.id, { gps, path, s0, s1, s: s0, from: jump ? gps : here.pos, to: gps, bearing: b.bearing, start: now, ms: jump ? 1 : every * 1200, changed: now, speed });
  }
}

// ---------- Metro e CP: calculados a partir do horário ----------
const SITES = { metro: ['do Metro', 'https://www.metrodoporto.pt/pages/337'], cp: ['da CP', 'https://www.cp.pt/passageiros/pt/consultar-horarios'] };
const timed = op => op in SITES;
const lisbon = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
function lisbonClock() {
  const p = Object.fromEntries(lisbon.formatToParts(Date.now() + clockSkew).map(x => [x.type, x.value]));
  const prev = new Date(Date.UTC(p.year, p.month - 1, p.day - 1)).toISOString().slice(0, 10).replaceAll('-', '');
  return { date: p.year + p.month + p.day, prev, sec: p.hour * 3600 + p.minute * 60 + +p.second };
}
const clockText = s => `${String(Math.floor(s / 3600) % 24).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}`;
const timetable = op => net.timetables?.[op];
const hasToday = op => !!timetable(op)?.days[lisbonClock().date];
const noTimes = op => `<p class="soft note">${timetable(op) ? `Ainda não há para aplicações os horários ${SITES[op][0]} para hoje, por isso não há partidas nem veículos para mostrar.` : `Não foi possível carregar os horários ${SITES[op][0]}.`} <a href="${SITES[op][1]}" target="_blank" rel="noopener">Ver horários no site ${SITES[op][0]}</a></p>`;

let cpDelays = null, cpAsked = 0;
async function loadDelays() {
  if (Date.now() - cpAsked < 25_000) return;
  cpAsked = Date.now();
  try { const r = await fetch('/api/cp/delays'); if (!r.ok) throw new Error(r.status); cpDelays = await r.json(); }
  catch (e) { if (cpDelays && Date.now() + clockSkew - cpDelays.at > 5 * 60_000) cpDelays = null; console.warn('Atrasos da CP indisponíveis', e); }
}

// Aplica o atraso comunicado em cada estação; onde não há, mantém-se o da estação anterior
function withDelay(t, stops) {
  const live = t.key && cpDelays?.trips[t.key];
  if (!live || (live.date && live.date !== t.day)) return { ...t, plan: t.times, delay: null };
  let d = Object.values(live.stops)[0] ?? 0, last = -Infinity;
  const late = [];
  const times = t.times.map((x, i) => { d = live.stops[stops[i]] ?? d; late.push(d); return (last = Math.max(last, x + d)); });
  return { ...t, plan: t.times, times, late, cancelled: live.cancelled, delay: d };
}

// Viagens de hoje e as de ontem que passam da meia-noite, com a hora de partida relativa ao dia de hoje
function* tripsOf(op) {
  const { date, prev, sec } = lisbonClock(), t = timetable(op);
  if (!t) return;
  for (const [day, shift] of [[date, 0], [prev, -86_400]]) {
    const on = new Set(t.days[day]);
    if (on.size) for (let i = 0; i < t.trips.length; i++) {
      const [pattern, service, start, profile, key, num] = t.trips[i];
      if (on.has(service)) yield withDelay({ id: `${op}:${day}:${i}`, day, pattern, start: start + shift, times: t.profiles[profile], sec, key, num }, net.patterns[pattern].stops);
    }
  }
}

function vehiclesNow(op) {
  const list = [], now = performance.now();
  for (const t of tripsOf(op)) {
    const age = t.sec - t.start;
    if (t.cancelled || age < 0 || age > t.times.at(-1)) continue;
    const p = net.patterns[t.pattern];
    const b = { id: t.id, est: true, fleet: '', num: t.num, route: p.route, dir: p.dir, trip: t.id, pattern: t.pattern, times: t.times, late: t.late, zero: now - age * 1000 };
    [b.lon, b.lat] = timedPlace(b, now).pos;
    list.push(b);
  }
  return list;
}

function timedPlace(b, now) {
  const p = measured(net.patterns[b.pattern]), age = (now - b.zero) / 1000, last = b.times.length - 1;
  let i = 0;
  while (i < last - 1 && b.times[i + 1] <= age) i++;
  const span = b.times[i + 1] - b.times[i], k = Math.max(0, Math.min(1, (age - b.times[i]) / Math.max(1, span - 20))); // cerca de 20 s parado em cada estação
  return along(p, p.sd[i] + (p.sd[i + 1] - p.sd[i]) * k);
}
// Atraso na próxima estação, em segundos; null quando não foi comunicado
const lateNow = b => (b.late ? b.late[Math.max(0, b.times.findIndex(x => x >= (performance.now() - b.zero) / 1000))] : null);

function departures(op, stop) {
  const out = [];
  for (const t of tripsOf(op)) {
    const p = net.patterns[t.pattern], i = p.stops.indexOf(stop);
    if (i < 0 || i === p.stops.length - 1) continue; // na última estação só há chegadas
    const wait = t.start + t.times[i] - t.sec, r = route(p.route);
    if (wait > -20 && wait < 5400) out.push({ route: r.name, color: r.color, text: r.text, head: p.head, num: t.num, cancelled: t.cancelled, delay: t.late ? t.late[i] / 60 : null, wait, min: Math.max(0, Math.floor(wait / 60)), clock: clockText(t.start + t.plan[i] + 86_400), trip: t.id });
  }
  return out.sort((a, b) => a.wait - b.wait).slice(0, 24);
}

let metroLines = null, metroAsked = 0;
async function metroStatus() {
  if (Date.now() - metroAsked < 180_000) return;
  metroAsked = Date.now();
  try { const r = await fetch('/api/metro/status'); if (!r.ok) throw new Error(r.status); metroLines = (await r.json()).lines; }
  catch (e) { metroLines = null; console.warn('Estado do Metro indisponível', e); }
}
function metroStatusHtml(name) { // sem nome: todas as linhas
  if (!metroLines) return '<p class="soft note">Estado das linhas indisponível.</p>';
  const list = metroLines.filter(l => !name || l.line === name[0]), bad = list.filter(l => !l.ok);
  return bad.length ? bad.map(l => `<p class="late note">Linha ${esc(l.line)}: ${esc(l.text)}</p>`).join('') : `<p class="soft note">${name ? 'Linha sem perturbações' : 'Linhas sem perturbações'}, segundo o site do Metro.</p>`;
}

const cpNote = () => (cpDelays ? 'Posições estimadas pelo horário e pelos atrasos que a CP comunica.' : 'A CP não está a comunicar atrasos neste momento: posições e partidas só pelo horário.');
// Avisos de cada operador; com nome, só os dessa linha
function notes(op, name) {
  if (!timed(op)) return op === 'unir' && !name ? '<p class="soft note">Nem todos os autocarros da UNIR enviam sempre a localização, sobretudo em Gaia e Espinho.</p>' : '';
  const status = op === 'metro' ? metroStatusHtml(name) : '';
  return status + (!hasToday(op) ? noTimes(op) : op === 'cp' ? `<p class="soft note">${cpNote()}</p>` : name ? '' : '<p class="soft note">O Metro não publica posições reais: os círculos brancos são estimativas pelo horário e não mostram atrasos.</p>');
}

const speedText = b => { const v = tracks.get(b.id)?.speed; return v == null ? '' : v < 3 ? 'parado' : `cerca de ${v} km/h`; };

let lastFrame = 0, dirty = true;
function frame(now) {
  requestAnimationFrame(frame);
  if (now - lastFrame < 60) return; // 16 imagens por segundo chegam para este ritmo e poupam bateria
  lastFrame = now;
  if (!dirty && !buses.some(b => b.est) && ![...tracks.values()].some(t => now - t.start < t.ms + 200)) return;
  dirty = false;
  map.getSource('buses').setData(fc(visibleBuses().flatMap(b => {
    const t = tracks.get(b.id);
    if (!t && !b.est) return [];
    const r = route(b.route), { pos, bearing } = b.est ? timedPlace(b, now) : place(t, now);
    return [point(pos[0], pos[1], { id: b.id, name: r.short ?? r.name, color: color(r.color), text: b.est ? '#111111' : color(r.text), est: !!b.est, bearing, on: view.type === 'bus' && view.id === b.id })];
  })));
}

function drawRoute() {
  let ps = [];
  if (view.type === 'line' && view.id.startsWith('cp:')) { // na CP a mesma linha tem vários destinos: um percurso por par de extremos
    const seen = new Map();
    for (const p of Object.values(net.patterns)) if (p.route === view.id) { const k = [p.stops[0], p.stops.at(-1)].sort().join(); if (!(seen.get(k)?.stops.length >= p.stops.length)) seen.set(k, p); }
    ps = [...seen.values()];
  } else if (view.type === 'line') ps = [0, 1].map(d => mainPattern(view.id, d)).filter(Boolean);
  if (view.type === 'bus') { const b = buses.find(x => x.id === view.id); ps = b ? [patternOf(b)].filter(Boolean) : []; }
  map.getSource('route').setData(fc(ps.map(p => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: p.line }, properties: { color: color(route(p.route).color) } }))));
  const ids = new Set(ps.flatMap(p => p.stops));
  if (view.type === 'stop') ids.add(view.id);
  map.getSource('route-stops').setData(fc([...ids].filter(s => net.stops[s]).map(s => point(net.stops[s].lon, net.stops[s].lat, { id: s, on: view.type === 'stop' && s === view.id }))));
  return ps;
}

function drawStops() {
  map.getSource('stops').setData(fc(Object.entries(net.stops).filter(([, s]) => shows(opOf(s))).map(([id, s]) => point(s.lon, s.lat, { id, name: s.name }))));
}

// Quadrados, para não se confundirem com os autocarros: raio, T ou C conforme a rede, e cor conforme o estado
function evIcons() {
  for (const net of [...Object.keys(EV_NETS), 'cluster']) for (const [state, fill] of Object.entries(net === 'cluster' ? { all: '#33506b' } : EV_COLORS)) {
    const c = document.createElement('canvas'), g = c.getContext('2d');
    c.width = c.height = 52;
    g.beginPath(); g.roundRect(3, 3, 46, 46, 12); g.fillStyle = fill; g.fill(); g.lineWidth = 4; g.strokeStyle = '#fff'; g.stroke();
    g.fillStyle = '#fff';
    if (net === 'mobie') { g.beginPath(); [[29, 9], [14, 29], [24, 29], [22, 43], [38, 22], [28, 22]].forEach(p => g.lineTo(...p)); g.closePath(); g.fill(); }
    else if (net !== 'cluster') { g.font = 'bold 30px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(net === 'tesla' ? 'T' : 'C', 26, 28); }
    map.addImage(`ev-${net}-${state}`, g.getImageData(0, 0, 52, 52), { pixelRatio: 2 });
  }
}

function setupLayers() {
  const c = document.createElement('canvas'); c.width = c.height = 32;
  const g = c.getContext('2d');
  g.beginPath(); g.moveTo(16, 3); g.lineTo(27, 26); g.lineTo(5, 26); g.closePath(); g.fill();
  map.addImage('bus-direction', g.getImageData(0, 0, 32, 32), { sdf: true, pixelRatio: 2 });

  evIcons();
  for (const s of ['route', 'stops', 'route-stops', 'buses']) map.addSource(s, { type: 'geojson', data: fc([]) });
  map.addSource('ev', { type: 'geojson', data: fc([]), cluster: true, clusterMaxZoom: 12, clusterRadius: 45 });
  drawEv();
  drawStops();

  const ink = dark ? '#dfe6ec' : '#33414e', paper = dark ? '#171c22' : '#ffffff';
  map.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 5, 'line-opacity': .65 } });
  const stopPaint = { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 3, 17, 7], 'circle-color': paper, 'circle-stroke-color': ink, 'circle-stroke-width': 1.5 };
  map.addLayer({ id: 'stops', type: 'circle', source: 'stops', minzoom: 14, paint: stopPaint });
  map.addLayer({ id: 'route-stops', type: 'circle', source: 'route-stops', paint: { ...stopPaint, 'circle-radius': ['case', ['get', 'on'], 11, 5], 'circle-color': ['case', ['get', 'on'], dark ? '#7bb8f0' : '#0f5fa8', paper] } });
  map.addLayer({ id: 'stop-names', type: 'symbol', source: 'stops', minzoom: 15.5, layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-anchor': 'top', 'text-offset': [0, .8] }, paint: { 'text-color': ink, 'text-halo-color': paper, 'text-halo-width': 1.5 } });
  map.addLayer({ id: 'ev-clusters', type: 'symbol', source: 'ev', filter: ['has', 'point_count'], layout: { 'icon-image': 'ev-cluster-all', 'icon-size': 1.15, 'icon-allow-overlap': true, 'text-field': ['get', 'point_count_abbreviated'], 'text-font': ['Noto Sans Bold'], 'text-size': 11, 'text-allow-overlap': true }, paint: { 'text-color': '#ffffff' } });
  map.addLayer({ id: 'ev', type: 'symbol', source: 'ev', filter: ['!', ['has', 'point_count']], layout: { 'icon-image': ['get', 'icon'], 'icon-size': ['case', ['get', 'on'], 1.5, 1], 'symbol-sort-key': ['case', ['get', 'on'], 1, 0], 'icon-allow-overlap': true, 'text-field': ['step', ['zoom'], '', 14, ['get', 'label']], 'text-font': ['Noto Sans Bold'], 'text-size': 11, 'text-anchor': 'top', 'text-offset': [0, 1.2], 'text-optional': true }, paint: { 'text-color': ink, 'text-halo-color': paper, 'text-halo-width': 1.5 } });
  map.addLayer({ id: 'buses', type: 'circle', source: 'buses', paint: { 'circle-radius': ['case', ['get', 'on'], 17, 13], 'circle-color': ['case', ['get', 'est'], '#ffffff', ['get', 'color']], 'circle-stroke-color': ['case', ['get', 'est'], ['get', 'color'], ['get', 'on'], ink, '#ffffff'], 'circle-stroke-width': ['case', ['get', 'est'], 3.5, ['get', 'on'], 3, 1.5] } });
  map.addLayer({ id: 'bus-names', type: 'symbol', source: 'buses', layout: { 'icon-image': 'bus-direction', 'icon-rotate': ['get', 'bearing'], 'icon-rotation-alignment': 'map', 'icon-offset': [0, -18], 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': ['case', ['>', ['length', ['get', 'name']], 3], 9.5, 11], 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'icon-color': ['get', 'color'], 'text-color': ['get', 'text'] } });

  const hits = ['buses', 'ev', 'ev-clusters', 'route-stops', 'stops'];
  map.on('click', e => {
    const hit = map.queryRenderedFeatures([[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]], { layers: hits });
    const f = hits.map(l => hit.find(x => x.layer.id === l)).find(Boolean);
    if (f?.layer.id === 'ev-clusters') map.getSource('ev').getClusterExpansionZoom(f.properties.cluster_id).then(zoom => map.easeTo({ center: f.geometry.coordinates, zoom, animate: !still.matches }));
    else if (f) go({ type: { buses: 'bus', ev: 'ev' }[f.layer.id] ?? 'stop', id: String(f.properties.id) }, false);
  });
  map.on('mousemove', e => { map.getCanvas().style.cursor = map.queryRenderedFeatures(e.point, { layers: hits }).length ? 'pointer' : ''; });
}

const padding = () => (mobile.matches ? { top: 40, right: 40, left: 40, bottom: innerHeight * .5 } : { top: 60, right: 60, bottom: 60, left: 390 });
const fly = (lon, lat, zoom) => map.easeTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), zoom), padding: padding(), animate: !still.matches });

// ---------- Painel ----------
function go(next, move = true) {
  view = next; viewToken++;
  if (view.type === 'bus') { const b = buses.find(x => x.id === view.id); view.route = b?.route; view.fleet = b?.fleet; }
  const ps = drawRoute();
  dirty = true; drawEv(); render();
  content.scrollTop = 0;
  if (!move) return;
  if (view.type === 'stop') { const s = net.stops[view.id]; fly(s.lon, s.lat, 16); }
  if (view.type === 'ev') { const s = evSites?.get(view.id); if (s) fly(s.lon, s.lat, 15.5); }
  if (view.type === 'bus') { const b = buses.find(x => x.id === view.id); if (b) fly(b.lon, b.lat, 15); }
  if (view.type === 'line' && ps.length) {
    const box = new maplibregl.LngLatBounds();
    ps.forEach(p => p.line.forEach(c => box.extend(c)));
    map.fitBounds(box, { padding: padding(), animate: !still.matches });
  }
}

const back = '<button class="link" data-go="home">Voltar</button>';
const stopCode = id => id.replace(/^prg:/, '').replace(/^(metro|cp):.*/, '');
const stopLabel = id => `${feeds[opOf(net.stops[id])].label} ${stopCode(id)}`.trim();
const stopLines = s => { const all = s.routes.map(r => route(r).name); return all.slice(0, 12).join(', ') + (all.length > 12 ? ` e mais ${all.length - 12}` : ''); };
const stopRow = id => `<button class="row" data-go="stop" data-id="${esc(id)}"><span class="grow">${esc(net.stops[id].name)}<br><span class="soft">${esc(stopLabel(id))} · ${esc(stopLines(net.stops[id]))}</span></span></button>`;

const evRow = s => { const c = evCount(s); return `<button class="row" data-go="ev" data-id="${esc(s.id)}"><span class="grow">${esc(s.name)}<br><span class="soft">${esc([EV_NETS[s.net], s.net === 'mobie' && s.op, s.addr].filter(Boolean).join(' · '))}</span></span><span class="soft"><span class="dot" style="--c:${EV_COLORS[evState(c)]}"></span>${evText(c)}</span></button>`; };
const evAge = at => { const m = Math.max(0, Math.round((Date.now() + clockSkew - at) / 60_000)); return m < 1 ? 'agora mesmo' : `há ${m} min`; };
function evHome() {
  if (!evOn.size) return mode === 'none' ? '<p>Escolhe pelo menos uma rede em "Carregar" para veres postos no mapa.</p>' : '';
  const legend = [['free', 'com tomadas livres'], ['busy', 'tudo ocupado'], ['off', 'avariado ou sem informação']].map(([k, t]) => `<span class="dot" style="--c:${EV_COLORS[k]}"></span>${t}`).join('<br>');
  return `<h3>Postos de carregamento</h3><p class="soft note">${legend}</p><p class="soft note">${evFresh() ? `Estado comunicado ${evAge(evLive.at)}.` : 'Estado das tomadas indisponível de momento.'} Toca num posto para veres potências e preços.</p>`;
}

async function renderEv() {
  const s = evSites?.get(view.id), token = viewToken;
  if (!s) { content.innerHTML = `${back}<p>Este posto já não consta da lista.</p>`; return; }
  const id = `ev:${s.id}`, c = evCount(s);
  const top = `${back}<div class="top"><div class="grow"><h2>${esc(s.name)}</h2><span class="soft">${esc([EV_NETS[s.net], s.net === 'mobie' && s.op].filter(Boolean).join(' · '))}</span></div><button class="link" data-fav="${esc(id)}">${favs.includes(id) ? 'Remover favorito' : 'Guardar'}</button></div>
    <p class="soft">${esc([s.addr, s.city].filter(Boolean).join(', '))}</p>`;
  const end = `<p><a href="https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}" target="_blank" rel="noopener">Direções no Google Maps</a></p>`;
  content.innerHTML = top + (view.html ?? `<p>${evText(c)}</p>`) + end;
  let html;
  try {
    const r = await fetch(`/api/ev/${encodeURIComponent(s.id)}`);
    if (!r.ok) throw new Error(r.status);
    const live = await r.json(), kinds = new Map(), euro = (n, unit) => n > 0 && `${n.toLocaleString('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} ${unit}`;
    if (live.now - live.at > 60 * 60_000) live.points.forEach(p => { p[0] = 'U'; });
    s.points.forEach(([, kw, plug], i) => {
      const [state, kwh, min, flat] = live.points[i] ?? ['U'], price = [euro(kwh, '€/kWh'), euro(min, '€/min'), euro(flat, '€ por sessão')].filter(Boolean).join(' + ');
      const k = `${kw}|${plug}|${price}`;
      if (!kinds.has(k)) kinds.set(k, { kw, plug, price, st: '' });
      kinds.get(k).st += state;
    });
    html = [...kinds.values()].sort((a, b) => b.kw - a.kw).map(k => {
      const n = x => k.st.split(x).length - 1, c = { free: n('A'), busy: n('C'), off: n('O') + n('P'), unknown: n('U'), total: k.st.length };
      return `<div class="row"><span class="grow">${esc(evKw(k.kw))} · ${esc(k.plug)}<br><span class="soft">${[esc(k.price) || 'Tarifa não indicada', c.off && `${c.off} fora de serviço`].filter(Boolean).join(' · ')}</span></span><span class="time"><span class="dot" style="--c:${EV_COLORS[evState(c)]}"></span>${evText(c)}</span></div>`;
    }).join('') + `<p class="soft">Estado comunicado ${evAge(live.at)}. São as tarifas publicadas pelo operador: ${s.net === 'mobie' ? 'na Mobi.E podem acrescer a energia, taxas e IVA' : 'confirma o preço final na app dele'}.</p>`;
  } catch { html = '<p class="late">Não foi possível obter o estado das tomadas.</p>'; }
  if (token !== viewToken || $('#search').value.trim()) return;
  view.html = html;
  content.innerHTML = top + html + end;
}

function render() {
  const q = plain($('#search').value.trim());
  if (q) return renderSearch(q);
  ({ home: renderHome, line: renderLine, bus: renderBus, stop: renderStop, ev: renderEv })[view.type]();
}

const lineIds = () => Object.keys(net.routes).filter(id => shows(opOf(net.routes[id]))).sort((a, b) => route(a).name.localeCompare(route(b).name, 'pt', { numeric: true }));

function renderHome() {
  const count = {};
  buses.forEach(b => { count[b.route] = (count[b.route] ?? 0) + 1; });
  const active = lineIds().filter(id => count[id]), known = favs.filter(id => net.stops[id]), evFavs = favs.flatMap(id => (id.startsWith('ev:') && evSites?.get(id.slice(3))) || []);
  content.innerHTML = `${known.length || mode !== 'none' ? '<h3>Paragens favoritas</h3>' : ''}${known.map(stopRow).join('') || (mode === 'none' ? '' : '<p class="soft">Abre uma paragem e guarda-a para a teres aqui.</p>')}${evFavs.length ? `<h3>Postos favoritos</h3>${evFavs.map(evRow).join('')}` : ''}${evHome()}
    ${Object.keys(feeds).filter(shows).map(op => `<h3>${timed(op) ? `Linhas ${SITES[op][0]}` : `Linhas ${feeds[op].label} a circular agora`}</h3>${notes(op)}
    <div class="lines">${(timed(op) ? lineIds() : active).filter(id => opOf(net.routes[id]) === op).map(id => `<button data-go="line" data-id="${esc(id)}" title="${esc(route(id).long)}" style="padding:0">${badge(route(id))}</button>`).join('') || '<p class="soft">Sem autocarros localizados neste momento.</p>'}</div>`).join('')}`;
}

function renderSearch(q) {
  const lines = lineIds().filter(id => plain(`${id} ${route(id).name} ${route(id).long}`).includes(q)).slice(0, 8);
  const stops = Object.keys(net.stops).filter(id => shows(opOf(net.stops[id])) && plain(`${net.stops[id].name} ${id}`).includes(q))
    .sort((a, b) => (plain(b) === q) - (plain(a) === q) || net.stops[a].name.localeCompare(net.stops[b].name, 'pt')).slice(0, 25);
  const posts = [...(evSites?.values() ?? [])].filter(s => evOn.has(s.net) && plain(`${s.name} ${s.addr} ${s.city} ${s.op} ${EV_NETS[s.net]}`).includes(q))
    .map(s => [s, dist([s.lon, s.lat], map.getCenter().toArray())]).sort((a, b) => a[1] - b[1]).slice(0, 15).map(x => x[0]); // primeiro os mais próximos do centro do mapa
  content.innerHTML = lines.map(id => `<button class="row" data-go="line" data-id="${esc(id)}">${badge(route(id))}<span class="grow">${esc(route(id).long)}</span></button>`).join('') + stops.map(stopRow).join('') + (posts.length ? `<h3>Postos de carregamento</h3>${posts.map(evRow).join('')}` : '')
    || `<p class="soft">Nada encontrado. ${mode === 'none' ? 'Experimenta a morada, a localidade ou o operador. A pesquisa só inclui as redes ligadas em "Carregar".' : 'Experimenta o número da linha, o nome da paragem ou o código dela.'}</p>`;
}

const busRow = b => `<button class="row" data-go="bus" data-id="${esc(b.id)}"><span class="grow">${esc(patternOf(b)?.head ?? 'Destino desconhecido')}<br><span class="soft">${b.est ? (b.num ? `Comboio ${esc(b.num)}` : 'Posição estimada') : b.fleet ? `Autocarro ${esc(b.fleet)}` : 'Autocarro'}</span></span><span class="soft">${b.est ? delayText(b.late ? lateNow(b) / 60 : null) : speedText(b)}</span></button>`;

function renderLine() {
  const r = route(view.id), list = buses.filter(b => b.route === view.id).sort((a, b) => a.dir - b.dir);
  content.innerHTML = `${back}<div class="top">${badge(r)}<h2>${esc(r.long)}</h2></div>${notes(opOf(r), r.name)}<h3>${list.length} a circular${timed(opOf(r)) ? ' (estimativa)' : ''}</h3>${list.map(busRow).join('') || `<p class="soft">${timed(opOf(r)) ? 'Nenhum veículo previsto neste momento.' : 'Nenhum autocarro localizado nesta linha.'}${opOf(r) === 'unir' ? ' Na UNIR, isso não quer dizer que a linha esteja parada.' : ''}</p>`}`;
}

function timedNext(b) {
  const age = (performance.now() - b.zero) / 1000, now = lisbonClock().sec;
  return net.patterns[b.pattern].stops.flatMap((id, i) => (b.times[i] >= age ? [`<button class="row" data-go="stop" data-id="${esc(id)}"><span class="grow">${esc(net.stops[id].name)}</span><span class="soft">${clockText(now - age + b.times[i] + 86_400)}</span></button>`] : [])).join('');
}

function renderBus() {
  const b = buses.find(x => x.id === view.id);
  if (!b) { content.innerHTML = `${back}<p>Esta viagem terminou ou o veículo deixou de enviar a localização.</p>`; return; }
  const r = route(b.route), age = b.at ? Math.max(0, Math.round((Date.now() + clockSkew - b.at) / 1000)) : null;
  const facts = b.est ? [b.num && `Comboio ${b.num}`, b.late ? 'posição estimada pelo horário e pelo atraso comunicado' : 'posição estimada pelo horário, sem informação de atraso'].filter(Boolean) : [b.fleet && `Autocarro ${b.fleet}`, speedText(b), age != null && `posição de há ${age < 90 ? `${age} s` : `${Math.round(age / 60)} min`}`].filter(Boolean);
  content.innerHTML = `${back}<div class="top">${badge(r)}<h2>${esc(patternOf(b)?.head ?? r.long)}</h2></div>
    <p class="soft">${esc(facts.join(' · '))}${b.late ? ` · ${delayText(lateNow(b) / 60)}` : ''}</p>
    <h3>${b.est ? 'Próximas estações (hora estimada)' : 'Próximas paragens (aproximado)'}</h3>${b.est ? timedNext(b) : nextStops(b).map(stopRow).join('') || '<p class="soft">Percurso indisponível.</p>'}
    <button class="link" data-go="line" data-id="${esc(b.route)}">Ver toda a linha ${esc(r.name)}</button>`;
}

function delayText(d) {
  if (d == null) return '';
  const m = Math.round(d);
  return m >= 2 ? `<span class="late">${m} min de atraso</span>` : m <= -2 ? `${-m} min adiantado` : '<span class="ok">a horas</span>';
}

async function renderStop() {
  const id = view.id, s = net.stops[id], token = viewToken;
  const head = () => `${back}<div class="top"><div class="grow"><h2>${esc(s.name)}</h2><span class="soft">${timed(opOf(s)) ? 'Estação' : 'Paragem'} ${esc(stopLabel(id))}</span></div><button class="link" data-fav="${esc(id)}">${favs.includes(id) ? 'Remover favorita' : 'Guardar'}</button></div>`;
  if (view.html) content.innerHTML = head() + view.html;
  else content.innerHTML = `${head()}<p class="soft">A carregar chegadas…</p>`;
  let html;
  try {
    const op = opOf(s), local = timed(op);
    const r = local ? null : await fetch(`/api/${opOf(s) === 'unir' ? 'unir/' : ''}stops/${encodeURIComponent(id)}`);
    if (r && !r.ok) throw new Error(r.status);
    const arrivals = local ? departures(op, id) : (await r.json()).arrivals;
    html = (local && hasToday(op) ? `<p class="soft">${op === 'metro' ? 'Partidas pelo horário. O Metro não publica atrasos.' : cpDelays ? 'Partidas da CP, com os atrasos que são comunicados.' : 'A CP não está a comunicar atrasos neste momento: partidas só pelo horário.'}</p>` : '') + (arrivals.map(a => {
      const bus = buses.find(b => b.trip && b.trip === a.trip), tag = bus ? 'button' : 'div';
      return `<${tag} class="row" ${bus ? `data-go="bus" data-id="${esc(bus.id)}"` : ''}>${badge({ name: a.route, color: a.color, text: a.text })}<span class="grow">${esc(a.head)}<br><span class="soft">${[a.clock, a.num && `nº ${esc(a.num)}`, a.cancelled ? '<span class="late">suprimido</span>' : delayText(a.delay), bus && 'ver no mapa'].filter(Boolean).join(' · ')}</span></span><span class="time">${a.min < 1 ? 'A chegar' : `${esc(a.min)} min`}</span></${tag}>`;
    }).join('') || (local ? (hasToday(op) ? '<p>Sem partidas na próxima hora e meia.</p>' : noTimes(op)) : `<p>Sem autocarros previstos para breve nesta paragem.</p>${opOf(s) === 'unir' ? '<p class="soft">A UNIR não publica previsões para todas as viagens. Confirma no horário oficial.</p>' : ''}`));
  } catch {
    html = '<p class="late">Não foi possível obter as chegadas. Nova tentativa dentro de segundos.</p>';
  }
  if (token !== viewToken || $('#search').value.trim()) return;
  view.html = html;
  content.innerHTML = head() + html;
}

content.addEventListener('click', e => {
  const fav = e.target.closest('[data-fav]')?.dataset.fav;
  if (fav) {
    favs = favs.includes(fav) ? favs.filter(x => x !== fav) : [...favs, fav];
    try { localStorage.setItem('favs', JSON.stringify(favs)); } catch {}
    return render();
  }
  const b = e.target.closest('[data-go]');
  if (!b) return;
  $('#search').value = '';
  go({ type: b.dataset.go, id: b.dataset.id });
});
$('#search').addEventListener('input', () => net && render());

// ---------- Atualização ----------
function status() {
  if (mode === 'none') {
    const n = evSites ? [...evSites.values()].filter(s => evOn.has(s.net)).length : 0;
    $('#status').className = '';
    $('#status').textContent = evOn.size && !evSites ? 'A carregar…' : `${n.toLocaleString('pt-PT')} ${n === 1 ? 'posto' : 'postos'}`;
    return;
  }
  const on = Object.keys(feeds).filter(shows), lost = on.filter(op => Date.now() - feeds[op].ok > 45_000);
  $('#status').className = lost.length ? 'error' : '';
  $('#status').textContent = lost.length ? `Sem ligação: ${lost.map(op => feeds[op].label).join(' e ')}`
    : `${buses.length} ${on.length > 1 || on[0] === 'metro' ? 'veículos' : on[0] === 'cp' ? 'comboios' : 'autocarros'}`;
}

async function fetchFeed(f) {
  f.tried = Date.now();
  const op = Object.keys(feeds).find(k => feeds[k] === f);
  if (timed(op)) {
    if (op === 'metro') metroStatus(); else await loadDelays();
    f.list = vehiclesNow(op); f.ok = timetable(op) ? Date.now() : 0;
    return;
  }
  try {
    const r = await fetch(f.url);
    if (!r.ok) throw new Error(r.status);
    const d = await r.json();
    f.list = d.vehicles.map(b => ({ ...b, every: d.every }));
    f.ok = Date.now(); clockSkew = d.now - Date.now();
  } catch (e) { console.warn('Falha ao atualizar', f.label, e); }
}

// Reúne os operadores visíveis e atualiza mapa e painel
function show() {
  buses = Object.keys(feeds).filter(shows).flatMap(op => feeds[op].list);
  if (view.type === 'bus' && !buses.some(b => b.id === view.id)) { // no fim da viagem o mesmo autocarro muda de identificador
    const same = view.fleet && buses.find(b => b.fleet === view.fleet);
    if (same) { view.id = same.id; view.route = same.route; drawRoute(); }
  }
  track(); dirty = true;
  if (!$('#search').value.trim() && !content.contains(document.activeElement)) render();
  else if (view.type === 'stop' && !$('#search').value.trim()) renderStop();
  status();
}

async function refresh() {
  const due = Object.keys(feeds).filter(shows).map(op => feeds[op]).filter(f => Date.now() - f.tried > f.poll - 500);
  const ev = loadEv(); // não atrasa os autocarros
  if (mode === 'none') await ev;
  await Promise.all(due.map(fetchFeed));
  show();
}

async function loop() {
  if (!document.hidden) await refresh();
  setTimeout(loop, 5_000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && net) refresh(); });

const loadJson = async url => { const r = await fetch(url); if (!r.ok) throw new Error(`${url} em falta: corre "npm run data"`); return r.json(); };

// As redes da UNIR (11 mil paragens) e do Metro só se descarregam quando são precisas
const extraNets = {};
function loadNet(op) {
  extraNets[op] ??= loadJson(`/data-${op}.json`).then(u => {
    for (const k of ['routes', 'stops', 'patterns']) Object.assign(net[k], u[k]);
    if (u.timetable) (net.timetables ??= {})[op] = u.timetable;
  }).catch(e => { delete extraNets[op]; console.error(e); });
  return extraNets[op];
}
const favPrefix = { unir: 'prg:', metro: 'metro:', cp: 'cp:' };
const loadNeeded = () => Promise.all(Object.keys(favPrefix).filter(op => shows(op) || favs.some(id => id.startsWith(favPrefix[op]))).map(loadNet));

for (const input of document.querySelectorAll('#ev input')) {
  input.checked = evOn.has(input.value);
  input.addEventListener('change', async () => {
    if (input.checked) evOn.add(input.value); else evOn.delete(input.value);
    saveEv();
    if (!net) return;
    drawEv(); render(); status();
    await loadEv();
    render(); status();
  });
}

for (const input of document.querySelectorAll('#ops input')) {
  input.checked = input.value === mode;
  input.addEventListener('change', async () => {
    mode = input.value;
    try { localStorage.setItem('op', mode); } catch {}
    if (mode === 'none' && !evOn.size) { // sem nenhuma rede escolhida o mapa ficaria vazio
      evOn = new Set(Object.keys(EV_NETS)); saveEv();
      for (const i of document.querySelectorAll('#ev input')) i.checked = true;
    }
    if (!net) return;
    $('#status').textContent = 'A carregar…';
    await loadNeeded();
    if (mode !== input.value) return; // entretanto escolheu-se outro
    drawStops();
    const current = view.type === 'stop' ? net.stops[view.id] : net.routes[view.type === 'line' ? view.id : view.route];
    if (view.type !== 'home' && view.type !== 'ev' && !shows(opOf(current))) go({ type: 'home' });
    await refresh();
  });
}

try {
  const [data] = await Promise.all([
    loadJson('/data.json'),
    new Promise(ok => (map.isStyleLoaded() ? ok() : map.once('style.load', ok))),
  ]);
  net = data;
  await loadNeeded();
  setupLayers(); render(); loop(); requestAnimationFrame(frame);
} catch (e) {
  console.error(e);
  $('#status').className = 'error'; $('#status').textContent = 'Erro ao iniciar';
  content.innerHTML = `<p class="late">${esc(e.message)}</p>`;
}
