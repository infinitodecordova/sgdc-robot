// Órdenes a los cargadores (Dhemax): iniciar y detener una carga, pedidas por el admin desde la app.
//
// ⚠️ La cuenta de Dhemax tiene permiso de comandos OCPP: este cliente es APARTE de dhemax_api.mjs (que es de solo
// lectura) y solo puede llamar las 2 rutas de la lista RUTAS, para pistolas del catálogo (las 26 del terminal).
// Las rutas y cuerpos son los que manda la página oficial (pge.dhemax.cl, HAR del 01-12).
//
// Flujo: la app (solo admin) deja `robot/pedidoDhemax` = { accion, pistola, ppu?, ppuFuente?, fecha, por, porNombre,
// estado: 'pendiente' }. El robot Dhemax (dhemax_sync.mjs, onSnapshot de ese único documento) lo toma con una
// transacción (pendiente → enviando), manda la orden y deja { estado: 'ok' | 'error' | 'rechazado' | 'vencido',
// respuesta, en }. Interruptor: config/dhemaxComandos.activo (false o sin documento = todo rechazado).
// Antes de mandar mira el estado en vivo de la pistola (detener exige cargando; iniciar exige que no cargue y que
// haya un bus enchufado) y después confirma con las 1–2 pasadas siguientes (`confirmado`). Topes (guardados en
// privado/dhemaxTopes): iniciar 1 por pistola cada 30 s y 20 por hora; detener (reenviable hasta que Dhemax confirme, 02-12)
// 1 por pistola cada 10 s y 60 por hora, y si el vivo (< 90 s) ya no la ve cargando queda ok 'ya detenida' (salvo que el
// inicio automático le haya mandado una orden hace < 3 min: se manda el stop igual y se vigila que no parta).
// Todo detener anota privado/dhemaxTopes.detenidas[pistola], aunque se rechace o venza. Cada orden queda en
// privado/dhemaxOrdenes (la confirmación por pistola también, aunque otro pedido pise el documento).
// El inicio automático (inicio_auto.mjs) no usa ese documento: manda con iniciarDelRobot y tiene su propio tope
// (privado/dhemaxTopes.robot), aparte del de las personas.
// Pedidos de más de 2 min no se atienden. Iniciar exige `ppu` (patente) y `ppuFuente` ('sgdc' | 'semaforo', o 'sin' sin ppu: 03-12): sin patente
// conocida no se inicia (rechazado: 'falta la patente'). Campos propios que agrega el robot del patio (marquesinas_sync):
// `sgdc` (sincronización en Marquesinas) y `dobleCheck`; el robot Dhemax nunca los toca (solo update de sus campos).
// El log de GitHub Actions es público: solo acción + pistola + resultado (nunca nombres, PPU, token ni respuesta).

import { BASE, ErrorDhemax, esErrorDeRed } from './dhemax_api.mjs';
import { recorteSeguro } from './log_seguro.mjs';

export const ACCIONES = ['iniciar', 'detener'];

/// Lista cerrada de rutas de órdenes (método + ruta).
export const RUTAS = new Set(['POST remoteStartFull', 'POST remoteStopNuevo']);

export const PISTOLAS = [
  ...[1, 2, 3, 4, 5, 6].flatMap((n) => [`A${n}-L`, `A${n}-R`]),
  ...[7, 8, 9, 10, 11, 12, 13].flatMap((n) => [`B${n}-L`, `B${n}-R`]),
];

export const EDAD_MAXIMA_PEDIDO_MS = 2 * 60000; // un pedido más viejo no se manda (nadie lo está esperando)
export const ENTRE_PEDIDOS_PISTOLA_MS = 30000; // máximo 1 pedido por pistola cada 30 s
export const MAX_POR_HORA = 20;
// Detener se puede reenviar hasta que Dhemax confirme que la carga terminó: tope propio y suave (anti-rebote).
export const ENTRE_DETENER_PISTOLA_MS = 10000; // máximo 1 detener por pistola cada 10 s
export const MAX_DETENER_POR_HORA = 60;
export const FUENTES_PPU = ['sgdc', 'semaforo']; // de dónde salió la patente de un inicio (reserva SGDC o anotada en el semáforo)
const PATENTE = /^[A-Z0-9]{5,7}$/;

