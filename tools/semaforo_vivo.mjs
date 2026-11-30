// Semáforo (colección `semaforoch`, 48 buses) en memoria para el vigilante SGDC.
// Antes cada revisión (Cuadra, corrección SGDC y taller, propuestas, cierre) hacía get() de la colección completa:
// 48 lecturas × muchas veces por hora. Ahora un solo listener: 48 lecturas al conectar + 1 por cada doc que cambia.
// Los docs guardados son los QueryDocumentSnapshot del propio listener (id, ref, data()), igual que `get().docs`.
// Solo para el vigilante (`--vigilar`); la pasada única sigue usando get().

export const ESPERA_PRIMER_SNAPSHOT_MS = 15000;

/// db: Firestore. Devuelve { docs(), detener(), estadisticas(), asentar() }.
export function iniciarSemaforoVivo(db, { esperaMs = ESPERA_PRIMER_SNAPSHOT_MS } = {}) {
  const mapa = new Map(); // id → doc
  let listo = false;
  let fallo = null;
  let detenido = false;
  let lecturas = 0; // lecturas de documentos que cobra el listener (conexión + cambios) y los respaldos get()
  let evitadas = 0; // lecturas de colección completa que NO se hicieron
  let usos = 0;
  let avisar; // despierta a quien espera el primer snapshot
  const primero = new Promise((ok) => { avisar = ok; });

  const cerrar = db.collection('semaforoch').onSnapshot(
    (snap) => {
      for (const c of snap.docChanges()) {
        lecturas++;
        if (c.type === 'removed') mapa.delete(c.doc.id);
        else mapa.set(c.doc.id, c.doc);
      }
      listo = true;
      avisar();
    },
    (e) => {
      fallo = e;
      avisar();
    },
  );

  return {
    /// Los docs del semáforo. Espera el primer snapshot; si el listener falló o no llega, hace get() normal.
    async docs() {
      usos++;
      if (!listo && !fallo && !detenido) {
        let t;
        await Promise.race([primero, new Promise((ok) => { t = setTimeout(ok, esperaMs); })]);
        clearTimeout(t);
      }
      if (listo && !fallo && !detenido) {
        evitadas += mapa.size;
        return [...mapa.values()];
      }
      const s = await db.collection('semaforoch').get();
      lecturas += s.docs.length;
      return s.docs;
    },
    /// Pausa corta tras una escritura propia para que el listener alcance a traerla (el listener del admin SDK
    /// no ve la escritura antes de que el servidor la confirme).
    asentar: (ms = 2000) => (listo && !fallo ? new Promise((ok) => setTimeout(ok, ms)) : Promise.resolve()),
    estadisticas: () => ({ lecturas, evitadas, usos, fallo: fallo?.message ?? null }),
    detener() {
      detenido = true;
      try { cerrar(); } catch { /* ya cerrado */ }
    },
  };
}

/// Línea de log al terminar la corrida.
export function lineaSemaforoVivo(est) {
  const total = est.lecturas + est.evitadas;
  return `Semáforo en memoria: ${est.lecturas} lecturas (en vez de ~${total}), ${est.usos} usos` +
    (est.fallo ? ` · el listener falló (${est.fallo}), se usó get()` : '');
}

/// Docs del semáforo: de la memoria del vigilante si hay [leerBuses] (async () => docs); si no, get() como siempre.
export async function docsSemaforo(db, leerBuses = null) {
  return leerBuses ? leerBuses() : (await db.collection('semaforoch').get()).docs;
}
