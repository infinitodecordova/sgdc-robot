// Asistencia (Workera) lanzada por el vigilante SGDC. Plan tasks/plan-robot-workera.md (tarea 4).
// Dos cosas, ambas sin ejecutar el robot aquí (solo lanzan `asistencia.yml` con `github.token`):
//  1. Horas fijas (hora de Chile, HORARIOS): en cada vuelta de ~4 min, para la última hora ya pasada de hoy con ≤ 60 min de atraso,
//     si GitHub no tiene una corrida de asistencia.yml creada desde esa hora (en cola, en curso o terminada), la lanza sin inputs
//     (el robot toma ayer..hoy). Más de 60 min tarde = se salta. 0 lecturas de Firestore; 1 pregunta a GitHub cada 4 min como máximo
//     por hora, y solo dentro de los 60 min posteriores a cada hora fija.
//  2. Pedido de la app: listener de 1 documento robot/pedidoAsistencia {desde, hasta, fecha, por, porNombre, estado:'pendiente'}
//     (solo admin o Matías ST lo escriben, ver firestore.rules). Se atiende solo si es 'pendiente', de ≤ 10 min, con fechas válidas,
//     desde ≤ hasta ≤ hoy+1 y rango ≤ 62 días; tope de 10 por hora en privado/asistenciaTopes {marcas:[ms]} (misma transacción que
//     pasa el pedido a 'lanzado'). Después lanza asistencia.yml con inputs desde/hasta/pedido:<fecha del pedido en ms>; si GitHub falla, estado 'error'.
//     El robot deja luego ok/error en el mismo documento (asistencia_sync --pedido).
// Costo por pedido: 2 lecturas (pedido, topes) y 2 escrituras (topes, pedido); +1 escritura si GitHub falla; el robot suma 1.
// El log es público: solo resultado y motivo fijo, nunca `por` ni `porNombre`.
import { hayCredenciales, github, lanzarWorkflow } from './github_respaldo.mjs';
import { recorteSeguro } from './log_seguro.mjs';

export const WORKFLOW = 'asistencia.yml';
export const HORARIOS = ['08:00', '09:00', '10:30', '19:00', '22:30']; // hora de Chile
export const ATRASO_MAX_MIN = 60;
export const EDAD_MAXIMA_MS = 10 * 60000;
export const MAX_POR_HORA = 10;
export const MAX_DIAS = 62;
const HORA_MS = 3600000;
const DIA_MS = 24 * HORA_MS;
export const MAX_ANTIGUEDAD_DIAS = 400;
const FECHA_VALIDA = /^\d{4}-\d{2}-\d{2}$/;

const ms = (v) => {
  const n = v?.toMillis?.() ?? v?.toDate?.()?.getTime?.() ?? (v instanceof Date ? v.getTime() : v);
  return Number.isFinite(n) ? n : null;
};

/// Hora de Chile de un instante: { dia: 'AAAA-MM-DD', min: minutos desde medianoche, seg }.
export function relojChile(t) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { dia: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute), seg: Number(p.second) };
}

const aMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

/// Última hora fija ya pasada de hoy con ≤ 60 min de atraso: { clave: 'AAAA-MM-DD HH:MM', desdeMs } o null.
export function horaPendiente(ahora = Date.now(), horarios = HORARIOS) {
  const r = relojChile(ahora);
  const pasadas = horarios.map(aMin).filter((m) => m <= r.min).sort((a, b) => a - b);
  if (!pasadas.length) return null;
  const m = pasadas[pasadas.length - 1];
  if (r.min - m > ATRASO_MAX_MIN) return null;
  const hh = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return { clave: `${r.dia} ${hh}`, desdeMs: ahora - ((r.min - m) * 60 + r.seg) * 1000 };
}

/// ¿Alguna corrida del workflow fue creada desde esa hora? (en cola, en curso o terminada: todas cuentan)
export function corridaDesde(corridas, desdeMs) {
  return (corridas ?? []).some((c) => {
    if (c.conclusion === 'cancelled') return false; // una corrida cancelada no trajo nada: se puede relanzar
    const t = c.created_at ? Date.parse(c.created_at) : NaN;
    return Number.isFinite(t) && t >= desdeMs;
  });
}

/// Respaldo de las horas fijas. Nunca lanza excepciones; devuelve true si lanzó. `estado` ({reviso:{clave:ms}, lanzado:{clave:true}})
/// vive en la memoria del proceso. [api] = { github, lanzar } para pruebas.
export async function lanzarAsistenciaSiToca(estado, { ahora = Date.now(), cadaMin = 4, api = { github, lanzar: lanzarWorkflow }, log = console.log } = {}) {
  if (!hayCredenciales()) return false;
  const h = horaPendiente(ahora);
  if (!h) return false;
  estado.reviso ??= {};
  estado.lanzado ??= {};
  if (estado.lanzado[h.clave]) return false;
  if (estado.reviso[h.clave] != null && ahora - estado.reviso[h.clave] < cadaMin * 60000) return false;
  estado.reviso[h.clave] = ahora;
  try {
    const { workflow_runs: corridas = [] } = await api.github(`/actions/workflows/${WORKFLOW}/runs?per_page=30`);
    if (corridaDesde(corridas, h.desdeMs)) { estado.lanzado[h.clave] = true; return false; }
    await api.lanzar(WORKFLOW);
    estado.lanzado[h.clave] = true;
    log(`Asistencia: lanzó la corrida de las ${h.clave.slice(11)}`);
    return true;
  } catch (e) {
    console.warn(`Asistencia: no se pudo revisar/lanzar (${recorteSeguro(e.message)})`);
    return false;
  }
}

