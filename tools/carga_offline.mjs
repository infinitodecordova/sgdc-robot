// Carga offline (Cuadra, 04-12): cuando el patio se cae, las cargas no llegan al SGDC (Power BI de gerencia). Dhemax
// trae esas cargas (pistola, horas, %, kWh) sin patente; el semáforo (foto del turno) da la patente. Al cerrar los
// turnos del corte se arma la lista "Carga offline" para gerencia y se confirma con el SGDC: las cargas que el SGDC
// ya tiene completas no se pierden y no entran.
//
// Datos: `patioCortes/AAAA-MM` { cortes: { <id>: { desde, hasta|null, motivo, aprox, finVentana, turnos[], fuente } } }
// (los escriben marquesinas_sync y la sonda del vigilante). Aquí se agrega:
//   patioCortes/<mes>.offline.<eventoId> = { estado, en, cortes: [ids], n }   (candado y resumen; liviano)
//   patioOffline/<eventoId> = { desde, hasta, cortes, estado, en, filas: [{ p, ppu, ini, fin, si, sf, kwh, tr, fp, sg }], truncado?, total? }
//     (solo con filas; lo lee admin / verCargasSgdc)
//   estado: 'ok' (hay filas) | 'sinPerdida' (nada que entregar) | 'sinComprobar' (SGDC no al día) |
//   'patioOk' (el SGDC tiene registros con inicio dentro del corte: el patio funcionó, el corte fue solo del robot/red;
//   sin archivo ni aviso) | 'sinCargas' (pasadas 24 h Dhemax sigue sin datos del tramo; no se reintenta).
//   fp = fuente de la patente: 'semaforo' | 'sgdc' | null;  sg = estado en el SGDC: 'incompleta' | 'falta' | null (sin comprobar).
// y un aviso `errores/carga_offline_<eventoId>` (solo con filas), todo en la misma transacción (candado: si ya existe, no se toca).
//
// Ubicación (`gps` por fila, de digiCAR): lo guardado de digiCAR por turno NO tiene lat/lon ni odómetro históricos (solo
// `digicar/flota`, en vivo). Lo que sí hay, barato: la bitácora del turno (`privado/bitacora_<turno>_digicar`: entra/sale de
// terminal o lugar fijo, 1 lectura por turno), el registro de fallas (`digicar/fallas`, 1 lectura: GPS_PEGADO) y, desde T2b, la
// serie de posición/odómetro del turno (`digicarSerie/<turno>`, la escribe digicar_sync; formato y tamaño en digicar_serie.mjs).
// La fila lleva gps = { lugar: 'terminal'|<lugar fijo>|'fuera', en: hora del último evento antes del inicio de la carga,
// pegado?: true, lat?, lon?, marquesina?, fila?, odoKm? } (lat/lon = punto más cercano al inicio ±15 min; odoKm = odómetro al fin −
// al inicio; marquesina/fila con `ubicarGps` de pistola_gps.mjs). Ver `alertaUbicacion`.
// Costo T2b: +1 lectura por turno involucrado (digicarSerie/<turno>, 1–3 por evento, cacheada en la llamada). Total de la serie:
// robot digiCAR ~4 escrituras/h + 1 lectura por corrida; vigilante: esas lecturas por evento (una vez); mantener.yml: 1 consulta/mes.
//
// Qué es pérdida (20-11: el SGDC se congela al inicio del corte, y solo entra por el patio):
//   - empezó DURANTE el corte: va a la lista salvo que el SGDC la tenga completa; si el SGDC tiene registros con inicio dentro del
//     corte (≥ 50 % de las cargas de Dhemax que empezaron dentro, mínimo 1) el patio funcionó y no hay pérdida;
//   - empezó ANTES: va si el SGDC no la tiene o la tiene CORTADA POR EL CORTE (registro que termina entre 30 min antes del corte y
//     su fin, y antes del fin de Dhemax). Una 'incompleta' por otro motivo es una discrepancia normal (otra revisión), no va.
//
// Costo por pasada del vigilante (después de Cuadra): sin eventos pendientes = 1 lectura de patioCortes/<mes> (2 los tres
// primeros días del mes). Con un evento pendiente: + config/cuadra 1, + turnos del evento (~1–3 consultas), + sgdcMes 1–2
// (solo si hay que comprobar), + Dhemax (API, ya en caché 5 min), + ubicación: bitácora digiCAR 1 por turno de las cargas (~2–4) + digicar/fallas 1. Escrituras: 2 documentos + 1 aviso por evento (una vez).
// Un evento que espera (turnos sin cerrar, SGDC atrasado, Dhemax vacío) repite solo esas lecturas, como máximo cada
// REINTENTO_MIN en esta corrida.

