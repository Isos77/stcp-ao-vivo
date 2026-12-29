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

let net, buses = [], clockSkew = 0, lastOk = 0;
let view = { type: 'home' }, viewToken = 0;
let favs = [];
try { favs = JSON.parse(localStorage.getItem('favs')) ?? []; } catch {}

const map = new maplibregl.Map({
  container: 'map', center: [-8.615, 41.158], zoom: 12.5, attributionControl: { compact: true }, fadeDuration: 0,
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

function track(every) {
  const now = performance.now(), ids = new Set(buses.map(b => b.id));
  for (const id of tracks.keys()) if (!ids.has(id)) tracks.delete(id);
  for (const b of buses) {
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

const speedText = b => { const v = tracks.get(b.id)?.speed; return v == null ? '' : v < 3 ? 'parado' : `cerca de ${v} km/h`; };

let lastFrame = 0, dirty = true;
function frame(now) {
  requestAnimationFrame(frame);
  if (now - lastFrame < 60) return; // 16 imagens por segundo chegam para este ritmo e poupam bateria
  lastFrame = now;
  if (!dirty && ![...tracks.values()].some(t => now - t.start < t.ms + 200)) return;
  dirty = false;
  map.getSource('buses').setData(fc(visibleBuses().flatMap(b => {
    const t = tracks.get(b.id);
    if (!t) return [];
    const r = route(b.route), { pos, bearing } = place(t, now);
    return [point(pos[0], pos[1], { id: b.id, name: r.name, color: color(r.color), text: color(r.text), bearing, on: view.type === 'bus' && view.id === b.id })];
  })));
}

function drawRoute() {
  let ps = [];
  if (view.type === 'line') ps = [0, 1].map(d => mainPattern(view.id, d)).filter(Boolean);
  if (view.type === 'bus') { const b = buses.find(x => x.id === view.id); ps = b ? [patternOf(b)].filter(Boolean) : []; }
  map.getSource('route').setData(fc(ps.map(p => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: p.line }, properties: { color: color(route(p.route).color) } }))));
  const ids = new Set(ps.flatMap(p => p.stops));
  if (view.type === 'stop') ids.add(view.id);
  map.getSource('route-stops').setData(fc([...ids].filter(s => net.stops[s]).map(s => point(net.stops[s].lon, net.stops[s].lat, { id: s, on: view.type === 'stop' && s === view.id }))));
  return ps;
}

function setupLayers() {
  const c = document.createElement('canvas'); c.width = c.height = 32;
  const g = c.getContext('2d');
  g.beginPath(); g.moveTo(16, 3); g.lineTo(27, 26); g.lineTo(5, 26); g.closePath(); g.fill();
  map.addImage('bus-direction', g.getImageData(0, 0, 32, 32), { sdf: true, pixelRatio: 2 });

  for (const s of ['route', 'stops', 'route-stops', 'buses']) map.addSource(s, { type: 'geojson', data: fc([]) });
  map.getSource('stops').setData(fc(Object.entries(net.stops).map(([id, s]) => point(s.lon, s.lat, { id, name: s.name }))));

  const ink = dark ? '#dfe6ec' : '#33414e', paper = dark ? '#171c22' : '#ffffff';
  map.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 5, 'line-opacity': .65 } });
  const stopPaint = { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 3, 17, 7], 'circle-color': paper, 'circle-stroke-color': ink, 'circle-stroke-width': 1.5 };
  map.addLayer({ id: 'stops', type: 'circle', source: 'stops', minzoom: 14, paint: stopPaint });
  map.addLayer({ id: 'route-stops', type: 'circle', source: 'route-stops', paint: { ...stopPaint, 'circle-radius': ['case', ['get', 'on'], 11, 5], 'circle-color': ['case', ['get', 'on'], dark ? '#7bb8f0' : '#0f5fa8', paper] } });
  map.addLayer({ id: 'stop-names', type: 'symbol', source: 'stops', minzoom: 15.5, layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-anchor': 'top', 'text-offset': [0, .8] }, paint: { 'text-color': ink, 'text-halo-color': paper, 'text-halo-width': 1.5 } });
  map.addLayer({ id: 'buses', type: 'circle', source: 'buses', paint: { 'circle-radius': ['case', ['get', 'on'], 17, 13], 'circle-color': ['get', 'color'], 'circle-stroke-color': ['case', ['get', 'on'], ink, '#ffffff'], 'circle-stroke-width': ['case', ['get', 'on'], 3, 1.5] } });
  map.addLayer({ id: 'bus-names', type: 'symbol', source: 'buses', layout: { 'icon-image': 'bus-direction', 'icon-rotate': ['get', 'bearing'], 'icon-rotation-alignment': 'map', 'icon-offset': [0, -18], 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': 11, 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'icon-color': ['get', 'color'], 'text-color': ['get', 'text'] } });

  const hits = ['buses', 'route-stops', 'stops'];
  map.on('click', e => {
    const hit = map.queryRenderedFeatures([[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]], { layers: hits });
    const f = hits.map(l => hit.find(x => x.layer.id === l)).find(Boolean);
    if (f) go({ type: f.layer.id === 'buses' ? 'bus' : 'stop', id: String(f.properties.id) }, false);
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
  dirty = true; render();
  content.scrollTop = 0;
  if (!move) return;
  if (view.type === 'stop') { const s = net.stops[view.id]; fly(s.lon, s.lat, 16); }
  if (view.type === 'bus') { const b = buses.find(x => x.id === view.id); if (b) fly(b.lon, b.lat, 15); }
  if (view.type === 'line' && ps.length) {
    const box = new maplibregl.LngLatBounds();
    ps.forEach(p => p.line.forEach(c => box.extend(c)));
    map.fitBounds(box, { padding: padding(), animate: !still.matches });
  }
}

const back = '<button class="link" data-go="home">Voltar</button>';
const stopRow = id => `<button class="row" data-go="stop" data-id="${esc(id)}"><span class="grow">${esc(net.stops[id].name)}<br><span class="soft">${esc(id)} · ${esc(net.stops[id].routes.map(r => route(r).name).join(', '))}</span></span></button>`;

function render() {
  const q = plain($('#search').value.trim());
  if (q) return renderSearch(q);
  ({ home: renderHome, line: renderLine, bus: renderBus, stop: renderStop })[view.type]();
}

const lineIds = () => Object.keys(net.routes).sort((a, b) => a.localeCompare(b, 'pt', { numeric: true }));

function renderHome() {
  const count = {};
  buses.forEach(b => { count[b.route] = (count[b.route] ?? 0) + 1; });
  const active = lineIds().filter(id => count[id]), known = favs.filter(id => net.stops[id]);
  content.innerHTML = `<h3>Paragens favoritas</h3>${known.map(stopRow).join('') || '<p class="soft">Abre uma paragem e guarda-a para a teres aqui.</p>'}
    <h3>Linhas a circular agora</h3><div class="lines">${active.map(id => `<button data-go="line" data-id="${esc(id)}" title="${esc(route(id).long)}" style="padding:0">${badge(route(id))}</button>`).join('') || '<p class="soft">Sem autocarros localizados neste momento.</p>'}</div>`;
}

function renderSearch(q) {
  const lines = lineIds().filter(id => plain(`${id} ${route(id).name} ${route(id).long}`).includes(q)).slice(0, 8);
  const stops = Object.keys(net.stops).filter(id => plain(`${net.stops[id].name} ${id}`).includes(q))
    .sort((a, b) => (plain(b) === q) - (plain(a) === q) || net.stops[a].name.localeCompare(net.stops[b].name, 'pt')).slice(0, 25);
  content.innerHTML = lines.map(id => `<button class="row" data-go="line" data-id="${esc(id)}">${badge(route(id))}<span class="grow">${esc(route(id).long)}</span></button>`).join('') + stops.map(stopRow).join('')
    || '<p class="soft">Nada encontrado. Experimenta o número da linha, o nome da paragem ou o código dela.</p>';
}

const busRow = b => `<button class="row" data-go="bus" data-id="${esc(b.id)}"><span class="grow">${esc(patternOf(b)?.head ?? 'Destino desconhecido')}<br><span class="soft">${b.fleet ? `Autocarro ${esc(b.fleet)}` : 'Autocarro'}</span></span><span class="soft">${speedText(b)}</span></button>`;

function renderLine() {
  const r = route(view.id), list = buses.filter(b => b.route === view.id).sort((a, b) => a.dir - b.dir);
  content.innerHTML = `${back}<div class="top">${badge(r)}<h2>${esc(r.long)}</h2></div><h3>${list.length} a circular</h3>${list.map(busRow).join('') || '<p class="soft">Nenhum autocarro localizado nesta linha.</p>'}`;
}

function renderBus() {
  const b = buses.find(x => x.id === view.id);
  if (!b) { content.innerHTML = `${back}<p>Este autocarro deixou de enviar a localização.</p>`; return; }
  const r = route(b.route), age = b.at ? Math.max(0, Math.round((Date.now() + clockSkew - b.at) / 1000)) : null;
  const facts = [b.fleet && `Autocarro ${b.fleet}`, speedText(b), age != null && `posição de há ${age < 90 ? `${age} s` : `${Math.round(age / 60)} min`}`].filter(Boolean);
  content.innerHTML = `${back}<div class="top">${badge(r)}<h2>${esc(patternOf(b)?.head ?? r.long)}</h2></div>
    <p class="soft">${esc(facts.join(' · '))}</p>
    <h3>Próximas paragens (aproximado)</h3>${nextStops(b).map(stopRow).join('') || '<p class="soft">Percurso indisponível.</p>'}
    <button class="link" data-go="line" data-id="${esc(b.route)}">Ver toda a linha ${esc(r.name)}</button>`;
}

function delayText(d) {
  if (d == null) return '';
  const m = Math.round(d);
  return m >= 2 ? `<span class="late">${m} min de atraso</span>` : m <= -2 ? `${-m} min adiantado` : '<span class="ok">a horas</span>';
}

async function renderStop() {
  const id = view.id, s = net.stops[id], token = viewToken;
  const head = () => `${back}<div class="top"><div class="grow"><h2>${esc(s.name)}</h2><span class="soft">Paragem ${esc(id)}</span></div><button class="link" data-fav="${esc(id)}">${favs.includes(id) ? 'Remover favorita' : 'Guardar'}</button></div>`;
  if (view.html) content.innerHTML = head() + view.html;
  else content.innerHTML = `${head()}<p class="soft">A carregar chegadas…</p>`;
  let html;
  try {
    const r = await fetch(`/api/stops/${encodeURIComponent(id)}`);
    if (!r.ok) throw new Error(r.status);
    const { arrivals } = await r.json();
    html = arrivals.map(a => {
      const bus = buses.find(b => b.trip && b.trip === a.trip), tag = bus ? 'button' : 'div';
      return `<${tag} class="row" ${bus ? `data-go="bus" data-id="${esc(bus.id)}"` : ''}>${badge({ name: a.route, color: a.color, text: a.text })}<span class="grow">${esc(a.head)}<br><span class="soft">${delayText(a.delay)}${bus ? ' · ver no mapa' : ''}</span></span><span class="time">${a.min < 1 ? 'A chegar' : `${esc(a.min)} min`}</span></${tag}>`;
    }).join('') || '<p>Sem autocarros previstos para breve nesta paragem.</p>';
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
  const old = Date.now() - lastOk > 45_000;
  $('#status').className = old ? 'error' : '';
  $('#status').textContent = old ? 'Sem ligação aos dados' : `${buses.length} autocarros`;
}

async function refresh() {
  try {
    const r = await fetch('/api/vehicles');
    if (!r.ok) throw new Error(r.status);
    const d = await r.json();
    buses = d.vehicles; clockSkew = d.now - Date.now(); lastOk = Date.now();
    if (view.type === 'bus' && !buses.some(b => b.id === view.id)) { // no fim da viagem o mesmo autocarro muda de identificador
      const same = view.fleet && buses.find(b => b.fleet === view.fleet);
      if (same) { view.id = same.id; view.route = same.route; drawRoute(); }
    }
    track(d.every); dirty = true;
    if (!$('#search').value.trim() && !content.contains(document.activeElement)) render();
    else if (view.type === 'stop' && !$('#search').value.trim()) renderStop();
  } catch (e) { console.warn('Falha ao atualizar', e); }
  status();
}

async function loop() {
  if (!document.hidden) await refresh();
  setTimeout(loop, 5_000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && net && Date.now() - lastOk > 5_000) refresh(); });

try {
  const [data] = await Promise.all([
    fetch('/data.json').then(r => { if (!r.ok) throw new Error('data.json em falta: corre "npm run data"'); return r.json(); }),
    new Promise(ok => (map.isStyleLoaded() ? ok() : map.once('style.load', ok))),
  ]);
  net = data;
  setupLayers(); render(); loop(); requestAnimationFrame(frame);
} catch (e) {
  console.error(e);
  $('#status').className = 'error'; $('#status').textContent = 'Erro ao iniciar';
  content.innerHTML = `<p class="late">${esc(e.message)}</p>`;
}
