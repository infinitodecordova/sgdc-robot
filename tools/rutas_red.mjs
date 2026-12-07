// Recorridos F10 y F13 (Red Movilidad): trazado de ida (Juanita → Camilo Henríquez) y regreso
// (Camilo Henríquez → Juanita). Se bajan de red.cl una vez al día y quedan guardados en
// config/rutasRed (Firestore no acepta listas dentro de listas: se guardan como lat,lng,lat,lng…).
//
// Con eso, para cada bus en ruta se calcula en qué recorrido y sentido va, y cuántos km le faltan.

// F09 y F12 (apoyo a Pie Andino) se bajan igual, pero NO entran a ubicarEnRuta: comparten calles con las otras y solo se
// reconocen por sus tramos exclusivos (ruta_apoyo.mjs).
export const RUTAS_APOYO = ['F09', 'F12'];
const RUTAS = ['F10', 'F13', '114', '104', ...RUTAS_APOYO];
const url = (r) => `https://www.red.cl/restservice_v2/rest/conocerecorrido?codsint=${r}`;
const DIA = 24 * 3600 * 1000;
const MAX_DIST_RUTA = 90; // metros: más lejos que esto del trazado = no va en ese recorrido
const DIST_PROPIO = 60; // metros: a menos que esto de UNA sola ruta (y las demás a > MAX_DIST_RUTA) = tramo propio, confirma la ruta
const MIN_AVANCE = 40; // metros que tiene que avanzar entre pasadas para saber el sentido

export function metros(a, b) {
  const R = 6371000;
  const rad = Math.PI / 180;
  const x = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.sqrt(x * x + y * y) * R;
}

/// [[lat,lng]…] o [{lat,lng}…] → plano [lat,lng,lat,lng…] (corrige si vienen al revés).
function aPlano(path) {
  const out = [];
  for (const p of path ?? []) {
    let lat = Array.isArray(p) ? p[0] : p?.lat;
    let lng = Array.isArray(p) ? p[1] : (p?.lng ?? p?.lon);
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;
    if (lat < -60) [lat, lng] = [lng, lat]; // venía lng,lat
    out.push(Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6);
  }
  return out;
}

/// Plano → puntos con km acumulados.
export function desplegar(plano) {
  const pts = [];
  let km = 0;
  for (let i = 0; i + 1 < plano.length; i += 2) {
    const p = { lat: plano[i], lng: plano[i + 1] };
    if (pts.length) km += metros(pts[pts.length - 1], p) / 1000;
    pts.push({ ...p, km });
  }
  return { pts, total: km };
}

/// Trazados listos para usar: { F10: { ida: {pts,total}, regreso: {...} }, F13: … } o null.
export async function cargarRutas(db, FieldValue) {
  const ref = db.doc('config/rutasRed');
  const g = (await ref.get()).data();
  // Sin alguna de las rutas (p. ej. F09/F12 recién agregadas) no está fresco aunque sea de hoy.
  const fresco = g?.rutas && RUTAS.every((r) => g.rutas[r]) && g?.fecha?.toMillis && Date.now() - g.fecha.toMillis() < DIA;
  let planos = g?.rutas ?? null;
  if (!fresco) {
    // Ruta por ruta: si una falla o viene corta, se conserva el trazado guardado de esa ruta y se sigue con las demás.
    const nuevos = {};
    const fallaron = [];
    for (const r of RUTAS) {
      try {
        const c = new AbortController();
        const t = setTimeout(() => c.abort(), 15000);
        const resp = await fetch(url(r), { signal: c.signal }).finally(() => clearTimeout(t));
        if (!resp.ok) throw new Error(`red.cl respondió ${resp.status}`);
        const j = await resp.json();
        const ruta = { ida: aPlano(j.ida?.path), regreso: aPlano(j.regreso?.path) };
        if (ruta.ida.length < 20 || ruta.regreso.length < 20) throw new Error('el trazado vino vacío');
        nuevos[r] = ruta;
      } catch (e) {
        fallaron.push(r);
        console.warn(`Rutas Red: falló ${r} (${e.message})${g?.rutas?.[r] ? ', conservo el trazado guardado' : ''}.`);
        if (g?.rutas?.[r]) nuevos[r] = g.rutas[r];
      }
    }
    if (fallaron.length < RUTAS.length) {
      try {
        planos = nuevos;
        const kb = Math.round(JSON.stringify(nuevos).length / 1024);
        if (kb > 700) console.warn(`Rutas Red: el documento pesa ~${kb} KB (cerca del tope de 1 MiB de Firestore).`);
        await ref.set({ rutas: nuevos, fecha: FieldValue.serverTimestamp() });
        const ok = RUTAS.filter((r) => !fallaron.includes(r));
        console.log(`Rutas Red: trazados ${ok.join(', ') || 'ninguno'} actualizados (~${kb} KB)${fallaron.length ? `; sin actualizar: ${fallaron.join(', ')}` : ''}.`);
      } catch (e) {
        console.warn('Rutas Red: no se pudieron guardar los trazados:', e.message);
      }
    } else {
      console.warn('Rutas Red: no se pudieron bajar los trazados', planos ? '(uso los guardados).' : '.');
    }
  }
  if (!planos) return null;
  const rutas = {};
  for (const [r, s] of Object.entries(planos)) rutas[r] = { ida: desplegar(s.ida), regreso: desplegar(s.regreso) };
  return rutas;
}

