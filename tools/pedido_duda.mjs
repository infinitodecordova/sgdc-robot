// Pedido de duda del turno (supervisor) → robot. Plan tasks/plan-dudas-turno.md.
//
// El supervisor ya no escribe en `turnos` ni en `errores` (las reglas se lo quitaron): la app deja
// robot/pedidoDuda {turnoId, clave, accion:'aplicar'|'bien', fecha, por, porNombre, estado:'pendiente'} y el vigilante SGDC
// (único listener: 1 documento) lo atiende con el admin SDK. Pedidos de ≤ 30 min (más viejos → 'vencido').
// Una sola transacción: relee el usuario (rol supervisor/admin), el turno (existe, no anulado, cerrado hace < 7 días, con
// verificacion.dudas) y los topes (por persona: 30 por hora y 200 por día, privado/dudaTopes {porUsuario:{uid:[ms]}}; cuenta todo
// pedido atendido, ok o rechazado, y se revisa ANTES de leer usuario y turno), aplica la lógica pura (`aplicarDudaEnTurno`, mismas
// reglas que la app) y escribe buses + verificacion.dudas + editado*, 1 entrada en `actividad` y, si no quedan pendientes, el
// aviso errores/revision_<dia>_<turno> resuelto (si existe); al final el pedido pasa a ok / rechazado / vencido con `respuesta`.
// Como todo va en una transacción, el pedido no se queda "procesando" (el estado existe en las reglas solo por si acaso).
// El correo de `editadoPor`/`resueltoPor` sale de Firebase Auth (`c.correoDe(uid)`, antes de la transacción; no es una lectura de
// Firestore), no de usuarios/<uid>.email que el usuario puede editar; sin correo se rechaza.
// Costo por pedido: ~4 lecturas (pedido, topes, usuario, turno; +1 aviso) y ~4 escrituras (turno, actividad, topes, pedido; +1 aviso).
// El log es público: solo acción + resultado + motivo fijo, nunca patentes ni nombres.
import { aplicarDudaEnTurno } from './dudas_turno.mjs';

export const EDAD_MAXIMA_MS = 30 * 60000;
export const MAX_POR_HORA = 30; // por persona
export const MAX_POR_DIA = 200; // por persona
const SIETE_DIAS_MS = 7 * 24 * 3600000;
const ACCIONES = ['aplicar', 'bien'];
const ID_VALIDO = /^[A-Za-z0-9_-]{1,40}$/;
const CLAVE_VALIDA = /^[^/]{1,40}$/;

const ms = (v) => {
  const n = v?.toMillis?.() ?? v?.toDate?.()?.getTime?.() ?? (v instanceof Date ? v.getTime() : v);
  return Number.isFinite(n) ? n : null;
};

