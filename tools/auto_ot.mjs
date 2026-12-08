// Quitar OT al cargar: un bus marcado "otro terminal" (OT, con su lugar) mantiene la marca entre turnos hasta que
// alguien la quita. Cuando el bus vuelve y TIENE DATOS DE CARGA en Camilo Henríquez, el robot le quita el OT solo.
// Llegar al terminal por GPS no basta (a veces lo sacan sin cargar). Interruptor: config/autoOT.activo (sin doc = apagado).
// Corre en el vigilante SGDC (sgdc_sync) tras la corrección automática: ya tiene el semáforo en memoria y el SGDC de
// la pasada; el patio (marquesinas/estado) y los cargadores (dhemax/hoy) se leen solo si hay algún bus en OT.
// Basta UNA señal (decisión del usuario 04-12). Riesgo aceptado: la señal de Dhemax se apoya en la pistola anotada
// en el semáforo; el bus no guarda la hora en que se anotó la pistola, así que una pistola anotada de antes con una
// carga de Dhemax posterior (de otro bus) podría dar una señal falsa. Solo cuenta la carga que empezó tras la marca OT.
// Nunca toca PT/AV/FS, ni la jornada (salvo la sigla vieja PIEA/TSC, que ERA la condición), ni % ni pistola.

import { condicionDe, esperandoCierreAnterior, inicioRealMs, turnoACorregir, turnoManual, ultimoCierre } from './auto_correccion.mjs';
import { PISTOLAS } from './dhemax_cruce.mjs';
import { docsSemaforo } from './semaforo_vivo.mjs';

const MIN = 60000;
const PATIO_VIVO_MIN = 20; // el patio da la señal solo si su lectura es de hace menos que esto
const DHEMAX_RECIENTE_MIN = 90; // carga del cargador en curso o terminada hace menos que esto
const KWH_MIN = 1; // una conexión sin energía no es una carga

const norma = (p) => String(p ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const ms = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === 'number' ? t : null);

/// Desde cuándo vale una señal de carga: cuando se marcó el OT (`condicionPor.fecha`, si existe y es de este turno);
/// si no, el inicio del turno (la marca viene de antes: la carga tiene que ser de este turno).
export function desdeDeOT(b, inicioTurnoMs) {
  const marca = ms(b.condicionPor?.fecha);
  return marca != null && marca > inicioTurnoMs ? marca : inicioTurnoMs;
}

/// ¿Hay una señal de carga en Camilo Henríquez para este bus, posterior a [desdeMs]? Devuelve 'patio' | 'dhemax' |
/// 'sgdc' | null. Datos ya leídos: patio (`marquesinas/estado`), dhemax (`dhemax/hoy`), sgdc (cargas de la pasada).
export function senalDeCarga(b, { patio = null, dhemax = null, sgdc = [], desdeMs, ahora }) {
  const ppu = norma(b.ppu);
  // (a) El patio muestra al bus en una pistola cargando u operativo (ya cargó y sigue conectado), lectura fresca.
  const p = patio?.buses?.[ppu];
  const vivo = ms(patio?.actualizado);
  if (p && vivo != null && ahora - vivo <= PATIO_VIVO_MIN * MIN && ['cargando', 'operativo'].includes(p.estado)) {
    const desde = ms(p.desde);
    // Sin `desde` no se sabe si es posterior a la marca: solo vale cargando (operativo puede ser de antes).
    if (desde != null ? desde >= desdeMs : p.estado === 'cargando') return 'patio';
  }
  // (b) Cargadores: carga reciente en la pistola donde el bus está anotado (el cargador no trae patente).
  if (PISTOLAS.has(b.coordenada)) {
    for (const c of Object.values(dhemax?.cargas ?? {})) {
      const ini = ms(c.ini);
      if (c.p !== b.coordenada || ini == null || ini < desdeMs) continue;
      if (c.kwh != null && c.kwh < KWH_MIN) continue;
      if (ahora - (ms(c.fin) ?? ini) <= DHEMAX_RECIENTE_MIN * MIN) return 'dhemax';
    }
  }
  // (c) El SGDC trae una carga de ese bus (es de este terminal).
  for (const c of sgdc) {
    const ini = ms(c.inicio); // una reserva sin inicio no es carga
    if (norma(c.ppu) !== ppu || ini == null || ini < desdeMs) continue;
    if (c.kwh != null && !(c.kwh > 0 || c.fin)) continue; // 0 kWh y sin término: conexión sin carga
    return 'sgdc';
  }
  return null;
}