/// Punto más cercano del trazado: { dist (m), km (avance desde el inicio) }.
export function proyectar(t, p) {
  let mejor = { dist: Infinity, km: 0 };
  const rad = Math.PI / 180;
  const cos = Math.cos(p.lat * rad);
  for (let i = 0; i + 1 < t.pts.length; i++) {
    const a = t.pts[i];
    const b = t.pts[i + 1];
    // Plano local en metros con origen en a.
    const bx = (b.lng - a.lng) * cos * 111320;
    const by = (b.lat - a.lat) * 110540;
    const px = (p.lng - a.lng) * cos * 111320;
    const py = (p.lat - a.lat) * 110540;
    const l2 = bx * bx + by * by;
    const u = l2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / l2));
    const dx = px - u * bx;
    const dy = py - u * by;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d < mejor.dist) mejor = { dist: d, km: a.km + (u * Math.sqrt(l2)) / 1000 };
  }
  return mejor;
}

/**
 * En qué recorrido y sentido va el bus, comparando con su posición anterior.
 * Devuelve { ruta, sentido: 'ida'|'regreso', faltaKm, totalKm, confirmado } o null si no va por F10/F13/114/104.
 *   ida = de Juanita hacia Camilo Henríquez (vuelve al terminal); regreso = hacia Juanita.
 * Tramos compartidos (07-12): F10/F13 y 114/104 comparten calles, ahí la cercanía no decide. Con la ruta previa entre las
 * candidatas (a <= 90 m) se queda con ella; solo cambia de ruta cuando la previa ya no es candidata. `confirmado` = true si
 * es la única ruta a <= 90 m y está a < 60 m (tramo propio). Sin previa en tramo compartido devuelve la más cercana con
 * `confirmado: false` (quien guarda `ultimaRuta` no la usa si ya tenía una).
 */
export function ubicarEnRuta(rutas, actual, antes, previo) {
  if (!rutas || actual?.lat == null || actual?.lng == null) return null;
  const cand = [];
  for (const [ruta, s] of Object.entries(rutas)) {
    if (RUTAS_APOYO.includes(ruta)) continue; // F09/F12 no se deciden por cercanía (ver ruta_apoyo.mjs)
    for (const sentido of ['ida', 'regreso']) {
      const t = s[sentido];
      const ahora = proyectar(t, actual);
      if (ahora.dist > MAX_DIST_RUTA) continue;
      const pre = antes?.lat != null ? proyectar(t, antes) : null;
      const avance = pre && pre.dist <= MAX_DIST_RUTA ? (ahora.km - pre.km) * 1000 : null;
      cand.push({ ruta, sentido, dist: ahora.dist, km: ahora.km, total: t.total, avance });
    }
  }
  if (!cand.length) return null;
  const rutasCand = new Set(cand.map((c) => c.ruta));
  const cercana = [...cand].sort((a, b) => a.dist - b.dist)[0];
  // 1) La ruta previa si sigue entre las candidatas; 2) si no, la más cercana.
  const rutaElegida = previo?.ruta && rutasCand.has(previo.ruta) ? previo.ruta : cercana.ruta;
  const confirmado = rutasCand.size === 1 && cercana.dist < DIST_PROPIO;
  const deRuta = cand.filter((c) => c.ruta === rutaElegida);
  // Sentido: el que avanza hacia adelante; si está detenido, el mismo de la pasada anterior; si no, el más cercano.
  const avanzando = deRuta.filter((c) => c.avance != null && c.avance >= MIN_AVANCE);
  let elegido;
  if (avanzando.length) {
    elegido = avanzando.find((c) => c.sentido === previo?.sentido) ?? avanzando.sort((a, b) => a.dist - b.dist)[0];
  } else {
    // Sin movimiento ni historia no se sabe el sentido: mejor no decir nada.
    if (!previo) return null;
    elegido = deRuta.find((c) => c.sentido === previo?.sentido) ?? deRuta.sort((a, b) => a.dist - b.dist)[0];
  }
  return {
    ruta: elegido.ruta,
    sentido: elegido.sentido,
    faltaKm: Math.round((elegido.total - elegido.km) * 10) / 10,
    totalKm: Math.round(elegido.total * 10) / 10,
    confirmado,
  };
}
