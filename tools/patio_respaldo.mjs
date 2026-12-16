// Decide cuándo se escribe Firestore (marquesinas/estado) mientras el patio en vivo va por Realtime Database.
// Modo respaldo: config/app.patioRtdb encendido y la última escritura RTDB salió bien -> Firestore solo cada 5 min.
// Cualquier otro caso (apagado, desconocido, sin escritor RTDB, RTDB falló) = modo normal: Firestore en cada decisión.

export const RESPALDO_MS = 5 * 60 * 1000;

/// ¿Está en modo respaldo? patioRtdb: true/false/null (null = aún desconocido).
export function enModoRespaldo({ patioRtdb, rtdbOk, hayEscritor }) {
  return patioRtdb === true && !!hayEscritor && rtdbOk === true;
}

/// ¿Escribir Firestore en esta decisión? ultimaFirestoreMs null = nunca en esta corrida.
export function debeEscribirFirestore({ patioRtdb, rtdbOk, hayEscritor, ultimaFirestoreMs, ahoraMs, respaldoMs = RESPALDO_MS }) {
  if (!enModoRespaldo({ patioRtdb, rtdbOk, hayEscritor })) return true;
  if (ultimaFirestoreMs == null) return true;
  return ahoraMs - ultimaFirestoreMs >= respaldoMs;
}

/// Estando en respaldo, si el interruptor deja de estar encendido hay que escribir Firestore ya (no esperar los 5 min).
export function debeForzarPorCambioDeModo({ modoRespaldo, patioRtdb }) {
  return modoRespaldo === true && patioRtdb !== true;
}

/// La decisión de escribir cuenta como hecha (avanzan firmas y hora) si algún lado quedó bien.
/// rtdbOk/fsOk: true = salió bien, false = falló, null = no se intentó.
export function decisionHecha({ rtdbOk, fsOk }) {
  return rtdbOk === true || fsOk === true;
}

/// En modo respaldo, Firestore se escribe cada 5 min reales: pide una decisión aunque no haya cambios.
export function debeRespaldarFirestore({ modoRespaldo, ultimaFirestoreMs, ahoraMs, respaldoMs = RESPALDO_MS }) {
  return modoRespaldo === true && ultimaFirestoreMs != null && ahoraMs - ultimaFirestoreMs >= respaldoMs;
}

export const FALLOS_FS_AVISO = 3;

/// ¿Avisar en errores que Firestore no escribe? 3 fallas seguidas en modo normal, o fallan los dos lados.
export function debeAvisarFirestore({ fallosFs, respaldo, rtdbOk, fsOk }) {
  if (fsOk !== false) return false;
  return rtdbOk === false || (!respaldo && fallosFs >= FALLOS_FS_AVISO);
}
