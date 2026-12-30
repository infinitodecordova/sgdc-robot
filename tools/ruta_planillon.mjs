// Ruta (`ultimaRuta`) de cada bus en digicar_sync: el planillón manda (07-12). La etiqueta por GPS saltaba entre F10/F13/104 en los
// tramos compartidos; si el bus tiene una salida con hora real en `planillon/hoy` de las últimas 3 h, la ruta es ese servicio
// (1040 = F10, 1043 = F13, 1014 = 114, 1004 = 104, 1094 = 124; -FTS no se toca: sigue el Sinóptico o el GPS). Excepción: si el bus está confirmado
// F09/F12 (ruta_apoyo.mjs) después de esa salida, gana F09/F12. Sin salida del planillón manda el Sinóptico (08-12: servicio fresco
// con mapeo, p. ej. T10TS = FTS aunque el trazado se vea como F13; caso SRPK56) y, sin él, el GPS; una lectura no confirmada del GPS
// (tramo compartido) no cambia la ruta que ya tenía. Prioridad (10-12): F09/F12 del Sinóptico (T1092/T1096) > Sinóptico con servicio real
// (F10/F13/F13c/114/104/124) > F09/F12 por GPS (ruta_apoyo.mjs) > planillón > GPS. El recorrido GPS por F09/F12 no pisa al Sinóptico fresco con
// servicio real (la plaza de Puente Alto y el desvío de las ferias comparten calles con F09/F12); FTS o Sinóptico viejo no bloquean.
// Costo: 1 lectura de `planillon/hoy` por corrida y luego como máximo 1 cada 10 min (~144/día); si falla se sigue sin él.
import { RUTAS_APOYO } from './rutas_red.mjs';
import { inicioDeRuta } from './sinoptico_largos.mjs';
import { msDeHoraChile } from './auto_san_carlos.mjs';
import { RUTA_DE_SERV_SINOPTICO, esRutaReal, rutaDeSinoptico, rutaDelSinoptico } from './ruta_sinoptico.mjs';

const MIN = 60000;
export const VENTANA_SALIDA_MS = 3 * 60 * MIN;
export const CACHE_PLANILLON_MS = 10 * MIN;
const VIGENCIA_ULTIMA_MS = 12 * 60 * MIN;

const ms = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === 'number' ? t : null);

/// "1040-R" → F10, 1043 → F13, 1014 → 114, 1004 → 104, 1094 → 124 (no se pide al ICR: no se sabe si existe); null con FTS o desconocido. "1043C…" / "1043-C…" = F13c (F13 corto, 09-12;
/// el código del ICR no se conoce: solo se reconoce si aparece).
export function rutaDeServicio(servicio) {
  const s = String(servicio ?? '').toUpperCase();
  if (!s || s.includes('FTS')) return null;
  if (/^1043-?C/.test(s)) return 'F13c';
  if (s.startsWith('1040')) return 'F10';
  if (s.startsWith('1043')) return 'F13';
  if (s.startsWith('1014')) return '114';
  if (s.startsWith('1004')) return '104';
  if (s.startsWith('1094')) return '124';
  return null;
}

/// Servicio del Sinóptico de un servicio del ICR ('1014-R' → 'T1014', '1043C-R' → 'T1043 C0'); null si no se conoce (FTS, otro).
export function servicioSinopticoDe(servicio) {
  const s = String(servicio ?? '').toUpperCase();
  if (!s || s.includes('FTS')) return null;
  if (/^1043-?C/.test(s)) return 'T1043 C0';
  const m = /^(1040|1043|1014|1004|1094)/.exec(s);
  return m ? `T${m[1]}` : null;
}

export const TERMINAL_CH = 'Terminal CH';

/// Lugar donde EMPIEZA la salida del planillón ('1014-R' → 'Terminal San Carlos', '1040-R' → 'Terminal CH', '1014-I' → un cabezal). El dato sale del
/// trazado del Sinóptico (`INICIO_RUTA`); null si no se sabe (FTS, F13c R sin trazado vigente, servicio desconocido).
export function inicioDelServicio(servicio) {
  const serv = servicioSinopticoDe(servicio);
  if (!serv) return null;
  return inicioDeRuta(`${serv} ${/-I(-|$)/i.test(String(servicio)) ? 'I' : 'R'}`);
}

/// ¿La salida R del planillón parte del terminal CH? Sí salvo que el trazado diga otro inicio (104/114 R parten de San Carlos). Sin dato = CH,
/// como antes (F10/F13/F13c y FTS).
export const saleDelTerminalCH = (servicio) => {
  const ini = inicioDelServicio(servicio);
  return ini == null || ini === TERMINAL_CH;
};

// El mapeo Sinóptico → ruta y `rutaDelSinoptico` viven en ruta_sinoptico.mjs (10-12; se reexportan aquí).
export { RUTA_DE_SERV_SINOPTICO, rutaDeSinoptico, rutaDelSinoptico };

/// R = 'regreso' de rutas_red (hacia el cabezal; sale de CH, salvo 104/114 que parten de San Carlos: `inicioDelServicio`); I = viene del cabezal (= 'ida').
const sentidoDeServicio = (servicio) => (/-I(-|$)/i.test(String(servicio)) ? 'ida' : 'regreso');

