// Bitácora compacta por turno de digiCAR y del patio (fase 2 de Cuadra), para revisar un turno sin el SGDC.
//
// Documentos en `privado/` (la app no los lee; los robots usan el admin SDK):
//   privado/bitacora_<TURNO>_digicar   y   privado/bitacora_<TURNO>_patio     (TURNO = 'AAAAMMDD_AM' | 'AAAAMMDD_PM')
//
// Formato (claves cortas; todas las horas en ms desde 1970):
//   digicar: { v:1, turno, act, ev: [[ppu, 'e'|'s', lugar, t], ...], u: { ppu: lugar } }
//     'e' = entra, 's' = sale. lugar = 'terminal', el nombre de un lugar fijo o 'fuera' (solo en 's': el bus se vio
//     fuera por primera vez en el turno). `u` = último lugar conocido de cada bus ('' = fuera): sirve para seguir
//     acumulando al arrancar la corrida siguiente. Solo se guardan cambios.
//   patio: { v:1, turno, act, iv: [{ p: ppu, g: pistola, d: desde, h: hasta|null, e: [[estado, t], ...], si?, sf? }] }
//     Un intervalo = una patente conectada en una pistola. Si cambia la patente o se desconecta, se cierra (h) y,
//     si hay otra patente, se abre otro. e = cambios de estado relevantes (reservado, cargando, operativo,
//     disponible, deshabilitada). si = % del primer dato real cargando; sf = último % visto cargando/operativo.
//     Sin patente en la pistola no se abre intervalo; el % de "reservado" y "sincronizando" (código 7) no es real
//     y no se usa. Un bus que ya estaba conectado cuando el robot se vio por primera vez en el turno queda con
//     `d` = esa primera vez (no se inventa la hora real).
//
// Escrituras: máx. 1 cada 5 min por robot y solo si hay algo nuevo (cambios; el % `sf` no cuenta como novedad, se
// guarda junto con la siguiente escritura o la final). Lee su documento del turno 1 vez al arrancar la corrida.
// Al cambiar de turno escribe lo pendiente del anterior y parte uno nuevo. Un fallo nunca tumba al robot.
// Tope de escrituras de marquesinas: la bitácora cuenta aparte (≤ 12 por hora), no le quita cupo al estado en vivo.
// Tamaño: ~25 KB por turno en digiCAR y ~30 KB en el patio (el módulo deja de registrar pasados 600 KB; el límite
// de Firestore es 1 MB).
//
// Lectura (fase 3): leerBitacora(db, turno), patioParaEmparejar(patio), enTerminal(digicar, ppu, t).

import { turnoDe, turnoManual } from './auto_correccion.mjs';

// Cada cuánto se vuelve a leer config/app para saber el turno iniciado a mano (1 lectura de un solo documento).
const REVISAR_MANUAL_MS = 5 * 60 * 1000;

export const BITACORA_VERSION = 1;
export const FLUSH_MS = 5 * 60 * 1000;
export const LIMITE_BYTES = 600 * 1000;
export const DIAS_GUARDA = 40;
const ESTADOS_PATIO = new Set(['reservado', 'cargando', 'operativo', 'disponible', 'deshabilitada']);

const idDoc = (turno, tipo) => `privado/bitacora_${turno}_${tipo}`;
const tamano = (o) => JSON.stringify(o).length;

// ------------------------------------------------------------------ digiCAR (puro)

export const estadoDigicarVacio = (turno) => ({ v: BITACORA_VERSION, turno, act: null, ev: [], u: {} });

/// Lugar de un bus en digiCAR: 'terminal' | nombre del lugar fijo | '' (fuera) | null (sin dato de posición).
export function lugarBitacora(b) {
  if (b?.aqui) return b.aqui === 'Terminal' ? 'terminal' : String(b.aqui);
  if (b?.enTerminal == null && b?.lat == null) return null;
  return '';
}

/// Anota los cambios de lugar de cada bus (`buses` = { ppu: bus de calcularBuses }) en el estado. Devuelve cuántos
/// eventos nuevos hubo.
export function registrarDigicar(est, buses, t) {
  let nuevos = 0;
  est.act = t;
  for (const [ppu, b] of Object.entries(buses ?? {})) {
    const ahora = lugarBitacora(b);
    if (ahora == null) continue; // sin dato: no se inventa que salió
    const antes = est.u[ppu];
    if (antes === ahora) continue;
    if (antes === undefined) {
      // Primera vez en el turno: dentro de un lugar = entra; fuera = se anota como visto fuera.
      est.ev.push(ahora ? [ppu, 'e', ahora, t] : [ppu, 's', 'fuera', t]);
      nuevos++;
    } else {
      if (antes) { est.ev.push([ppu, 's', antes, t]); nuevos++; }
      if (ahora) { est.ev.push([ppu, 'e', ahora, t]); nuevos++; }
    }
    est.u[ppu] = ahora;
  }
  return nuevos;
}

