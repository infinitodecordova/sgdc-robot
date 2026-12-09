// Ruta (`ultimaRuta`) de cada bus en digicar_sync: el planillón manda (07-12). La etiqueta por GPS saltaba entre F10/F13/104 en los
// tramos compartidos; si el bus tiene una salida con hora real en `planillon/hoy` de las últimas 3 h, la ruta es ese servicio
// (1040 = F10, 1043 = F13, 1014 = 114, 1004 = 104; -FTS no se toca: sigue el Sinóptico o el GPS). Excepción: si el bus está confirmado
// F09/F12 (ruta_apoyo.mjs) después de esa salida, gana F09/F12. Sin salida del planillón manda el Sinóptico (08-12: servicio fresco
// con mapeo, p. ej. T10TS = FTS aunque el trazado se vea como F13; caso SRPK56) y, sin él, el GPS; una lectura no confirmada del GPS
// (tramo compartido) no cambia la ruta que ya tenía. Prioridad: planillón > Sinóptico > GPS.
// Costo: 1 lectura de `planillon/hoy` por corrida y luego como máximo 1 cada 10 min (~144/día); si falla se sigue sin él.
import { RUTAS_APOYO } from './rutas_red.mjs';
import { msDeHoraChile } from './auto_san_carlos.mjs';

const MIN = 60000;
export const VENTANA_SALIDA_MS = 3 * 60 * MIN;
export const CACHE_PLANILLON_MS = 10 * MIN;
const VIGENCIA_ULTIMA_MS = 12 * 60 * MIN;

const ms = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === 'number' ? t : null);

/// "1040-R" → F10, 1043 → F13, 1014 → 114, 1004 → 104; null con FTS o desconocido. "1043C…" / "1043-C…" = F13c (F13 corto, 09-12;
/// el código del ICR no se conoce: solo se reconoce si aparece).
export function rutaDeServicio(servicio) {
  const s = String(servicio ?? '').toUpperCase();
  if (!s || s.includes('FTS')) return null;
  if (/^1043-?C/.test(s)) return 'F13c';
  if (s.startsWith('1040')) return 'F10';
  if (s.startsWith('1043')) return 'F13';
  if (s.startsWith('1014')) return '114';
  if (s.startsWith('1004')) return '104';
  return null;
}

/// Servicio del Sinóptico → etiqueta de ruta de la app (08-12). T1092 = F12 y T1096 = F09 son apoyos a Pie Andino (usuario, 09-12):
/// su R/I es el de su propio recorrido (retorno/ida de Pie Andino) y no dice nada de CH: no se traduce a sentido. En F10/F13/104 el
/// estándar va al revés respecto de CH (R sale hacia el cabezal, I llega al terminal): así se interpreta en el resto del código. Otros servicios (T1031…) no tienen mapeo.
/// 'T1043 C0' = F13c (F13 corto, Metro Elisa Correa ↔ CH; 09-12): se prueba el código completo y, si no está, el primer token.
export const RUTA_DE_SERV_SINOPTICO = { T1040: 'F10', T1043: 'F13', 'T1043 C0': 'F13c', T1014: '114', T1004: '104', T10TS: 'FTS', T1092: 'F12', T1096: 'F09' };
export const rutaDeSinoptico = (serv) => {
  const cod = String(serv ?? '').trim().toUpperCase().replace(/^(T\d+)\s*(C\d+)$/, '$1 $2').replace(/\s+/g, ' ');
  return RUTA_DE_SERV_SINOPTICO[cod] ?? RUTA_DE_SERV_SINOPTICO[cod.split(' ')[0]] ?? null;
};

/// Dato del Sinóptico que puede decidir la ruta del bus: { ruta, sentido } o null. `sinoptico` = campo de crearLectorSinoptico
/// (null si falta o está viejo > 15 min). Un bus en el terminal o en taller no se toca. sent I = vuelve a CH ('ida'), R = sale ('regreso').
export function rutaDelSinoptico(bus, sinoptico, ppu) {
  if (!sinoptico?.buses || bus?.enTerminal || bus?.lugarTipo === 'taller') return null;
  const s = sinoptico.buses[ppu];
  const ruta = rutaDeSinoptico(s?.serv);
  if (!ruta) return null;
  if (RUTAS_APOYO.includes(ruta)) return { ruta, sentido: null }; // apoyo: R/I no es hacia/desde CH
  return { ruta, sentido: s.sent === 'I' ? 'ida' : s.sent === 'R' ? 'regreso' : null };
}

/// R = sale del terminal (va hacia el cabezal = 'regreso' de rutas_red); I = viene del cabezal (= 'ida').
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
  if (apoyo) return { ruta: apoyo.ruta, sentido: apoyo.sentido ?? null, hasta: hasta() };
  const vigente = anterior?.ruta && ms(anterior.hasta) > ahoraMs - VIGENCIA_ULTIMA_MS ? anterior : null;
  // Sinóptico en un servicio de apoyo (T1092 = F12, T1096 = F09): gana al planillón y al GPS; sentido de la vigente si es la misma ruta.
  if (sinop && RUTAS_APOYO.includes(sinop.ruta)) {
    return { ruta: sinop.ruta, sentido: vigente?.ruta === sinop.ruta ? vigente.sentido ?? null : null, hasta: hasta(), fuente: 'sinoptico' };
  }
  // F09/F12 ya confirmada después de la última salida del planillón: gana (el GPS por calles compartidas no la pisa).
  if (vigente && RUTAS_APOYO.includes(vigente.ruta) && (salida ? ms(vigente.hasta) > salida.realMs : recorrido?.confirmado !== true)) return vigente;
  const dePlanillon = () => {
    const enRuta = recorrido?.ruta === salida.ruta;
    const igual = vigente?.ruta === salida.ruta;
    return {
      ruta: salida.ruta,
      sentido: enRuta ? recorrido.sentido ?? null : igual ? vigente.sentido ?? null : salida.sentido,
      hasta: enRuta || !igual ? hasta() : vigente.hasta, // en el terminal no se refresca: la app mira su vigencia de 3 h
    };
  };
  // Sinóptico con servicio real (F10/F13/114/104): manda sobre planillón y GPS (las salidas viejas no deben pisar el viaje actual).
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
