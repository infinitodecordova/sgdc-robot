// Datos extra de digiCAR (30-11): además de SoC, odómetro y posición, el robot trae en la MISMA consulta (entitiesQuery
// con latestValues, sin llamadas extra por bus) lo que sirve para: saber si la posición es confiable y si el bus está
// dentro de la geocerca del terminal, si va encendido, cuánto consume, km del día, salud de la batería (SoH, celdas) y
// desgaste de pastillas. NUNCA se piden DigicarId_rutero (podría identificar al conductor) ni Ident/Peer.
// Todo lo de aquí es puro (sin red ni Firestore), para probarlo con valores reales.

/// Series de tiempo que se piden además de las 4 de siempre (DigicarSoc, DigicarOdometer, PositionLatitude/Longitude).
export const CLAVES_SERIE = [
  'PositionValid', 'GeofenceStatus', 'GeofenceName', 'EngineIgnitionStatus', 'VehicleState',
  'Consumo_km_neto', 'Daily_odo', 'DigicarSoh',
  'DigicarCell_max_temp', 'DigicarCell_min_temp', 'DigicarCell_max_volt', 'DigicarCell_min_volt', 'CalcDiffCell',
  'DigicarTotal_amp', 'DigicarTotal_volt',
  'DigicarBreakpad_frontleft', 'DigicarBreakpad_frontright', 'DigicarBreakpad_rearleft', 'DigicarBreakpad_rearright',
  'min_brakePad',
];
/// Atributos del servidor (SERVER_ATTRIBUTE), vienen en la misma consulta.
export const CLAVES_ATRIBUTO = ['lastActivityTime'];

export const GEO_FRESCO_MS = 10 * 60 * 1000; // la geocerca vale como señal fuerte si es de hace ≤ 10 min
export const DATO_FRESCO_MS = 30 * 60 * 1000; // Daily_odo, PositionValid y celdas: de hace ≤ 30 min
export const CONSUMO_VIGENTE_MS = 24 * 3600 * 1000;
export const RADIO_TERMINAL = 350; // m
export const RADIO_CERCA = 800; // m
export const MIN_BUSES_GEOCERCA = 5; // buses dentro del terminal con el mismo nombre para aprenderlo
export const SALUD_CADA_MS = 60 * 60 * 1000; // digicar/salud: como mucho 1 vez por hora

