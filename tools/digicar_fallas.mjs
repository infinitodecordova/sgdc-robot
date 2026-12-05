// Registro de fallas de digiCAR (30-11): qué buses no mandan datos, para avisar a quien revisa los equipos.
// Los buses en taller (apagados) es normal que no sincronicen: se marcan `enTaller` y la app los muestra aparte.
// Todo en UN documento (digicar/fallas): { abiertas: { ppu: { tipo, desde, ultimaVez, enTaller } },
// historial: [ { ppu, tipo, desde, hasta } ], act }. Las horas van en milisegundos.

export const SIN_DATOS_MS = 30 * 60 * 1000; // sin SoC ni posición por más de esto = sin datos
export const POS_INVALIDA_MS = 15 * 60 * 1000; // posición no válida con el bus encendido: pegado solo si dura más (parpadea bajo la marquesina, 01-12)
export const HISTORIAL_DIAS = 30;
export const HISTORIAL_MAX = 300;
export const ESCRITURA_MIN_MS = 5 * 60 * 1000; // un cambio se escribe como mucho cada 5 min
export const CONTROL_MS = 30 * 60 * 1000; // sin cambios, se refresca `ultimaVez` cada 30 min

export const ODOMETRO_MS = 30 * 60 * 1000; // el bus anda con el odómetro quieto por más de esto = pegado
export const KM_ANDA = 0.5; // la posición se movió esto entre dos lecturas = anda
export const SOC_BAJA_ANDA = 5; // el SoC bajó esto (sin cargar) desde el último cambio del odómetro = anda
const CAMBIO_ODO_KM = 0.05; // menos que esto no se considera cambio del odómetro
export const KM_AVANCE_CIERRE = 0.5; // con "anda" abierto, el odómetro debe avanzar esto desde donde quedó pegado para cerrarlo

export const TIPOS = ['SIN_DATOS', 'SIN_SOC', 'GPS_PEGADO', 'SIN_GPS', 'ODOMETRO_PEGADO'];

const ms = (d) => (d instanceof Date ? d.getTime() : d?.toMillis ? d.toMillis() : null);

/// Tipo de falla de un bus o null si está bien. `fila` = lo que digiCAR devolvió ({soc, socTs, lat, posTs}) o null si
/// el bus no vino. Un bus estacionado (posición vieja pero SoC al día, sin GPS pegado) no es falla.
/// Datos extra (30-11): `posInvalida` (PositionValid false reciente), `encendido`, `geoTerminal` (digiCAR lo ve dentro de
/// la geocerca del terminal) y `actividadMs` (lastActivityTime). Un bus apagado en el terminal no es falla si su última
/// actividad es reciente o está en la geocerca. `enTerminal`: SIN_SOC no cuenta (digiCAR congela el SoC mientras carga, 30-11).
/// Posición no válida con el bus encendido cuenta como GPS_PEGADO solo si la última posición tiene > 15 min (01-12).
export function clasificarFalla(fila, { ahoraMs, gpsPegado = false, odoPegado = false, posInvalida = false, encendido = null,
  geoTerminal = false, actividadMs = null, enTerminal = false }) {
  const socMs = ms(fila?.socTs);
  const posMs = ms(fila?.posTs);
  const socOk = fila?.soc != null && fila.soc > 0 && socMs != null && ahoraMs - socMs <= SIN_DATOS_MS;
  const posOk = fila?.lat != null && posMs != null && ahoraMs - posMs <= SIN_DATOS_MS;
  if (!socOk && !posOk) {
    const activo = actividadMs != null && ahoraMs - actividadMs <= SIN_DATOS_MS;
    return activo || geoTerminal ? null : 'SIN_DATOS';
  }
  if (gpsPegado) return 'GPS_PEGADO';
  if (posInvalida) {
    // Apagado dentro de la geocerca del terminal: sin fix de GPS es normal. Encendido con posición mala > 15 min = pegado.
    if (encendido !== true && geoTerminal) return null;
    if (encendido !== true) return 'SIN_GPS';
    // Encendido: es GPS_PEGADO solo si la última posición tiene más de 15 min (o no hay); si es nueva, solo vale SIN_SOC.
    if (posMs == null || ahoraMs - posMs > POS_INVALIDA_MS) return 'GPS_PEGADO';
    return !socOk && !enTerminal ? 'SIN_SOC' : null;
  }
  if (!socOk && !enTerminal) return 'SIN_SOC';
  if (fila.lat == null || posMs == null) return 'SIN_GPS';
  if (odoPegado) return 'ODOMETRO_PEGADO';
  return null;
}

