// Marcar / desmarcar una pistola "en revisión" (el "!" de Marquesinas, campo enInspeccion), pedido desde la app.
//
// ⚠️ Usa la misma cuenta aparte del robot que la liberación (MARQ_ROBOT_USUARIO / MARQ_ROBOT_CLAVE). El cliente
// ClienteMarcar solo puede llamar 3 rutas (PUT marquesinas/pistola/ajustes/actualiza/<id entero>; y, para sincronizar tras
// iniciar una carga, POST pistola/cambio/estado con estadoId 2 y POST carga/sincroniza: marquesinas_sincronizar.mjs; HAR 02-12);
// marquesinas_sync.mjs sigue siendo de solo lectura. Misma idea que dhemax_comandos.mjs: interruptor, topes
// persistidos, registro, confirmación y log corto (el log de GitHub Actions es público: solo acción + pistola +
// resultado, nunca usuario, token, userId ni el nombre de quien lo pidió).
//
// ⚠️ El PUT trae también `tiempo` y `especial` (otros ajustes de la pistola) y los SOBRESCRIBE: se mandan los que
// la página tiene hoy en estacion/6 (leídos justo antes). Si faltan, no se manda nada.
//
// Flujo: la app deja `robot/pedidoMarcar` = { accion: 'marcar'|'desmarcar', pistola, fecha, por,
// turno: { dia: 'AAAA-MM-DD', turno: 'AM'|'PM' }, estado: 'pendiente' }. El robot del patio (marquesinas_sync --loop,
// onSnapshot de ese único documento) lo toma en transacción (pendiente → enviando → ok | error | rechazado |
// vencido, con `respuesta` y `en`), relee estacion/6 y manda. Si la pistola ya está en ese estado → ok sin mandar.
// En la lectura siguiente confirma que enInspeccion cambió (`confirmado`).
// Interruptor: config/marcarPistolas.activo (sin documento = apagado). Topes (privado/marqMarcarTopes): 1 pedido por
// pistola cada 30 s, 30 por hora en total y, para no-admin, 6 por hora y 4 marcas activas propias (los desmarcar del admin
// y de la limpieza no cuentan en el total). El rol y el nombre salen de usuarios/<por> (no del pedido); operador y supervisor
// solo desmarcan pistolas de `activas` (marcadas desde la app): las marcadas en Marquesinas solo las quita el admin. Pedidos de más de 2 min no se atienden.
//
// Registro: privado/marqMarcas (últimas 200) y resumen visible config/marcasPistolas { activas: { pistola: { por,
// porNombre, en, turno } }, ultimas: [20] }. `activas` son SOLO las marcas puestas desde la app.
//
// Limpieza al cerrar turno: cada marca de `activas` se quita en el primer cierre de turno (documento de `turnos` no
// anulado) con cerradoEn posterior a la marca, sea cual sea su etiqueta de turno (el `turno` del pedido es informativo). El robot la
// desmarca si SIGUE marcada (si alguien la quitó a mano, solo la saca de `activas`). Las marcadas directo en Marquesinas nunca se tocan. Respeta el interruptor (apagado = no manda nada).
//
// Lecturas de Firestore: 1 por corrida (config/marcasPistolas) y por pedido ~4 (pedido, interruptor, topes, pausa) +
// 2 transacciones; con marcas activas, cada 3 min 1 consulta de `turnos` (≈ 20 por hora) y config/marcarPistolas
// cada 5 min. Escrituras: ~4 por pedido (enviando, final, registro, resumen) + topes.

import { esRechazoLogin, guardarPausa, leerPausa } from './pausa_login.mjs';
import { esErrorDeRed } from './dhemax_api.mjs';
import { recorteSeguro } from './log_seguro.mjs';
import { PISTOLAS } from './dhemax_comandos.mjs';
import { BASE, PAUSA_LOGIN_MS } from './marquesinas_liberar.mjs';

