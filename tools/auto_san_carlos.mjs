// OT San Carlos: un bus nuestro queda solo en "otro terminal" (OT, lugar "San Carlos") por dos caminos.
// 1) Planillón: sale por el servicio ICR 1014 (114) o 1004 (104), 1014-R / 1004-R (y -FTS; parten de Terminal San Carlos según el trazado del Sinóptico):
//    el planillón dice con certeza qué servicio hace el bus; basta que la salida tenga hora real (el robot la saca de
//    digiCAR). Corre dentro de planillon_sync, que ya tiene las salidas en memoria.
// 2) GPS (digiCAR): el bus está de forma continua >= 10 min en el lugar fijo "Terminal San Carlos" (pasar cerca no basta:
//    el 104 y el 114 terminan en Tobalaba/San Carlos). Corre dentro de digicar_sync, que ya sabe dónde está cada bus. Interruptor: config/autoOT.sanCarlos
// (encendido salvo `false`; se lee como máximo cada 10 min y solo si hay un candidato nuevo).
// 3) Pie Andino (06-12): buses de apoyo que hacen F09/F12 (no salen en el planillón). Mismo efecto con lugar "Pie Andino"
//    (campo propio `otPieAndino`, interruptor `config/autoOT.pieAndino`): GPS >= 10 min en el lugar fijo "Pie Andino", o ruta
//    F09/F12 reconocida por >= 1 km seguido en tramos exclusivos (ruta_apoyo.mjs, la llama digicar_sync; desde el 10-12 no cuenta si el Sinóptico
//    fresco tiene al bus en un servicio real F10/F13/114/104: `sinDesmentidos` de ruta_sinoptico.mjs), o (09-12) el Sinóptico fresco
//    con servicio T1092/T1096 fuera de CH en 2 lecturas distintas separadas >= 3 min (`detectarApoyoSinoptico`, sin lecturas nuevas).
// No pisa nada: solo pone OT si el bus no tiene condición (PT/AV/FS/OT quedan como están) y si nadie la cambió a mano
// después de esa salida (`otSanCarlos` = salida por la que el robot ya lo puso: aunque lo quiten, no repite tras reiniciar). Volver lo saca "Quitar OT al cargar" (auto_ot.mjs), el admin o, desde el 07-12, "Quitar OT al volver a CH"
// (`config/autoOT.alVolver`, encendido salvo `false`): salida real 1040-R/1043-R (F10/F13) posterior a la marca de la OT (planillon_sync) o
// >= 5 min seguidos (hasta 60) en el terminal CH desde después de la marca (GPS, digicar_sync). Solo OT con lugar San Carlos / Pie Andino.
// El taller gana: un bus del reporte de taller con esa OT pasa a PT (auto_correccion.mjs). El log no lleva nombres.

import { condicionDe, otDelRobot } from './auto_correccion.mjs';
import { diaChile, minutoChile } from './planillon_icr.mjs';
import { rutaApoyoSinoptico } from './ruta_sinoptico.mjs';

