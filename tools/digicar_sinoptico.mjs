// Avance de ruta del Sinóptico dentro de digicar/flota (campo `sinoptico`). La app ya escucha digicar/flota; así no
// necesita otro listener. digicar_sync lee sinoptico/flota como máx. 1 vez cada 3 min (~480 lecturas/día) y copia solo
// { serv, sent, km, largo, fin, ini, dCH } de los buses con ruta. Sin datos o viejos (> 15 min): null (no se escribe el campo).

export const CACHE_SINOPTICO_MS = 3 * 60 * 1000;
export const VIEJO_SINOPTICO_MS = 15 * 60 * 1000;

/// Terminal CH (U10-TCUV01 según el Sinóptico): punto de referencia de `dCH`.
export const CH = { lat: -33.561433, lng: -70.557493 };

/// Distancia en línea recta (haversine) en km entre dos puntos.
export function distanciaKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.sqrt(a));
}

const aMs = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : null);

/// Campo `sinoptico` de digicar/flota a partir de los datos de sinoptico/flota, o null si falta, está viejo o ok:false.
export function campoSinoptico(doc, ahoraMs = Date.now()) {
  if (!doc || doc.ok === false || !doc.buses) return null;
  const en = doc.actualizado;
  const ms = aMs(en);
  if (ms == null || ahoraMs - ms > VIEJO_SINOPTICO_MS) return null;
  const buses = {};
  for (const [ppu, b] of Object.entries(doc.buses)) {
    const r = b?.ruta;
    if (!r || !r.sent) continue;
    const dCH = Number.isFinite(b.lat) && Number.isFinite(b.lng)
      ? Math.round(distanciaKm(b.lat, b.lng, CH.lat, CH.lng) * 100) / 100
      : null;
    buses[ppu] = { serv: r.serv ?? null, sent: r.sent, km: r.km ?? null, largo: r.largo ?? null, fin: r.fin ?? null, ini: r.ini ?? null, dCH };
  }
  return { en, buses };
}

/// Lector con caché de 3 min (también cuando falla o no existe): nunca lanza. → async (ahoraMs) => campo | null.
export function crearLectorSinoptico(db, { cacheMs = CACHE_SINOPTICO_MS } = {}) {
  let ultimo = null;
  let leidoMs = -Infinity;
  const leer = async (ahoraMs = Date.now()) => {
    if (ahoraMs - leidoMs < cacheMs) return ultimo ? campoSinoptico(ultimo, ahoraMs) : null;
    leidoMs = ahoraMs;
    try {
      const snap = await db.doc('sinoptico/flota').get();
      ultimo = snap.exists ? snap.data() : null;
    } catch {
      ultimo = null;
    }
    return ultimo ? campoSinoptico(ultimo, ahoraMs) : null;
  };
  leer.ultimoDoc = () => ultimo; // doc crudo de la última lectura (sin lectura extra); null si falló o no existe
  return leer;
}

export const MAX_EDAD_POS_MS = 10 * 60 * 1000;
export const MIN_LEJOS_CH_M = 150;

const aMsFlex = (t) => (t == null ? null : t instanceof Date ? t.getTime() : typeof t.toMillis === 'function' ? t.toMillis() : Number.isFinite(t) ? t : null);
const mediana = (v) => {
  const o = [...v].sort((a, b) => a - b);
  const m = o.length >> 1;
  return o.length % 2 ? o[m] : (o[m - 1] + o[m]) / 2;
};
const percentil = (v, p) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.ceil(p * v.length) - 1)];

/// Compara la posición de digiCAR con la del Sinóptico (solo medición). busesDigicar: array de { ppu, lat, lng, posTs }
/// (posTs Date/ms/Timestamp) o mapa ppu → eso; docSinoptico: doc crudo de sinoptico/flota. Cuenta buses con posición de
/// ambos de ≤ 10 min, sin los que en ambos están a < 150 m de CH. → { n, medianaM, p90M, maxM, mas300, mas1km,
/// ganaDigicar, ganaSinoptico, medianaDifEdadS } o null si no hay nada que comparar. Nunca lanza.
export function compararPosiciones(busesDigicar, docSinoptico, ahoraMs = Date.now()) {
  try {
    const sb = docSinoptico?.buses;
    if (!sb || !busesDigicar) return null;
    const lista = Array.isArray(busesDigicar) ? busesDigicar : Object.entries(busesDigicar).map(([ppu, b]) => ({ ppu, ...b }));
    const dist = [];
    const difs = []; // edad digiCAR - edad Sinóptico (s): negativa = digiCAR más nuevo
    let ganaDigicar = 0;
    let ganaSinoptico = 0;
    for (const d of lista) {
      const s = sb[d?.ppu];
      const dMs = aMsFlex(d?.posTs);
      const sMs = aMsFlex(s?.gpsEn);
      if (!s || dMs == null || sMs == null) continue;
      if (![d.lat, d.lng, s.lat, s.lng].every(Number.isFinite)) continue;
      if (ahoraMs - dMs > MAX_EDAD_POS_MS || ahoraMs - sMs > MAX_EDAD_POS_MS) continue;
      const aCH = (la, ln) => distanciaKm(la, ln, CH.lat, CH.lng) * 1000;
      if (aCH(d.lat, d.lng) < MIN_LEJOS_CH_M && aCH(s.lat, s.lng) < MIN_LEJOS_CH_M) continue;
      dist.push(distanciaKm(d.lat, d.lng, s.lat, s.lng) * 1000);
      if (dMs > sMs) ganaDigicar++;
      else if (sMs > dMs) ganaSinoptico++;
      difs.push(Math.abs(dMs - sMs) / 1000);
    }
    if (!dist.length) return null;
    return {
      n: dist.length,
      medianaM: Math.round(mediana(dist)),
      p90M: Math.round(percentil(dist, 0.9)),
      maxM: Math.round(Math.max(...dist)),
      mas300: dist.filter((x) => x > 300).length,
      mas1km: dist.filter((x) => x > 1000).length,
      ganaDigicar,
      ganaSinoptico,
      medianaDifEdadS: Math.round(mediana(difs)),
    };
  } catch {
    return null;
  }
}

/// Línea de log (agregada, sin patentes ni coordenadas).
export const textoComparacion = (r) =>
  `Posición digiCAR vs Sinóptico: n=${r.n}, mediana ${r.medianaM} m, p90 ${r.p90M} m, máx ${r.maxM} m, `
  + `>300 m: ${r.mas300}, >1 km: ${r.mas1km}, GPS más nuevo: digiCAR ${r.ganaDigicar} / Sinóptico ${r.ganaSinoptico} `
  + `(diferencia mediana ${r.medianaDifEdadS} s)`;