export { PISTOLAS };
export const ACCIONES = ['marcar', 'desmarcar'];
export const EDAD_MAXIMA_PEDIDO_MS = 2 * 60000; // un pedido más viejo no se manda (nadie lo está esperando)
export const ENTRE_PEDIDOS_PISTOLA_MS = 30000; // máximo 1 pedido por pistola cada 30 s
export const MAX_POR_HORA = 30;
export const MAX_POR_PERSONA_HORA = 6; // no-admin
export const MAX_ACTIVAS_PROPIAS = 4; // no-admin: marcas de la app vigentes a su nombre
export const MAX_REGISTRO = 200;
export const MAX_ULTIMAS = 20;
export const CONFIRMAR_MS = 2 * 60000; // si en este tiempo la lectura no muestra el cambio, confirmado = false
export const LEER_CONFIG_MS = 5 * 60000; // el interruptor, para la limpieza
export const LEER_CIERRE_MS = 3 * 60000; // cada cuánto se mira si cerró el turno de una marca
export const MAX_INTENTOS_LIMPIEZA = 3; // errores seguidos antes de dejar la pistola para la próxima corrida
export const RUTA_RESERVAR = 'marquesinas/pistola/cambio/estado';
export const RUTA_SINCRONIZAR = 'marquesinas/carga/sincroniza';
const PPU_VALIDA = /^[A-Z0-9]{5,7}$/;
const ROBOT_PAUSA = 'marqMarcar'; // pausa de login persistente (privado/pausa_marqMarcar)
const TEXTO_RED = 'Puede haberse enviado: revisa el patio antes de repetir';

const ms = (v) => (v?.toMillis ? v.toMillis() : v instanceof Date ? v.getTime() : typeof v === 'number' ? v : null);
const textoError = (e) => (esErrorDeRed(e) || e?.name === 'TimeoutError' ? TEXTO_RED : recorteSeguro(e?.message ?? 'error', 80));

/// Ruta (sin cuerpo) que el cliente conoce: el PUT de ajustes de UNA pistola (id entero positivo) y, desde el 02-12, las 2
/// del inicio sincronizado en SGDC (POST cambio/estado y POST carga/sincroniza).
function rutaConocida(metodo, ruta) {
  const r = String(ruta);
  return (metodo === 'PUT' && /^marquesinas\/pistola\/ajustes\/actualiza\/[1-9]\d{0,8}$/.test(r))
    || (metodo === 'POST' && (r === RUTA_RESERVAR || r === RUTA_SINCRONIZAR));
}

/// Lista cerrada de rutas de escritura (método + ruta [+ cuerpo]): el PUT de ajustes; POST carga/sincroniza; y POST
/// cambio/estado solo con `estadoId: 2` (reservar: nunca liberar ni otro estado), por eso esa ruta exige el cuerpo.
export function rutaPermitida(metodo, ruta, cuerpo = undefined) {
  if (!rutaConocida(metodo, ruta)) return false;
  return String(ruta) === RUTA_RESERVAR ? cuerpo?.estadoId === 2 : true;
}

/// Ajustes de una pistola tal como los entrega estacion/6 ({ tiempo, especial, enInspeccion: 0|1 }). Si `tiempo` o
/// `especial` no son números quedan en null (no se manda: pisaría ajustes que no conocemos).
export function ajustesDePistola(p) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return { tiempo: num(p?.tiempo), especial: num(p?.especial), enInspeccion: p?.enInspeccion === 1 ? 1 : 0 };
}

/// Turno del pedido: { dia: 'AAAA-MM-DD', turno: 'AM'|'PM' } o null.
export function turnoValido(t) {
  return typeof t?.dia === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.dia) && (t.turno === 'AM' || t.turno === 'PM')
    ? { dia: t.dia, turno: t.turno } : null;
}

/// Topes (privado/marqMarcarTopes): 1 pedido por pistola cada 30 s; MAX_POR_HORA por hora en total; y por persona
/// (solo no-admin) MAX_POR_PERSONA_HORA pedidos por hora. Los desmarcar del admin y de la limpieza ([libre]) no cuentan
/// en el total ni en la persona (solo el de 1 por pistola). Devuelve { ok, motivo?, nuevo? } (nuevo = lo que se guarda).
export function evaluarTopes(topes, pistola, ahora, { uid = null, esAdmin = false, libre = false } = {}) {
  const recientes = (topes?.recientes ?? []).filter((t) => ahora - t < 3600000);
  const porPistola = Object.fromEntries(Object.entries(topes?.porPistola ?? {}).filter(([, t]) => ahora - t < 3600000));
  const porPersona = Object.fromEntries(
    Object.entries(topes?.porPersona ?? {}).map(([k, v]) => [k, (v ?? []).filter((t) => ahora - t < 3600000)]).filter(([, v]) => v.length),
  );
  if (porPistola[pistola] != null && ahora - porPistola[pistola] < ENTRE_PEDIDOS_PISTOLA_MS) return { ok: false, motivo: 'tope' };
  if (!libre && recientes.length >= MAX_POR_HORA) return { ok: false, motivo: 'tope' };
  const propios = uid && !esAdmin && !libre ? porPersona[uid] ?? [] : null;
  if (propios && propios.length >= MAX_POR_PERSONA_HORA) return { ok: false, motivo: `tope de ${MAX_POR_PERSONA_HORA} pedidos por hora` };
  return {
    ok: true,
    nuevo: {
      porPistola: { ...porPistola, [pistola]: ahora },
      recientes: libre ? recientes : [...recientes, ahora],
      porPersona: propios ? { ...porPersona, [uid]: [...propios, ahora] } : porPersona,
    },
  };
}