// ------------------------------------------------------------------ patio (puro)

export const estadoPatioVacio = (turno) => ({ v: BITACORA_VERSION, turno, act: null, iv: [] });

/// Anota intervalos (patente en pistola) según la lectura de pistolas (`pistolas` = { 'B7-L': { estado, ppu, soc,
/// sincronizando } }). Devuelve cuántas novedades estructurales hubo (intervalo abierto/cerrado, cambio de estado, % inicial).
export function registrarPatio(est, pistolas, t) {
  let nuevos = 0;
  est.act = t;
  const abiertos = new Map(est.iv.filter((i) => i.h == null).map((i) => [i.g, i]));
  for (const [pistola, p] of Object.entries(pistolas ?? {})) {
    const ppu = p?.ppu || null;
    const iv = abiertos.get(pistola);
    if (iv && iv.p !== ppu) { // cambió la patente o se desconectó
      iv.h = t;
      abiertos.delete(pistola);
      nuevos++;
    }
    if (!ppu) continue; // sin patente no se abre intervalo
    let cur = abiertos.get(pistola);
    if (!cur) {
      cur = { p: ppu, g: pistola, d: t, h: null, e: [] };
      est.iv.push(cur);
      abiertos.set(pistola, cur);
      nuevos++;
    }
    const e = p.estado;
    if (ESTADOS_PATIO.has(e) && cur.e[cur.e.length - 1]?.[0] !== e) {
      cur.e.push([e, t]);
      nuevos++;
    }
    // % real: nunca de "reservado" ni "sincronizando" (código 7).
    const real = !p.sincronizando && p.soc != null && (e === 'cargando' || e === 'operativo');
    if (real) {
      if (cur.si == null && e === 'cargando') { cur.si = p.soc; nuevos++; }
      cur.sf = p.soc;
    }
  }
  // Pistola que ya no aparece en la lectura: se cierra su intervalo.
  for (const [pistola, iv] of abiertos) {
    if (!(pistola in (pistolas ?? {}))) { iv.h = t; nuevos++; }
  }
  return nuevos;
}

// ------------------------------------------------------------------ escritor

/// Acumula en memoria y escribe agrupado. tipo: 'digicar' | 'patio'.
export class Bitacora {
  /**
   * @param db Firestore (null = no escribe, solo acumula)
   * @param tipo 'digicar' | 'patio'
   * @param anotarError función (Error) → Promise, para registrar un fallo (se llama máx. 1 vez por corrida)
   * @param escala solo para pruebas: acelera el intervalo de escritura
   */
  constructor({ db = null, tipo, anotarError = null, escala = 1, log = console.log } = {}) {
    this.db = db;
    this.tipo = tipo;
    this.anotarError = anotarError;
    this.flushMs = FLUSH_MS * escala;
    this.log = log;
    this.turno = null;
    this.est = null;
    this.sucio = false;
    this.ultimoFlush = 0;
    this.fallo = false; // ya se anotó un error en esta corrida
    this.lleno = false;
    this.escrituras = 0;
    this.manualClave = null; // clave del turno iniciado a mano (null = por hora)
    this.manualLeido = -Infinity;
  }