/// Fecha AAAA-MM-DD real → ms UTC de ese día, o null.
function diaMs(t) {
  if (typeof t !== 'string' || !FECHA_VALIDA.test(t)) return null;
  const m = Date.parse(`${t}T00:00:00Z`);
  return Number.isFinite(m) && new Date(m).toISOString().slice(0, 10) === t ? m : null;
}

/// Motivo de rechazo del rango pedido, o null si sirve. [hoy] = 'AAAA-MM-DD' de Chile.
export function motivoRangoInvalido(desde, hasta, hoy) {
  const d = diaMs(desde);
  const h = diaMs(hasta);
  if (d == null || h == null) return 'Fechas no válidas.';
  if (d > h) return 'La fecha "desde" es posterior a "hasta".';
  if (h > diaMs(hoy) + DIA_MS) return 'La fecha "hasta" es futura.';
  if ((diaMs(hoy) - d) / DIA_MS > MAX_ANTIGUEDAD_DIAS) return `La fecha "desde" es de hace más de ${MAX_ANTIGUEDAD_DIAS} días.`;
  if ((h - d) / DIA_MS + 1 > MAX_DIAS) return `El rango es de más de ${MAX_DIAS} días.`;
  return null;
}

/// Atiende un pedido pendiente. [c] = { ahora(), marca() (serverTimestamp), hoy() ('AAAA-MM-DD' Chile), log(texto), lanzar(inputs) }.
export async function atenderPedidoAsistencia(bd, ref, datos, c) {
  const fecha = ms(datos?.fecha);
  if (datos?.estado !== 'pendiente' || fecha == null) return undefined;
  const refTopes = bd.doc('privado/asistenciaTopes');
  const decision = await bd.runTransaction(async (tx) => {
    const [pedido, topesDoc] = await Promise.all([tx.get(ref), tx.get(refTopes)]);
    const d = pedido.data();
    if (!d || d.estado !== 'pendiente' || ms(d.fecha) !== fecha) return { que: 'nada' };
    const ahora = c.ahora();
    const cerrar = (estado, mensaje) => {
      tx.update(ref, { estado, mensaje, en: c.marca() });
      return { que: 'cerrado', estado, mensaje };
    };
    if (ahora - fecha > EDAD_MAXIMA_MS) return cerrar('rechazado', 'Pedido vencido: vuelve a intentarlo.');
    const motivo = motivoRangoInvalido(d.desde, d.hasta, c.hoy());
    if (motivo) return cerrar('rechazado', motivo);
    const guardadas = Array.isArray(topesDoc.data()?.marcas) ? topesDoc.data().marcas : [];
    const marcas = guardadas.filter((x) => Number.isFinite(x) && ahora - x < HORA_MS);
    if (marcas.length >= MAX_POR_HORA) {
      return cerrar('rechazado', 'Demasiados pedidos seguidos: espera unos minutos.');
    }
    tx.set(refTopes, { marcas: [...marcas, ahora] });
    tx.update(ref, { estado: 'lanzado', mensaje: 'Lanzado: esperando al robot.', en: c.marca() });
    return { que: 'lanzar', desde: d.desde, hasta: d.hasta, fecha };
  });
  if (decision.que === 'nada') return undefined;
  if (decision.que === 'cerrado') {
    c.log(`Pedido de asistencia: ${decision.estado} (${decision.mensaje.slice(0, 60)})`);
    return decision;
  }
  try {
    await c.lanzar({ desde: decision.desde, hasta: decision.hasta, pedido: String(decision.fecha) }); // 13 dígitos: el robot lo valida
    c.log('Pedido de asistencia: lanzado');
    return { ...decision, estado: 'lanzado' };
  } catch (e) {
    await ref.update({ estado: 'error', mensaje: 'No se pudo lanzar el robot: reintenta en unos minutos.', en: c.marca() }).catch(() => {});
    c.log(`Pedido de asistencia: error de GitHub (${recorteSeguro(e?.message, 60)})`);
    return { ...decision, estado: 'error' };
  }
}

/// Escucha robot/pedidoAsistencia (1 lectura + 1 por cambio) y atiende los pendientes de a uno. Devuelve cómo dejar de escuchar.
export async function escucharPedidoAsistencia(db, { log = console.log, ahora = () => Date.now() } = {}) {
  const { FieldValue } = await import('firebase-admin/firestore');
  const c = {
    ahora, marca: () => FieldValue.serverTimestamp(), log, hoy: () => relojChile(ahora()).dia,
    lanzar: async (inputs) => {
      if (!hayCredenciales()) throw new Error('sin credenciales de GitHub');
      await lanzarWorkflow(WORKFLOW, inputs);
    },
  };
  const ref = db.doc('robot/pedidoAsistencia');
  let cola = Promise.resolve();
  return ref.onSnapshot(
    (snap) => {
      const d = snap.data();
      if (d?.estado !== 'pendiente') return;
      cola = cola
        .then(() => atenderPedidoAsistencia(db, ref, d, c))
        .catch((e) => log(`Pedido de asistencia: falló (${recorteSeguro(e?.message, 60)})`));
    },
    (e) => log(`Pedido de asistencia: no pude escuchar (${recorteSeguro(e?.message, 60)})`),
  );
}