/// Última salida con hora real de `ppu` en las últimas 3 h: { ruta, sentido, realMs } o null. `planillon` = documento planillon/hoy.
export function ultimaSalida(planillon, ppu, ahoraMs = Date.now()) {
  if (!planillon) return null;
  const lista = [...Object.values(planillon.salidas ?? {}).filter((s) => s?.ppu === ppu)];
  const viene = planillon.buses?.[ppu]?.viene;
  if (viene) lista.push(viene);
  let mejor = null;
  for (const s of lista) {
    const ruta = rutaDeServicio(s.servicio);
    if (!ruta || !s.real) continue;
    const realMs = s.realMs ?? msDeHoraChile(planillon.dia, s.real);
    if (realMs == null || ahoraMs - realMs > VENTANA_SALIDA_MS || realMs > ahoraMs + 5 * MIN) continue;
    if (!mejor || realMs > mejor.realMs) mejor = { ruta, sentido: sentidoDeServicio(s.servicio), realMs };
  }
  return mejor;
}

/**
 * `ultimaRuta` final del bus. `recorrido` = ubicarEnRuta de esta pasada; `anterior` = ultimaRuta guardada; `salida` = ultimaSalida;
 * `sinop` = rutaDelSinoptico (o null); `apoyo` = { ruta, sentido } si ruta_apoyo lo tiene confirmado ahora; `hasta` = función que da la marca "visto ahora" (solo se llama si hace falta). Devuelve { ruta, sentido, hasta } o null.
 */
export function rutaFinal({ recorrido, anterior, salida, sinop, apoyo, ahoraMs, hasta }) {
  const vigente = anterior?.ruta && ms(anterior.hasta) > ahoraMs - VIGENCIA_ULTIMA_MS ? anterior : null;
  // Sinóptico en un servicio de apoyo (T1092 = F12, T1096 = F09): gana a todo; sentido de la vigente si es la misma ruta.
  if (sinop && RUTAS_APOYO.includes(sinop.ruta)) {
    return { ruta: sinop.ruta, sentido: vigente?.ruta === sinop.ruta ? vigente.sentido ?? null : null, hasta: hasta(), fuente: 'sinoptico' };
  }
  // Sinóptico con servicio real (F10/F13/F13c/114/104/124): el recorrido GPS por calles de F09/F12 (ferias, plaza de Puente Alto) no gana (10-12).
  const sinopReal = esRutaReal(sinop?.ruta);
  if (apoyo && !sinopReal) return { ruta: apoyo.ruta, sentido: apoyo.sentido ?? null, hasta: hasta() };
  // F09/F12 ya confirmada después de la última salida del planillón: gana (el GPS por calles compartidas no la pisa).
  if (!sinopReal && vigente && RUTAS_APOYO.includes(vigente.ruta) && (salida ? ms(vigente.hasta) > salida.realMs : recorrido?.confirmado !== true)) return vigente;
  const dePlanillon = () => {
    const enRuta = recorrido?.ruta === salida.ruta;
    const igual = vigente?.ruta === salida.ruta;
    return {
      ruta: salida.ruta,
      sentido: enRuta ? recorrido.sentido ?? null : igual ? vigente.sentido ?? null : salida.sentido,
      hasta: enRuta || !igual ? hasta() : vigente.hasta, // en el terminal no se refresca: la app mira su vigencia de 3 h
    };
  };
  // Sinóptico con servicio real (F10/F13/114/104/124): manda sobre planillón y GPS (las salidas viejas no deben pisar el viaje actual).
  // Sinóptico FTS no borra el servicio: sigue la salida del planillón (≤ 3 h) o la ruta real vigente mientras el bus vuelve; si no hay, FTS.
  if (sinop && sinop.ruta !== 'FTS') return { ruta: sinop.ruta, sentido: sinop.sentido, hasta: hasta(), fuente: 'sinoptico' };
  if (sinop) {
    if (salida) return dePlanillon();
    if (vigente && vigente.ruta !== 'FTS' && !RUTAS_APOYO.includes(vigente.ruta)) return { ...vigente, hasta: hasta() };
    return { ruta: 'FTS', sentido: sinop.sentido, hasta: hasta(), fuente: 'sinoptico' };
  }
  if (salida) return dePlanillon();
  if (recorrido?.ruta && (recorrido.confirmado !== false || !vigente || recorrido.ruta === vigente.ruta)) return { ruta: recorrido.ruta, sentido: recorrido.sentido ?? null, hasta: hasta() };
  return vigente;
}

/// Lector con caché de `planillon/hoy`: 1 lectura al empezar y luego cada 10 min como máximo. Nunca lanza (si falla, sigue con lo último).
export function crearLectorPlanillon(db, { cacheMs = CACHE_PLANILLON_MS, log = console.warn } = {}) {
  let datos = null;
  let leidoMs = 0;
  let avisado = false;
  return async function leer(ahoraMs = Date.now()) {
    if (ahoraMs - leidoMs < cacheMs) return datos;
    leidoMs = ahoraMs; // también tras un fallo: se reintenta en 10 min, no en cada pasada
    try {
      datos = (await db.doc('planillon/hoy').get()).data() ?? null;
      avisado = false;
    } catch (e) {
      if (!avisado) log(`Ruta por planillón: no se pudo leer planillon/hoy (${e.message}); sigo con el GPS.`);
      avisado = true;
    }
    return datos;
  };
}