  /// Clave del turno para [ahoraMs]: con turnos manuales y uno abierto, el iniciado (01-12: así Cuadra ve las lecturas
  /// de un AM abierto pasadas las 20:00 o de un PM iniciado antes de las 20:00); si no, por hora. Lee config/app
  /// 1 vez cada 5 min; si falla la lectura, usa lo último conocido.
  async #clave(ahoraMs) {
    if (this.db && ahoraMs - this.manualLeido >= REVISAR_MANUAL_MS) {
      this.manualLeido = ahoraMs;
      try {
        const m = await turnoManual(this.db);
        this.manualClave = m.manual && m.turno ? `${m.dia}_${m.turno}` : null;
      } catch { /* se queda con lo último */ }
    }
    return this.manualClave ?? turnoDe(new Date(ahoraMs));
  }

  vacio(turno) {
    return this.tipo === 'digicar' ? estadoDigicarVacio(turno) : estadoPatioVacio(turno);
  }

  /// Lee 1 vez el documento del turno actual para seguir acumulando.
  async iniciar(ahoraMs = Date.now()) {
    this.turno = await this.#clave(ahoraMs);
    this.est = this.vacio(this.turno);
    if (!this.db) return;
    try {
      const d = (await this.db.doc(idDoc(this.turno, this.tipo)).get()).data();
      if (d && d.v === BITACORA_VERSION) this.est = { ...this.vacio(this.turno), ...d };
    } catch (e) {
      await this.#error(e);
    }
  }

  /// Registra una lectura. digicar: `datos` = buses; patio: `datos` = pistolas.
  async registrar(datos, ahoraMs = Date.now()) {
    try {
      if (!this.est) await this.iniciar(ahoraMs);
      const turno = await this.#clave(ahoraMs);
      if (turno !== this.turno) { // cambio de turno: escribe lo pendiente y parte uno nuevo
        await this.flush(ahoraMs, true);
        this.turno = turno;
        this.est = this.vacio(turno);
        this.sucio = false;
        this.lleno = false;
      }
      if (this.lleno) return;
      if (tamano(this.est) > LIMITE_BYTES) {
        this.lleno = true;
        await this.#error(new Error(`bitácora ${this.tipo} ${this.turno}: pasó los ${LIMITE_BYTES / 1000} KB; deja de registrar`));
        return;
      }
      const n = this.tipo === 'digicar' ? registrarDigicar(this.est, datos, ahoraMs) : registrarPatio(this.est, datos, ahoraMs);
      if (n > 0) this.sucio = true;
      await this.flush(ahoraMs);
    } catch (e) {
      await this.#error(e);
    }
  }

  /// Escribe si hay algo nuevo y pasaron 5 min desde la última escritura (o si [forzar]). Nunca lanza.
  async flush(ahoraMs = Date.now(), forzar = false) {
    if (!this.sucio || !this.db || !this.est) return false;
    if (!forzar && ahoraMs - this.ultimoFlush < this.flushMs) return false;
    this.ultimoFlush = ahoraMs; // también si falla: reintenta en 5 min, no en cada lectura
    try {
      await this.db.doc(idDoc(this.est.turno, this.tipo)).set(this.est);
      this.sucio = false;
      this.escrituras++;
      return true;
    } catch (e) {
      await this.#error(e);
      return false;
    }
  }

  async #error(e) {
    this.log(`Bitácora ${this.tipo}: ${e.message}`);
    if (this.fallo || !this.anotarError) return;
    this.fallo = true;
    try { await this.anotarError(new Error(`Bitácora ${this.tipo}: ${e.message}`)); } catch { /* sin más */ }
  }
}

// ------------------------------------------------------------------ lectura (fase 3)

/// { digicar: [[ppu, 'e'|'s', lugar, t], ...], patio: [intervalos] } del turno (2 lecturas). Sin documento = [].
export async function leerBitacora(db, turno) {
  const [a, b] = await Promise.all([db.doc(idDoc(turno, 'digicar')).get(), db.doc(idDoc(turno, 'patio')).get()]);
  return { digicar: a.data()?.ev ?? [], patio: b.data()?.iv ?? [] };
}

/// Intervalos del patio en el formato de emparejar() de dhemax_cruce: [{ ppu, pistola, desde, hasta }].
export const patioParaEmparejar = (patio) =>
  (patio ?? []).map((i) => ({ ppu: i.p, pistola: i.g, desde: i.d, hasta: i.h ?? null }));

/// ¿Estaba el bus en el terminal a la hora [t] (ms)? true/false, o null si no hay dato (sin eventos de ese bus
/// hasta entonces). `digicar` = lista de eventos de leerBitacora.
export function enTerminal(digicar, ppu, t) {
  let ult = null;
  for (const [p, tipo, lugar, ts] of digicar ?? []) {
    if (p !== ppu || ts > t) continue;
    if (!ult || ts >= ult[3]) ult = [p, tipo, lugar, ts];
  }
  if (!ult) return null;
  return ult[1] === 'e' && ult[2] === 'terminal';
}

// ------------------------------------------------------------------ limpieza (mensual)

const aAAAAMMDD = (ms) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }).replace(/-/g, '');

/// Borra las bitácoras de más de [dias] días (consulta por id de documento; solo lee las que borra).
/// Devuelve cuántas borró.
export async function limpiarBitacoras(db, ahoraMs = Date.now(), dias = DIAS_GUARDA) {
  const corte = aAAAAMMDD(ahoraMs - dias * 86400000);
  const { FieldPath } = await import('firebase-admin/firestore');
  const q = await db.collection('privado')
    .where(FieldPath.documentId(), '>=', 'bitacora_')
    .where(FieldPath.documentId(), '<', `bitacora_${corte}`)
    .select().get();
  for (let i = 0; i < q.docs.length; i += 400) {
    const batch = db.batch();
    for (const d of q.docs.slice(i, i + 400)) batch.delete(d.ref);
    await batch.commit();
  }
  return q.size;
}