import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { calzaFinal, cargasDhemaxEntre, emparejar } from './dhemax_cruce.mjs';
import { ventana } from './cierre_automatico.mjs';
import { parsearSerie, ubicacionDeSerie } from './digicar_serie.mjs';
import { claveTurnoDe, mesDe, partesChile, turnosDeIntervalo } from './patio_cortes.mjs';

const MIN = 60000;
export const UNIR_MIN = 10; // cortes a esta distancia o menos (o traslapados) son un solo evento
export const ESPERA_CIERRE_MIN = 30; // el cierre y la consolidación ya corrieron
export const ESPERA_SGDC_H = 24; // pasado esto se genera "sin comprobar con SGDC"
export const ANTES_H = 6; // cargas que empezaron antes del corte y siguen o terminan durante él
export const MAX_FILAS = 120;
export const REINTENTO_MIN = 30; // un evento que esperó no se reevalúa antes de esto (memoria de la corrida)
export const PATIO_OK_PCT = 0.5; // el patio funcionó si el SGDC tiene registros con inicio dentro del corte en esta fracción (mín. 1) de las cargas de Dhemax que empezaron dentro
export const PATIO_OK_BORDE_MIN = 2; // el tramo del corte se recorta 2 min por cada lado (el SGDC se congela justo al inicio)
export const CORTADA_ANTES_MIN = 30; // un registro del SGDC que termina hasta 30 min antes del corte puede estar cortado por él
export const CLAVE_CORTE = /^\d{8}_\d{4}(_s)?$/;
const SGDC_INI_MIN = 10; // inicio del SGDC vs inicio de Dhemax
const SGDC_PCT_INI = 2; // % inicial del SGDC vs el de Dhemax
const SGDC_KWH_PCT = 0.05; // kWh del SGDC pueden ser hasta 5 % menores
const SGDC_FIN_MIN = 10; // el SGDC termina a más de esto antes que Dhemax = cortado

