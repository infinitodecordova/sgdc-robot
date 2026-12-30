// Servicio del Sinóptico → ruta de la app, y la regla "el Sinóptico manda sobre el recorrido GPS F09/F12" (10-12).
// Módulo sin dependencias de Firestore: lo usan ruta_planillon.mjs (rutaFinal, `ultimaRuta`) y digicar_sync.mjs (OT Pie Andino por
// recorrido). Ver la prioridad completa en ruta_planillon.mjs.
import { RUTAS_APOYO } from './rutas_red.mjs';

/// Servicio del Sinóptico → etiqueta de ruta de la app (08-12). T1092 = F12 y T1096 = F09 son apoyos a Pie Andino (usuario, 09-12):
/// su R/I es el de su propio recorrido (retorno/ida de Pie Andino) y no dice nada de CH: no se traduce a sentido. En F10/F13/104 el
/// estándar va al revés respecto de CH (R sale hacia el cabezal, I llega al terminal): así se interpreta en el resto del código. Otros servicios (T1031…) no tienen mapeo.
/// T1094 = 124 (30-12, Metro Macul ↔ Juanita): I termina en Juanita y R en Metro Macul; no empieza ni termina en CH (como 104/114).
/// 'T1043 C0' = F13c (F13 corto, Metro Elisa Correa ↔ CH; 09-12): se prueba el código completo y, si no está, el primer token.
export const RUTA_DE_SERV_SINOPTICO = { T1040: 'F10', T1043: 'F13', 'T1043 C0': 'F13c', T1014: '114', T1004: '104', T1094: '124', T10TS: 'FTS', T1092: 'F12', T1096: 'F09' };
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

/// Ruta de apoyo ('F09' | 'F12') de un servicio del Sinóptico (T1092 = F12, T1096 = F09), o null.
export const rutaApoyoSinoptico = (serv) => {
  const r = rutaDeSinoptico(serv);
  return RUTAS_APOYO.includes(r) ? r : null;
};

/// Servicios reales que comparten calles con F09/F12 (la plaza de Puente Alto, el desvío de las ferias…): si el Sinóptico dice que
/// el bus va en uno de ellos, un recorrido por calles de F09/F12 no es apoyo. FTS no cuenta (sin servicio no desmiente nada).
export const RUTAS_REALES = ['F10', 'F13', 'F13c', '114', '104', '124'];
export const esRutaReal = (ruta) => RUTAS_REALES.includes(ruta);

/// ¿El Sinóptico fresco dice que este bus va en un servicio real (F10/F13/F13c/114/104/124)? Entonces el recorrido GPS por F09/F12 no
/// pone OT Pie Andino ni `ultimaRuta` F09/F12. `sinoptico` null (falta o viejo > 15 min), FTS, apoyos T1092/T1096, servicios sin
/// mapeo, bus en el terminal o en taller = false (sin bloqueo, como antes). Función pura, sin lecturas.
export const apoyoDesmentido = (bus, sinoptico, ppu) => esRutaReal(rutaDelSinoptico(bus, sinoptico, ppu)?.ruta);

/// Quita de las detecciones de F09/F12 por GPS (ruta_apoyo.mjs: [{ ppu, ruta, sentido, desdeMs }]) las de buses que el Sinóptico fresco
/// tiene en un servicio real: esas no ponen OT Pie Andino. `buses` = estado de digicar_sync por PPU.
export const sinDesmentidos = (detecciones, buses, sinoptico) =>
  (detecciones ?? []).filter((d) => !apoyoDesmentido(buses?.[d.ppu], sinoptico, d.ppu));
