// Sincronizar en SGDC (Marquesinas) una carga que el admin inició desde la app, y "doble check" de que los dos lados
// (cargador Dhemax y SGDC) la muestran cargando.
//
// ⚠️ Usa la cuenta aparte del robot (MARQ_ROBOT_USUARIO / MARQ_ROBOT_CLAVE) mediante ClienteMarcar, cuya lista cerrada de
// escritura tiene SOLO 3 rutas: PUT ajustes (marcar en revisión), POST pistola/cambio/estado (solo estadoId 2 = reservar)
// y POST carga/sincroniza (HAR 02-12). El log de GitHub Actions es público: solo acción + pistola + resultado (nunca
// patente, nombres, usuario ni token).
//
// Flujo (decisión del usuario, 02-12): el robot Dhemax (dhemax_comandos.mjs) manda la orden de iniciar y deja el pedido
// `robot/pedidoDhemax` en estado 'ok' con `en`. Este robot (marquesinas_sync --loop) escucha ese mismo documento
// (onSnapshot, 1 lectura + 1 por cambio) y, para un `iniciar` ok con `ppu` válida:
//  - ≥ 15 s después de `en` (y hasta 3 min): relee estacion/6 y, si el patio responde y la pistola está RESERVADA con esa
//    misma patente → sincroniza; si está DISPONIBLE (la patente vino del semáforo) → reserva con esa patente y sincroniza;
//    cualquier otro estado (cargando, otra patente, deshabilitada, en inspección, sincronizando…) → no hace nada y deja el
//    motivo. Patio caído → "SGDC caído: solo Dhemax". Una sola vez por pedido (marca `sgdc` en el pedido, en transacción).
//    Interruptor config/sincronizarSgdc.activo (sin documento = apagado). Topes (privado/marqSincronizarTopes): 1 por pistola
//    cada 60 s y 20 por hora. Pausa de login: la propia (privado/pausa_marqSincronizar) y la de marcar y liberar.
//  - ~2,5 min después de `en` (hasta 10 min): doble check. `dhemax` = lo que ya confirmó el robot Dhemax (`confirmado`;
//    null si aún no) y `sgdc` = la pistola `cargando` con esa patente en una lectura fresca (null si el patio no responde).
//    Guarda `dobleCheck { dhemax, sgdc, en }` en el pedido y, si algún lado dice que no carga, deja 1 aviso en `errores`.
//    Si Dhemax aún no confirmó (null) se revisa de nuevo a los 4 y 7 min y se actualiza (avisa si llega `confirmado: false`).
//    `sgdc` es null si la sincronización fue omitida/no existe (interruptor apagado, SGDC caído): ahí no hay aviso de SGDC.
//    No manda nada y no depende del interruptor. NO se manda una segunda orden de inicio: solo se verifica.
//
// Pedidos del inicio automático (`por: 'robot'`, inicio_auto.mjs; 25-12): sincroniza solo cuando dhemax_comandos escribió
// `confirmado: true` (nunca a los 15 s), hasta 5 min después de la orden; nunca reserva; con `confirmado: false` no hace
// nada ni avisa (el aviso de agotado lo da inicio_auto); doble check solo confirmado y desde el paso de 4 min.
// Los pedidos de personas no cambian.
// Campos del pedido que escribe este robot: `sgdc` y `dobleCheck` (update de esos campos; el robot Dhemax nunca los toca).
//
// Lecturas de Firestore por pedido: ~2 (claim) + 3 (pausas) + 1 (topes) + 1 (doble check) + 1 (cierre) ; escrituras: ~4.

import { leerPausa, guardarPausa } from './pausa_login.mjs';
import { esErrorDeRed } from './dhemax_api.mjs';
import { recorteSeguro } from './log_seguro.mjs';
import { PISTOLAS } from './dhemax_comandos.mjs';
import { PAUSA_LOGIN_MS } from './marquesinas_liberar.mjs';
import { ClienteMarcar } from './marquesinas_marcar.mjs';