/// Fallas de ahora: Map ppu → { tipo, desde, enTaller }. `filas` = Map ppu → fila de digiCAR; `buses` = lo calculado
/// (gpsPegado); `taller` = Set de PPU del reporte de taller; `enLugarTaller` = Set de PPU que digiCAR ve en un taller.
/// `abiertas` = registro.abiertas: un GPS_PEGADO abierto sigue mientras no llegue una posición válida más nueva que su
/// `desde` (apagar el bus, entrar al terminal o resetearse gpsPegado no lo cierra: parpadeaba con el mismo desde, 01-12).
export function fallasActuales({ flota, filas, buses = {}, taller = new Set(), enLugarTaller = new Set(), abiertas = {}, ahoraMs }) {
  const r = new Map();
  for (const ppu of flota) {
    const fila = filas.get(ppu) ?? null;
    const tipo = clasificarFalla(fila, { ahoraMs, gpsPegado: buses[ppu]?.gpsPegado === true,
      odoPegado: buses[ppu]?.odoPegado === true, posInvalida: fila?.posInvalida === true, encendido: fila?.encendido ?? null,
      geoTerminal: buses[ppu]?.geoTerminal === true, actividadMs: fila?.actividadMs ?? null,
      enTerminal: buses[ppu]?.enTerminal === true });
    const socMs = ms(fila?.socTs);
    const posMs = ms(fila?.posTs);
    const previa = abiertas[ppu];
    if (tipo !== 'GPS_PEGADO' && previa?.tipo === 'GPS_PEGADO' && (posMs == null || posMs <= previa.desde
        || fila?.posInvalida === true)) {
      r.set(ppu, { tipo: 'GPS_PEGADO', desde: previa.desde, enTaller: taller.has(ppu) || enLugarTaller.has(ppu) });
      continue;
    }
    if (!tipo) continue;
    const ultimo = Math.max(socMs ?? 0, posMs ?? 0);
    const desde = tipo === 'SIN_DATOS' ? (ultimo || ahoraMs)
      : tipo === 'GPS_PEGADO' ? (posMs ?? ahoraMs)
      : tipo === 'ODOMETRO_PEGADO' ? (ms(buses[ppu]?.odoAndaDesde) ?? ahoraMs)
      : tipo === 'SIN_SOC' && fila?.soc > 0 ? (socMs ?? ahoraMs)
      : ahoraMs;
    r.set(ppu, { tipo, desde, enTaller: taller.has(ppu) || enLugarTaller.has(ppu) });
  }
  return r;
}

/// Deja una sola entrada por ppu+tipo+desde (la de `hasta` mayor), en el orden de la última de cada una.
function compactarHistorial(historial) {
  const mejor = new Map();
  for (const h of historial) {
    const k = `${h.ppu}|${h.tipo}|${h.desde}`;
    if (!mejor.has(k) || h.hasta >= mejor.get(k).hasta) mejor.set(k, h);
  }
  return historial.filter((h) => mejor.get(`${h.ppu}|${h.tipo}|${h.desde}`) === h);
}

/// Pone al día el registro con las fallas de ahora. Devuelve { registro, cambio }: `cambio` solo si cambió el conjunto
/// de abiertas (alta, baja, tipo o taller) o el historial; `ultimaVez` se actualiza en memoria sin contar como cambio.
export function actualizarRegistro(registro, actuales, ahoraMs) {
  const abiertas = {};
  let historial = compactarHistorial(registro.historial ?? []);
  let cambio = historial.length !== (registro.historial ?? []).length;
  for (const [ppu, a] of Object.entries(registro.abiertas ?? {})) {
    const hoy = actuales.get(ppu);
    if (hoy && hoy.tipo === a.tipo) {
      if (hoy.enTaller !== !!a.enTaller) cambio = true;
      abiertas[ppu] = { ...a, ultimaVez: ahoraMs, enTaller: hoy.enTaller };
    } else {
      historial.push({ ppu, tipo: a.tipo, desde: a.desde, hasta: ahoraMs });
      cambio = true;
    }
  }
  for (const [ppu, hoy] of actuales) {
    if (abiertas[ppu]) continue;
    // Misma falla que sigue (se cerró y reabrió con el mismo desde): no cuenta como cerrada.
    historial = historial.filter((h) => !(h.ppu === ppu && h.tipo === hoy.tipo && h.desde === hoy.desde));
    abiertas[ppu] = { tipo: hoy.tipo, desde: hoy.desde, ultimaVez: ahoraMs, enTaller: hoy.enTaller };
    cambio = true;
  }
  const corte = ahoraMs - HISTORIAL_DIAS * 24 * 3600 * 1000;
  const antes = historial.length;
  historial = historial.filter((h) => h.hasta >= corte);
  if (historial.length > HISTORIAL_MAX) historial = historial.slice(historial.length - HISTORIAL_MAX);
  if (historial.length !== antes) cambio = true;
  return { registro: { abiertas, historial }, cambio };
}

/// Decide cuándo escribir: un cambio como mucho cada 5 min (queda pendiente hasta entonces) y control cada 30 min.
export class SeguimientoFallas {
  constructor({ registro = { abiertas: {}, historial: [] }, ultimaEscrituraMs = 0 } = {}) {
    this.registro = { abiertas: registro.abiertas ?? {}, historial: registro.historial ?? [] };
    this.ultimaEscrituraMs = ultimaEscrituraMs;
    this.pendiente = false;
  }

