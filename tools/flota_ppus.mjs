// Las PPU del semáforo, guardadas un día en privado/flota (1 lectura) en vez de leer los 48 buses en cada corrida.
// Las usan digiCAR, el planillón y el vigilante SGDC.

export const EDAD_MAXIMA_FLOTA_MS = 24 * 3600 * 1000;
const ppuClave = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/// Set de PPU (sin guiones, mayúsculas). Si privado/flota no existe o tiene más de 24 h, lee la colección
/// una vez y lo rehace.
export async function leerFlota(db, ahora = Date.now()) {
  const ref = db.doc('privado/flota');
  const g = await ref.get();
  const datos = g.data();
  const edad = ahora - (datos?.fecha?.toMillis?.() ?? 0);
  if (g.exists && Array.isArray(datos?.ppus) && edad < EDAD_MAXIMA_FLOTA_MS) return new Set(datos.ppus);
  const s = await db.collection('semaforoch').get();
  const flota = new Set(s.docs.map((d) => ppuClave(d.data().ppu ?? d.id)).filter(Boolean));
  const { Timestamp } = await import('firebase-admin/firestore');
  await ref.set({ ppus: [...flota], fecha: Timestamp.now() });
  return flota;
}