export const ESPERA_SINCRONIZAR_MS = 15000; // desde que la orden salió a Dhemax
export const EDAD_MAXIMA_MS = 3 * 60000; // después de esto ya no se sincroniza
export const EDAD_MAXIMA_ROBOT_MS = 5 * 60000; // inicio automático: la confirmación llega 65–130 s después de la orden
export const ESPERA_DOBLE_CHECK_MS = 150000; // el robot Dhemax confirma 1–2 pasadas (~65 s c/u) después de la orden
// Pasos del doble check: si a los 2,5 min el robot Dhemax aún no confirmó (`confirmado` null) se revisa de nuevo a los 4 y a los 7 min.
export const ESPERAS_DOBLE_CHECK_MS = [ESPERA_DOBLE_CHECK_MS, 4 * 60000, 7 * 60000];
export const EDAD_MAXIMA_DOBLE_CHECK_MS = 10 * 60000;
export const ENVIANDO_VIEJO_MS = 60000; // un `sgdc.estado: 'enviando'` más viejo que esto, a la hora del doble check, nunca terminó
export const ENTRE_PEDIDOS_PISTOLA_MS = 60000;
export const MAX_POR_HORA = 20;
const ROBOT_PAUSA = 'marqSincronizar';
const PAUSAS = [ROBOT_PAUSA, 'marqMarcar', 'marqLiberar']; // el login de Marquesinas es el mismo: si uno lo rechazó, todos esperan
const PPU = /^[A-Z0-9]{5,7}$/;
const TEXTO_RED = 'Puede haberse enviado: revisa el patio antes de repetir';

const ms = (v) => (v?.toMillis ? v.toMillis() : v instanceof Date ? v.getTime() : typeof v === 'number' ? v : null);
const delRobot = (d) => d?.por === 'robot'; // inicio automático
const textoError = (e) => (esErrorDeRed(e) || e?.name === 'TimeoutError' ? TEXTO_RED : recorteSeguro(e?.message ?? 'error', 80));

/// Topes: 1 pedido por pistola cada 60 s y 20 por hora. Devuelve { ok, nuevo? }.
export function evaluarTopes(topes, pistola, ahora) {
  const recientes = (topes?.recientes ?? []).filter((t) => ahora - t < 3600000);
  const porPistola = Object.fromEntries(Object.entries(topes?.porPistola ?? {}).filter(([, t]) => ahora - t < 3600000));
  if (recientes.length >= MAX_POR_HORA) return { ok: false };
  if (porPistola[pistola] != null && ahora - porPistola[pistola] < ENTRE_PEDIDOS_PISTOLA_MS) return { ok: false };
  return { ok: true, nuevo: { porPistola: { ...porPistola, [pistola]: ahora }, recientes: [...recientes, ahora] } };
}

/// Qué hacer con la pistola según el SGDC: { accion: 'sincronizar' | 'reservar' } o { omitir: motivo }.
export function decidir(p, ppu, fuente = 'sgdc') {
  if (!p) return { omitir: 'pistola no encontrada en la página' };
  if (p.bloqueada) return { omitir: 'pistola en inspección' };
  if (p.estado === 'deshabilitada') return { omitir: 'pistola deshabilitada' };
  if (p.sincronizando) return { omitir: 'ya está sincronizando' };
  if (p.estado === 'reservado') {
    if (p.ppu === ppu) return { accion: 'sincronizar' };
    return { omitir: p.ppu ? 'reservada para otra patente' : 'reserva sin patente' };
  }
  if (p.estado === 'disponible') {
    // Patente del semáforo: solo se reserva si la pistola no tiene ninguna patente en SGDC.
    if (fuente === 'semaforo' && p.ppu) return { omitir: 'la pistola ya tiene otra patente en SGDC' };
    return { accion: 'reservar' };
  }
  return { omitir: `ya está ${String(p.estado ?? 'desconocida').slice(0, 20)}` };
}