function claimsJwt(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

// ------------------------------------------------------------------ cliente

/// Cliente de la única escritura. [fetchFn], [ahora] solo para pruebas.
export class ClienteMarcar {
  #usuario;
  #clave;
  #token = null;
  #userId = null;
  #exp = 0;

  constructor({ usuario, clave, fetchFn = fetch, ahora = Date.now, espera = 20000 }) {
    this.#usuario = usuario;
    this.#clave = clave;
    this.fetchFn = fetchFn;
    this.ahora = ahora;
    this.espera = espera;
  }

  async #entrar() {
    const r = await this.fetchFn(`${BASE}/usuarios/login/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=utf-8', Accept: 'application/json' },
      body: JSON.stringify({ username: this.#usuario, password: this.#clave }),
      signal: AbortSignal.timeout(this.espera),
    });
    if (!r.ok) {
      const e = new Error(`Marquesinas respondió ${r.status} al iniciar sesión (usuario del robot)`);
      e.rechazo = esRechazoLogin(r.status);
      throw e;
    }
    const j = await r.json();
    const c = claimsJwt(j?.token);
    if (!j?.token || c.id == null) throw new Error('Marquesinas no devolvió un token válido (usuario del robot)');
    this.#token = j.token;
    this.#userId = c.id;
    this.#exp = typeof c.exp === 'number' ? c.exp * 1000 : this.ahora() + 3600000;
  }

  async #sesion() {
    if (!this.#token || this.#exp - this.ahora() < 5 * 60000) await this.#entrar();
  }

  async #pedir(metodo, ruta, cuerpo) {
    return this.fetchFn(`${BASE}/${ruta}`, {
      method: metodo,
      headers: { 'Content-Type': 'application/json;charset=utf-8', Accept: 'application/json', authorization: `Bearer ${this.#token}` },
      body: JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(this.espera),
    });
  }

  /// Único camino a la página: método + ruta tienen que pasar [rutaPermitida]. Devuelve el JSON de la respuesta.
  /// [cuerpo] es una función (usuarioId) → cuerpo, porque el id del usuario sale del token.
  async enviar(metodo, ruta, cuerpo) {
    if (!rutaConocida(metodo, ruta)) throw new Error('Ruta no permitida en el cliente de marcas');
    await this.#sesion();
    let c = cuerpo(this.#userId);
    if (!rutaPermitida(metodo, ruta, c)) throw new Error('Ruta no permitida en el cliente de marcas');
    let r = await this.#pedir(metodo, ruta, c);
    if (r.status === 401 || r.status === 403) {
      await this.#entrar();
      c = cuerpo(this.#userId);
      if (!rutaPermitida(metodo, ruta, c)) throw new Error('Ruta no permitida en el cliente de marcas'); // el reintento también se valida
      r = await this.#pedir(metodo, ruta, c);
    }
    if (!r.ok) throw new Error(`Marquesinas respondió ${r.status}`);
    try {
      return await r.json();
    } catch {
      throw new Error('Marquesinas no mandó una respuesta válida');
    }
  }

  /// Pone enInspeccion (0 | 1) a la pistola [id], conservando `tiempo` y `especial` de [ajustes]. Lanza error si falta algo.
  async marcar(id, ajustes, enInspeccion) {
    if (!Number.isInteger(id) || id <= 0) throw new Error('pistola no válida');
    if (enInspeccion !== 0 && enInspeccion !== 1) throw new Error('valor no válido');
    if (ajustes?.tiempo == null || ajustes?.especial == null) throw new Error('faltan los ajustes de la pistola');
    const j = await this.enviar('PUT', `marquesinas/pistola/ajustes/actualiza/${id}`, (usuarioId) => ({
      tiempo: ajustes.tiempo, especial: ajustes.especial, enInspeccion, usuarioId,
    }));
    if (typeof j?.msg !== 'string' || !/actualizado los ajustes/i.test(j.msg)) {
      throw Object.assign(new Error('respuesta inesperada (HTTP 200)'), { detalle: recorteSeguro(j?.msg ?? '', 60) });
    }
    return 'correcto';
  }

  /// Reserva la pistola para [ppu] (estadoId 2). [ids] = { marquesinaId, cargadorId, pistolaId } de estacion/6.
  async reservar(ids, ppu) {
    const { marquesinaId, cargadorId, pistolaId } = ids ?? {};
    if (![marquesinaId, cargadorId, pistolaId].every((x) => Number.isInteger(x) && x > 0)) throw new Error('ids no válidos');
    if (typeof ppu !== 'string' || !PPU_VALIDA.test(ppu)) throw new Error('patente no válida');
    const j = await this.enviar('POST', RUTA_RESERVAR, (usuarioId) => ({ marquesinaId, cargadorId, pistolaId, estadoId: 2, ppu, usuarioId }));
    if (typeof j?.msg !== 'string' || !/ha reservado la pistola/i.test(j.msg)) {
      throw Object.assign(new Error('respuesta inesperada (HTTP 200)'), { detalle: recorteSeguro(j?.msg ?? '', 60) });
    }
    return 'correcto';
  }

  /// Pide sincronizar la pistola (lo que hace el botón de la página: amperes y terminalId fijos, como ella).
  async sincronizar(ids) {
    const { cargadorId, pistolaId } = ids ?? {};
    if (![cargadorId, pistolaId].every((x) => Number.isInteger(x) && x > 0)) throw new Error('ids no válidos');
    const j = await this.enviar('POST', RUTA_SINCRONIZAR, (usuarioId) => ({ cargadorId, pistolaId, usuarioId, amperes: 200, terminalId: '6' }));
    if (typeof j?.msg !== 'string' || !/sincronizaci[oó]n .* en curso/i.test(j.msg)) {
      throw Object.assign(new Error('respuesta inesperada (HTTP 200)'), { detalle: recorteSeguro(j?.msg ?? '', 60) });
    }
    return 'correcto';
  }
}

// ------------------------------------------------------------------ orquestador

export class Marcador {
  /// [db] Firestore (Admin). [cliente] solo para pruebas. Sin usuario o clave del robot no hace nada.
  /// [ultimoCierre] () → Promise<ms | null>: hora del último cierre de turno no anulado; solo para pruebas.
  constructor({ db, usuario, clave, cliente = null, log = console.log, ahora = () => Date.now(), FS = null, ultimoCierre = null, marca = null }) {
    this.db = db;
    this.FS = FS;
    this.log = log;
    this.ahora = ahora;
    this.activo = !!usuario && !!clave;
    this.cliente = this.activo ? cliente ?? new ClienteMarcar({ usuario, clave, ahora }) : null;
    this.ultimoCierreFn = ultimoCierre;
    this.marcaFn = marca;
    this.leer = null; // () => Promise<{ pistolas, ids, ajustes }>: lectura fresca de estacion/6
    this.cola = Promise.resolve();
    this.pendientes = []; // cambios por confirmar { pistola, accion, en, fecha, incierto }
    this.activas = null; // resumen cargado 1 vez por corrida
    this.cfg = null; // { activo, en }
    this.pausadoHasta = 0;
    this.ultimoCierre = 0;
    this.fallosLimpieza = new Map();
    this.rendidas = new Set(); // pistolas que fallaron varias veces: quedan para la próxima corrida
    this.desuscribir = null;
    if (!this.activo) log('Marquesinas marcar: sin usuario del robot: marcas desde la app apagadas.');
  }

  async #marca() {
    if (this.marcaFn) return this.marcaFn();
    this.FS ??= await import('firebase-admin/firestore');
    return this.FS.FieldValue.serverTimestamp();
  }

  /// Empieza a escuchar robot/pedidoMarcar (1 lectura + 1 por cambio). [leer] = lectura fresca de la página.
  async escuchar(leer) {
    this.leer = leer;
    if (!this.activo || this.desuscribir) return;
    const ref = this.db.doc('robot/pedidoMarcar');
    this.desuscribir = ref.onSnapshot(
      (snap) => {
        const d = snap.data();
        if (d?.estado !== 'pendiente') return;
        this.#encolar(() => this.atender(ref, d));
      },
      (e) => this.log(`Marquesinas marcar: no pude escuchar el pedido (${recorteSeguro(e?.message, 80)})`),
    );
  }

  detener() {
    try {
      this.desuscribir?.();
    } catch { /* ya estaba cerrado */ }
    this.desuscribir = null;
  }

  #encolar(fn) {
    const r = this.cola.then(fn).catch((e) => this.log(`Marquesinas marcar: falló (${recorteSeguro(e?.message, 80)})`));
    this.cola = r;
    return r;
  }

  /// Una vez por lectura del patio: confirma cambios pendientes y limpia las marcas de turnos cerrados. Nunca lanza.
  async paso({ ajustes = {}, releer = null } = {}) {
    if (!this.activo) return;
    if (releer) this.leer = releer;
    await this.#encolar(async () => {
      const ahora = this.ahora();
      await this.#cargarActivas();
      await this.#confirmar(ajustes, ahora);
      await this.#limpiar(ajustes, ahora);
    });
  }

  async #cargarActivas() {
    if (this.activas) return;
    this.activas = { ...((await this.db.doc('config/marcasPistolas').get()).data()?.activas ?? {}) };
  }

  async #interruptor(ahora) {
    if (!this.cfg || ahora - this.cfg.en >= LEER_CONFIG_MS) {
      this.cfg = { activo: (await this.db.doc('config/marcarPistolas').get()).data()?.activo === true, en: ahora };
    }
    return this.cfg.activo;
  }

  // ---------------------------------------------------------------- pedido de la app

  /// Atiende un pedido pendiente. Todo cambio de estado va en una transacción.
  async atender(ref, datos) {
    const fecha = ms(datos?.fecha);
    if (datos?.estado !== 'pendiente' || fecha == null) return;
    const refTopes = this.db.doc('privado/marqMarcarTopes');
    const marca = await this.#marca();
    const ahora0 = this.ahora();
    let pausa = null;
    let pausaIlegible = false;
    try {
      pausa = await leerPausa(this.db, ROBOT_PAUSA, ahora0);
    } catch {
      pausaIlegible = true; // si no se puede saber, no se manda (fail-closed)
    }

    const decision = await this.db.runTransaction(async (tx) => {
      const por = typeof datos?.por === 'string' && /^[A-Za-z0-9]{1,128}$/.test(datos.por) ? datos.por : null;
      const [pedido, cfg, topesDoc, resumen, usuario] = await Promise.all([
        tx.get(ref), tx.get(this.db.doc('config/marcarPistolas')), tx.get(refTopes), tx.get(this.db.doc('config/marcasPistolas')),
        por ? tx.get(this.db.doc(`usuarios/${por}`)) : null,
      ]);
      const d = pedido.data();
      if (!d || d.estado !== 'pendiente' || ms(d.fecha) !== fecha) return { que: 'nada' };
      const ahora = this.ahora();
      // Para el log solo se usan valores ya validados.
      const accion = ACCIONES.includes(d.accion) ? d.accion : '?';
      const pistola = PISTOLAS.includes(d.pistola) ? d.pistola : '?';
      const cerrar = (estado, respuesta) => {
        tx.update(ref, { estado, respuesta, en: marca });
        return { que: 'cerrado', estado, respuesta, accion, pistola };
      };
      if (ahora - fecha > EDAD_MAXIMA_PEDIDO_MS) return cerrar('vencido', 'pedido vencido');
      if (accion === '?' || pistola === '?') return cerrar('rechazado', 'datos no válidos');
      const turno = turnoValido(d.turno);
      if (accion === 'marcar' && !turno) return cerrar('rechazado', 'datos no válidos');
      if (cfg.data()?.activo !== true) return cerrar('rechazado', 'apagado');
      if (pausaIlegible) return cerrar('rechazado', 'no se pudo revisar la pausa de login');
      if (pausa) return cerrar('rechazado', 'pausa por login rechazado');
      // Quién pide: el rol y el nombre salen de usuarios/<uid>, nunca del pedido (que escribe el cliente).
      const u = usuario?.data();
      if (!por || d.por !== por || !u || !['operador', 'supervisor', 'admin'].includes(u.rol)) return cerrar('rechazado', 'usuario no permitido');
      const esAdmin = u.rol === 'admin';
      const activas = resumen.data()?.activas ?? {};
      if (accion === 'desmarcar' && !esAdmin && !activas[pistola]) {
        return cerrar('rechazado', 'marcada en Marquesinas: solo el admin puede quitarla');
      }
      if (accion === 'marcar' && !esAdmin
        && Object.values(activas).filter((x) => x?.por === por).length >= MAX_ACTIVAS_PROPIAS) {
        return cerrar('rechazado', `ya tienes ${MAX_ACTIVAS_PROPIAS} marcas activas`);
      }
      const t = evaluarTopes(topesDoc.data(), pistola, ahora, { uid: por, esAdmin, libre: accion === 'desmarcar' && esAdmin });
      if (!t.ok) return cerrar('rechazado', t.motivo);
      tx.set(refTopes, t.nuevo);
      tx.update(ref, { estado: 'enviando' });
      return {
        que: 'enviar', accion, pistola, turno, por,
        porNombre: typeof u.nombre === 'string' ? u.nombre.trim().split(/\s+/).slice(0, 2).join(' ').slice(0, 100) : '',
        rol: u.rol,
      };
    });

    if (decision.que === 'nada') return;
    if (decision.que === 'cerrado') {
      this.log(`Marquesinas marcar: ${decision.accion} ${decision.pistola} → ${decision.estado} (${decision.respuesta})`);
      return;
    }

    const quiere = decision.accion === 'marcar' ? 1 : 0;
    const r = await this.#ejecutar(decision.pistola, quiere);
    this.log(`Marquesinas marcar: ${decision.accion} ${decision.pistola} → ${r.estado === 'ok' ? r.respuesta : `${r.estado} (${r.respuesta})`}`);
    const en = this.ahora();
    const entrada = {
      accion: decision.accion, pistola: decision.pistola, estado: r.estado, respuesta: r.respuesta, por: decision.por,
      porNombre: decision.porNombre, rol: decision.rol, turno: decision.turno, en, enviada: r.enviada,
    };
    // activas: solo lo que SE MARCÓ desde la app. "Ya estaba marcada" no es nuestra; desmarcar la saca siempre.
    const cambiarActivas = (a) => {
      if (decision.accion === 'desmarcar' && r.estado === 'ok') delete a[decision.pistola];
      else if (decision.accion === 'marcar' && r.estado === 'ok' && r.enviada) {
        a[decision.pistola] = { por: decision.por, porNombre: decision.porNombre, en, turno: decision.turno };
      }
    };
    await this.#guardar({
      ref, fecha, estadoFinal: r.estado, respuesta: r.respuesta, marca, entrada, cambiarActivas,
    });
    // Se confirma en la lectura siguiente. Tras un error de red la orden pudo llegar: también se mira.
    if (r.enviada && (r.estado === 'ok' || r.incierto)) {
      this.pendientes.push({ pistola: decision.pistola, accion: decision.accion, en, fecha, incierto: !!r.incierto, entrada: { ...entrada }, ref });
    }
  }

  /// Relee estacion/6 y manda (o no) el PUT. Devuelve { estado, respuesta, enviada, incierto? }.
  async #ejecutar(pistola, quiere, { relee = this.leer } = {}) {
    let lectura;
    try {
      if (!relee) throw new Error('sin lectura de la página');
      lectura = await relee();
    } catch (e) {
      return { estado: 'error', respuesta: textoError(e), enviada: false };
    }
    const id = lectura?.ids?.[pistola];
    const aj = lectura?.ajustes?.[pistola];
    if (!Number.isInteger(id) || !aj) return { estado: 'rechazado', respuesta: 'pistola no encontrada en la página', enviada: false };
    if (aj.enInspeccion === quiere) {
      return { estado: 'ok', respuesta: quiere === 1 ? 'ya estaba marcada' : 'ya estaba sin marca', enviada: false };
    }
    if (aj.tiempo == null || aj.especial == null) {
      return { estado: 'rechazado', respuesta: 'faltan los ajustes de la pistola', enviada: false };
    }
    try {
      await this.cliente.marcar(id, aj, quiere);
      return { estado: 'ok', respuesta: 'correcto', enviada: true };
    } catch (e) {
      if (e?.rechazo) {
        this.pausadoHasta = this.ahora() + PAUSA_LOGIN_MS;
        await this.#pausarPorLogin();
        return { estado: 'error', respuesta: 'login del robot rechazado: pausa de 1 h', enviada: false };
      }
      const red = esErrorDeRed(e) || e?.name === 'TimeoutError';
      return { estado: 'error', respuesta: textoError(e), enviada: red, incierto: red };
    }
  }

  /// Un solo paso transaccional: cierra el pedido (si sigue siendo el mismo), agrega la entrada al registro
  /// (privado/marqMarcas, 200) y deja activas + últimas 20 en el resumen (config/marcasPistolas).
  async #guardar({ ref = null, fecha = null, estadoFinal, respuesta, marca, entrada, cambiarActivas }) {
    const refReg = this.db.doc('privado/marqMarcas');
    const refRes = this.db.doc('config/marcasPistolas');
    const r = await this.db.runTransaction(async (tx) => {
      const [pedido, reg, res] = await Promise.all([ref ? tx.get(ref) : null, tx.get(refReg), tx.get(refRes)]);
      const d = pedido?.data();
      if (ref && d && d.estado === 'enviando' && ms(d.fecha) === fecha) tx.update(ref, { estado: estadoFinal, respuesta, en: marca });
      const items = [...(reg.data()?.items ?? []), entrada].slice(-MAX_REGISTRO);
      const activas = { ...(res.data()?.activas ?? {}) };
      cambiarActivas?.(activas);
      tx.set(refReg, { items });
      tx.set(refRes, { activas, ultimas: items.slice(-MAX_ULTIMAS).reverse().map(({ por: _por, ...x }) => x) });
      return activas;
    });
    this.activas = r;
  }

  async #pausarPorLogin() {
    try {
      this.FS ??= await import('firebase-admin/firestore');
      await guardarPausa(this.db, ROBOT_PAUSA, this.FS, this.ahora());
      const dia = new Date(this.ahora()).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }).replace(/-/g, '');
      await this.db.doc(`errores/${dia}_robot_marq_marcar`).set({
        origen: 'robot marcar pistolas', donde: 'GitHub Actions · sgdc-robot',
        mensaje: 'Marquesinas rechazó el login del usuario del robot (marcar pistolas); pausa de 1 h.',
        plataforma: 'GitHub', ultima: this.FS.FieldValue.serverTimestamp(), ultimoUsuario: 'robot', resuelto: false,
      }, { merge: true });
    } catch (e) {
      this.log(`Marquesinas marcar: no pude dejar la pausa (${recorteSeguro(e?.message, 80)})`);
    }
  }

  // ---------------------------------------------------------------- confirmación

  /// En la lectura siguiente enInspeccion tiene que haber cambiado → confirmado; si pasa CONFIRMAR_MS sin verse → false.
  async #confirmar(ajustes, ahora) {
    if (!this.pendientes.length) return;
    const resueltas = [];
    for (const p of this.pendientes) {
      const aj = ajustes[p.pistola];
      const quiere = p.accion === 'marcar' ? 1 : 0;
      if (aj && aj.enInspeccion === quiere) resueltas.push({ ...p, confirmado: true });
      else if (ahora - p.en > CONFIRMAR_MS) resueltas.push({ ...p, confirmado: false });
    }
    if (!resueltas.length) return;
    this.pendientes = this.pendientes.filter((p) => !resueltas.some((r) => r.pistola === p.pistola && r.en === p.en));
    try {
      const refReg = this.db.doc('privado/marqMarcas');
      const refRes = this.db.doc('config/marcasPistolas');
      const activas = await this.db.runTransaction(async (tx) => {
        const [reg, res, ...pedidos] = await Promise.all([tx.get(refReg), tx.get(refRes), ...resueltas.map((r) => (r.ref ? tx.get(r.ref) : null))]);
        const items = (reg.data()?.items ?? []).map((e) => {
          const r = resueltas.find((y) => y.pistola === e.pistola && y.en === e.en && e.accion === y.accion);
          return r ? { ...e, confirmado: r.confirmado } : e;
        });
        const act = { ...(res.data()?.activas ?? {}) };
        resueltas.forEach((r, i) => {
          const d = pedidos[i]?.data();
          if (r.ref && d && d.estado === 'ok' && ms(d.fecha) === r.fecha) tx.update(r.ref, { confirmado: r.confirmado });
          // Tras un error de red solo la confirmación sabe si la orden llegó.
          if (r.incierto && r.confirmado) {
            if (r.accion === 'marcar') act[r.pistola] = { por: r.entrada.por, porNombre: r.entrada.porNombre, en: r.en, turno: r.entrada.turno };
            else delete act[r.pistola];
          }
        });
        tx.set(refReg, { items });
        tx.set(refRes, { activas: act, ultimas: items.slice(-MAX_ULTIMAS).reverse().map(({ por: _por, ...x }) => x) });
        return act;
      });
      this.activas = activas;
      for (const r of resueltas) this.log(`Marquesinas marcar: ${r.accion} ${r.pistola} → ${r.confirmado ? 'confirmada' : 'no se confirmó'}`);
    } catch (e) {
      this.log(`Marquesinas marcar: no pude anotar la confirmación (${recorteSeguro(e?.message, 80)})`);
    }
  }

  // ---------------------------------------------------------------- limpieza al cerrar turno

  /// Hora (ms) del último cierre de turno no anulado (como ultimoCierre de auto_correccion, sin la limpieza del semáforo).
  async #ultimoCierre() {
    if (this.ultimoCierreFn) return this.ultimoCierreFn();
    const s = await this.db.collection('turnos').orderBy('cerradoEn', 'desc').limit(10).get();
    for (const d of s.docs) {
      const x = d.data();
      if (x.anulado === true) continue;
      return ms(x.cerradoEn) ?? x.cerradoEn?.toDate?.()?.getTime?.() ?? null;
    }
    return null;
  }

  /// Cada marca de la app se quita en el primer cierre de turno (no anulado) posterior a la marca, sea cual sea su turno.
  async #limpiar(ajustes, ahora) {
    const nombres = Object.keys(this.activas ?? {});
    if (!nombres.length || ahora - this.ultimoCierre < LEER_CIERRE_MS) return;
    this.ultimoCierre = ahora;
    if (!(await this.#interruptor(ahora))) return;
    if (ahora < this.pausadoHasta) return;
    // La pausa de login es persistente (otra corrida pudo dejarla): se respeta antes de intentar cualquier login.
    const pausa = await leerPausa(this.db, ROBOT_PAUSA, ahora).catch(() => ahora + 1);
    if (pausa) {
      this.pausadoHasta = pausa;
      return;
    }
    const cierre = await this.#ultimoCierre().catch(() => null);
    if (cierre == null) return;
    for (const nombre of nombres) {
      const a = this.activas[nombre];
      if (this.rendidas.has(nombre)) continue;
      const desde = ms(a?.en) ?? ahora; // sin hora de la marca no se limpia
      if (!(cierre > desde)) continue;
      await this.#limpiarUna(nombre, a, turnoValido(a?.turno), ajustes[nombre], ahora);
    }
  }

  async #limpiarUna(nombre, a, turno, aj, ahora) {
    const entradaBase = {
      accion: 'desmarcar', pistola: nombre, por: 'robot', porNombre: 'Robot', rol: 'robot', turno, motivo: 'limpieza fin de turno',
    };
    const en = this.ahora();
    const registrar = (estado, respuesta, enviada, quitar) => this.#guardar({
      estadoFinal: estado, respuesta, marca: null,
      entrada: { ...entradaBase, estado, respuesta, en, enviada },
      cambiarActivas: (act) => { if (quitar) delete act[nombre]; },
    });
    if (!aj) return; // esta lectura no trae la pistola: se intenta en el próximo ciclo
    if (aj.enInspeccion !== 1) {
      // Alguien la desmarcó a mano: solo se saca de activas.
      this.log(`Marquesinas marcar: limpieza fin de turno ${nombre} → ya no estaba marcada`);
      await registrar('ok', 'ya no estaba marcada', false, true);
      return;
    }
    const topes = await this.#consumirTope(nombre, ahora);
    if (!topes.ok) return;
    const r = await this.#ejecutar(nombre, 0);
    this.log(`Marquesinas marcar: limpieza fin de turno ${nombre} → ${r.estado === 'ok' ? r.respuesta : `${r.estado} (${r.respuesta})`}`);
    if (r.estado === 'ok') {
      this.fallosLimpieza.delete(nombre);
      await registrar('ok', r.respuesta, r.enviada, true);
      if (r.enviada) this.pendientes.push({ pistola: nombre, accion: 'desmarcar', en, fecha: null, incierto: false, entrada: { ...entradaBase }, ref: null });
      return;
    }
    const n = (this.fallosLimpieza.get(nombre) ?? 0) + 1;
    this.fallosLimpieza.set(nombre, n);
    await registrar(r.estado, r.respuesta, r.enviada, false);
    if (n >= MAX_INTENTOS_LIMPIEZA) {
      this.log(`Marquesinas marcar: limpieza fin de turno ${nombre} → se deja para la próxima corrida (${n} errores)`);
      this.rendidas.add(nombre);
    }
  }

  async #consumirTope(nombre, ahora) {
    const ref = this.db.doc('privado/marqMarcarTopes');
    return this.db.runTransaction(async (tx) => {
      const t = evaluarTopes((await tx.get(ref)).data(), nombre, ahora, { libre: true });
      if (t.ok) tx.set(ref, t.nuevo);
      return t;
    });
  }
}
