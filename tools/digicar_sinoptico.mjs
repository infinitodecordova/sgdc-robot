// Avance de ruta del Sinóptico dentro de digicar/flota (campo `sinoptico`). La app ya escucha digicar/flota; así no
// necesita otro listener. digicar_sync lee sinoptico/flota como máx. 1 vez cada 3 min (~480 lecturas/día) y copia solo
// { serv, sent, km, largo } de los buses con ruta. Sin datos o viejos (> 15 min): null (no se escribe el campo).

export const CACHE_SINOPTICO_MS = 3 * 60 * 1000;
export const VIEJO_SINOPTICO_MS = 15 * 60 * 1000;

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
    buses[ppu] = { serv: r.serv ?? null, sent: r.sent, km: r.km ?? null, largo: r.largo ?? null };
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
