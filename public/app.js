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
const still = matchMedia('(prefers-reduced-motion: reduce)');
const content = $('#content');

let net, buses = [], shown = new Map(), clockSkew = 0, lastOk = 0;
let view = { type: 'home' }, viewToken = 0;
let favs = [];
try { favs = JSON.parse(localStorage.getItem('favs')) ?? []; } catch {}

const map = new maplibregl.Map({
  container: 'map', center: [-8.615, 41.158], zoom: 12.5, attributionControl: { compact: true },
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

function drawBuses() {
  const list = visibleBuses(), from = shown, start = performance.now();
  const to = new Map(list.map(b => [b.id, [b.lon, b.lat]]));
  const frame = now => {
    if (shown !== to) return; // chegou uma atualização mais recente
    const k = still.matches ? 1 : Math.min(1, (now - start) / 1500);
    map.getSource('buses').setData(fc(list.map(b => {
      const a = from.get(b.id), z = to.get(b.id), jump = !a || dist(a, z) > 1500;
      const r = route(b.route);
      const p = jump ? z : [a[0] + (z[0] - a[0]) * k, a[1] + (z[1] - a[1]) * k];
      return point(p[0], p[1], { id: b.id, name: r.name, color: color(r.color), text: color(r.text), bearing: b.bearing, on: view.type === 'bus' && view.id === b.id });
    })));
    if (k < 1) requestAnimationFrame(frame);
  };
  shown = to;
  requestAnimationFrame(frame);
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
  map.addLayer({ id: 'bus-arrow', type: 'symbol', source: 'buses', layout: { 'icon-image': 'bus-direction', 'icon-rotate': ['get', 'bearing'], 'icon-rotation-alignment': 'map', 'icon-offset': [0, -18], 'icon-allow-overlap': true, 'icon-ignore-placement': true }, paint: { 'icon-color': ['get', 'color'] } });
  map.addLayer({ id: 'buses', type: 'circle', source: 'buses', paint: { 'circle-radius': ['case', ['get', 'on'], 17, 13], 'circle-color': ['get', 'color'], 'circle-stroke-color': ['case', ['get', 'on'], ink, '#ffffff'], 'circle-stroke-width': ['case', ['get', 'on'], 3, 1.5] } });
  map.addLayer({ id: 'bus-names', type: 'symbol', source: 'buses', layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': 11, 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'text-color': ['get', 'text'] } });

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
  if (view.type === 'bus') view.route = buses.find(b => b.id === view.id)?.route;
  const ps = drawRoute();
  drawBuses(); render();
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

const busRow = b => `<button class="row" data-go="bus" data-id="${esc(b.id)}"><span class="grow">${esc(patternOf(b)?.head ?? 'Destino desconhecido')}<br><span class="soft">Autocarro ${esc(b.id)}</span></span><span class="soft">${b.speed} km/h</span></button>`;

function renderLine() {
  const r = route(view.id), list = buses.filter(b => b.route === view.id).sort((a, b) => a.dir - b.dir);
  content.innerHTML = `${back}<div class="top">${badge(r)}<h2>${esc(r.long)}</h2></div><h3>${list.length} a circular</h3>${list.map(busRow).join('') || '<p class="soft">Nenhum autocarro localizado nesta linha.</p>'}`;
}

function renderBus() {
  const b = buses.find(x => x.id === view.id);
  if (!b) { content.innerHTML = `${back}<p>Este autocarro deixou de enviar a localização.</p>`; return; }
  const r = route(b.route), age = Math.max(0, Math.round((Date.now() + clockSkew - b.at) / 1000));
  content.innerHTML = `${back}<div class="top">${badge(r)}<h2>${esc(patternOf(b)?.head ?? r.long)}</h2></div>
    <p class="soft">Autocarro ${esc(b.id)} · ${b.speed} km/h · posição de há ${age < 90 ? `${age} s` : `${Math.round(age / 60)} min`}</p>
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
    drawBuses();
    if (!$('#search').value.trim() && !content.contains(document.activeElement)) render();
    else if (view.type === 'stop' && !$('#search').value.trim()) renderStop();
  } catch (e) { console.warn('Falha ao atualizar', e); }
  status();
}

async function loop() {
  if (!document.hidden) await refresh();
  setTimeout(loop, 12_000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && net && Date.now() - lastOk > 12_000) refresh(); });

try {
  const [data] = await Promise.all([
    fetch('/data.json').then(r => { if (!r.ok) throw new Error('data.json em falta: corre "npm run data"'); return r.json(); }),
    new Promise(ok => (map.isStyleLoaded() ? ok() : map.once('style.load', ok))),
  ]);
  net = data;
  setupLayers(); render(); loop();
} catch (e) {
  console.error(e);
  $('#status').className = 'error'; $('#status').textContent = 'Erro ao iniciar';
  content.innerHTML = `<p class="late">${esc(e.message)}</p>`;
}
