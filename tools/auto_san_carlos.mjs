// OT San Carlos: un bus nuestro queda solo en "otro terminal" (OT, lugar "San Carlos") por dos caminos.
// 1) Planillón: sale por el servicio ICR 1014 (114) o 1004 (104), 1014-R / 1004-R (y -FTS), del terminal hacia el otro extremo:
//    el planillón dice con certeza qué servicio hace el bus; basta que la salida tenga hora real (el robot la saca de
//    digiCAR). Corre dentro de planillon_sync, que ya tiene las salidas en memoria.
// 2) GPS (digiCAR): el bus está de forma continua >= 10 min en el lugar fijo "Terminal San Carlos" (pasar cerca no basta:
//    el 104 y el 114 terminan en Tobalaba/San Carlos). Corre dentro de digicar_sync, que ya sabe dónde está cada bus. Interruptor: config/autoOT.sanCarlos
// (encendido salvo `false`; se lee como máximo cada 10 min y solo si hay un candidato nuevo).
// No pisa nada: solo pone OT si el bus no tiene condición (PT/AV/FS/OT quedan como están) y si nadie la cambió a mano
// después de esa salida (`otSanCarlos` = salida por la que el robot ya lo puso: aunque lo quiten, no repite tras reiniciar). Volver lo saca "Quitar OT al cargar" (auto_ot.mjs) o el admin. El log no lleva nombres.

import { condicionDe } from './auto_correccion.mjs';
import { diaChile, minutoChile } from './planillon_icr.mjs';

const MIN = 60000;
const MAX_ATRAS_MS = 4 * 60 * MIN; // una salida de hace más de 4 h ya no se procesa (menos lecturas al reiniciar)
const CONFIG_MS = 10 * MIN; // el interruptor se lee como máximo cada 10 min
export const LUGAR = 'San Carlos';
const GPS_MIN_MS = 10 * MIN; // permanencia mínima en el Terminal San Carlos
export const LUGAR_GPS = 'Terminal San Carlos'; // nombre del lugar fijo de digicar_sync
const NOMBRE = 'Robot San Carlos';

const ms = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === 'number' ? t : null);
const ppuLimpia = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const ppuValida = (p) => /^[A-Z0-9]{4,8}$/.test(p);

/// Memoria entre pasadas: salidas ya procesadas ("PPU_hh:mm") y el interruptor leído.
export const nuevoEstado = () => ({ procesados: new Set(), activo: true, leidoMs: 0 });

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
export function debePonerOT(bus, realMs) {
  if (!bus || condicionDe(bus)) return false;
  if ((bus.otSanCarlos ?? 0) >= realMs) return false; // el robot ya lo puso por esta salida (y alguien lo quitó)
  if ((ms(bus.condicionQuitada) ?? 0) > realMs) return false; // alguien (o auto_ot) la quitó después de esa salida
  const marca = ms(bus.condicionPor?.fecha);
  return !(marca != null && marca > realMs);
}

/// Buses nuestros parados >= 10 min seguidos en el Terminal San Carlos y aún no procesados.
/// `buses` = estado de digicar_sync por PPU ({ aqui, aquiDesde }). Usa la hora de llegada (aquiDesde), no la de la pasada.
/// Devuelve [{ ppu, desdeMs, id, hora }].
export function candidatosGps(buses, { ahoraMs = Date.now(), procesados = new Set() } = {}) {
  const r = [];
  for (const [p, b] of Object.entries(buses ?? {})) {
    if (b?.aqui !== LUGAR_GPS) continue;
    const desdeMs = ms(b.aquiDesde);
    if (desdeMs == null || ahoraMs - desdeMs < GPS_MIN_MS) continue;
    const ppu = ppuLimpia(p);
    if (!ppuValida(ppu)) continue;
    const id = `${ppu}_gps_${desdeMs}`;
    if (procesados.has(id)) continue;
    r.push({ ppu, desdeMs, id, hora: horaChile(desdeMs) });
  }
  return r;
}

