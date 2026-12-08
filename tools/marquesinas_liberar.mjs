// Liberación automática de pistolas en operativo (Marquesinas, estado 6): cierra la reserva cuando es SEGURO.
//
// ⚠️ Cuenta APARTE de la lectura (MARQ_ROBOT_USUARIO / MARQ_ROBOT_CLAVE, usuario dedicado del robot). El cliente
// ClienteLiberar solo puede llamar UNA ruta (RUTAS); marquesinas_sync.mjs sigue siendo solo de lectura.
// Misma idea que las órdenes a los cargadores (dhemax_comandos.mjs): interruptor, topes persistidos, registro,
// confirmación y log corto (el log de GitHub Actions es público: solo acción + pistola + PPU + motivo, nunca
// token, usuario, userId ni nombres).
//
// Reglas (decisión del usuario, 02-12; ver decidirLiberacion):
//   1. estado 6 (operativo) de la página, sin deshabilitar. Con bus o sin bus asignado.
//   2. desconectada: el cargador (Dhemax, dhemax/hoy.vivo) dice 'Available', en línea (conectado) y sin alarma.
//      NO se exige un dato posterior al fin de la carga (03-12): dhemax/hoy solo se escribe cuando una pistola se
//      enchufa o desenchufa (máx. 1/min), con cargas nuevas o en el control de cada 30 min; una pistola que ya estaba
//      Available no recibe dato nuevo y esperarlo demoraba hasta 30 min. Lo que garantiza que un enchufe posterior se
//      habría escrito es que el robot esté vivo: config/dhemax.ultimaSync ≤ 12 min, dhemax/hoy.ok true y sin pausa de
//      login. Un vivo sin cambios + robot vivo = estado vigente. Si algo de eso falla → "no se sabe".
//      Riesgo aceptado: otro bus enchufado sin que el robot lo haya escrito aún (< ~1 min); se cubre con la relectura
//      de dhemax/hoy justo antes de mandar.
//      El connectorStatus de Marquesinas NO sirve: dice "Disponible" en todos los estados 6 (HAR 02-12: 66 de 66).
//      Si no se sabe con certeza → no se libera.
//   3. mínimo en operativo: con bus 60 s (solo anti-parpadeo: el patio a veces alterna operativo↔disponible en 1 min;
//      lo que confirma la salida es el GPS/odómetro posterior); sin bus 4 min (solo lo confirma Dhemax).
//   4. con bus: digiCAR lo ubica FUERA de la marquesina (≥ FUERA_MARQUESINA_M de las filas de pistola_gps.mjs) con
//      una posición válida, posterior al fin de la carga y de ≤ 10 min, sin falla GPS_PEGADO/SIN_DATOS/SIN_GPS.
//      Salida a servicio (digiCAR/planillón, incluso FTS) se anota en el motivo, pero lo que decide es la posición:
//      de noche los buses cargados se guardan en el patio fuera de la marquesina, sin salir a servicio.
//      Sin bus no se mira GPS ni salida.
//   5. justo antes de mandar se relee estacion/6: mismo estado 6 y misma PPU (o sigue sin PPU).
//
// Justo antes de mandar se relee dhemax/hoy y el modo (2 lecturas por liberación real) y se decide de nuevo.
// Login rechazado: pausa de 1 h persistente (privado/pausa_marqLiberar, pausa_login.mjs) + aviso en `errores`.
//
// Interruptor: config/liberarPistolas { modo: 'apagado' | 'simular' | 'activo', ultimas: [...] } (sin documento = apagado).
// Lecturas de Firestore: solo si hay una candidata (con bus ≥ 60 s en operativo, sin bus ≥ 4 min): config/liberarPistolas
// como mucho cada 5 min y, si el modo no es apagado, digicar/flota + digicar/fallas + planillon/hoy + dhemax/hoy +
// config/dhemax (5 docs) como mucho cada 3 min, o cada 1 min mientras haya una candidata CON BUS que lleve ≤ 15 min en
// operativo (pasados 15 min vuelve al ciclo de 3 min). Costo extra: ≤ ~15 lecturas × 5 docs = ~75 por episodio. Además se relee de inmediato apenas una candidata con bus
// cumple 60 s si la última lectura es anterior. Peor caso (una candidata sin liberar las 20 h de turno): el de antes,
// ~1.800 lecturas/día más ~75 por cada episodio nuevo con bus; lo normal son decenas a pocas centenas. Escrituras: 2 por liberación (registro + resumen) y 2 más al confirmar, más los topes.

