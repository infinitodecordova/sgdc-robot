// Avance de ruta del Sinóptico dentro de digicar/flota (campo `sinoptico`). La app ya escucha digicar/flota; así no
// necesita otro listener. digicar_sync lee sinoptico/flota como máx. 1 vez cada 3 min (~480 lecturas/día) y copia solo
// { serv, sent, km, largo, dCH } de los buses con ruta. Sin datos o viejos (> 15 min): null (no se escribe el campo).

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
    buses[ppu] = { serv: r.serv ?? null, sent: r.sent, km: r.km ?? null, largo: r.largo ?? null, dCH };
  }
  return { en, buses };
}

/// Lector con caché de 3 min (también cuando falla o no existe): nunca lanza. → async (ahoraMs) => campo | null.
export function crearLectorSinoptico(db, { cacheMs = CACHE_SINOPTICO_MS } = {}) {
  let ultimo = null;
  let leidoMs = -Infinity;
  return async (ahoraMs = Date.now()) => {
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
}
