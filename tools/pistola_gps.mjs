// Ubica un GPS de digiCAR en la marquesina (A/B) y la fila (1..14) del patio. Módulo puro, sin Firestore.
// Medido el 30-11 (88 lecturas): marquesina acierta 91–94 %, fila exacta ~35 %, fila ±1 77–87 %. Solo sirve para acotar
// candidatos, nunca para decidir solo.

// Cargadores de las puntas (referencias del jefe). El punto de cada cargador es el centro de sus 2 filas.
export const REF = {
  A: { desde: { lat: -33.561989, lng: -70.557028, fila: 1.5 }, hasta: { lat: -33.561633, lng: -70.557392, fila: 11.5 }, filas: 12 },
  B: { desde: { lat: -33.561964, lng: -70.556878, fila: 1.5 }, hasta: { lat: -33.561550, lng: -70.557306, fila: 13.5 }, filas: 14 },
};
// Desfase fijo GPS − cargador en metros (el equipo va en la cabina, trompa al oeste).
export const DESFASE = { A: { x: 8.0, y: -0.6 }, B: { x: 9.6, y: 0.0 } };
export const MAX_M = 25;

const LAT0 = REF.A.desde.lat;
const LNG0 = REF.A.desde.lng;
const aMetros = (lat, lng) => ({ x: (lng - LNG0) * 111320 * Math.cos((LAT0 * Math.PI) / 180), y: (lat - LAT0) * 110540 });

/// Fila de una pistola (A1-L=1 … A6-R=12; B7-L=1 … B13-R=14). Igual que filaDe de lib/data/catalogos.dart.
export function filaDe(pistola) {
  const m = /^([AB])(\d+)-([LR])$/.exec(String(pistola ?? '').trim().toUpperCase());
  if (!m) return null;
  const n = Number(m[2]) - (m[1] === 'A' ? 1 : 7);
  if (n < 0 || n >= (m[1] === 'A' ? 6 : 7)) return null;
  return n * 2 + (m[3] === 'L' ? 1 : 2);
}

/// Posición (metros locales) del cargador en esa marquesina y fila (interpolada sobre la línea de las puntas; admite decimales).
export function puntoFila(marquesina, fila) {
  const r = REF[marquesina];
  const a = aMetros(r.desde.lat, r.desde.lng);
  const b = aMetros(r.hasta.lat, r.hasta.lng);
  const k = (fila - r.desde.fila) / (r.hasta.fila - r.desde.fila);
  return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
}

/// { marquesina, fila, distM } de la fila más cercana (tras restar el desfase de cada marquesina); null si queda a > 25 m de todo.
/// [maxM] cambia ese límite (Infinity = siempre devuelve la fila más cercana, para medir qué tan lejos está).
export function ubicarGps(lat, lng, maxM = MAX_M) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const p = aMetros(lat, lng);
  let mejor = null;
  for (const m of ['A', 'B']) {
    const x = p.x - DESFASE[m].x;
    const y = p.y - DESFASE[m].y;
    for (let f = 1; f <= REF[m].filas; f++) {
      const q = puntoFila(m, f);
      const d = Math.hypot(x - q.x, y - q.y);
      if (!mejor || d < mejor.distM) mejor = { marquesina: m, fila: f, distM: d };
    }
  }
  return mejor && mejor.distM <= maxM ? mejor : null;
}

/// ¿El GPS cae en la marquesina de esa pistola y a ±1 fila?
export function cercaDePistola(lat, lng, pistola) {
  const fp = filaDe(pistola);
  const u = ubicarGps(lat, lng);
  if (fp == null || !u) return false;
  return u.marquesina === String(pistola).trim().toUpperCase()[0] && Math.abs(u.fila - fp) <= 1;
}