export class Sincronizador {
  /// [db] Firestore (Admin). [cliente], [programar], [marca] solo para pruebas. Sin usuario o clave del robot no hace nada.
  constructor({ db, usuario, clave, cliente = null, log = console.log, ahora = () => Date.now(), FS = null, marca = null, programar = null }) {
    this.db = db;
    this.FS = FS;
    this.log = log;
    this.ahora = ahora;
    this.activo = !!usuario && !!clave;
    this.cliente = this.activo ? cliente ?? new ClienteMarcar({ usuario, clave, ahora }) : null;
    this.marcaFn = marca;
    this.programar = programar ?? ((fn, t) => setTimeout(fn, t));
    this.leer = null; // () => Promise<{ pistolas, refs }>: lectura fresca de estacion/6
    this.cola = Promise.resolve();
    this.hechos = new Set(); // 's<fecha>' / 'd<fecha>': ya atendidos o programados en esta corrida
    this.desuscribir = null;
    if (!this.activo) log('Marquesinas sincronizar: sin usuario del robot: sincronizar tras iniciar apagado.');
  }

  async #marca() {
    if (this.marcaFn) return this.marcaFn();
    this.FS ??= await import('firebase-admin/firestore');
    return this.FS.FieldValue.serverTimestamp();
  }

  #encolar(fn) {
    const r = this.cola.then(fn).catch((e) => this.log(`Marquesinas sincronizar: falló (${recorteSeguro(e?.message, 80)})`));
    this.cola = r;
    return r;
  }

  /// Datos validados de un pedido de iniciar ya enviado, o null.
  #validar(d) {
    if (d?.accion !== 'iniciar' || d?.estado !== 'ok') return null;
    if (d.ppuFuente === 'sin') return null; // iniciada sin patente (03-12): no se sincroniza con SGDC
    if (!PISTOLAS.includes(d.pistola) || typeof d.ppu !== 'string' || !PPU.test(d.ppu)) return null;
    const fecha = ms(d.fecha);
    const en = ms(d.en);
    if (fecha == null || en == null) return null;
    return { fecha, en, pistola: d.pistola, ppu: d.ppu, fuente: d.ppuFuente, robot: delRobot(d) };
  }

  /// Empieza a escuchar robot/pedidoDhemax (1 lectura + 1 por cambio). [leer] = lectura fresca de la página.
  async escuchar(leer) {
    this.leer = leer;
    if (!this.activo || this.desuscribir) return;
    const ref = this.db.doc('robot/pedidoDhemax');
    this.desuscribir = ref.onSnapshot(
      (snap) => this.alRecibir(ref, snap.data()),
      (e) => this.log(`Marquesinas sincronizar: no pude escuchar el pedido (${recorteSeguro(e?.message, 80)})`),
    );
  }

  detener() {
    try {
      this.desuscribir?.();
    } catch { /* ya estaba cerrado */ }
    this.desuscribir = null;
  }

  /// Un pedido (o su cambio) llegó: programa la sincronización y el doble check, una vez por pedido.
  alRecibir(ref, datos) {
    const v = this.#validar(datos);
    if (!v) return;
    const edad = this.ahora() - v.en;
    const una = (clave, ya, espera, maxima, fn) => {
      if (ya || this.hechos.has(clave) || edad > maxima) return;
      this.hechos.add(clave);
      this.programar(() => this.#encolar(fn), Math.max(0, espera - edad));
    };
    // Inicio automático: la señal para sincronizar es `confirmado` (llega por este mismo onSnapshot).
    const [espera, maxima] = v.robot ? [0, EDAD_MAXIMA_ROBOT_MS] : [ESPERA_SINCRONIZAR_MS, EDAD_MAXIMA_MS];
    const sinConfirmar = v.robot && datos.confirmado !== true;
    una(`p${v.fecha}`, datos.sgdc || sinConfirmar, espera, maxima, () => this.sincronizar(ref, datos));
    const definitivo = datos.dobleCheck && datos.dobleCheck.dhemax != null; // con Dhemax ya confirmado no hay nada más que esperar
    ESPERAS_DOBLE_CHECK_MS.forEach((t, i) => {
      if (v.robot && i === 0) return;
      una(`q${v.fecha}_${i}`, definitivo, t, EDAD_MAXIMA_DOBLE_CHECK_MS, () => this.revisar(ref, datos, i));
    });
  }

  // ---------------------------------------------------------------- sincronizar

  /// Devuelve { que: 'nada' | 'temprano' | 'omitido' | 'ok' | 'error' }.
  async sincronizar(ref, datos) {
    const v = this.#validar(datos);
    if (!v || datos.sgdc || (v.robot && datos.confirmado !== true)) return { que: 'nada' };
    const edad = this.ahora() - v.en;
    if (edad > (v.robot ? EDAD_MAXIMA_ROBOT_MS : EDAD_MAXIMA_MS)) return { que: 'nada' };
    if (!v.robot && edad < ESPERA_SINCRONIZAR_MS) return { que: 'temprano' };
    const clave = `s${v.fecha}`;
    if (this.hechos.has(clave)) return { que: 'nada' };
    this.hechos.add(clave);
    const marca = await this.#marca();

    // 1) Se toma el pedido (una sola vez) y se mira el interruptor.
    const toma = await this.db.runTransaction(async (tx) => {
      const [pedido, cfg] = await Promise.all([tx.get(ref), tx.get(this.db.doc('config/sincronizarSgdc'))]);
      const d = pedido.data();
      if (!d || d.estado !== 'ok' || ms(d.fecha) !== v.fecha || d.sgdc) return 'nada';
      if (v.robot && d.confirmado !== true) return 'nada';
      if (cfg.data()?.activo !== true) {
        tx.update(ref, { sgdc: { estado: 'omitido', respuesta: 'apagado', en: marca } });
        return 'apagado';
      }
      tx.update(ref, { sgdc: { estado: 'enviando', en: marca } });
      return 'seguir';
    });
    if (toma === 'nada') return { que: 'nada' };
    const cerrar = async (estado, respuesta) => {
      await this.db.runTransaction(async (tx) => {
        const d = (await tx.get(ref)).data();
        if (d && ms(d.fecha) === v.fecha) tx.update(ref, { sgdc: { estado, respuesta, en: marca } });
      });
      this.log(`Marquesinas sincronizar: ${v.pistola} → ${estado === 'ok' ? respuesta : `${estado} (${respuesta})`}`);
      return { que: estado };
    };
    if (toma === 'apagado') {
      this.log(`Marquesinas sincronizar: ${v.pistola} → omitido (apagado)`);
      return { que: 'omitido' };
    }

    // 2) Pausa de login (si no se puede saber, no se manda).
    try {
      for (const k of PAUSAS) if (await leerPausa(this.db, k, this.ahora())) return cerrar('omitido', 'pausa por login rechazado');
    } catch {
      return cerrar('omitido', 'no se pudo revisar la pausa de login');
    }

    // 3) Lectura fresca del patio: si no responde, el SGDC está caído y solo queda Dhemax.
    let lectura;
    try {
      if (!this.leer) throw new Error('sin lectura de la página');
      lectura = await this.leer();
    } catch {
      return cerrar('omitido', 'SGDC caído: solo Dhemax');
    }
    const ids = lectura?.refs?.[v.pistola];
    const dec = decidir(lectura?.pistolas?.[v.pistola], v.ppu, v.fuente);
    if (dec.omitir) return cerrar('omitido', dec.omitir);
    if (v.robot && dec.accion === 'reservar') return cerrar('omitido', 'ya no está reservada (el inicio automático no reserva)');
    if (!ids) return cerrar('omitido', 'pistola no encontrada en la página');
    // La misma patente no puede quedar reservada en dos pistolas: si el SGDC la tiene en otra, no se toca nada.
    const otra = lectura?.buses?.[v.ppu]?.pistola;
    if (dec.accion === 'reservar' && otra && otra !== v.pistola) {
      return cerrar('omitido', `la patente ya está en otra pistola en SGDC (${String(otra).slice(0, 8)})`);
    }

    // 4) Topes persistidos.
    const refTopes = this.db.doc('privado/marqSincronizarTopes');
    const topeOk = await this.db.runTransaction(async (tx) => {
      const t = evaluarTopes((await tx.get(refTopes)).data(), v.pistola, this.ahora());
      if (t.ok) tx.set(refTopes, t.nuevo);
      return t.ok;
    });
    if (!topeOk) return cerrar('omitido', 'tope');

    // 5) Reservar (si estaba disponible) y sincronizar.
    let reservada = false;
    try {
      if (dec.accion === 'reservar') {
        await this.cliente.reservar(ids, v.ppu);
        reservada = true;
      }
      await this.cliente.sincronizar(ids);
      return cerrar('ok', reservada ? 'reservada y sincronizada' : 'sincronizada');
    } catch (e) {
      if (e?.rechazo) {
        await this.#pausarPorLogin();
        return cerrar('error', 'login del robot rechazado: pausa de 1 h');
      }
      return cerrar('error', reservada ? `reservada, no sincronizó: ${textoError(e)}` : textoError(e));
    }
  }

  async #pausarPorLogin() {
    try {
      this.FS ??= await import('firebase-admin/firestore');
      await guardarPausa(this.db, ROBOT_PAUSA, this.FS, this.ahora());
      const dia = new Date(this.ahora()).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }).replace(/-/g, '');
      await this.db.doc(`errores/${dia}_robot_marq_sincronizar`).set({
        origen: 'robot sincronizar SGDC', donde: 'GitHub Actions · sgdc-robot',
        mensaje: `Marquesinas rechazó el login del usuario del robot (sincronizar tras iniciar); pausa de ${PAUSA_LOGIN_MS / 3600000} h.`,
        plataforma: 'GitHub', ultima: this.FS.FieldValue.serverTimestamp(), ultimoUsuario: 'robot', resuelto: false,
      }, { merge: true });
    } catch (e) {
      this.log(`Marquesinas sincronizar: no pude dejar la pausa (${recorteSeguro(e?.message, 80)})`);
    }
  }

  // ---------------------------------------------------------------- doble check

  /// Paso [paso] del doble check (0 = 2,5 min, 1 = 4 min, 2 = 7 min). Devuelve { que: 'nada' | 'temprano' | 'ok', dobleCheck? }.
  /// Solo lee (salvo cerrar un `sgdc: enviando` viejo) y deja el resultado en el pedido. Si Dhemax aún no confirmó (null) se
  /// vuelve a revisar en el paso siguiente y se actualiza `dobleCheck`; con Dhemax ya confirmado el resultado es definitivo.
  async revisar(ref, datos, paso = 0) {
    const v = this.#validar(datos);
    if (!v || (v.robot && paso === 0)) return { que: 'nada' }; // recién sincronizada: SGDC aún puede no mostrarla
    const edad = this.ahora() - v.en;
    if (edad > EDAD_MAXIMA_DOBLE_CHECK_MS) return { que: 'nada' };
    if (edad < (ESPERAS_DOBLE_CHECK_MS[paso] ?? ESPERA_DOBLE_CHECK_MS)) return { que: 'temprano' };
    const clave = `d${v.fecha}_${paso}`;
    if (this.hechos.has(clave)) return { que: 'nada' };
    this.hechos.add(clave);

    const d = await this.db.runTransaction(async (tx) => (await tx.get(ref)).data());
    if (!d || d.estado !== 'ok' || ms(d.fecha) !== v.fecha) return { que: 'nada' };
    if (d.dobleCheck && d.dobleCheck.dhemax != null) return { que: 'nada' }; // ya definitivo
    if (v.robot && d.confirmado !== true) return { que: 'nada' };
    const dhemax = d.confirmado === true ? true : d.confirmado === false ? false : null;
    const marca = await this.#marca();

    // Un `enviando` que nunca terminó (la corrida murió a medias) se cierra como error.
    let sgdcDoc = d.sgdc;
    if (sgdcDoc?.estado === 'enviando' && sgdcDoc.en != null && this.ahora() - (ms(sgdcDoc.en) ?? this.ahora()) > ENVIANDO_VIEJO_MS) {
      const cerrado = await this.db.runTransaction(async (tx) => {
        const x = (await tx.get(ref)).data();
        if (!x || ms(x.fecha) !== v.fecha || x.sgdc?.estado !== 'enviando') return false;
        tx.update(ref, { sgdc: { estado: 'error', respuesta: 'la corrida terminó sin respuesta', en: marca } });
        return true;
      });
      if (cerrado) {
        sgdcDoc = { estado: 'error' };
        this.log(`Marquesinas sincronizar: ${v.pistola} → error (la corrida terminó sin respuesta)`);
      }
    }

    // Lado SGDC: sin sincronización (omitida: interruptor apagado, SGDC caído…) o sin marca, no hay nada que comparar.
    let sgdc = null;
    if (sgdcDoc && sgdcDoc.estado !== 'omitido') {
      try {
        if (!this.leer) throw new Error('sin lectura');
        const p = (await this.leer())?.pistolas?.[v.pistola];
        if (p) sgdc = p.estado === 'cargando' && p.ppu === v.ppu;
      } catch { /* patio caído: solo Dhemax */ }
    }

    const previo = d.dobleCheck;
    if (previo && previo.dhemax === dhemax && previo.sgdc === sgdc) return { que: 'nada' };
    const escrito = await this.db.runTransaction(async (tx) => {
      const x = (await tx.get(ref)).data();
      if (!x || ms(x.fecha) !== v.fecha || (x.dobleCheck && x.dobleCheck.dhemax != null)) return false;
      tx.update(ref, { dobleCheck: { dhemax, sgdc, en: marca } });
      return true;
    });
    if (!escrito) return { que: 'nada' };
    const texto = (b) => (b === true ? 'sí' : b === false ? 'no' : '?');
    this.log(`Marquesinas sincronizar: doble check ${v.pistola} → Dhemax ${texto(dhemax)}, SGDC ${texto(sgdc)}`);

    // El aviso solo se escribe si cambió respecto del anterior (no revive uno que el admin ya resolvió).
    const mensaje = mensajeDoble(v.pistola, v.ppu, dhemax, sgdc);
    const anterior = previo ? mensajeDoble(v.pistola, v.ppu, previo.dhemax ?? null, previo.sgdc ?? null) : null;
    if (mensaje && mensaje !== anterior) {
      try {
        this.FS ??= await import('firebase-admin/firestore');
        await this.db.doc(`errores/inicio_${v.pistola}_${v.fecha}`).set({
          origen: 'inicio de carga', donde: 'GitHub Actions · sgdc-robot', mensaje, plataforma: 'GitHub',
          ultima: this.FS.FieldValue.serverTimestamp(), ultimoUsuario: 'robot', resuelto: false,
        });
      } catch (e) {
        this.log(`Marquesinas sincronizar: no pude dejar el aviso (${recorteSeguro(e?.message, 80)})`);
      }
    }
    return { que: 'ok', dobleCheck: { dhemax, sgdc } };
  }
}

/// Texto del aviso cuando un lado no muestra la carga (null si todo cuadra o no hay nada que decir).
export function mensajeDoble(pistola, ppu, dhemax, sgdc) {
  const a = `${pistola} ${ppu}`;
  if (dhemax === true && sgdc === false) return `${a}: Dhemax cargando pero SGDC no la muestra`;
  if (dhemax === false && sgdc === true) return `${a}: SGDC la muestra cargando pero Dhemax no`;
  if (dhemax === false && sgdc === false) return `${a}: ni Dhemax ni SGDC muestran la carga`;
  if (dhemax === null && sgdc === false) return `${a}: SGDC no la muestra cargando (Dhemax aún sin confirmar)`;
  if (dhemax === false && sgdc === null) return `${a}: Dhemax no la muestra cargando (SGDC sin dato)`;
  return null;
}
