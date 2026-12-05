// Sonda liviana a Marquesinas: señal propia de "posible corte", independiente del robot del patio (que el robot no corra
// no prueba que el servicio esté caído). La corre el vigilante SGDC cada 4 min, a cualquier hora (24/7 desde el 04-12).
// GET a la raíz del servidor, sin credenciales ni cookies, sin seguir redirecciones y sin reintentos (la cadencia ya lo
// cubre). Cualquier respuesta HTTP < 500 (también 3xx/4xx) = el servidor está vivo. El log es público: nunca la URL.
//
// Costo en Firestore: 0 lecturas por sonda; 1 lectura de privado/patioSonda al arrancar el vigilante; escrituras solo
// al abrir (2) y cerrar (2) un corte.
import { BASE } from './marquesinas_base.mjs';

export const URL_SONDA = new URL(BASE).origin + '/';

/// 'ok' (respondió algo < 500) | 'red' (sin respuesta: timeout, conexión, DNS, 5xx).
export function clasificarSonda({ status, error } = {}) {
  if (error || typeof status !== 'number') return 'red';
  return status < 500 ? 'ok' : 'red';
}

/// Motivo corto y sin datos sensibles para el log.
function motivoDe(error, status) {
  if (error) return error.name === 'TimeoutError' || error.name === 'AbortError' ? 'timeout' : (error.cause?.code ?? error.code ?? 'sin conexión');
  return `HTTP ${status}`;
}

/// { estado: 'ok'|'red', ms, motivo? }. Nunca lanza.
export async function sondear(url = URL_SONDA, { timeoutMs = 20000, fetchImpl = globalThis.fetch } = {}) {
  const t0 = Date.now();
  let status;
  let error;
  try {
    const r = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    status = r.status;
    r.body?.cancel?.().catch(() => {});
  } catch (e) {
    error = e;
  }
  const estado = clasificarSonda({ status, error });
  const ms = Date.now() - t0;
  return estado === 'ok' ? { estado, ms } : { estado, ms, motivo: motivoDe(error, status) };
}