/// Quita el OT a los buses que volvieron a cargar. Devuelve cuántos. [cargasSgdc]: cargas de la pasada (o []).
/// [leerBuses]: semáforo en memoria del vigilante (si no, get()). Lecturas: config/autoOT (1) y, solo si hay buses
/// en OT: config/app, turnos, config/limpieza, marquesinas/estado y dhemax/hoy. Escrituras: 3 por bus que se quita.
export async function autoQuitarOT(db, cargasSgdc, { leerBuses = null, ahora = new Date() } = {}) {
  const cfg = (await db.doc('config/autoOT').get()).data() ?? {};
  if (cfg.activo !== true) return 0;
  const docs = await docsSemaforo(db, leerBuses);
  const candidatos = docs.filter((d) => condicionDe(d.data()) === 'OT');
  if (!candidatos.length) return 0;

  const manual = await turnoManual(db);
  const turno = await turnoACorregir(db, ahora, manual);
  if (!turno) {
    console.log('Auto OT: no hay turno iniciado, no se toca.');
    return 0;
  }
  if (await esperandoCierreAnterior(db, turno, ahora, manual)) {
    console.log('Auto OT: el turno anterior aún no se cierra, no se toca.');
    return 0;
  }
  const cierre = await ultimoCierre(db, turno); // lo anterior al último cierre/limpieza no cuenta
  const inicioTurno = Math.max(inicioRealMs(turno, manual.desdeMs ?? null), cierre ? cierre.getTime() : 0);
  const sgdc = cargasSgdc ?? [];
  const ctx = (b) => ({ sgdc, desdeMs: desdeDeOT(b, inicioTurno), ahora: ahora.getTime() });
  // Patio y cargadores solo se leen si el SGDC no dio señal para todos los OT.
  let patio = null;
  let dhemax = null;
  if (candidatos.some((d) => !senalDeCarga(d.data(), ctx(d.data())))) {
    patio = (await db.doc('marquesinas/estado').get()).data() ?? null;
    dhemax = (await db.doc('dhemax/hoy').get()).data() ?? null;
  }

  const { FieldValue } = await import('firebase-admin/firestore');
  let n = 0;
  for (const d of candidatos) {
    const b = d.data();
    if (!senalDeCarga(b, { ...ctx(b), patio, dhemax })) continue;
    const quitado = await db.runTransaction(async (tx) => {
      const actual = (await tx.get(d.ref)).data() ?? {};
      if (condicionDe(actual) !== 'OT') return false; // alguien lo cambió mientras tanto
      // Con el bus recién leído: un OT re-marcado después de la lectura (marca nueva) exige carga posterior a ella.
      if (!senalDeCarga(actual, { ...ctx(actual), patio, dhemax })) return false;
      const lugar = actual.lugar ?? null;
      const cambios = {
        condicion: { antes: actual.condicion ?? 'OT', despues: null },
        ...(lugar ? { lugar: { antes: lugar, despues: null } } : {}),
        ...(['PIEA', 'TSC'].includes(actual.jornada) ? { jornada: { antes: actual.jornada, despues: null } } : {}),
      };
      tx.update(d.ref, {
        ...Object.fromEntries(Object.entries(cambios).map(([k, v]) => [k, v.despues])),
        lugar: null,
        condicionPor: null,
        condicionQuitada: FieldValue.serverTimestamp(), // para que el robot de San Carlos no la vuelva a poner por una salida anterior
        actualizado: FieldValue.serverTimestamp(),
        actualizadoPor: 'robot',
        actualizadoPorNombre: 'Robot OT',
      });
      tx.set(d.ref.collection('historial').doc(), {
        fecha: FieldValue.serverTimestamp(), usuario: 'robot', nombre: 'Robot OT', cambios,
      });
      tx.set(db.collection('actividad').doc(), {
        fecha: FieldValue.serverTimestamp(), uid: 'robot', nombre: 'Robot OT', tipo: 'Quitó OT',
        detalle: `Robot: volvió a cargar en Camilo Henríquez${lugar ? ` (estaba en ${lugar})` : ''}`,
        ppu: norma(actual.ppu ?? d.id),
      });
      return true;
    });
    if (quitado) n++;
  }
  console.log(n ? `Auto OT: ${n} buses volvieron a cargar.` : 'Auto OT: ningún bus en OT con carga aquí.');
  return n;
}