import { esRechazoLogin, guardarPausa, leerPausa } from './pausa_login.mjs';
import { esErrorDeRed } from './dhemax_api.mjs';
import { recorteSeguro } from './log_seguro.mjs';
import { ubicarGps } from './pistola_gps.mjs';

import { BASE } from './marquesinas_base.mjs';
export { BASE };
/// Lista cerrada de rutas de órdenes (método + ruta). El login es aparte (ruta fija, solo para obtener el token).
export const RUTAS = new Set(['POST marquesinas/puesto/libera']);

export const MIN_OPERATIVO_CON_BUS_MS = 60000; // con bus: solo anti-parpadeo; la prueba de salida es el GPS/odómetro
export const MIN_OPERATIVO_SIN_BUS_MS = 4 * 60000; // sin bus: solo confirma Dhemax, se espera más
export const POS_MAX_MS = 10 * 60000; // la posición del bus debe ser de hace menos de esto
export const ROBOT_MAX_MS = 12 * 60000; // el robot de Dhemax late (config/dhemax.ultimaSync) al menos cada 10 min
const ROBOT_PAUSA = 'marqLiberar'; // clave de la pausa de login (privado/pausa_marqLiberar)
export const FUERA_MARQUESINA_M = 40; // a esta distancia de las filas el bus ya no está en la marquesina (la marquesina mide ±25 m)
export const ENTRE_INTENTOS_MS = 10 * 60000; // máximo 1 intento por pistola cada 10 min
export const MAX_POR_HORA = 15;
export const LEER_DATOS_MS = 3 * 60000;
export const VENTANA_RAPIDA_MS = 15 * 60000; // pasado esto la candidata con bus vuelve al ciclo de 3 min (bus con GPS pegado olvidado)
export const LEER_DATOS_CON_BUS_MS = 60000; // mientras haya una candidata con bus (digicar/flota se escribe cada ~3 min, pero la salida puede quedar escrita antes)
export const LEER_CONFIG_MS = 5 * 60000;
export const MAX_REGISTRO = 200;
export const MAX_ULTIMAS = 20;
export const CONFIRMAR_MS = 3 * 60000; // si en este tiempo sigue operativa con la misma ppu, confirmado = false

/// true si la pistola ya no está en operativo (código 6) con la misma ppu (se fue o la tomó otro bus);
/// false si a los CONFIRMAR_MS sigue igual; null = todavía no se sabe.
export function estadoConfirmacion(p, x, ahora) {
  if (x && !(x.codigo === 6 && (x.ppu ?? null) === (p.ppu ?? null))) return true;
  return ahora - p.en > CONFIRMAR_MS ? false : null;
}
export const PAUSA_LOGIN_MS = 60 * 60000;
export const ODO_MIN_KM = 0.3; // GPS inútil: el odómetro debe avanzar al menos esto desde que se anotó la partida
export const ODO_MAX_MS = 10 * 60000; // el odómetro debe ser de hace menos de esto
export const ODO_GUARDAR_MS = 12 * 3600000; // las partidas guardadas se borran pasadas 12 h
const TEXTO_RED = 'puede haberse enviado: revisa el patio';
const FALLAS_GPS = new Set(['GPS_PEGADO', 'SIN_DATOS', 'SIN_GPS']);

const ms = (v) => (v?.toMillis ? v.toMillis() : v instanceof Date ? v.getTime() : typeof v === 'number' ? v : null);
const hora = (t) => new Date(t).toLocaleTimeString('es-CL', { timeZone: 'America/Santiago', hour: '2-digit', minute: '2-digit', hour12: false });
const no = (motivo) => ({ liberar: false, motivo });

const kmTexto = (km) => km.toFixed(1).replace('.', ',');

/// ¿El GPS del bus no sirve para saber si salió? (pegado, falla, posición no válida o sin posición/vieja)
export function gpsInutil(b, fallasBus, ahora) {
  const tipo = fallasBus?.tipo;
  return !!b && (b.gpsPegado || tipo === 'GPS_PEGADO' || (tipo && FALLAS_GPS.has(tipo)) || b.posInvalida
    || b.lat == null || b.lng == null || b.posFecha == null || ahora - b.posFecha > POS_MAX_MS);
}