const MIN = 60000;
const MAX_ATRAS_MS = 4 * 60 * MIN; // una salida de hace más de 4 h ya no se procesa (menos lecturas al reiniciar)
const CONFIG_MS = 10 * MIN; // el interruptor se lee como máximo cada 10 min
/// Cada destino de OT automática: lugar fijo de digicar_sync, lugar OT que se pone, campo anti-repetición (ms, solo el
/// robot lo escribe: protegido en firestore.rules), interruptor en config/autoOT y nombre con que firma.
export const DESTINOS = {
  sanCarlos: {
    lugarGps: 'Terminal San Carlos', lugar: 'San Carlos', campo: 'otSanCarlos', interruptor: 'sanCarlos',
    nombre: 'Robot San Carlos', log: 'Auto San Carlos', idGps: 'gps',
  },
  pieAndino: {
    lugarGps: 'Pie Andino', lugar: 'Pie Andino', campo: 'otPieAndino', interruptor: 'pieAndino',
    // Solo Pie Andino (terminal). La Plaza Puente Alto ('paso': también pasan F10/F13) y Metro Elisa Correa (cabezal del F13c) no dan OT
    // por GPS (10-12): el apoyo F12 se reconoce por el Sinóptico (T1092/T1096) o por el recorrido en tramos exclusivos.
    lugaresGps: ['Pie Andino'],
    nombre: 'Robot Pie Andino', log: 'Auto Pie Andino', idGps: 'pa_gps',
  },
};
const VOLVER_GPS_MS = 5 * MIN; // permanencia mínima en el terminal CH para dar por vuelto al bus
const VOLVER_GPS_MAX_MS = 60 * MIN; // y solo se mira la estadía mientras lleve menos que esto: cada una se lee a lo más una vez
const VOLVER_SALIDA_MAX_MS = 60 * MIN; // una salida F10/F13 de hace más de 1 h ya no se mira
// Estimación de lecturas extra por "volver a CH": ~1 por salida F10/F13 nueva (~100/día) + ~1 por estadía nueva
// en CH (~150/día) + config/autoOT (máx. 144/día) = unas 400/día como techo; el robot no relee estadías viejas al reiniciar.
const SC = DESTINOS.sanCarlos;
const PA = DESTINOS.pieAndino;
export const LUGAR = SC.lugar;
const VENTANA_RUTA_MS = 6 * 60 * MIN; // ver debePonerOT (detección por ruta)
const PENDIENTE_MAX_MS = 2 * 60 * MIN; // una detección por ruta sin decidir se reintenta hasta 2 h
const SALIDA_TARDE_MS = 10 * MIN; // una salida procesada con más atraso que esto se contrasta con digiCAR (autoSanCarlos)
const GPS_MIN_MS = 10 * MIN; // permanencia mínima en el lugar
export const LUGAR_GPS = SC.lugarGps; // nombre del lugar fijo de digicar_sync

const ms = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === 'number' ? t : null);
const ppuLimpia = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const ppuValida = (p) => /^[A-Z0-9]{4,8}$/.test(p);

/// Memoria entre pasadas: salidas ya procesadas ("PPU_hh:mm") y el interruptor leído.
export const nuevoEstado = () => ({ procesados: new Set(), activo: true, leidoMs: 0, pendientes: new Map() });