const norma = (p) => String(p ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const aMs = (v) => (v == null ? null : v?.toMillis ? v.toMillis() : v instanceof Date ? v.getTime() : Number(v));

// ------------------------------------------------------------------ puro

/// Une los cortes cerrados que se traslapan o están a ≤ UNIR_MIN min (de cualquier fuente) en eventos
/// { id, desde, hasta, ids[], fuentes[], turnos[] } (ms). El id es el del corte más temprano del robot (sin sufijo `_s`);
/// si solo hay de sonda, el del más temprano. Los cortes abiertos (hasta null) se ignoran.
export function agruparCortes(cortes) {
  let descartadas = 0;
  const lista = Object.entries(cortes ?? {})
    .filter(([id]) => CLAVE_CORTE.test(id) || (descartadas++, false))
    .map(([id, c]) => ({ id, desde: aMs(c?.desde), hasta: aMs(c?.hasta), fuente: c?.fuente ?? 'robot', turnos: c?.turnos ?? [] }))
    .filter((c) => c.desde != null && c.hasta != null)
    .sort((a, b) => a.desde - b.desde);
  if (descartadas) console.warn(`carga offline: ${descartadas} corte(s) con clave que no calza se descartaron.`);
  const grupos = [];
  for (const c of lista) {
    const g = grupos[grupos.length - 1];
    if (g && c.desde <= g.hasta + UNIR_MIN * MIN) {
      g.cortes.push(c);
      g.hasta = Math.max(g.hasta, c.hasta);
    } else {
      grupos.push({ desde: c.desde, hasta: c.hasta, cortes: [c] });
    }
  }
  return grupos.map((g) => {
    const robot = g.cortes.find((c) => c.fuente !== 'sonda');
    return {
      id: (robot ?? g.cortes[0]).id,
      desde: g.desde,
      hasta: g.hasta,
      ids: g.cortes.map((c) => c.id),
      fuentes: [...new Set(g.cortes.map((c) => c.fuente))],
      turnos: [...new Set(g.cortes.flatMap((c) => c.turnos))].sort(),
    };
  });
}

/// ¿La sesión de Dhemax (ini/fin en ms) se cruza con el evento? Empezó durante el corte, o empezó antes y terminó durante
/// él (o después). Sin fin = en el instante de inicio.
export function seCruza(s, evento) {
  const fin = s.fin ?? s.ini;
  return s.ini != null && s.ini < evento.hasta && fin > evento.desde;
}

/// ¿El patio funcionó durante el corte? Una carga que empieza durante una caída real del patio nunca llega al SGDC. Si el SGDC
/// tiene registros (de cualquier pistola) con inicio dentro de [desde + 2 min, hasta − 2 min] en cantidad ≥ max(1, 50 % de las
/// sesiones de Dhemax que empezaron dentro), el corte fue solo del robot/red.
export function patioFuncionó(sesiones, evento, sgdc) {
  const dentro = sesiones.filter(({ s }) => s.ini >= evento.desde && s.ini < evento.hasta).length;
  const d = evento.desde + PATIO_OK_BORDE_MIN * MIN;
  const h = evento.hasta - PATIO_OK_BORDE_MIN * MIN;
  const registros = (sgdc ?? []).filter((g) => aMs(g.inicio) != null && aMs(g.inicio) >= d && aMs(g.inicio) <= h).length;
  return registros >= Math.max(1, Math.ceil(dentro * PATIO_OK_PCT));
}

/// Estado de una sesión frente al SGDC: 'completa' (el SGDC la tiene entera: no hay pérdida), 'incompleta' (existe pero
/// cortada o con los primeros minutos perdidos) o 'falta'. Registro del SGDC = misma pistola o misma patente, que parte a
/// ±10 min (o durante la sesión, por reconexión); completa si el último termina a ≤ 10 min del fin de Dhemax, el % final
/// calza (±2), el % inicial calza (±2) y los kWh del SGDC ≥ 95 % de los de Dhemax.
/// Dato real del 20-11 (caída del patio 02:00–12:31, cruce fila a fila con Dhemax): las cargas que empezaron ANTES del corte
/// quedan en el SGDC cortadas (fin ≈ 01:56–01:59, % y kWh del momento del corte: 14 de 24) o completas (se actualizaron al
/// volver el patio: 10 de 24); ninguna ausente. De las que empezaron DURANTE el corte, 22 de 24 no están y 2 aparecen tarde,
/// registradas desde la vuelta del patio (inicio 12:33, % inicial y kWh menores): por eso se exige % inicial y kWh.
const candidatosSgdc = (s, ppu, sgdc) => {
  const fin = s.fin ?? s.ini;
  return (sgdc ?? []).filter((g) => {
    const i = aMs(g.inicio);
    return i != null && (g.pistola === s.pistola || (ppu && norma(g.ppu) === ppu)) &&
      i >= s.ini - SGDC_INI_MIN * MIN && i <= fin + SGDC_INI_MIN * MIN;
  });
};

/// ¿Esta sesión que empezó ANTES del corte quedó cortada POR el corte? Algún registro suyo en el SGDC termina entre 30 min antes
/// del corte y el fin del corte, y antes del fin de Dhemax − 10 min (el 20-11: fin 01:56–01:59 con corte desde ~01:26–02:00).
export function cortadaPorElCorte(s, ppu, sgdc, evento) {
  const fin = s.fin ?? s.ini;
  return candidatosSgdc(s, ppu, sgdc).some((g) => {
    const f = aMs(g.fin);
    return f != null && f >= evento.desde - CORTADA_ANTES_MIN * MIN && f <= evento.hasta && f < fin - SGDC_FIN_MIN * MIN;
  });
}

export function estadoSgdc(s, ppu, sgdc) {
  const fin = s.fin ?? s.ini;
  const cand = candidatosSgdc(s, ppu, sgdc);
  if (!cand.length) return 'falta';
  const parteJunta = cand.some((g) => Math.abs(aMs(g.inicio) - s.ini) <= SGDC_INI_MIN * MIN);
  const ultimo = cand.reduce((a, g) => ((aMs(g.fin) ?? -Infinity) > (aMs(a.fin) ?? -Infinity) ? g : a));
  const gFin = aMs(ultimo.fin);
  const primero = cand.reduce((a, g) => (aMs(g.inicio) < aMs(a.inicio) ? g : a));
  const iniOk = s.si == null || primero.socInicio == null || Math.abs(primero.socInicio - s.si) <= SGDC_PCT_INI;
  const kwhSgdc = cand.reduce((t, g) => t + (g.kwh ?? 0), 0);
  const kwhOk = s.kwh == null || !cand.some((g) => g.kwh != null) || kwhSgdc >= s.kwh * (1 - SGDC_KWH_PCT);
  const entera = parteJunta && gFin != null && gFin >= fin - SGDC_FIN_MIN * MIN && calzaFinal(ultimo.socFin, s.sf) && iniOk && kwhOk;
  return entera ? 'completa' : 'incompleta';
}

/// ¿Ya toca generar? { accion: 'esperar'|'generar', sinComprobar, motivo }.
///   cierres: Map clave de turno → cerradoEn en ms (null = sin cerrar o sin foto). datosSgdc: ms o null.
/// Todos los turnos del evento cerrados hace ≥ 30 min; con el SGDC al día (datos ≥ último cierre) se genera comprobado;
/// sin SGDC al día se espera hasta 24 h tras el último cierre. Turnos que nunca se cierran: 24 h después del fin del corte.
export function cuandoGenerar(evento, cierres, datosSgdc, ahora) {
  const cierresEv = evento.turnos.map((t) => cierres.get(t) ?? null);
  const todosCerrados = cierresEv.every((c) => c != null);
  const ultimo = todosCerrados && cierresEv.length ? Math.max(...cierresEv) : null;
  if (!todosCerrados || ultimo == null) {
    if (ahora < evento.hasta + ESPERA_SGDC_H * 60 * MIN) return { accion: 'esperar', motivo: 'turnos sin cerrar' };
    return { accion: 'generar', sinComprobar: !(datosSgdc != null && datosSgdc >= evento.hasta), motivo: 'turno sin cierre, pasaron 24 h' };
  }
  if (ahora < ultimo + ESPERA_CIERRE_MIN * MIN) return { accion: 'esperar', motivo: 'espera el cierre y la consolidación' };
  if (datosSgdc != null && datosSgdc >= ultimo + 1) return { accion: 'generar', sinComprobar: false, motivo: 'SGDC al día' };
  if (ahora >= ultimo + ESPERA_SGDC_H * 60 * MIN) return { accion: 'generar', sinComprobar: true, motivo: 'SGDC atrasado 24 h' };
  return { accion: 'esperar', motivo: 'espera al SGDC posterior al cierre' };
}

/// Dueño de una sesión: 1) el semáforo (bus emparejado, confirmada o probable); 2) el SGDC; 3) ninguno.
/// `emp` = resultado de emparejar() del turno de la carga; `buses` = la foto de ese turno.
/// Devuelve { ppu, fp, bus?, r? } (bus y r solo si lo dio el semáforo: la foto y el resultado del cruce).
export function duenoDe(s, emp, buses = []) {
  for (const [id, r] of emp?.porBus ?? []) {
    if (!r.carga || (r.estado !== 'confirmada' && r.estado !== 'probable')) continue;
    if (!r.carga.tr?.some((x) => s.tr.includes(x))) continue;
    const b = buses.find((x) => (x.id ?? norma(x.ppu)) === id);
    const ppu = norma(b?.ppu ?? id);
    if (ppu) return { ppu, fp: 'semaforo', bus: b ?? null, r };
  }
  if (s.ppuSgdc) return { ppu: norma(s.ppuSgdc), fp: 'sgdc' };
  return { ppu: null, fp: null };
}

/// Patente de una sesión: { ppu, fp } (semáforo > SGDC > ninguna).
export function patenteDe(s, emp, buses = []) {
  const { ppu, fp } = duenoDe(s, emp, buses);
  return { ppu, fp };
}

const sinNulos = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

/// Lo que el SGDC tiene de la sesión: { ini, fin, si, sf, kwh } (primer registro para inicio y %, último para fin y %, kWh sumados) o null.
export function sgdcVisto(s, ppu, sgdc) {
  const cand = candidatosSgdc(s, ppu, sgdc ?? []);
  if (!cand.length) return null;
  const primero = cand.reduce((a, g) => (aMs(g.inicio) < aMs(a.inicio) ? g : a));
  const ultimo = cand.reduce((a, g) => ((aMs(g.fin) ?? -Infinity) > (aMs(a.fin) ?? -Infinity) ? g : a));
  const kwh = cand.some((g) => g.kwh != null) ? Math.round(cand.reduce((t, g) => t + (g.kwh ?? 0), 0) * 100) / 100 : null;
  return sinNulos({ ini: aMs(primero.inicio), fin: aMs(ultimo.fin), si: primero.socInicio, sf: ultimo.socFin, kwh });
}

/// Lo anotado en el semáforo (foto del turno) del bus dueño de la carga, para que el supervisor detecte anotaciones malas:
///   por/en = último que tocó el bus y cuándo (la foto no guarda quién anotó primero), ed/edEn = quien aplicó una corrección
///   (robot o persona), p = pistola anotada, si/sf = % inicial/final anotados, hi = hora de inicio anotada (ms), jor = jornada,
///   cons = { campo, antes, despues, fuente } si la foto fue consolidada, resc = true si se rescató del cargador,
///   est/estr = estado del cruce (confirmada/probable) y si es estricta, sgv = lo que tiene el SGDC (ver sgdcVisto).
/// Nombres solo en Firestore (nunca en logs). Devuelve null si no hay nada.
export function anotadoDe(pp, sgv = null) {
  const b = pp?.bus;
  const o = {};
  if (b) {
    const corr = b.correccionPistola ?? b.correccionPct ?? null;
    Object.assign(o, {
      por: b.actualizadoPorNombre ?? null, en: aMs(b.actualizado),
      ed: corr?.aplicadaPor ?? null, edEn: aMs(corr?.en),
      p: b.coordenada ?? null, si: b.pctInicial ?? null, sf: b.pctFinal ?? null, hi: aMs(b.cargaInicio),
      jor: ['M', 'T', 'N'].includes(b.jornada) ? b.jornada : null,
      cons: b.consolidado ? sinNulos({ campo: b.consolidado.campo, antes: b.consolidado.antes, despues: b.consolidado.despues, fuente: b.consolidado.fuente }) : null,
      resc: b.rescate ? true : null,
      est: pp.r?.estado ?? null, estr: pp.r ? !!pp.r.estricta : null,
    });
  }
  if (sgv) o.sgv = sgv;
  const r = sinNulos(o);
  return Object.keys(r).length ? r : null;
}

export const ODO_MOVIENDOSE_KM = 0.5; // el odómetro avanzó esto durante la carga: el bus andaba, no cargaba ahí

/// Ubicación del bus según digiCAR al iniciar la carga. `digicar` = eventos de la bitácora [[ppu, 'e'|'s', lugar, t]] (de uno
/// o más turnos), `fallas` = documento digicar/fallas ({ abiertas, historial }). Devuelve { lugar, en, pegado? } o null si no
/// hay ningún evento del bus antes de `ini`. lugar = 'terminal' | lugar fijo | 'fuera' (el último evento fue una salida).
/// `odoKm` solo se pone si alguien lo entrega (lo calcula la serie de digiCAR, `ubicacionDeSerie`).
export function gpsDe(digicar, fallas, ppu, ini, odoKm = null) {
  let ult = null;
  for (const e of digicar ?? []) {
    if (e[0] === ppu && e[3] <= ini && (!ult || e[3] >= ult[3])) ult = e;
  }
  if (!ult) return null;
  const f = fallas ?? {};
  const abierta = f.abiertas?.[ppu];
  const pegado = (abierta?.tipo === 'GPS_PEGADO' && abierta.desde <= ini) ||
    (f.historial ?? []).some((h) => h.ppu === ppu && h.tipo === 'GPS_PEGADO' && h.desde <= ini && (h.hasta ?? Infinity) >= ini);
  return sinNulos({ lugar: ult[1] === 'e' ? ult[2] : 'fuera', en: ult[3], pegado: pegado ? true : null, odoKm });
}

/// Marca de revisión de la ubicación (para la app): 'moviendose' si el odómetro avanzó ≥ 0,5 km durante la carga (aunque el GPS
/// diga terminal o esté pegado); 'sinDato' si no hay posición, o el GPS está pegado y no hay odómetro que lo aclare, o solo hay
/// serie y no cae en una marquesina; 'fuera' si el lugar no es el terminal (marquesinas); null si todo calza.
export function alertaUbicacion(gps) {
  if (gps?.odoKm != null && gps.odoKm >= ODO_MOVIENDOSE_KM) return 'moviendose';
  if (!gps || gps.en == null) return 'sinDato';
  if (gps.pegado && gps.odoKm == null) return 'sinDato'; // pegado y sin odómetro: no se sabe; con odómetro quieto, vale la última posición
  if (gps.lugar == null) return gps.marquesina ? null : 'sinDato'; // solo serie: en una marquesina = calza
  return gps.lugar === 'terminal' ? null : 'fuera';
}

/// Fila compacta para Firestore.
export const filaDe = (s, pp, sg, sgv = null) => ({
  p: s.pistola, ppu: pp.ppu, ini: s.ini, fin: s.fin ?? null, si: s.si ?? null, sf: s.sf ?? null,
  kwh: s.kwh ?? null, tr: s.tr, fp: pp.fp, sg, ...(anotadoDe(pp, sgv) ? { an: anotadoDe(pp, sgv) } : {}),
  ...(pp.gps ? { gps: pp.gps } : {}),
});

/// Resultado del evento: { estado, filas, total, pendientes }. `sesiones` = [{ s, pp }] ya cruzadas con el evento; `sgdc` = lista
/// o null si no se comprueba. Van todas las sesiones salvo las que empezaron antes del corte y solo tienen una discrepancia
/// normal; las que el SGDC tiene completas llevan sg:'completa' (la app las marca "Ya en SGDC"). El estado y el aviso dependen
/// solo de las pendientes (falta / cortada por el corte / sin comprobar). Tope MAX_FILAS (las pendientes primero).
export function resultadoEvento(sesiones, sgdc, sinComprobar, evento = null) {
  if (!sinComprobar && evento && patioFuncionó(sesiones, evento, sgdc)) return { estado: 'patioOk', filas: [], total: 0, pendientes: 0 };
  let filas = [];
  for (const { s, pp } of sesiones) {
    const sg = sinComprobar ? null : estadoSgdc(s, pp.ppu, sgdc);
    // Empezó antes del corte y el SGDC la tiene incompleta por otro motivo: discrepancia normal, no es del corte.
    if (sg === 'incompleta' && evento && s.ini < evento.desde && !cortadaPorElCorte(s, pp.ppu, sgdc, evento)) continue;
    filas.push(filaDe(s, pp, sg, sinComprobar ? null : sgdcVisto(s, pp.ppu, sgdc)));
  }
  const pendientes = filas.filter((f) => f.sg !== 'completa').length;
  const total = filas.length;
  filas.sort((a, b) => ((a.sg === 'completa') - (b.sg === 'completa')) || a.ini - b.ini);
  filas = filas.slice(0, MAX_FILAS).sort((a, b) => a.ini - b.ini);
  const estado = sinComprobar ? 'sinComprobar' : pendientes ? 'ok' : 'sinPerdida';
  return { estado, filas, total, pendientes };
}

const hmTxt = (ms) => {
  const { hm } = partesChile(ms);
  return `${String(Math.floor(hm / 100)).padStart(2, '0')}:${String(hm % 100).padStart(2, '0')}`;
};

/// Texto del aviso (sin patentes): "Patio sin datos 20/11 02:00–12:31 (10h 31m): 48 cargas offline para gerencia[, sin comprobar con SGDC]. ..."
export function mensajeAviso(evento, n, sinComprobar) {
  const { dia } = partesChile(evento.desde);
  const total = Math.round((evento.hasta - evento.desde) / MIN);
  const dur = total >= 60 ? `${Math.floor(total / 60)}h ${total % 60}m` : `${total}m`;
  return `Patio sin datos ${dia.slice(6, 8)}/${dia.slice(4, 6)} ${hmTxt(evento.desde)}–${hmTxt(evento.hasta)} (${dur}): ` +
    `${n} ${n === 1 ? 'carga offline' : 'cargas offline'} para gerencia${sinComprobar ? ', sin comprobar con SGDC' : ''}. ` +
    'Excel en Cargas sin SGDC.';
}

/// Registros del SGDC desde `sgdcMes/<mes>.datos` (JSON { id: [ppu, pistola, inicio, fin, cuando, socI, socF, soh, kwh, estado, min] }).
export function sgdcDeMes(doc) {
  const datos = doc?.datos ? JSON.parse(doc.datos) : {};
  return Object.values(datos).map((f) => ({
    ppu: f[0], pistola: f[1], inicio: f[2] ? new Date(f[2]) : null, fin: f[3] ? new Date(f[3]) : null,
    socInicio: f[5], socFin: f[6], kwh: f[8], estado: f[9],
  }));
}

// ------------------------------------------------------------------ Firestore

const recienIntentado = new Map(); // eventoId → ms del último intento que esperó o falló (solo esta corrida)

/// Último documento de turno cerrado (no anulado) de la clave AAAAMMDD_AM/PM: { cerradoEn (ms), buses } o null.
async function turnoCerrado(db, clave) {
  const [dia, turno] = clave.split('_');
  const s = await db.collection('turnos').where('dia', '==', `${dia.slice(0, 4)}-${dia.slice(4, 6)}-${dia.slice(6, 8)}`)
    .where('turno', '==', turno).get();
  const docs = s.docs.map((d) => d.data()).filter((t) => t.anulado !== true && aMs(t.cerradoEn) != null)
    .sort((a, b) => aMs(b.cerradoEn) - aMs(a.cerradoEn));
  return docs[0] ? { cerradoEn: aMs(docs[0].cerradoEn), buses: docs[0].buses ?? [] } : null;
}

/// Genera la lista de un evento. Devuelve { escrito, estado?, n?, motivo? }. Dhemax vacío/falla = no escribe.
async function generarEvento(db, evento, { sgdc, ahora, dhemaxEntre, leerSgdcMes, fv, ts }) {
  const claves = new Set(evento.turnos);
  for (const c of turnosDeIntervalo(evento.desde - ANTES_H * 60 * MIN, evento.hasta)) claves.add(c);
  const fotos = new Map();
  for (const c of claves) fotos.set(c, await turnoCerrado(db, c));
  const cierres = new Map([...fotos].map(([c, f]) => [c, f?.cerradoEn ?? null]));
  const datos = aMs(sgdc?.datos);
  const q = cuandoGenerar(evento, cierres, datos, ahora);
  if (q.accion === 'esperar') return { escrito: false, motivo: q.motivo };

  // Dhemax: [desde − 6 h, hasta]. Vacío o con error = no se escribe (se reintenta).
  let dhemax;
  try {
    dhemax = await dhemaxEntre(new Date(evento.desde - ANTES_H * 60 * MIN), new Date(evento.hasta));
  } catch (e) {
    return { escrito: false, motivo: `Dhemax no respondió (${e.message})` };
  }
  if (!dhemax?.length) {
    if (ahora < evento.hasta + ESPERA_SGDC_H * 60 * MIN) return { escrito: false, motivo: 'Dhemax sin datos' };
    // Pasadas 24 h sin datos de Dhemax del tramo: se deja constancia para no reintentar siempre (sin aviso).
    const escrito = await escribirEvento(db, evento, { estado: 'sinCargas', n: 0, fv });
    return { escrito, estado: 'sinCargas', n: 0, motivo: escrito ? null : 'ya existía' };
  }

  // SGDC del tramo (para la patente y para comprobar): el de esta corrida + el resumen del mes.
  let lista = [...(sgdc?.cargas ?? [])];
  const mesesSgdc = new Set([mesDe(evento.desde - ANTES_H * 60 * MIN), mesDe(evento.hasta)]);
  for (const m of mesesSgdc) {
    try {
      lista.push(...await leerSgdcMes(m));
    } catch { /* sin el resumen del mes se usa solo lo de esta corrida */ }
  }
  const vistos = new Set();
  lista = lista.filter((g) => {
    const k = `${norma(g.ppu)}|${g.pistola}|${aMs(g.inicio)}`;
    return !vistos.has(k) && vistos.add(k);
  });

  // Por turno de la carga: emparejar con su foto (patente del semáforo) y juntar las reconexiones.
  const porTurno = new Map();
  for (const c of dhemax) {
    const k = claveTurnoDe(aMs(c.inicio));
    porTurno.set(k, [...(porTurno.get(k) ?? []), c]);
  }
  const sesiones = [];
  for (const [clave, cargas] of porTurno) {
    const [dia, turno] = clave.split('_');
    const [w0, w1] = ventana(turno, dia);
    const buses = fotos.get(clave)?.buses ?? (await turnoCerrado(db, clave))?.buses ?? [];
    const delSgdc = lista.filter((g) => g.pistola && g.inicio && aMs(g.inicio) >= w0.getTime() - 6 * 3600000 && aMs(g.inicio) < w1.getTime());
    const emp = emparejar(buses, cargas, delSgdc);
    for (const s of emp.cargas) {
      if (seCruza(s, evento)) sesiones.push({ s, pp: duenoDe(s, emp, buses) });
    }
  }
  await ponerUbicacion(db, sesiones);
  const r = resultadoEvento(sesiones, q.sinComprobar ? null : lista, q.sinComprobar, evento);
  const conAviso = r.pendientes > 0 && (r.estado === 'ok' || r.estado === 'sinComprobar');
  const escrito = await escribirEvento(db, evento, {
    estado: r.estado, n: r.pendientes, fv,
    doc: r.filas.length ? {
      desde: ts.fromMillis(evento.desde), hasta: ts.fromMillis(evento.hasta), cortes: evento.ids, estado: r.estado,
      en: fv.serverTimestamp(), filas: r.filas, ...(r.total > r.filas.length ? { truncado: true, total: r.total } : {}),
    } : null,
    aviso: conAviso ? mensajeAviso(evento, r.pendientes, q.sinComprobar) : null,
  });
  return { escrito, estado: r.estado, n: r.pendientes, motivo: escrito ? null : 'ya existía' };
}

/// Ubicación de digiCAR de cada sesión con patente: bitácora de su turno (lugar) + registro de fallas (GPS pegado) + serie del
/// turno (`digicarSerie/<turno>`: lat/lon, marquesina/fila y odoKm). Una lectura por turno involucrado (el de inicio y el de fin
/// de cada carga), cacheada en esta llamada. Nunca falla: sin datos, sin gps (o sin la parte que falte).
async function ponerUbicacion(db, sesiones) {
  try {
    const conPpu = sesiones.filter(({ pp }) => pp.ppu);
    if (!conPpu.length) return;
    const claves = [...new Set(conPpu.map(({ s }) => claveTurnoDe(s.ini)))];
    const eventos = [];
    for (const c of claves) eventos.push(...((await db.doc(`privado/bitacora_${c}_digicar`).get()).data()?.ev ?? []));
    const fallas = (await db.doc('digicar/fallas').get()).data() ?? {};
    const series = new Map(); // clave de turno → { ppu: texto } (o {} si no hay o falla)
    const serieDe = async (clave) => {
      if (!series.has(clave)) {
        try {
          series.set(clave, (await db.doc(`digicarSerie/${clave}`).get()).data()?.buses ?? {});
        } catch (e) {
          console.log(`carga offline: sin serie de digiCAR del turno (${e.message})`);
          series.set(clave, {});
        }
      }
      return series.get(clave);
    };
    for (const { s, pp } of conPpu) {
      const g = gpsDe(eventos, fallas, pp.ppu, s.ini);
      const turnos = [...new Set([claveTurnoDe(s.ini), ...(s.fin != null ? [claveTurnoDe(s.fin)] : [])])];
      const pts = [];
      for (const c of turnos) pts.push(...parsearSerie((await serieDe(c))[pp.ppu]));
      const u = ubicacionDeSerie(pts, s.ini, s.fin ?? null);
      if (g || u) pp.gps = sinNulos({ ...u, ...g, en: g?.en ?? u?.en, odoKm: u?.odoKm ?? null });
    }
  } catch (e) {
    console.log(`carga offline: sin ubicación de digiCAR (${e.message})`);
  }
}

/// Escribe en una transacción: el resumen/candado en patioCortes/<mes>.offline.<id> = { estado, en, cortes, n }, las filas en
/// patioOffline/<id> (si hay) y el aviso errores/carga_offline_<id> (si hay). Si ya hay resultado (de este evento o de un corte
/// que lo compone) no escribe nada. Devuelve true si escribió.
async function escribirEvento(db, evento, { estado, n, doc = null, aviso = null, fv }) {
  const mes = mesDe(evento.desde);
  const ref = db.doc(`patioCortes/${mes}`);
  return db.runTransaction(async (tx) => {
    const off = (await tx.get(ref)).data()?.offline ?? {};
    if (off[evento.id] || Object.values(off).some((o) => (o?.cortes ?? []).some((i) => evento.ids.includes(i)))) return false;
    tx.update(ref, { [`offline.${evento.id}`]: { estado, en: fv.serverTimestamp(), cortes: evento.ids, n } });
    if (doc) tx.set(db.collection('patioOffline').doc(evento.id), doc);
    if (aviso) {
      tx.set(db.collection('errores').doc(`carga_offline_${evento.id}`), {
        origen: 'cuadra · carga offline',
        donde: 'GitHub Actions · sgdc-robot',
        mensaje: aviso,
        stack: '',
        plataforma: 'robot',
        ultima: fv.serverTimestamp(),
        ultimoUsuario: 'robot',
        usuarios: ['robot'],
        veces: 1,
        resuelto: false,
        eventoId: evento.id,
        mes,
      });
    }
    return true;
  });
}

/// Revisa los eventos de corte del patio y genera la lista offline de los que ya toca. Nunca lanza.
/// `sgdc` = { cargas, datos } de la pasada del vigilante. Devuelve cuántos eventos escribió.
export async function cargaOfflineSiToca(db, { sgdc = null, ahora = new Date(), dhemaxEntre = cargasDhemaxEntre, leerSgdcMes = null, fv = FieldValue, ts = Timestamp } = {}) {
  try {
    const ahoraMs = ahora.getTime();
    const meses = [...new Set([mesDe(ahoraMs), mesDe(ahoraMs - 3 * 86400000)])]; // el mes anterior solo los 3 primeros días
    const cortes = {};
    const offline = {};
    for (const m of meses) {
      const d = (await db.doc(`patioCortes/${m}`).get()).data() ?? {};
      Object.assign(cortes, d.cortes ?? {});
      Object.assign(offline, d.offline ?? {});
    }
    const hechos = new Set(Object.values(offline).flatMap((o) => o?.cortes ?? []));
    const pendientes = agruparCortes(cortes)
      .filter((e) => !offline[e.id] && !e.ids.some((i) => hechos.has(i)))
      .filter((e) => ahoraMs - (recienIntentado.get(e.id) ?? 0) >= REINTENTO_MIN * MIN);
    if (!pendientes.length) return 0;
    const cfg = (await db.doc('config/cuadra').get()).data() ?? {};
    if (cfg.cargaOffline === false) return 0;
    const leer = leerSgdcMes ?? (async (m) => sgdcDeMes((await db.doc(`sgdcMes/${m}`).get()).data()));
    let n = 0;
    for (const e of pendientes) {
      try {
        const r = await generarEvento(db, e, { sgdc, ahora: ahoraMs, dhemaxEntre, leerSgdcMes: leer, fv, ts });
        if (r.escrito) {
          n++;
          console.log(`carga offline ${e.id}: ${r.n} filas (${r.estado})`);
        } else {
          recienIntentado.set(e.id, ahoraMs);
          console.log(`carga offline ${e.id}: ${r.motivo}`);
        }
      } catch (err) {
        recienIntentado.set(e.id, ahoraMs);
        console.log(`carga offline ${e.id}: falló (${err.message})`);
      }
    }
    return n;
  } catch (err) {
    console.log(`carga offline: falló (${err.message})`);
    return 0;
  }
}

/// Para las pruebas: olvida los reintentos en memoria.
export const olvidarIntentos = () => recienIntentado.clear();