/// ¿La posición está simplemente vieja o falta (bus apagado o sin datos), sin que digiCAR la marque pegada ni mala?
/// Distinto de "GPS pegado": se usa solo para el texto del log.
export function posicionVieja(b, fallasBus, ahora) {
  const tipo = fallasBus?.tipo;
  if (!b || b.gpsPegado || tipo === 'GPS_PEGADO' || (tipo && FALLAS_GPS.has(tipo)) || b.posInvalida) return false;
  return b.lat == null || b.lng == null || b.posFecha == null || ahora - b.posFecha > POS_MAX_MS;
}

/// Odómetro de digiCAR confiable: lectura de ≤ 10 min y no pegado (misma idea que digicar_sync: ODOMETRO_PEGADO).
export const odoFresco = (b, ahora) => b?.odometro != null && b.odoFecha != null && ahora - b.odoFecha <= ODO_MAX_MS && b.odoPegado !== true;

/// ¿La salida del planillón ("HH:MM", sin fecha) ocurrió después de [desde]? Cae entre desde y ahora.
function salioDespues(real, desde, ahora) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(real ?? ''));
  const h = /^(\d{2}):(\d{2})/.exec(hora(desde));
  if (!m || !h) return false;
  const dif = ((+m[1] * 60 + +m[2]) - (+h[1] * 60 + +h[2]) + 1440) % 1440;
  return dif <= (ahora - desde) / 60000 + 1;
}

/// Decisión pura. Siempre devuelve { liberar, motivo } con un motivo legible (y `anotarOdo: true` si hay que
/// anotar el odómetro de partida).
///  pistola: { nombre, estado ('operativo'), codigo (6), ppu | null, desde (ms) }
///  dhemaxVivo: { estado, conectado, error, vivoEn (ms), ok, pausaHasta (ms) | null, robotEn (ms de config/dhemax) } | null
///  digicarBus: { lat, lng, posFecha (ms), gpsPegado, posInvalida, salidaFecha (ms) | null, flotaActualizado (ms),
///                odometro (km), odoFecha (ms), odoPegado } | null
///  fallasBus: { tipo } | null (digicar/fallas.abiertas[ppu]) · planillonBus: { servicio, real, salio? } | null
///  odoPartida: km del odómetro anotado al ver la candidata (solo si el GPS no sirve) | null
export function decidirLiberacion({ pistola, dhemaxVivo = null, digicarBus = null, fallasBus = null, planillonBus = null, odoPartida = null, ahora }) {
  if (pistola?.estado !== 'operativo' || pistola?.codigo !== 6) return no('no está en operativo');
  const enOperativo = ahora - (pistola.desde ?? ahora);
  const minimo = pistola.ppu ? MIN_OPERATIVO_CON_BUS_MS : MIN_OPERATIVO_SIN_BUS_MS;
  if (enOperativo < minimo) return no(`lleva menos de ${minimo / 60000} min en operativo`);

  // 2. Desconectada: solo el cargador lo dice con certeza.
  const v = dhemaxVivo;
  const sinSaber = (m) => no(`no se sabe si está desconectado (${m})`);
  if (!v || !v.estado) return sinSaber('sin dato del cargador');
  if (v.ok !== true) return sinSaber('Dhemax con falla');
  if (v.pausaHasta != null && v.pausaHasta > ahora) return sinSaber('Dhemax en pausa');
  if (v.robotEn == null || ahora - v.robotEn > ROBOT_MAX_MS) return sinSaber('el robot de Dhemax no está al día');
  if (v.conectado !== true) return sinSaber('cargador sin conexión');
  if (v.error) return sinSaber('alarma del cargador');
  if (!/^available$/i.test(v.estado)) return no(`sigue enchufado (cargador: ${String(v.estado).replace(/[^\w ]/g, '').slice(0, 20)})`);

  // Sin bus asignado no hay nada más que mirar.
  if (!pistola.ppu) return { liberar: true, motivo: `ok: sin bus asignado, desconectada, ${Math.floor(enOperativo / 60000)} min en operativo` };

  // 4. Con bus: tiene que estar fuera de la marquesina, con GPS confiable.
  const b = digicarBus;
  if (!b) return no('sin dato de digiCAR del bus');

  // GPS que no sirve: el odómetro es la prueba de movimiento (avanzó ≥ ODO_MIN_KM desde la partida).
  if (gpsInutil(b, fallasBus, ahora)) {
    // Dos casos distintos para el log: GPS pegado (se mueve y no se sabe dónde) o posición vieja (bus apagado o sin datos).
    const etq = posicionVieja(b, fallasBus, ahora) ? 'posición vieja (bus apagado o sin datos)' : 'GPS pegado';
    if (!odoFresco(b, ahora)) return no(`${etq} y sin odómetro confiable`);
    if (odoPartida == null) return { liberar: false, motivo: `${etq}: anotando odómetro de partida`, anotarOdo: true };
    const km = b.odometro - odoPartida;
    if (km < ODO_MIN_KM) return no(`${etq} y el odómetro no avanza`);
    if (b.odoFecha <= pistola.desde) return no(`${etq}: el odómetro es anterior al fin de la carga`);
    return { liberar: true, motivo: `ok: odómetro avanzó ${kmTexto(km)} km (${etq})` };
  }

  if (b.flotaActualizado == null || ahora - b.flotaActualizado > POS_MAX_MS) return no('digiCAR atrasado');
  if (b.posFecha <= pistola.desde) return no('la posición del bus es anterior al fin de la carga');
  const u = ubicarGps(b.lat, b.lng, Infinity);
  const dist = u ? Math.round(u.distM) : null;
  if (dist == null) return no('no se pudo medir la distancia a la marquesina');
  if (dist < FUERA_MARQUESINA_M) return no('sigue en la marquesina o pegado a ella');

  // Evidencia extra (solo informa): salida a servicio o FTS, solo si es posterior al fin de la carga (si no, es otra vuelta).
  const sal = [planillonBus?.real ? planillonBus : null, planillonBus?.salio?.real ? planillonBus.salio : null]
    .find((x) => x && salioDespues(x.real, pistola.desde, ahora)) ?? null;
  const servicio = sal ? ` · salió ${String(sal.real).slice(0, 5)} ${String(sal.servicio ?? '').slice(0, 14)}` : b.salidaFecha != null && b.salidaFecha > pistola.desde
    ? ` · salió del terminal ${hora(b.salidaFecha)}` : '';
  return { liberar: true, motivo: `ok: fuera de la marquesina (${dist} m)${servicio}` };
}