/// ¿El pedido de iniciar trae patente válida y su fuente? (Sin patente no se inicia: decisión del usuario, 02-12.)
/// Excepción (03-12, selector del admin en la Grilla SGDC): ppuFuente 'sin' y sin ppu (con ppu se rechaza).
export const patenteValida = (d) =>
  d?.ppuFuente === 'sin'
    ? d.ppu == null
    : typeof d?.ppu === 'string' && PATENTE.test(d.ppu) && FUENTES_PPU.includes(d.ppuFuente);

// Constantes del inicio: IGUAL QUE LA PÁGINA DE DHEMAX (HAR 01-12). La web manda siempre estos mismos valores
// (el perfil de carga no es OCPP válido: "Negative", "DDD"); no se inventa ninguno.
const EMPRESA_ID = 48;
const ID_TAG = 'AABBCCDD';
const AMPERES = 200;
const PERFIL_DE_CARGA = {
  chargingProfileId: '9',
  chargingProfileKind: 'Negative',
  duration: 5,
  chargingRateUnit: 'DDD',
  stackLevel: 3,
  chargingSchedulePeriod: [{ startPeriod: 66, limit: 10 }, { startPeriod: 132, limit: 30 }, { startPeriod: 200, limit: 70 }],
};

/// Cargador y manguera de una pistola del semáforo: 'B7-R' → { equipo: 'ST_CH_101', pistola: 2 }.
/// B7…B13 = ST_CH_101…107, A1…A6 = ST_CH_201…206; L = manguera 1, R = 2. Lanza error si no es una de las 26.
export function cargadorDe(pistola) {
  const p = typeof pistola === 'string' ? pistola : '';
  if (!PISTOLAS.includes(p)) throw new Error('Pistola no válida');
  const m = /^([AB])(\d+)-([LR])$/.exec(p);
  const n = Number(m[2]);
  const equipo = m[1] === 'B' ? `ST_CH_1${String(n - 6).padStart(2, '0')}` : `ST_CH_2${String(n).padStart(2, '0')}`;
  return { equipo, pistola: m[3] === 'L' ? 1 : 2 };
}

export function cuerpoIniciar(pistola) {
  const { equipo, pistola: manguera } = cargadorDe(pistola);
  return {
    empresaID: EMPRESA_ID, equipo, pistola: manguera, idTag: ID_TAG, amperes: AMPERES,
    ...PERFIL_DE_CARGA,
    chargingSchedulePeriod: PERFIL_DE_CARGA.chargingSchedulePeriod.map((x) => ({ ...x })),
  };
}

export function cuerpoDetener(pistola) {
  const { equipo, pistola: manguera } = cargadorDe(pistola);
  return { equipo, pistola: manguera };
}

/// Cliente de órdenes. [sesion] es la SesionDhemax del robot (token y entrar()); [fetchFn] solo para pruebas.
export class ComandosDhemax {
  constructor(sesion, { fetchFn = fetch, espera = 30000 } = {}) {
    this.sesion = sesion;
    this.fetchFn = fetchFn;
    this.espera = espera;
  }