/// Atiende un pedido pendiente. [c] = { ahora(), marca() (serverTimestamp), ts(ms) (Timestamp), log(texto), correoDe(uid) → correo de Auth }.
export async function atenderPedidoDuda(bd, ref, datos, c) {
  const fecha = ms(datos?.fecha);
  if (datos?.estado !== 'pendiente' || fecha == null) return undefined;
  const refTopes = bd.doc('privado/dudaTopes');
  // Correo verificado por Firebase Auth (no por usuarios/<uid>, editable por el usuario).
  const correo = typeof datos.por === 'string' && ID_VALIDO.test(datos.por) ? await Promise.resolve(c.correoDe(datos.por)).catch(() => null) : null;
  const decision = await bd.runTransaction(async (tx) => {
    const [pedido, topesDoc] = await Promise.all([tx.get(ref), tx.get(refTopes)]);
    const d = pedido.data();
    if (!d || d.estado !== 'pendiente' || ms(d.fecha) !== fecha) return { que: 'nada' };
    const ahora = c.ahora();
    const accion = ACCIONES.includes(d.accion) ? d.accion : '?';
    const cerrar = (estado, respuesta) => {
      tx.update(ref, { estado, respuesta, en: c.marca() });
      return { que: 'cerrado', estado, respuesta, accion };
    };
    if (ahora - fecha > EDAD_MAXIMA_MS) return cerrar('vencido', 'Pedido vencido: vuelve a intentarlo.');
    if (accion === '?' || typeof d.turnoId !== 'string' || !ID_VALIDO.test(d.turnoId)
        || typeof d.clave !== 'string' || !CLAVE_VALIDA.test(d.clave) || typeof d.por !== 'string' || !ID_VALIDO.test(d.por)) {
      return cerrar('rechazado', 'Datos no válidos.');
    }
    // Tope por persona, antes de leer usuario y turno: cuenta todo pedido atendido (ok o rechazado).
    const porUsuario = topesDoc.data()?.porUsuario ?? {};
    const mios = (porUsuario[d.por] ?? []).filter((x) => ahora - x < 24 * 3600000);
    const topesNuevos = { porUsuario: { ...porUsuario, [d.por]: [...mios, ahora] } };
    if (mios.filter((x) => ahora - x < 3600000).length >= MAX_POR_HORA || mios.length >= MAX_POR_DIA) {
      tx.set(refTopes, topesNuevos);
      return cerrar('rechazado', 'Demasiados pedidos seguidos: espera unos minutos.');
    }
    const refTurno = bd.collection('turnos').doc(d.turnoId);
    const [usuario, turnoDoc] = await Promise.all([tx.get(bd.doc(`usuarios/${d.por}`)), tx.get(refTurno)]);
    const u = usuario.data();
    // Escrituras de cierre que también cuentan para el tope.
    const cerrarContando = (estado, respuesta) => { tx.set(refTopes, topesNuevos); return cerrar(estado, respuesta); };
    if (!u || !['supervisor', 'admin'].includes(u.rol)) return cerrarContando('rechazado', 'No tienes permiso para resolver dudas.');
    if (!correo) return cerrarContando('rechazado', 'No se pudo verificar tu cuenta.');
    const t = turnoDoc.data();
    const cerradoMs = ms(t?.cerradoEn);
    if (!t) return cerrarContando('rechazado', 'No se encontró el turno.');
    if (t.anulado === true) return cerrarContando('rechazado', 'El turno está anulado.');
    if (cerradoMs == null || ahora - cerradoMs > SIETE_DIAS_MS) return cerrarContando('rechazado', 'El turno ya es muy antiguo para resolver dudas.');
    if (!Array.isArray(t.verificacion?.dudas)) return cerrarContando('rechazado', 'Este turno no tiene dudas.');
    const nombre = String(u.nombre ?? correo ?? d.porNombre ?? '').slice(0, 100);
    const r = aplicarDudaEnTurno(t, d.clave, accion, { uid: d.por, nombre }, c.ts(ahora));
    if (r.error) return cerrarContando('rechazado', r.error);
    // Lecturas primero, escrituras después.
    const refAviso = bd.collection('errores').doc(`revision_${String(t.dia ?? '').replace(/-/g, '')}_${t.turno}`);
    const aviso = r.pendientes === 0 && t.dia && t.turno ? await tx.get(refAviso) : null;
    tx.update(refTurno, {
      buses: r.buses,
      verificacion: { ...t.verificacion, dudas: r.dudas },
      editadoPor: correo,
      editadoPorNombre: nombre,
      editadoEn: c.marca(),
    });
    if (aviso?.exists) tx.update(refAviso, { resuelto: true, resueltoPor: correo, resueltoPorNombre: nombre, resueltoEn: c.marca() });
    const dm = typeof t.dia === 'string' && t.dia.length === 10 ? `${t.dia.slice(8)}/${t.dia.slice(5, 7)}` : '';
    tx.set(bd.collection('actividad').doc(), {
      fecha: c.marca(), uid: d.por, nombre, tipo: 'Editó turno',
      detalle: `Turno ${t.turno === 'AM' ? 'Diurno' : 'Nocturno'} ${dm}, duda resuelta: ${r.detalle}`,
      ppu: r.ppu,
    });
    tx.set(refTopes, topesNuevos);
    const respuesta = accion === 'aplicar' ? `Listo: ${r.detalle}.` : `Listo: ${r.ppu} queda como estaba.`;
    tx.update(ref, { estado: 'ok', respuesta, en: c.marca() });
    return { que: 'cerrado', estado: 'ok', accion };
  });
  if (decision.que === 'nada') return undefined;
  // Solo motivos fijos al log (sin patentes ni nombres): se recorta lo que pudiera traer datos.
  const motivo = decision.estado === 'ok' ? '' : ` (${motivoLog(decision.respuesta)})`;
  c.log(`Pedido de duda: ${decision.accion} → ${decision.estado}${motivo}`);
  return decision;
}

/// Texto de la respuesta sin posibles patentes (las respuestas de rechazo son frases fijas; por si acaso se quitan códigos).
const motivoLog = (t) => String(t ?? '').replace(/[A-Z]{2,4}-?\d{2,4}[A-Z0-9-]*/g, '…').slice(0, 60);

/// Escucha robot/pedidoDuda (1 lectura + 1 por cambio) y atiende los pendientes de a uno. Devuelve cómo dejar de escuchar.
export async function escucharPedidoDuda(db, { log = console.log, ahora = () => Date.now() } = {}) {
  const { FieldValue, Timestamp } = await import('firebase-admin/firestore');
  const { getAuth } = await import('firebase-admin/auth');
  const c = {
    ahora, marca: () => FieldValue.serverTimestamp(), ts: (m) => Timestamp.fromMillis(m), log,
    correoDe: async (uid) => (await getAuth().getUser(uid)).email ?? null,
  };
  const ref = db.doc('robot/pedidoDuda');
  let cola = Promise.resolve();
  return ref.onSnapshot(
    (snap) => {
      const d = snap.data();
      if (d?.estado !== 'pendiente') return;
      cola = cola
        .then(() => atenderPedidoDuda(db, ref, d, c))
        .catch((e) => log(`Pedido de duda: falló (${String(e?.message ?? '').slice(0, 60)})`));
    },
    (e) => log(`Pedido de duda: no pude escuchar (${String(e?.message ?? '').slice(0, 60)})`),
  );
}