/// "hh:mm" en hora de Chile.
function horaChile(t) {
  const m = minutoChile(new Date(t));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/// Lee el interruptor (caché 10 min) solo si hace falta. true = encendido.
async function interruptorActivo(db, ahora, estado) {
  if (ahora.getTime() - estado.leidoMs >= CONFIG_MS) {
    const cfg = (await db.doc('config/autoOT').get()).data() ?? {};
    estado.activo = cfg.sanCarlos !== false;
    estado.leidoMs = ahora.getTime();
  }
  return estado.activo;
}

/// Pone OT San Carlos al bus `ppu` (transacción). `desdeMs` = salida o llegada que lo motiva; `motivo` va a la actividad.
/// Devuelve true si lo puso (false: no es nuestro, ya tiene condición o alguien decidió después).
export async function ponerOTSanCarlos(db, ppu, desdeMs, motivo) {
  const { FieldValue } = await import('firebase-admin/firestore');
  const ref = db.doc(`semaforoch/${ppu}`);
  return db.runTransaction(async (tx) => {
    const actual = (await tx.get(ref)).data();
    if (!actual || !debePonerOT(actual, desdeMs)) return false;
    tx.update(ref, {
      condicion: 'OT',
      lugar: LUGAR,
      otSanCarlos: Math.max(actual.otSanCarlos ?? 0, desdeMs),
      condicionPor: { uid: 'robot', nombre: NOMBRE, fecha: FieldValue.serverTimestamp() },
      actualizado: FieldValue.serverTimestamp(),
      actualizadoPor: 'robot',
      actualizadoPorNombre: NOMBRE,
    });
    tx.set(ref.collection('historial').doc(), {
      fecha: FieldValue.serverTimestamp(), usuario: 'robot', nombre: NOMBRE,
      cambios: {
        condicion: { antes: actual.condicion ?? null, despues: 'OT' },
        lugar: { antes: actual.lugar ?? null, despues: LUGAR },
      },
    });
    tx.set(db.collection('actividad').doc(), {
      fecha: FieldValue.serverTimestamp(), uid: 'robot', nombre: NOMBRE, tipo: 'Puso OT',
      detalle: `Robot: Puso OT ${LUGAR} (${motivo})`, ppu,
    });
    return true;
  });
}

/// Procesa candidatos: `cands` [{ ppu, desdeMs, id, motivo, log }]. Devuelve cuántos puso. Nunca lanza.
async function procesar(db, cands, ahora, estado) {
  try {
    if (!cands.length) return 0;
    if (!(await interruptorActivo(db, ahora, estado))) return 0;
    let n = 0;
    for (const c of cands) {
      try {
        const puso = await ponerOTSanCarlos(db, c.ppu, c.desdeMs, c.motivo);
        estado.procesados.add(c.id); // decidido (puso o no hacía falta): no se vuelve a leer
        if (puso) {
          n++;
          console.log(`Auto San Carlos: ${c.ppu} → OT ${LUGAR} (${c.log})`);
        }
      } catch (e) {
        console.warn(`Auto San Carlos: ${c.ppu} falló (${String(e.message).slice(0, 120)}), reintento en la próxima pasada.`);
      }
    }
    return n;
  } catch (e) {
    console.warn(`Auto San Carlos: falló (${String(e.message).slice(0, 120)}).`);
    return 0;
  }
}

/// Pone OT San Carlos a los buses que salieron en 114 o 104 (planillón). Devuelve cuántos. Nunca lanza.
/// Lecturas: config/autoOT (máx. 1 cada 10 min, solo con candidatos) y el semáforo de cada candidato nuevo.
export async function autoSanCarlos(db, salidas, { ahora = new Date(), dia = diaChile(ahora), estado = nuevoEstado() } = {}) {
  const cands = candidatosSanCarlos(salidas, { ahora, dia, procesados: estado.procesados }).map((c) => ({
    ppu: c.ppu, desdeMs: c.realMs, id: c.id,
    motivo: `salió en ${c.ruta} ${c.real}`, log: `salida ${c.ruta} ${c.real}`,
  }));
  return procesar(db, cands, ahora, estado);
}

/// Pone OT San Carlos a los buses parados >= 10 min en el Terminal San Carlos (GPS de digiCAR). Sin lecturas sin candidato.
export async function autoSanCarlosGps(db, buses, { ahora = new Date(), estado = nuevoEstado() } = {}) {
  const cands = candidatosGps(buses, { ahoraMs: ahora.getTime(), procesados: estado.procesados }).map((c) => ({
    ppu: c.ppu, desdeMs: c.desdeMs, id: c.id,
    motivo: `GPS: en Terminal San Carlos desde ${c.hora}`, log: `GPS desde ${c.hora}`,
  }));
  return procesar(db, cands, ahora, estado);
}