const numero = (v, dec = 1) => {
  const n = parseFloat(String(v ?? '').replace(',', '.'));
  if (!Number.isFinite(n)) return null;
  const f = 10 ** dec;
  return Math.round(n * f) / f;
};
const bool = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'true' ? true : s === 'false' ? false : null;
};
const tsDe = (x) => {
  const n = Number(x?.ts);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/// Lee los datos extra de un bus. `t` = latest.TIME_SERIES, `a` = latest.SERVER_ATTRIBUTE de la respuesta de digiCAR.
export function leerExtra(t = {}, a = {}, ahoraMs = Date.now()) {
  const fresco = (x, max) => tsDe(x) != null && ahoraMs - tsDe(x) <= max;
  const geoTs = tsDe(t.GeofenceStatus);
  const act = numero(a?.lastActivityTime?.value, 0);
  const past = {
    fi: numero(t.DigicarBreakpad_frontleft?.value, 0), fd: numero(t.DigicarBreakpad_frontright?.value, 0),
    ti: numero(t.DigicarBreakpad_rearleft?.value, 0), td: numero(t.DigicarBreakpad_rearright?.value, 0),
    min: numero(t.min_brakePad?.value, 0),
  };
  const hayPast = Object.values(past).some((v) => v != null);
  const tmax = numero(t.DigicarCell_max_temp?.value, 0);
  const tmin = numero(t.DigicarCell_min_temp?.value, 0);
  const vmax = numero(t.DigicarCell_max_volt?.value, 3);
  const vmin = numero(t.DigicarCell_min_volt?.value, 3);
  const soh = numero(t.DigicarSoh?.value, 1);
  const calc = numero(t.CalcDiffCell?.value, 0);
  const amp = numero(t.DigicarTotal_amp?.value, 1);
  const volt = numero(t.DigicarTotal_volt?.value, 1);
  const haySalud = [soh, tmax, tmin, vmax, vmin, amp, volt].some((v) => v != null) || hayPast;
  const consumoKm = numero(t.Consumo_km_neto?.value, 2);
  return {
    // PositionValid false solo vale si es de hace poco: un bus estacionado deja de mandar datos y queda con el último.
    posInvalida: bool(t.PositionValid?.value) === false && fresco(t.PositionValid, DATO_FRESCO_MS),
    geoDentro: bool(t.GeofenceStatus?.value),
    geoNombre: t.GeofenceName?.value != null ? String(t.GeofenceName.value).trim() : null,
    geoTs,
    encendido: bool(t.EngineIgnitionStatus?.value),
    estadoVehiculo: t.VehicleState?.value != null ? String(t.VehicleState.value).trim().slice(0, 40) : null,
    consumoKm: consumoKm != null && consumoKm > 0 && fresco(t.Consumo_km_neto, CONSUMO_VIGENTE_MS) ? consumoKm : null,
    kmHoy: fresco(t.Daily_odo, DATO_FRESCO_MS) ? numero(t.Daily_odo?.value, 1) : null,
    actividadMs: act != null && act > 0 ? act : null,
    batTs: tsDe(t.DigicarCell_max_temp),
    salud: haySalud
      ? {
        soh, sohFecha: tsDe(t.DigicarSoh), celdaTmax: tmax, celdaTmin: tmin, celdaVmax: vmax, celdaVmin: vmin,
        difCelda: vmax != null && vmin != null ? Math.round((vmax - vmin) * 1000) / 1000 : null,
        calc, amp, volt, pastillas: hayPast ? past : null,
      }
      : null,
  };
}

const norm = (s) => String(s ?? '').trim().toLowerCase();

/// ¿Está en el terminal? Combina posición, geocerca y odómetro (el odómetro lo ve el que llama, vía `noConfiable`).
///  - `dist`: metros al terminal con una posición confiable (null si no se puede confiar en ella).
///  - `distPos`: metros al terminal con la última posición conocida, confiable o no.
///  - `noConfiable`: PositionValid false (reciente) o GPS pegado.
///  - `geo`: { dentro, nombre, ts } de GeofenceStatus. Solo vale si es de hace ≤ 10 min.
///  - `geocercaTerminal`: nombre de la geocerca del terminal (aprendido de los datos; ver aprenderGeocerca).
/// Con posición confiable manda la posición (la geocerca puede ser más chica que el terminal). Con posición NO confiable
/// manda la geocerca fresca: dentro del terminal = true, fuera o en otra geocerca = false.
export function ubicarEnTerminal({ dist, distPos = null, noConfiable = false, geo = null, geocercaTerminal = null, ahoraMs }) {
  const porPos = !noConfiable && dist != null ? dist <= RADIO_TERMINAL : null;
  const geoFresca = geo?.dentro != null && geo.ts != null && ahoraMs - geo.ts <= GEO_FRESCO_MS;
  if (geoFresca && noConfiable) {
    if (geo.dentro === false) return { enTerminal: false, fuente: 'geocerca' };
    if (geocercaTerminal) {
      return { enTerminal: norm(geo.nombre) === norm(geocercaTerminal), fuente: 'geocerca' };
    }
    // Sin el nombre del terminal aprendido: solo si su última posición conocida está en el terminal o cerca.
    if (distPos != null && distPos <= RADIO_CERCA) return { enTerminal: true, fuente: 'geocerca' };
  }
  return { enTerminal: porPos, fuente: porPos == null ? null : 'posicion' };
}

/// Nombre de la geocerca del terminal: el más repetido entre los buses que digiCAR ve dentro de una geocerca (dato fresco)
/// y cuya posición confiable está a ≤ 350 m del terminal. Con menos de 5 buses se queda con el [anterior].
/// `buses` = [{ geoDentro, geoNombre, geoTs, dist }].
export function aprenderGeocerca(buses, anterior, ahoraMs) {
  const cuenta = new Map();
  for (const b of buses) {
    if (b.geoDentro !== true || !b.geoNombre || b.geoTs == null || ahoraMs - b.geoTs > GEO_FRESCO_MS) continue;
    if (b.dist == null || b.dist > RADIO_TERMINAL) continue;
    cuenta.set(b.geoNombre, (cuenta.get(b.geoNombre) ?? 0) + 1);
  }
  let mejor = null;
  for (const [n, c] of cuenta) if (c >= MIN_BUSES_GEOCERCA && (!mejor || c > mejor[1])) mejor = [n, c];
  return mejor ? mejor[0] : anterior ?? null;
}

/// Largo de la vuelta completa (ida + regreso, en km) de cada ruta con trazado: { F10: 29.6, F13: 36.4 } o null.
export function kmRutas(rutas) {
  if (!rutas) return null;
  const r = {};
  for (const [ruta, s] of Object.entries(rutas)) {
    const ida = s?.ida?.total, reg = s?.regreso?.total;
    if (ida > 0 && reg > 0) r[ruta] = Math.round((ida + reg) * 10) / 10;
  }
  return Object.keys(r).length ? r : null;
}

/// Lo de la batería que va en digicar/flota (para los avisos en vivo): temperatura máxima de celda, diferencia de voltaje
/// entre celdas y CalcDiffCell. Solo con dato fresco (≤ 30 min); si no, null.
export function campoBateria(e, ahoraMs) {
  const s = e?.salud;
  if (!s || e.batTs == null || ahoraMs - e.batTs > DATO_FRESCO_MS) return null;
  if (s.celdaTmax == null && s.difCelda == null) return null;
  return { t: s.celdaTmax, dv: s.difCelda, calc: s.calc, fecha: e.batTs };
}

/// Registro de salud de un bus para digicar/salud (null si digiCAR no trajo nada).
export function saludDeBus(e) {
  return e?.salud ?? null;
}

// Firma de lo que importa para decidir si digicar/salud cambió (amp y volt cambian siempre: no cuentan).
const firmaSalud = (buses) => JSON.stringify(Object.entries(buses ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([p, s]) => [
  p, s.soh ?? null, s.pastillas ? [s.pastillas.fi, s.pastillas.fd, s.pastillas.ti, s.pastillas.td, s.pastillas.min] : null,
  s.celdaTmax == null ? null : Math.round(s.celdaTmax / 5), s.difCelda == null ? null : Math.round(s.difCelda * 100),
]));

/// Decide cuándo escribir digicar/salud: como mucho 1 vez por hora y solo si algo cambió (o si nunca se escribió).
export class SeguimientoSalud {
  constructor({ doc = null, ultimaEscrituraMs = 0 } = {}) {
    this.firma = doc?.buses ? firmaSalud(doc.buses) : null;
    this.ultimaEscrituraMs = ultimaEscrituraMs;
  }

  /// `buses` = { ppu: registro de saludDeBus }. Devuelve { escribir, doc }.
  evaluar(buses, ahoraMs) {
    const f = firmaSalud(buses);
    const hayAlgo = Object.keys(buses).length > 0;
    const escribir = hayAlgo && (f !== this.firma || this.firma == null) && ahoraMs - this.ultimaEscrituraMs >= SALUD_CADA_MS;
    if (escribir) {
      this.firma = f;
      this.ultimaEscrituraMs = ahoraMs;
    }
    return { escribir, doc: { buses } };
  }
}