  async #enviar(ruta, cuerpo) {
    if (!RUTAS.has(`POST ${ruta}`)) throw new Error('Ruta no permitida en el cliente de órdenes');
    const r = await this.fetchFn(`${BASE}/${ruta}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: this.sesion.token,
        Origin: 'https://pge.dhemax.cl',
        Referer: 'https://pge.dhemax.cl/',
        Accept: 'application/json',
      },
      body: JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(this.espera),
    });
    if (r.status === 401 || r.status === 403) throw new ErrorDhemax(`Dhemax respondió ${r.status}`, { sesion: true, status: r.status });
    if (!r.ok) throw new ErrorDhemax(`Dhemax respondió ${r.status}`, { status: r.status });
    let j = null;
    try {
      j = await r.json();
    } catch {
      throw new ErrorDhemax('Dhemax no mandó una respuesta válida');
    }
    // Solo se guarda el "mensaje" (corto); el resto de la respuesta nunca se muestra ni se guarda.
    const mensaje = typeof j?.mensaje === 'string' ? j.mensaje : '';
    if (mensaje !== 'correcto') {
      throw Object.assign(new ErrorDhemax(`Dhemax: ${recorteSeguro(mensaje || 'respuesta inesperada', 60)}`), { rechazo: true });
    }
    return mensaje;
  }

  /// Manda la orden ('iniciar' | 'detener') a una pistola. Devuelve 'correcto' o lanza error. [reintentar] false (robot):
  /// ante 401/403 no vuelve a mandar (entre medio pudieron detener o apagar); solo suelta el token.
  async ejecutar(accion, pistola, { reintentar = true } = {}) {
    if (!ACCIONES.includes(accion)) throw new Error('Acción no válida');
    const [ruta, cuerpo] = accion === 'iniciar'
      ? ['remoteStartFull', cuerpoIniciar(pistola)]
      : ['remoteStopNuevo', cuerpoDetener(pistola)];
    if (!this.sesion.token) await this.sesion.entrar();
    const token = this.sesion.token; // con el que se manda
    try {
      return await this.#enviar(ruta, cuerpo);
    } catch (e) {
      if (!(e instanceof ErrorDhemax) || !e.sesion) throw e;
      if (!reintentar) {
        if (this.sesion.token === token) this.sesion.token = null; // otro pudo renovarlo entre medio
        throw e;
      }
      await this.sesion.entrar();
      return this.#enviar(ruta, cuerpo);
    }
  }
}

const ms = (v) => (v?.toMillis ? v.toMillis() : v instanceof Date ? v.getTime() : typeof v === 'number' ? v : null);

export const VIVO_MAX_MS = 90000; // el estado en vivo del cargador debe ser de hace menos de esto
export const PASO_CONFIRMAR_MS = 65000; // una pasada del robot (60 s) y un poco más
export const MAX_REGISTRO = 200; // órdenes de personas que se guardan
export const MAX_REGISTRO_ROBOT = 100; // del inicio automático, aparte: no desplazan a las de personas
export const ROBOT_EN_VUELO_MS = 3 * 60000; // una orden del robot puede hacer partir la carga hasta esto después
const TEXTO_RED = 'Puede haberse enviado: revisa el patio antes de repetir';

/// Texto corto y seguro para el estado 'error'. Red o tiempo agotado: la orden pudo haber llegado.
const textoError = (e) =>
  esErrorDeRed(e) || e?.name === 'TimeoutError' ? TEXTO_RED : recorteSeguro(e?.message ?? 'error', 80);

const cargando = (estado) => /charg/i.test(estado ?? '');
const conCarga = (estado) => /charg|suspended/i.test(estado ?? ''); // SuspendedEV puede ser carga real

/// Lo único que va al log público sobre una orden que falló: nunca el mensaje de Dhemax.
const textoLog = (e) => {
  if (e?.name === 'TimeoutError') return 'sin respuesta en 30 s';
  if (e?.status) return `HTTP ${e.status}`;
  if (e?.sesion) return 'login rechazado';
  return esErrorDeRed(e) ? 'sin respuesta (red)' : 'rechazada por Dhemax';
};
/// Fallas por las que el robot deja de mandar un rato (la espera sin respuesta no).
const pidePausa = (e) => e?.sesion === true || e?.status === 429 || e?.status >= 500;

/// Revisa el estado en vivo de la pistola antes de mandar la orden. Devuelve el motivo del rechazo o null.
/// [vivo] = { estado, leido (ms: cuándo lo leyó el robot) } o null.
export function motivoSegunVivo(accion, vivo, ahora) {
  if (!vivo || vivo.leido == null || ahora - vivo.leido > VIVO_MAX_MS) return 'sin dato en vivo del cargador';
  if (accion === 'detener') return cargando(vivo.estado) ? null : 'la pistola no está cargando';
  if (cargando(vivo.estado)) return 'la pistola ya está cargando';
  if (/^(available|unavailable|faulted)$/i.test(vivo.estado ?? '')) return 'la pistola no tiene un bus conectado';
  return null;
}

function agregarAlRegistro(reg, orden) {
  const todas = [...(reg.data()?.ordenes ?? []), orden];
  const robot = todas.filter((o) => o.por === 'robot').length;
  const sobran = { robot: robot - MAX_REGISTRO_ROBOT, persona: todas.length - robot - MAX_REGISTRO };
  return { ordenes: todas.filter((o) => sobran[o.por === 'robot' ? 'robot' : 'persona']-- <= 0) };
}

/// Orden de iniciar del inicio automático: va directo, sin robot/pedidoDhemax (ese es de las personas). El intento y el
/// tope del robot ya los guardó inicio_auto en su transacción; aquí se mira el vivo, se manda y queda en el registro.
/// [c] = { ahora(), log(texto), vivoDe(pistola) }. Devuelve { estado: 'ok' | 'error' | 'rechazado', respuesta }.
export async function iniciarDelRobot(bd, comandos, pistola, c) {
  let estado = 'ok';
  let pausa = false;
  let respuesta = motivoSegunVivo('iniciar', c.vivoDe(pistola), c.ahora());
  let paraLog = respuesta;
  const enviar = !respuesta;
  if (!enviar) estado = 'rechazado';
  else {
    try {
      respuesta = await comandos.ejecutar('iniciar', pistola, { reintentar: false });
    } catch (e) {
      estado = 'error';
      respuesta = textoError(e);
      paraLog = textoLog(e);
      pausa = pidePausa(e);
    }
  }
  c.log(`Dhemax orden (inicio auto): iniciar ${pistola} → ${estado === 'ok' ? 'correcto' : `${estado} (${paraLog})`}`);
  if (enviar) {
    const refRegistro = bd.doc('privado/dhemaxOrdenes');
    const en = c.ahora();
    await bd.runTransaction(async (tx) => {
      tx.set(refRegistro, agregarAlRegistro(await tx.get(refRegistro), {
        accion: 'iniciar', pistola, estado, respuesta, por: 'robot', en,
      }));
    });
  }
  return pausa ? { estado, respuesta, pausa } : { estado, respuesta };
}

/// Atiende un pedido pendiente. [c] = { comandos, ahora(), marca(), log(texto), vivoDe(pistola), esperar(ms) }.
/// Todo cambio de estado va en una transacción: dos procesos no mandan la misma orden dos veces. Los topes
/// (privado/dhemaxTopes) se guardan en la misma transacción que pasa el pedido a 'enviando' y cada orden queda en
/// privado/dhemaxOrdenes (solo agregar, 200). Devuelve { confirmacion } (promesa) si mandó una orden bien.
export async function atenderPedido(bd, ref, datos, c) {
  const fecha = ms(datos?.fecha);
  if (datos?.estado !== 'pendiente' || fecha == null) return undefined;
  const refTopes = bd.doc('privado/dhemaxTopes');

  const decision = await bd.runTransaction(async (tx) => {
    const [pedido, cfg, topesDoc] = await Promise.all([tx.get(ref), tx.get(bd.doc('config/dhemaxComandos')), tx.get(refTopes)]);
    const d = pedido.data();
    if (!d || d.estado !== 'pendiente' || ms(d.fecha) !== fecha) return { que: 'nada' };
    const ahora = c.ahora();
    // Para el log solo se usan valores ya validados.
    const accion = ACCIONES.includes(d.accion) ? d.accion : '?';
    const pistola = PISTOLAS.includes(d.pistola) ? d.pistola : '?';
    const cerrar = (estado, respuesta) => {
      tx.update(ref, { estado, respuesta, en: c.marca() });
      return { que: 'cerrado', estado, respuesta, accion, pistola };
    };
    // Todo detener deja anotada la pistola (aunque se rechace o venza): el inicio automático no insiste.
    const topes = { ...(topesDoc.data() ?? {}) };
    if (accion === 'detener' && pistola !== '?') {
      topes.detenidas = { ...(topes.detenidas ?? {}), [pistola]: fecha };
      tx.set(refTopes, topes);
    }
    if (ahora - fecha > EDAD_MAXIMA_PEDIDO_MS) return cerrar('vencido', 'pedido vencido');
    if (accion === '?' || pistola === '?') return cerrar('rechazado', 'datos no válidos');
    if (accion === 'iniciar' && !patenteValida(d)) return cerrar('rechazado', 'falta la patente');
    if (cfg.data()?.activo !== true) return cerrar('rechazado', 'apagado');
    const vivo = c.vivoDe(pistola);
    const motivo = motivoSegunVivo(accion, vivo, ahora);
    // Con una orden del robot reciente la carga puede estar por partir: el detener se manda igual, diga lo que diga el vivo.
    const robotEn = topes.robot?.porPistola?.[pistola];
    const vigilarHasta = accion === 'detener' && robotEn != null && ahora - robotEn < ROBOT_EN_VUELO_MS
      ? robotEn + ROBOT_EN_VUELO_MS : null;
    // Detener con el vivo fresco y la pistola ya sin cargar: el cargador cumplió una orden anterior (no es un rechazo).
    if (vigilarHasta == null && motivo === 'la pistola no está cargando' && accion === 'detener' && vivo?.leido != null) {
      tx.update(ref, { estado: 'ok', respuesta: 'ya detenida (Dhemax no la ve cargando)', confirmado: true, en: c.marca() });
      return { que: 'cerrado', estado: 'ok', respuesta: 'ya detenida', accion, pistola };
    }
    if (vigilarHasta == null && motivo) return cerrar('rechazado', motivo);
    if (accion === 'detener') {
      // Topes propios de detener (guardados aparte: no gastan los de iniciar).
      const t = topes.detener ?? {};
      const recientes = (t.recientes ?? []).filter((x) => ahora - x < 3600000);
      const ultima = t.porPistola?.[pistola];
      if (recientes.length >= MAX_DETENER_POR_HORA || (ultima != null && ahora - ultima < ENTRE_DETENER_PISTOLA_MS)) {
        return cerrar('rechazado', 'tope');
      }
      tx.set(refTopes, { ...topes, detener: { porPistola: { ...(t.porPistola ?? {}), [pistola]: ahora }, recientes: [...recientes, ahora] } });
    } else {
      const recientes = (topes.recientes ?? []).filter((t) => ahora - t < 3600000);
      const ultima = topes.porPistola?.[pistola];
      if (recientes.length >= MAX_POR_HORA || (ultima != null && ahora - ultima < ENTRE_PEDIDOS_PISTOLA_MS)) {
        return cerrar('rechazado', 'tope');
      }
      tx.set(refTopes, { ...topes, porPistola: { ...(topes.porPistola ?? {}), [pistola]: ahora }, recientes: [...recientes, ahora] });
    }
    tx.update(ref, { estado: 'enviando' });
    return { que: 'enviar', accion, pistola, vigilarHasta, por: typeof d.por === 'string' ? d.por.slice(0, 40) : null };
  });

  if (decision.que === 'nada') return undefined;
  if (decision.que === 'cerrado') {
    c.log(`Dhemax orden: ${decision.accion} ${decision.pistola} → ${decision.estado} (${decision.respuesta})`);
    return undefined;
  }

  let estado = 'ok';
  let respuesta = 'correcto';
  let paraLog = 'correcto';
  try {
    respuesta = await c.comandos.ejecutar(decision.accion, decision.pistola);
  } catch (e) {
    estado = 'error';
    respuesta = textoError(e);
    paraLog = textoLog(e);
  }
  c.log(`Dhemax orden: ${decision.accion} ${decision.pistola} → ${estado === 'ok' ? paraLog : `error (${paraLog})`}`);
  // Solo se anota si el documento sigue siendo este mismo pedido (la app pudo mandar otro mientras tanto).
  const refRegistro = bd.doc('privado/dhemaxOrdenes');
  const enRegistro = c.ahora();
  await bd.runTransaction(async (tx) => {
    const [pedido, reg] = await Promise.all([tx.get(ref), tx.get(refRegistro)]);
    const d = pedido.data();
    if (d && d.estado === 'enviando' && ms(d.fecha) === fecha) tx.update(ref, { estado, respuesta, en: c.marca() });
    tx.set(refRegistro, agregarAlRegistro(reg, {
      accion: decision.accion, pistola: decision.pistola, estado, respuesta, por: decision.por, en: enRegistro,
    }));
  });
  if (estado !== 'ok' && decision.vigilarHasta == null) return undefined;
  return {
    confirmacion: confirmarOrden(bd, ref, fecha, decision.accion, decision.pistola, c, enRegistro, decision.vigilarHasta)
      .catch((e) => c.log(`Dhemax orden: no pude confirmar (${recorteSeguro(e?.message, 80)})`)),
  };
}

/// Mira el estado en vivo de la pistola en las 1–2 pasadas siguientes: ¿el cargador cumplió la orden?
/// Deja `confirmado: true|false` en el pedido (si sigue siendo el mismo).
/// La confirmación es por pistola: aunque llegue otro pedido (otra pistola) y pise el documento, el resultado queda en la
/// entrada de la orden en privado/dhemaxOrdenes ([enRegistro] = su hora) y en el pedido solo si sigue siendo el mismo.
/// Con [vigilarHasta] (detener con una orden del robot reciente) no confirma antes: mira hasta esa hora y, si la carga
/// aparece, deja un aviso. No reenvía el stop solo: no se distingue de una carga que alguien inició en el cargador.
export async function confirmarOrden(bd, ref, fecha, accion, pistola, c, enRegistro = null, vigilarHasta = null) {
  let confirmado = false;
  const vivoFresco = () => {
    const v = c.vivoDe(pistola);
    return v && v.leido != null && c.ahora() - v.leido <= VIVO_MAX_MS ? v : null;
  };
  if (vigilarHasta == null) {
    for (let i = 0; i < 2 && !confirmado; i++) {
      await c.esperar(PASO_CONFIRMAR_MS);
      const v = vivoFresco();
      if (v) confirmado = accion === 'detener' ? !cargando(v.estado) : cargando(v.estado);
    }
  } else {
    // Solo lecturas posteriores al envío del stop: una anterior no dice si paró ni si volvió a partir.
    let parada = false;
    let carga = false;
    for (let i = 0; !carga && (i < 2 || (c.ahora() < vigilarHasta && i < 10)); i++) {
      await c.esperar(PASO_CONFIRMAR_MS);
      const v = vivoFresco();
      if (v && v.leido > (enRegistro ?? 0)) [carga, parada] = [conCarga(v.estado), parada || !conCarga(v.estado)];
    }
    confirmado = parada && !carga;
    if (carga) {
      await bd.runTransaction(async (tx) => {
        tx.set(bd.doc(`errores/detener_${pistola}_${fecha}`), {
          origen: 'orden de detener', donde: 'GitHub Actions · sgdc-robot', plataforma: 'GitHub', resuelto: false,
          mensaje: `${pistola}: se pidió detener y la carga partió: detenla de nuevo`, ultima: c.marca(), ultimoUsuario: 'robot',
        });
      });
    }
  }
  const refRegistro = bd.doc('privado/dhemaxOrdenes');
  await bd.runTransaction(async (tx) => {
    // Firestore: primero todas las lecturas, después las escrituras.
    const [pedido, reg] = await Promise.all([tx.get(ref), enRegistro == null ? null : tx.get(refRegistro)]);
    const d = pedido.data();
    if (d && d.estado === 'ok' && ms(d.fecha) === fecha) tx.update(ref, { confirmado });
    const ordenes = reg?.data()?.ordenes;
    if (!Array.isArray(ordenes)) return;
    const i = ordenes.findIndex((o) => o.en === enRegistro && o.pistola === pistola && o.accion === accion);
    if (i >= 0) tx.set(refRegistro, { ordenes: ordenes.map((o, j) => (j === i ? { ...o, confirmado } : o)) });
  });

}

/// Escucha robot/pedidoDhemax (1 lectura + 1 por cambio) y atiende los pendientes de a uno.
/// Devuelve la función para dejar de escuchar.
export async function escucharComandos(db, sesion, { log = console.log, ahora = () => Date.now(), vivoDe = () => null } = {}) {
  const { FieldValue } = await import('firebase-admin/firestore');
  const c = {
    comandos: new ComandosDhemax(sesion), ahora, marca: () => FieldValue.serverTimestamp(), log, vivoDe,
    esperar: (t) => new Promise((r) => setTimeout(r, t)),
  };
  const ref = db.doc('robot/pedidoDhemax');
  let cola = Promise.resolve();
  return ref.onSnapshot(
    (snap) => {
      const d = snap.data();
      if (d?.estado !== 'pendiente') return;
      cola = cola
        .then(() => atenderPedido(db, ref, d, c)) // la confirmación (r.confirmacion) sigue sola, sin frenar la cola
        .catch((e) => log(`Dhemax orden: falló (${recorteSeguro(e?.message, 80)})`));
    },
    (e) => log(`Dhemax orden: no pude escuchar el pedido (${recorteSeguro(e?.message, 80)})`),
  );
}