/// Milisegundos de "HH:MM" (hora de Chile) del día "AAAA-MM-DD"; null si no calza.
export function msDeHoraChile(dia, hhmm) {
  const [h, m] = String(hhmm ?? '').split(':').map(Number);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dia)) || !Number.isFinite(h) || !Number.isFinite(m)) return null;
  const base = Date.parse(`${dia}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
  // Chile es UTC-3 (verano) o UTC-4 (invierno): se prueba cuál da esa misma hora y día.
  for (const off of [3, 4]) {
    const t = base + off * 60 * MIN;
    const d = new Date(t);
    if (diaChile(d) === dia && minutoChile(d) === h * 60 + m) return t;
  }
  return null;
}

/// Salidas 1014-R / 1004-R (y -FTS) con hora real, de menos de 4 h y aún no procesadas.
/// Devuelve [{ ppu, servicio, real, realMs, id }] (id = clave para no repetir).
export function candidatosSanCarlos(salidas, { ahora = new Date(), dia = diaChile(ahora), procesados = new Set() } = {}) {
  const r = [];
  for (const s of Object.values(salidas ?? {})) {
    if (!/^10(14|04)-R(-|$)/.test(String(s.servicio)) || !s.real || !s.ppu) continue;
    const ppu = ppuLimpia(s.ppu);
    if (!ppuValida(ppu)) continue;
    const id = `${ppu}_${s.real}`;
    if (procesados.has(id)) continue;
    const realMs = s.realMs ?? msDeHoraChile(dia, s.real);
    if (realMs == null || ahora.getTime() - realMs > MAX_ATRAS_MS || realMs > ahora.getTime() + 5 * MIN) continue;
    r.push({ ppu, servicio: s.servicio, real: s.real, realMs, id, ruta: String(s.servicio).startsWith('1004') ? '104' : '114' });
  }
  return r;
}

/// ¿Se le pone OT a este bus por esa salida? Sin condición y sin cambio manual posterior a la salida.
export function debePonerOT(bus, realMs, destino = SC, { porRuta = false } = {}) {
  if (!bus || condicionDe(bus)) return false;
  if (porRuta) {
    // F09/F12: cada tramo da otro `desdeMs`, así que una OT quitada a mano se repondría en el mismo viaje.
    // No se repone si la quitaron hace < 6 h, ni si el robot la puso hace < 6 h y el bus ya no tiene condición (la quitaron).
    if ((ms(bus.condicionQuitada) ?? 0) > realMs - VENTANA_RUTA_MS) return false;
    if ((bus[destino.campo] ?? 0) > realMs - VENTANA_RUTA_MS) return false;
  }
  if ((bus[destino.campo] ?? 0) >= realMs) return false; // el robot ya lo puso por esta salida (y alguien lo quitó)
  if ((ms(bus.condicionQuitada) ?? 0) > realMs) return false; // alguien (o auto_ot) la quitó después de esa salida
  const marca = ms(bus.condicionPor?.fecha);
  return !(marca != null && marca > realMs);
}

/// Buses nuestros parados >= 10 min seguidos en el lugar del destino (San Carlos por defecto) y aún no procesados.
/// `buses` = estado de digicar_sync por PPU ({ aqui, aquiDesde }). Usa la hora de llegada (aquiDesde), no la de la pasada.
/// Devuelve [{ ppu, desdeMs, id, hora }].
export function candidatosGps(buses, { ahoraMs = Date.now(), procesados = new Set(), destino = SC } = {}) {
  const r = [];
  for (const [p, b] of Object.entries(buses ?? {})) {
    if (!(destino.lugaresGps ?? [destino.lugarGps]).includes(b?.aqui)) continue;
    const desdeMs = ms(b.aquiDesde);
    if (desdeMs == null || ahoraMs - desdeMs < GPS_MIN_MS) continue;
    const ppu = ppuLimpia(p);
    if (!ppuValida(ppu)) continue;
    const id = `${ppu}_${destino.idGps}_${desdeMs}`;
    if (procesados.has(id)) continue;
    r.push({ ppu, desdeMs, id, hora: horaChile(desdeMs), lugar: b.aqui });
  }
  return r;
}

/// "hh:mm" en hora de Chile.
function horaChile(t) {
  const m = minutoChile(new Date(t));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/// Lee el interruptor (caché 10 min) solo si hace falta. true = encendido.
async function interruptorActivo(db, ahora, estado, destino) {
  if (ahora.getTime() - estado.leidoMs >= CONFIG_MS) {
    const cfg = (await db.doc('config/autoOT').get()).data() ?? {};
    estado.activo = cfg[destino.interruptor] !== false;
    estado.leidoMs = ahora.getTime();
  }
  return estado.activo;
}

/// Pone OT (San Carlos o Pie Andino) al bus `ppu` (transacción). `desdeMs` = salida o llegada que lo motiva; `motivo` va a la actividad.
/// Devuelve true si lo puso (false: no es nuestro, ya tiene condición o alguien decidió después).
export async function ponerOTSanCarlos(db, ppu, desdeMs, motivo, destino = SC, opciones = {}) {
  const { FieldValue } = await import('firebase-admin/firestore');
  const ref = db.doc(`semaforoch/${ppu}`);
  return db.runTransaction(async (tx) => {
    const actual = (await tx.get(ref)).data();
    if (!actual || !debePonerOT(actual, desdeMs, destino, opciones)) return false;
    tx.update(ref, {
      condicion: 'OT',
      lugar: destino.lugar,
      [destino.campo]: Math.max(actual[destino.campo] ?? 0, desdeMs),
      condicionPor: { uid: 'robot', nombre: destino.nombre, fecha: FieldValue.serverTimestamp() },
      actualizado: FieldValue.serverTimestamp(),
      actualizadoPor: 'robot',
      actualizadoPorNombre: destino.nombre,
    });
    tx.set(ref.collection('historial').doc(), {
      fecha: FieldValue.serverTimestamp(), usuario: 'robot', nombre: destino.nombre,
      cambios: {
        condicion: { antes: actual.condicion ?? null, despues: 'OT' },
        lugar: { antes: actual.lugar ?? null, despues: destino.lugar },
      },
    });
    tx.set(db.collection('actividad').doc(), {
      fecha: FieldValue.serverTimestamp(), uid: 'robot', nombre: destino.nombre, tipo: 'Puso OT',
      detalle: `Robot: Puso OT ${destino.lugar} (${motivo})`, ppu,
    });
    return true;
  });
}

/// Procesa candidatos: `cands` [{ ppu, desdeMs, id, motivo, log }]. Devuelve cuántos puso. Nunca lanza.
async function procesar(db, cands, ahora, estado, destino = SC) {
  try {
    if (!cands.length) return 0;
    if (!(await interruptorActivo(db, ahora, estado, destino))) return 0;
    let n = 0;
    for (const c of cands) {
      try {
        const puso = await ponerOTSanCarlos(db, c.ppu, c.desdeMs, c.motivo, destino, { porRuta: c.porRuta === true });
        estado.procesados.add(c.id); // decidido (puso o no hacía falta): no se vuelve a leer
        if (puso) {
          n++;
          console.log(`${destino.log}: ${c.ppu} → OT ${destino.lugar} (${c.log})`);
        }
      } catch (e) {
        console.warn(`${destino.log}: ${c.ppu} falló (${String(e.message).slice(0, 120)}), reintento en la próxima pasada.`);
      }
    }
    return n;
  } catch (e) {
    console.warn(`${destino.log}: falló (${String(e.message).slice(0, 120)}).`);
    return 0;
  }
}

/// Pone OT San Carlos a los buses que salieron en 114 o 104 (planillón). Devuelve cuántos. Nunca lanza.
/// Lecturas: config/autoOT (máx. 1 cada 10 min, solo con candidatos) y el semáforo de cada candidato nuevo.
export async function autoSanCarlos(db, salidas, { ahora = new Date(), dia = diaChile(ahora), estado = nuevoEstado(), leerDigicar = null } = {}) {
  let cands = candidatosSanCarlos(salidas, { ahora, dia, procesados: estado.procesados }).map((c) => ({
    ppu: c.ppu, desdeMs: c.realMs, id: c.id,
    motivo: `salió en ${c.ruta} ${c.real}`, log: `salida ${c.ruta} ${c.real}`,
  }));
  // Salida procesada tarde (> 10 min: robot parado, interruptor apagado): si digiCAR ya ve al bus de vuelta en CH, no se pone
  // la OT (nadie la quitaría). 1 lectura de digicar/flota solo en ese caso; si falla se sigue como siempre.
  if (cands.some((c) => ahora.getTime() - c.desdeMs > SALIDA_TARDE_MS) && (await interruptorActivo(db, ahora, estado, SC))) {
    try {
      const flota = leerDigicar ? await leerDigicar() : (await db.doc('digicar/flota').get()).data()?.buses ?? {};
      const vuelto = (c) => ahora.getTime() - c.desdeMs > SALIDA_TARDE_MS && busYaVolvio(flota[c.ppu], c.desdeMs);
      for (const c of cands.filter(vuelto)) estado.procesados.add(c.id);
      cands = cands.filter((c) => !vuelto(c));
    } catch (e) {
      console.warn(`${SC.log}: no se pudo leer digicar/flota (${String(e.message).slice(0, 80)}); sigue sin ese chequeo.`);
    }
  }
  return procesar(db, cands, ahora, estado, SC);
}

/// Pone OT San Carlos a los buses parados >= 10 min en el Terminal San Carlos (GPS de digiCAR). Sin lecturas sin candidato.
export async function autoSanCarlosGps(db, buses, { ahora = new Date(), estado = nuevoEstado() } = {}) {
  const cands = candidatosGps(buses, { ahoraMs: ahora.getTime(), procesados: estado.procesados }).map((c) => ({
    ppu: c.ppu, desdeMs: c.desdeMs, id: c.id,
    motivo: `GPS: en Terminal San Carlos desde ${c.hora}`, log: `GPS desde ${c.hora}`,
  }));
  return procesar(db, cands, ahora, estado, SC);
}

/// Pone OT Pie Andino a los buses parados >= 10 min en el lugar "Pie Andino" (GPS de digiCAR). Usar un `estado` propio.
export async function autoPieAndinoGps(db, buses, { ahora = new Date(), estado = nuevoEstado() } = {}) {
  const cands = candidatosGps(buses, { ahoraMs: ahora.getTime(), procesados: estado.procesados, destino: PA }).map((c) => ({
    ppu: c.ppu, desdeMs: c.desdeMs, id: c.id,
    motivo: `GPS: en ${c.lugar} desde ${c.hora}`, log: `GPS desde ${c.hora}`,
  }));
  return procesar(db, cands, ahora, estado, PA);
}

/// Pone OT Pie Andino a los buses que ruta_apoyo.mjs reconoció en F09/F12: `detecciones` [{ ppu, ruta, desdeMs }].
/// Se usa el mismo `estado` que en autoPieAndinoGps (comparten interruptor). Sin lecturas si no hay detecciones.
export async function autoPieAndinoRuta(db, detecciones, { ahora = new Date(), estado = nuevoEstado() } = {}) {
  // Las no decididas (falló la escritura o el interruptor estaba apagado) quedan en estado.pendientes y se reintentan.
  estado.pendientes ??= new Map();
  for (const d of detecciones ?? []) {
    const ppu = ppuLimpia(d.ppu);
    if (!ppuValida(ppu) || d.desdeMs == null) continue;
    const sinop = d.fuente === 'sinoptico';
    const id = `${ppu}_pa_${sinop ? 'sinop_' : ''}${d.ruta}_${d.desdeMs}`;
    if (estado.procesados.has(id) || estado.pendientes.has(id)) continue;
    estado.pendientes.set(id, {
      ppu, desdeMs: d.desdeMs, id, porRuta: true,
      motivo: sinop ? `Sinóptico: servicio de apoyo ${d.ruta} fuera de CH` : `GPS: recorrió el tramo exclusivo de ${d.ruta} (>= 1 km)`,
      log: sinop ? `Sinóptico ${d.ruta}` : d.ruta,
    });
  }
  for (const [id, c] of estado.pendientes) {
    if (estado.procesados.has(id) || ahora.getTime() - c.desdeMs > PENDIENTE_MAX_MS) estado.pendientes.delete(id);
  }
  const n = await procesar(db, [...estado.pendientes.values()], ahora, estado, PA);
  for (const id of [...estado.pendientes.keys()]) if (estado.procesados.has(id)) estado.pendientes.delete(id);
  return n;
}

const SINOP_VIEJO_MS = 15 * MIN; // igual que el lector de digicar_sinoptico.mjs
const SINOP_SEPARACION_MS = 3 * MIN; // dos lecturas distintas con >= 3 min entre ellas (no es un parpadeo)

/// Apoyo F09/F12 según el Sinóptico fresco (`sinoptico` = campo de crearLectorSinoptico: { en, buses: { PPU: { serv } } }): el bus
/// fuera del terminal CH (y no en taller) aparece con T1092/T1096 en 2 lecturas distintas (su `en`) separadas >= 3 min seguidas
/// (un hueco > 15 min la reinicia). `buses` = estado de digicar_sync; `memoria` = Map propio del proceso (sin Firestore).
/// → [{ ppu, ruta, desdeMs (primera lectura), fuente: 'sinoptico' }] para autoPieAndinoRuta. Nunca lanza.
export function detectarApoyoSinoptico(sinoptico, buses, { ahoraMs = Date.now(), memoria = new Map() } = {}) {
  const r = [];
  try {
    const enMs = ms(sinoptico?.en);
    if (!sinoptico?.buses || enMs == null || ahoraMs - enMs > SINOP_VIEJO_MS) return r; // sin dato fresco no se decide ni se borra
    for (const ppu of [...memoria.keys()]) {
      const b = buses?.[ppu];
      const ruta = rutaApoyoSinoptico(sinoptico.buses[ppu]?.serv);
      if (!ruta || !b || b.enTerminal === true || b.lugarTipo === 'taller') memoria.delete(ppu);
    }
    for (const [ppu0, s] of Object.entries(sinoptico.buses)) {
      const ruta = rutaApoyoSinoptico(s?.serv);
      const b = buses?.[ppu0];
      const ppu = ppuLimpia(ppu0);
      if (!ruta || !ppuValida(ppu) || !b || b.enTerminal === true || b.lugarTipo === 'taller') continue;
      let m = memoria.get(ppu0);
      if (!m || m.ruta !== ruta || enMs - m.ultimaEn > SINOP_VIEJO_MS) m = { ruta, desdeMs: enMs, ultimaEn: enMs };
      else if (enMs > m.ultimaEn) m.ultimaEn = enMs;
      memoria.set(ppu0, m);
      if (m.ultimaEn - m.desdeMs >= SINOP_SEPARACION_MS) r.push({ ppu, ruta, desdeMs: m.desdeMs, fuente: 'sinoptico' });
    }
  } catch { /* nunca tumba la pasada */ }
  return r;
}

// ------------------------------------------------------------ Quitar la OT al volver a CH (07-12)

/// ¿Es una OT que puso este robot en San Carlos / Pie Andino? Nunca PT/AV/FS, OT con otro lugar ni OT puesta por una persona.
export const esOTAutomatica = otDelRobot;

/// Desde cuándo vale la OT: la hora del HECHO que la motivó (`otSanCarlos` / `otPieAndino` del lugar: salida o llegada que el robot
/// vio, aunque la haya procesado tarde); sin ella, `condicionPor.fecha` (cuándo escribió el robot) y por último el otro campo
/// anti-repetición. null = no se sabe.
function marcaDeOT(b) {
  const delLugar = b.lugar === DESTINOS.pieAndino.lugar ? b[DESTINOS.pieAndino.campo] : b[DESTINOS.sanCarlos.campo];
  if (typeof delLugar === 'number' && delLugar > 0) return delLugar;
  const m = ms(b.condicionPor?.fecha);
  if (m != null) return m;
  return Math.max(b.otSanCarlos ?? 0, b.otPieAndino ?? 0) || null;
}

/// ¿digiCAR ya ve al bus de vuelta en el Terminal CH desde después de la salida (`salidaMs`)? [busDigicar] = su entrada en
/// `digicar/flota` ({ aqui, aquiDesde }). Con eso una salida procesada tarde no deja una OT que ya nadie quitaría.
export function busYaVolvio(busDigicar, salidaMs) {
  if (busDigicar?.aqui !== 'Terminal') return false;
  const desde = ms(busDigicar.aquiDesde);
  return desde != null && desde >= salidaMs;
}

/// ¿Se le quita la OT por un hecho (salida real o llegada a CH) que ocurrió en `eventoMs`? Debe ser posterior a la marca.
export function debeQuitarOT(bus, eventoMs) {
  if (!esOTAutomatica(bus)) return false;
  const marca = marcaDeOT(bus);
  return marca != null && eventoMs != null && eventoMs > marca;
}

/// Salidas 1040-R / 1043-R / 1043C-R (F10/F13/F13c, y -FTS) con hora real, de la última hora y aún no procesadas: el bus salió de CH.
/// Cuentan también las que el ICR sacó ya cumplidas (`fuera`) si tienen hora real. [{ ppu, servicio, real, realMs, id, ruta }].
export function candidatosVolverSalida(salidas, { ahora = new Date(), dia = diaChile(ahora), procesados = new Set() } = {}) {
  const r = [];
  for (const s of Object.values(salidas ?? {})) {
    if (!/^10(40|43C?)-R(-|$)/.test(String(s.servicio)) || !s.real || !s.ppu) continue;
    const ppu = ppuLimpia(s.ppu);
    if (!ppuValida(ppu)) continue;
    const id = `${ppu}_v_${s.real}`;
    if (procesados.has(id)) continue;
    const realMs = s.realMs ?? msDeHoraChile(dia, s.real);
    if (realMs == null || ahora.getTime() - realMs > VOLVER_SALIDA_MAX_MS || realMs > ahora.getTime() + 5 * MIN) continue;
    r.push({ ppu, servicio: s.servicio, real: s.real, realMs, id, ruta: String(s.servicio).startsWith('1043C') ? 'F13c' : String(s.servicio).startsWith('1043') ? 'F13' : 'F10' });
  }
  return r;
}

/// Buses con 5 a 60 min seguidos en el terminal CH (`aqui` 'Terminal' de digicar_sync) aún no procesados. [{ ppu, desdeMs, id }].
export function candidatosVolverGps(buses, { ahoraMs = Date.now(), procesados = new Set() } = {}) {
  const r = [];
  for (const [p, b] of Object.entries(buses ?? {})) {
    if (b?.aqui !== 'Terminal') continue;
    const desdeMs = ms(b.aquiDesde);
    if (desdeMs == null || ahoraMs - desdeMs < VOLVER_GPS_MS || ahoraMs - desdeMs > VOLVER_GPS_MAX_MS) continue;
    const ppu = ppuLimpia(p);
    if (!ppuValida(ppu)) continue;
    const id = `${ppu}_vgps_${desdeMs}`;
    if (procesados.has(id)) continue;
    r.push({ ppu, desdeMs, id });
  }
  return r;
}

/// Quita la OT (transacción, releyendo el bus). `eventoMs` = salida o llegada a CH; `motivo` va a la actividad.
/// Devuelve true si la quitó (false: no es OT automática, o el hecho es anterior a la marca, o alguien la cambió).
export async function quitarOTAlVolver(db, ppu, eventoMs, motivo) {
  const { FieldValue } = await import('firebase-admin/firestore');
  const ref = db.doc(`semaforoch/${ppu}`);
  return db.runTransaction(async (tx) => {
    const actual = (await tx.get(ref)).data();
    if (!actual || !debeQuitarOT(actual, eventoMs)) return false;
    const lugar = actual.lugar;
    tx.update(ref, {
      condicion: null,
      lugar: null,
      condicionPor: null,
      condicionQuitada: FieldValue.serverTimestamp(), // el robot de OT no la repone por una salida/ruta anterior
      actualizado: FieldValue.serverTimestamp(),
      actualizadoPor: 'robot',
      actualizadoPorNombre: 'Robot OT',
    });
    tx.set(ref.collection('historial').doc(), {
      fecha: FieldValue.serverTimestamp(), usuario: 'robot', nombre: 'Robot OT',
      cambios: { condicion: { antes: actual.condicion ?? 'OT', despues: null }, lugar: { antes: lugar, despues: null } },
    });
    tx.set(db.collection('actividad').doc(), {
      fecha: FieldValue.serverTimestamp(), uid: 'robot', nombre: 'Robot OT', tipo: 'Quitó OT',
      detalle: `Robot: Quitó OT ${lugar} (${motivo})`, ppu,
    });
    return true;
  });
}

/// Procesa candidatos `[{ ppu, eventoMs, id, motivo }]` con el interruptor `alVolver`. Devuelve cuántos quitó. Nunca lanza.
async function procesarVuelta(db, cands, ahora, estado) {
  try {
    if (!cands.length) return 0;
    if (!(await interruptorActivo(db, ahora, estado, { interruptor: 'alVolver' }))) {
      for (const c of cands) estado.procesados.add(c.id); // apagado: al encenderlo no se aplican eventos viejos
      return 0;
    }
    let n = 0;
    for (const c of cands) {
      try {
        const quito = await quitarOTAlVolver(db, c.ppu, c.eventoMs, c.motivo);
        estado.procesados.add(c.id); // decidido: no se vuelve a leer
        if (quito) {
          n++;
          console.log(`Auto OT al volver: ${c.ppu} → sin OT (${c.log})`);
        }
      } catch (e) {
        console.warn(`Auto OT al volver: ${c.ppu} falló (${String(e.message).slice(0, 120)}), reintento en la próxima pasada.`);
      }
    }
    return n;
  } catch (e) {
    console.warn(`Auto OT al volver: falló (${String(e.message).slice(0, 120)}).`);
    return 0;
  }
}

/// Quita la OT San Carlos / Pie Andino a los buses con salida real en F10/F13 (planillón). Usar un `estado` propio.
/// Lecturas: config/autoOT (máx. 1 cada 10 min, solo con candidatos) y el semáforo de cada salida nueva.
export async function autoQuitarOTSalida(db, salidas, { ahora = new Date(), dia = diaChile(ahora), estado = nuevoEstado() } = {}) {
  const cands = candidatosVolverSalida(salidas, { ahora, dia, procesados: estado.procesados }).map((c) => ({
    ppu: c.ppu, eventoMs: c.realMs, id: c.id,
    motivo: `volvió a ${c.ruta}, salida ${c.real}`, log: `salida ${c.ruta} ${c.real}`,
  }));
  return procesarVuelta(db, cands, ahora, estado);
}

/// Quita la OT San Carlos / Pie Andino a los buses >= 5 min seguidos en el terminal CH (GPS de digiCAR). Usar un `estado` propio.
export async function autoQuitarOTGps(db, buses, { ahora = new Date(), estado = nuevoEstado() } = {}) {
  const cands = candidatosVolverGps(buses, { ahoraMs: ahora.getTime(), procesados: estado.procesados }).map((c) => ({
    ppu: c.ppu, eventoMs: c.desdeMs, id: c.id,
    motivo: 'volvió a CH (GPS)', log: `GPS CH desde ${horaChile(c.desdeMs)}`,
  }));
  return procesarVuelta(db, cands, ahora, estado);
}