  /// { escribir, registro }. Si escribir es true ya queda anotada la hora de escritura.
  evaluar(actuales, ahoraMs) {
    const r = actualizarRegistro(this.registro, actuales, ahoraMs);
    this.registro = r.registro;
    if (r.cambio) this.pendiente = true;
    const desde = ahoraMs - this.ultimaEscrituraMs;
    const escribir = (this.pendiente && desde >= ESCRITURA_MIN_MS) || desde >= CONTROL_MS;
    if (escribir) {
      this.pendiente = false;
      this.ultimaEscrituraMs = ahoraMs;
    }
    return { escribir, registro: this.registro };
  }
}

/// Línea del log público: solo conteos, sin patentes ni nombres. Los buses en taller NO cuentan como falla (01-12:
/// desconectan las baterías para reparar): van aparte en "en taller (normal)".
export function resumenLog(actuales) {
  const n = Object.fromEntries(TIPOS.map((t) => [t, 0]));
  let taller = 0;
  let reales = 0;
  for (const a of actuales.values()) {
    if (a.enTaller) {
      taller++;
      continue;
    }
    n[a.tipo]++;
    reales++;
  }
  return `digiCAR: fallas abiertas ${reales} (${TIPOS.map((t) => `${t} ${n[t]}`).join(', ')}); en taller (normal, no cuentan) ${taller}`;
}

const rad = (x) => (x * Math.PI) / 180;
function km(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return (2 * 6371 * Math.asin(Math.sqrt(h)));
}

/// Odómetro pegado: el bus anda pero el odómetro no cambia. `anterior` = el bus de la pasada anterior (con odometro, lat,
/// lng, soc, enTerminal, odoFecha, odoSoc, odoAndaDesde). Anda = la posición se movió ≥ 0,5 km desde la pasada anterior,
/// salió del terminal, va en ruta (`enRuta`) o el SoC bajó ≥ 5 puntos desde el último cambio del odómetro.
/// Devuelve { odoFecha, odoSoc, odoAndaDesde, odoRef, pegado } (horas en ms): se guardan en el bus para seguir entre corridas.
export function evaluarOdometro({ odometro, soc, lat, lng, enTerminal, enRuta, anterior, ahoraMs }) {
  const a = anterior;
  // Referencia = odómetro con que quedó (odoRef; en datos viejos, el de la pasada anterior).
  const ref = a?.odoRef ?? a?.odometro ?? null;
  const andaPrev = ms(a?.odoAndaDesde);
  const pegadoDe = (desde) => desde != null && ahoraMs - desde >= ODOMETRO_MS;
  if (odometro == null) {
    // Pasada sin odómetro (01-12): no resetea ni cierra, se conserva el estado (antes parpadeaba al reabrir con otro desde).
    if (ref == null) return { odoFecha: null, odoSoc: null, odoAndaDesde: null, odoRef: null, pegado: false };
    return { odoFecha: ms(a.odoFecha), odoSoc: a.odoSoc ?? null, odoAndaDesde: andaPrev, odoRef: ref, pegado: pegadoDe(andaPrev) };
  }
  // Con "anda" abierto, solo un avance real (≥ 0,5 km desde donde quedó) lo reinicia; saltos chicos no (01-12).
  const umbral = andaPrev != null ? KM_AVANCE_CIERRE : CAMBIO_ODO_KM;
  if (ref == null || Math.abs(odometro - ref) >= umbral) {
    return { odoFecha: ahoraMs, odoSoc: soc ?? null, odoAndaDesde: null, odoRef: odometro, pegado: false };
  }
  const odoFecha = ms(a.odoFecha) ?? ahoraMs;
  const odoSoc = a.odoSoc ?? soc ?? null;
  // En el terminal el bus está estacionado (carga hasta ~04:00): no cuenta como odómetro pegado (04-12).
  if (enTerminal === true) return { odoFecha, odoSoc, odoAndaDesde: null, odoRef: ref, pegado: false };
  let odoAndaDesde = andaPrev;
  if (odoAndaDesde == null) {
    const movio = lat != null && lng != null && a.lat != null && a.lng != null
      && km({ lat: a.lat, lng: a.lng }, { lat, lng }) >= KM_ANDA;
    const salio = a.enTerminal === true && enTerminal === false;
    const baja = odoSoc != null && soc != null && odoSoc - soc >= SOC_BAJA_ANDA;
    if (movio || salio || enRuta || baja) odoAndaDesde = ahoraMs;
  }
  return { odoFecha, odoSoc, odoAndaDesde, odoRef: ref, pegado: pegadoDe(odoAndaDesde) };
}

const diaChile = (ahoraMs) => new Date(ahoraMs).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' });

/// Km del día: guarda el odómetro de la primera lectura del día (hora Chile) para mostrar "Hoy: N km" (odometro − odoDia).
export function odoDelDia({ odometro, anterior, ahoraMs }) {
  const clave = diaChile(ahoraMs);
  if (anterior?.odoDia != null && anterior.odoDiaClave === clave) return { odoDia: anterior.odoDia, odoDiaClave: clave };
  if (odometro == null) return { odoDia: anterior?.odoDia ?? null, odoDiaClave: anterior?.odoDiaClave ?? null };
  return { odoDia: odometro, odoDiaClave: clave };
}