// ------------------------------------------------------------------ cliente

function claimsJwt(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

/// Cliente de la única orden. [fetchFn], [ahora] solo para pruebas.
export class ClienteLiberar {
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

  /// Entra de nuevo si no hay token o vence en menos de 5 min (el JWT dura ~2 h).
  async #sesion() {
    if (!this.#token || this.#exp - this.ahora() < 5 * 60000) await this.#entrar();
  }

  async #post(ruta, cuerpo) {
    return this.fetchFn(`${BASE}/${ruta}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=utf-8', Accept: 'application/json', authorization: `Bearer ${this.#token}` },
      body: JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(this.espera),
    });
  }

  /// Único camino a la página: método + ruta tienen que estar en RUTAS. Devuelve el JSON de la respuesta.
  async enviar(metodo, ruta, cuerpo) {
    if (!RUTAS.has(`${metodo} ${ruta}`)) throw new Error('Ruta no permitida en el cliente de liberación');
    await this.#sesion();
    let r = await this.#post(ruta, cuerpo);
    if (r.status === 401 || r.status === 403) {
      await this.#entrar();
      r = await this.#post(ruta, cuerpo);
    }
    if (!r.ok) throw new Error(`Marquesinas respondió ${r.status}`);
    try {
      return await r.json();
    } catch {
      throw new Error('Marquesinas no mandó una respuesta válida');
    }
  }

  /// Cierra la reserva de la pistola (puestoId = id de la pistola en estacion/6). Devuelve el mensaje o lanza error.
  async liberar(puestoId) {
    if (!Number.isInteger(puestoId) || puestoId <= 0) throw new Error('puesto no válido');
    await this.#sesion();
    const j = await this.enviar('POST', 'marquesinas/puesto/libera', { puestoId, userId: this.#userId });
    if (typeof j?.msg !== 'string' || !/cerrado la reserva/i.test(j.msg)) {
      // El log es público: solo "respuesta inesperada" + código HTTP; el texto del servidor va al registro privado.
      throw Object.assign(new Error('respuesta inesperada (HTTP 200)'), { detalle: recorteSeguro(j?.msg ?? '', 60) });
    }
    return 'liberada';
  }
}

// ------------------------------------------------------------------ orquestador

const textoError = (e) => (esErrorDeRed(e) || e?.name === 'TimeoutError' ? TEXTO_RED : recorteSeguro(e?.message ?? 'error', 80));

export class Liberador {
  /// [db] Firestore (Admin). [cliente] solo para pruebas. Sin usuario o clave del robot no hace nada.
  constructor({ db, usuario, clave, cliente = null, log = console.log, ahora = () => Date.now(), FS = null }) {
    this.db = db;
    this.FS = FS; // firebase-admin/firestore (se importa al necesitarlo si no viene)
    this.log = log;
    this.ahora = ahora;
    this.activo = !!usuario && !!clave;
    this.cliente = this.activo ? cliente ?? new ClienteLiberar({ usuario, clave, ahora }) : null;
    this.vistos = new Map(); // pistola → { ppu, desde }: desde cuándo está operativa con esa ppu
    this.modo = null; // { valor, en }
    this.datos = null; // { en, ... }
    this.ultimoMotivo = new Map();
    this.simuladas = new Set();
    this.pendientes = []; // liberaciones por confirmar
    this.odoPartidas = null; // Map clave → { km, en }: odómetro de partida (se carga 1 vez de privado/marqLiberarOdo)
    this.pausadoHasta = 0;
    this.pausaLeida = 0; // cuándo se leyó la pausa persistente
    if (!this.activo) log('Marquesinas liberar: sin usuario del robot: liberación apagada.');
  }

  async paso({ pistolas, buses = {}, ids = {}, releer }) {
    if (!this.activo) return;
    const ahora = this.ahora();
    await this.#confirmar(pistolas, ahora);
    if (ahora < this.pausadoHasta) return;

    // Candidatas: operativas (estado 6, no deshabilitadas) hace ≥ 60 s con bus o ≥ 4 min sin bus.
    const candidatas = [];
    const vigentes = new Set();
    for (const [nombre, p] of Object.entries(pistolas)) {
      if (p.estado !== 'operativo' || p.codigo !== 6 || p.bloqueada) continue;
      vigentes.add(nombre);
      const ppu = p.ppu ?? null;
      let v = this.vistos.get(nombre);
      if (!v || v.ppu !== ppu) {
        const b = ppu ? buses[ppu] : null;
        v = { ppu, desde: b?.pistola === nombre && b.desde ? b.desde : ahora };
        this.vistos.set(nombre, v);
      }
      const minimo = ppu ? MIN_OPERATIVO_CON_BUS_MS : MIN_OPERATIVO_SIN_BUS_MS;
      if (ahora - v.desde >= minimo) candidatas.push({ nombre, ppu, desde: v.desde, codigo: 6, estado: 'operativo' });
    }
    for (const n of [...this.vistos.keys()]) {
      if (vigentes.has(n)) continue;
      this.vistos.delete(n);
      for (const k of [...this.simuladas]) if (k.startsWith(`${n}|`)) this.simuladas.delete(k);
    }
    if (!candidatas.length) return;

    try {
      const modo = await this.#leerModo(ahora);
      if (modo !== 'simular' && modo !== 'activo') return;
      if (modo === 'activo' && ahora - this.pausaLeida >= LEER_CONFIG_MS) {
        this.pausaLeida = ahora;
        const p = await leerPausa(this.db, ROBOT_PAUSA, ahora);
        if (p) this.pausadoHasta = p;
        if (p) return;
      }
      // Con bus se lee más seguido (1 min) y, si la última lectura es anterior a que alguna candidata con bus cumpliera
      // su minuto, se relee ya (no espera al ciclo).
      const conBus = candidatas.filter((c) => c.ppu && ahora - c.desde <= VENTANA_RAPIDA_MS);
      const cumple = conBus.length ? Math.max(...conBus.map((c) => c.desde + MIN_OPERATIVO_CON_BUS_MS)) : 0;
      const datos = await this.#leerDatos(ahora, conBus.length ? LEER_DATOS_CON_BUS_MS : LEER_DATOS_MS, cumple);
      for (const c of candidatas) await this.#una(c, modo, datos, ids, releer, ahora);
    } catch (e) {
      this.log(`Marquesinas liberar: falló (${recorteSeguro(e?.message, 80)})`);
    }
  }

  async #leerModo(ahora) {
    if (!this.modo || ahora - this.modo.en >= LEER_CONFIG_MS) {
      const d = (await this.db.doc('config/liberarPistolas').get()).data();
      this.modo = { valor: ['simular', 'activo'].includes(d?.modo) ? d.modo : 'apagado', en: ahora };
    }
    return this.modo.valor;
  }

  async #leerDatos(ahora, intervalo = LEER_DATOS_MS, cumple = 0) {
    if (this.datos && ahora - this.datos.en < intervalo && this.datos.en >= cumple) return this.datos;
    const leer = async (p) => (await this.db.doc(p).get()).data() ?? {};
    const [flota, fallas, planillon, dhemax, dhemaxRobot] = await Promise.all(
      ['digicar/flota', 'digicar/fallas', 'planillon/hoy', 'dhemax/hoy', 'config/dhemax'].map(leer),
    );
    this.datos = { en: ahora, flota, fallas, planillon, dhemax, dhemaxRobot };
    return this.datos;
  }

  #entradas(c, datos) {
    const f = c.ppu ? datos.flota.buses?.[c.ppu] : null;
    const v = datos.dhemax.vivo?.[c.nombre];
    return {
      pistola: c,
      dhemaxVivo: v ? {
        estado: v.estado ?? null, conectado: v.conectado, error: v.error ?? null, vivoEn: ms(datos.dhemax.vivoEn),
        ok: datos.dhemax.ok, pausaHasta: ms(datos.dhemax.pausaHasta),
        robotEn: datos.dhemaxRobot?.ok === false ? null : ms(datos.dhemaxRobot?.ultimaSync),
      } : null,
      digicarBus: f ? {
        lat: f.lat ?? null, lng: f.lng ?? null, posFecha: ms(f.posFecha), gpsPegado: f.gpsPegado === true,
        posInvalida: f.posInvalida === true, salidaFecha: ms(f.salida?.fecha), flotaActualizado: ms(datos.flota.actualizado),
        odometro: typeof f.odometro === 'number' ? f.odometro : null, odoFecha: ms(f.odoFecha), odoPegado: f.odoPegado === true,
      } : null,
      fallasBus: c.ppu ? datos.fallas.abiertas?.[c.ppu] ?? null : null,
      planillonBus: c.ppu ? datos.planillon.buses?.[c.ppu] ?? null : null,
    };
  }

  /// Una sola vez por cambio de motivo (el log es público y no queremos una línea cada 3 min).
  #anotarNo(c, motivo) {
    if (this.ultimoMotivo.get(c.nombre) === motivo) return;
    this.ultimoMotivo.set(c.nombre, motivo);
    this.log(`Marquesinas liberar: ${c.nombre} → no (${motivo})`); // el log es público: sin patente
  }

  /// Clave de la partida: una por pistola + bus + inicio del operativo (sin puntos: va como campo de Firestore).
  #claveOdo(c) {
    return `${c.nombre}|${c.ppu}|${c.desde}`;
  }

  /// Entradas de la decisión; si el GPS del bus no sirve agrega la partida del odómetro (carga el mapa 1 vez por corrida).
  async #entradasConOdo(c, datos, ahora) {
    const e = this.#entradas(c, datos);
    if (!c.ppu || !gpsInutil(e.digicarBus, e.fallasBus, ahora)) return e;
    if (!this.odoPartidas) {
      this.odoPartidas = new Map();
      try {
        const m = (await this.db.doc('privado/marqLiberarOdo').get()).data()?.partidas ?? {};
        for (const [k, x] of Object.entries(m)) if (x?.km != null && ahora - x.en < ODO_GUARDAR_MS) this.odoPartidas.set(k, x);
      } catch (err) {
        this.log(`Marquesinas liberar: no pude leer las partidas de odómetro (${recorteSeguro(err?.message, 80)})`);
      }
    }
    return { ...e, odoPartida: this.odoPartidas.get(this.#claveOdo(c))?.km ?? null };
  }

  /// Anota el odómetro de partida (memoria + privado/marqLiberarOdo). No lanza.
  async #anotarOdo(c, km, ahora) {
    this.odoPartidas.set(this.#claveOdo(c), { km, en: ahora });
    for (const [k, x] of [...this.odoPartidas]) if (ahora - x.en >= ODO_GUARDAR_MS) this.odoPartidas.delete(k);
    try {
      await this.db.doc('privado/marqLiberarOdo').set({ partidas: Object.fromEntries(this.odoPartidas) });
    } catch (e) {
      this.log(`Marquesinas liberar: no pude guardar la partida de odómetro (${recorteSeguro(e?.message, 80)})`);
    }
  }

  async #una(c, modo, datos, ids, releer, ahora) {
    const entradas = await this.#entradasConOdo(c, datos, ahora);
    const d = decidirLiberacion({ ...entradas, ahora });
    if (d.anotarOdo) await this.#anotarOdo(c, entradas.digicarBus.odometro, ahora);
    if (!d.liberar) return this.#anotarNo(c, d.motivo);
    this.ultimoMotivo.delete(c.nombre);
    const quien = c.nombre; // el log es público: la pistola sí, la patente no (queda en config/liberarPistolas.ultimas)

    if (modo === 'simular') {
      const clave = this.#claveOdo(c);
      if (this.simuladas.has(clave)) return;
      this.simuladas.add(clave);
      this.log(`Marquesinas liberar: ${quien} → simulada (${d.motivo})`);
      await this.#registrarSeguro({ pistola: c.nombre, ppu: c.ppu, en: ahora, modo, resultado: 'simulada', motivo: d.motivo });
      return;
    }

    // Modo activo: relectura justo antes de mandar.
    let id = ids[c.nombre];
    const r = await releer();
    const p2 = r?.pistolas?.[c.nombre];
    if (!(p2 && p2.estado === 'operativo' && p2.codigo === 6 && (p2.ppu ?? null) === (c.ppu ?? null) && !p2.bloqueada)) {
      return this.#anotarNo(c, 'cambió justo antes de mandar');
    }
    id = r.ids?.[c.nombre] ?? id;
    if (!Number.isInteger(id)) return this.#anotarNo(c, 'sin id de la pistola');

    // Última comprobación: el modo sigue activo y el cargador sigue diciendo "desconectada" (lecturas nuevas).
    const [cfg, dhemaxNuevo] = await Promise.all(
      ['config/liberarPistolas', 'dhemax/hoy'].map(async (p) => (await this.db.doc(p).get()).data() ?? {}),
    );
    this.modo = { valor: ['simular', 'activo'].includes(cfg.modo) ? cfg.modo : 'apagado', en: ahora };
    if (cfg.modo !== 'activo') return this.#anotarNo(c, 'el modo ya no es activo');
    const d2 = decidirLiberacion({ ...await this.#entradasConOdo(c, { ...datos, dhemax: dhemaxNuevo }, this.ahora()), ahora: this.ahora() });
    if (!d2.liberar) return this.#anotarNo(c, `cambió justo antes de mandar: ${d2.motivo}`);

    const tope = await this.#topes(c.nombre, ahora);
    if (!tope.ok) return this.#anotarNo(c, tope.motivo);

    let resultado = 'liberada';
    let motivo = d.motivo;
    let motivoPrivado = null;
    try {
      await this.cliente.liberar(id);
    } catch (e) {
      resultado = 'error';
      motivo = textoError(e);
      if (e?.detalle) motivoPrivado = `${motivo} · ${e.detalle}`;
      if (e?.rechazo) {
        this.pausadoHasta = ahora + PAUSA_LOGIN_MS;
        motivo = 'login del robot rechazado: pausa de 1 h';
        await this.#pausarPorLogin();
      }
    }
    // Primero el log: una liberación real nunca queda sin él, aunque falle el registro.
    this.log(`Marquesinas liberar: ${quien} → ${resultado}${resultado === 'error' ? ` (${motivo})` : ''}`);
    if (resultado === 'liberada') this.pendientes.push({ nombre: c.nombre, ppu: c.ppu, en: ahora });
    await this.#registrarSeguro({ pistola: c.nombre, ppu: c.ppu, en: ahora, modo, resultado, motivo: motivoPrivado ?? motivo });
  }

  /// Pausa de 1 h persistente (sobrevive a una corrida nueva) y un aviso en `errores`. No lanza.
  async #pausarPorLogin() {
    try {
      const FS = this.FS ?? await import('firebase-admin/firestore');
      await guardarPausa(this.db, ROBOT_PAUSA, FS, this.ahora());
      const dia = new Date(this.ahora()).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }).replace(/-/g, '');
      await this.db.doc(`errores/${dia}_robot_marq_liberar`).set({
        origen: 'robot liberar pistolas', donde: 'GitHub Actions · sgdc-robot',
        mensaje: 'Marquesinas rechazó el login del usuario del robot de liberación; pausa de 1 h.',
        plataforma: 'GitHub', ultima: FS.FieldValue.serverTimestamp(), ultimoUsuario: 'robot', resuelto: false,
      }, { merge: true });
    } catch (e) {
      this.log(`Marquesinas liberar: no pude dejar la pausa (${recorteSeguro(e?.message, 80)})`);
    }
  }

  async #registrarSeguro(entrada) {
    try {
      await this.#registrar(entrada);
    } catch (e) {
      this.log(`Marquesinas liberar: no pude anotar el registro (${recorteSeguro(e?.message, 80)})`);
    }
  }

  /// Topes persistidos (privado/marqLiberarTopes): 1 intento por pistola cada 10 min y MAX_POR_HORA por hora.
  async #topes(nombre, ahora) {
    const ref = this.db.doc('privado/marqLiberarTopes');
    return this.db.runTransaction(async (tx) => {
      const t = (await tx.get(ref)).data() ?? {};
      const recientes = (t.recientes ?? []).filter((x) => ahora - x < 3600000);
      const porPistola = Object.fromEntries(Object.entries(t.porPistola ?? {}).filter(([, x]) => ahora - x < 3600000));
      if (recientes.length >= MAX_POR_HORA) return { ok: false, motivo: `tope de ${MAX_POR_HORA} liberaciones por hora` };
      if (porPistola[nombre] != null && ahora - porPistola[nombre] < ENTRE_INTENTOS_MS) {
        return { ok: false, motivo: 'tope: 1 intento por pistola cada 10 min' };
      }
      tx.set(ref, { porPistola: { ...porPistola, [nombre]: ahora }, recientes: [...recientes, ahora] });
      return { ok: true };
    });
  }

  /// Agrega (o cambia) entradas del registro (privado/marqLiberaciones, 200) y deja las últimas 20 en el resumen del admin.
  async #guardar(cambiar) {
    const ref = this.db.doc('privado/marqLiberaciones');
    const items = await this.db.runTransaction(async (tx) => {
      const lista = cambiar([...((await tx.get(ref)).data()?.items ?? [])]).slice(-MAX_REGISTRO);
      tx.set(ref, { items: lista });
      return lista;
    });
    await this.db.doc('config/liberarPistolas').set({ ultimas: items.slice(-MAX_ULTIMAS).reverse() }, { merge: true });
  }

  #registrar(entrada) {
    return this.#guardar((l) => [...l, entrada]);
  }

  /// En las lecturas siguientes la pistola ya no debe estar en operativo con la misma ppu → confirmado.
  async #confirmar(pistolas, ahora) {
    if (!this.pendientes.length) return;
    const resueltas = [];
    for (const p of this.pendientes) {
      const c = estadoConfirmacion(p, pistolas[p.nombre], ahora);
      if (c !== null) resueltas.push({ ...p, confirmado: c });
    }
    if (!resueltas.length) return;
    this.pendientes = this.pendientes.filter((p) => !resueltas.some((r) => r.nombre === p.nombre && r.en === p.en));
    try {
      await this.#guardar((lista) => lista.map((e) => {
        const r = resueltas.find((y) => y.nombre === e.pistola && y.en === e.en);
        return r ? { ...e, confirmado: r.confirmado } : e;
      }));
      for (const r of resueltas) this.log(`Marquesinas liberar: ${r.nombre} → ${r.confirmado ? 'confirmada (ya no está operativa con ese bus)' : 'no se confirmó'}`);
    } catch (e) {
      this.log(`Marquesinas liberar: no pude anotar la confirmación (${recorteSeguro(e?.message, 80)})`);
    }
  }
}
