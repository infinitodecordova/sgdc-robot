// Cliente de SOLO LECTURA del Sinóptico de SONDA (SOAP / Apache Axis 1.4, HTTP Basic en cada llamada).
// Lista cerrada: solo los servicios de abajo; cualquier otro nombre (Do*, GetStandardLogin, …) lanza error.
// Solo se conserva una lista blanca de campos: NUNCA mot_* (nombre y RUT del conductor) ni nada más.
// El log del robot es público: los errores de este archivo no llevan la URL, la clave ni datos de la respuesta.

export const BASE_POR_DEFECTO = 'https://snptc.tstgo.cl:8543/snptc/services/';
export const TIMEOUT_MS = 60000;

/// Lista cerrada: servicio → parámetros (en este orden) y campos que se conservan.
export const SERVICIOS = {
  GetDetalleBusesXOperador: {
    params: ['idOperador'],
    campos: [
      'idBus', 'patenteBus', 'codigoInternoBus', 'latitudGPS', 'longitudGPS', 'fechaGPS', 'velocidadInstantanea',
      'nombreServicioAsigna', 'nombreComercial', 'nombreUltimoPuntoControl', 'nombreCortoTerminal', 'busDetenido',
      'tiempoDetenido', 'fueraRecorrido', 'tiempoFueraRuta', 'tiempoSinTransmision', 'busSinGPS', 'fueraOperacion',
    ],
  },
  GetBusesEnTerminal: {
    params: ['idOperador', 'userName'],
    campos: ['idBus', 'patenteBus', 'fechaGPS', 'nombreCortoTerminal', 'nombreServicioActual'],
  },
  // InCodigoBus = patente CON guion (con idBus no trae nada). Los datos vienen en <out> (no en <item>) y returnStatus 0
  // puede traer datos (bus en terminal): aquí no es error. Nunca patente ni mot_* en lo que se conserva.
  GetWhereIsTheBus: {
    params: ['InCodigoBus', 'userName'],
    campos: ['codigoRutaConsola', 'kmRuta', 'descripcionUbicacion', 'nombreProximoPunto', 'distanciaProximoPunto', 'fechaConsulta'],
    salida: 'out',
  },
};

/// Error del cliente. tipo: 'login' (401/403), 'red' (red, timeout, 5xx), 'fault' (Fault SOAP), 'respuesta'.
export class ErrorSinoptico extends Error {
  constructor(tipo, mensaje) {
    super(mensaje);
    this.tipo = tipo;
    this.login = tipo === 'login';
    this.red = tipo === 'red';
  }
}

const escapar = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const desescapar = (v) => v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');

/// Sobre SOAP de un servicio de la lista cerrada. `valores` = { idOperador: '3615', … }.
export function armarSobre(nombre, valores) {
  const def = SERVICIOS[nombre];
  if (!Object.hasOwn(SERVICIOS, nombre)) throw new ErrorSinoptico('respuesta', `Servicio no permitido: ${String(nombre).slice(0, 40)}`);
  const ns = `http://sonda.com/snptc/ws/${nombre}/`;
  const cuerpo = def.params.map((p) => `<ns:${p}>${escapar(valores[p] ?? '')}</ns:${p}>`).join('');
  return '<?xml version="1.0" encoding="utf-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ' +
    `xmlns:ns="${ns}"><soapenv:Body><ns:${nombre}>${cuerpo}</ns:${nombre}></soapenv:Body></soapenv:Envelope>`;
}

const NOMBRE = '[\\p{L}\\w.-]+';
const PREF = `(?:${NOMBRE}:)?`;

/// Texto de la primera etiqueta `nombre` (con o sin prefijo), o null.
function etiqueta(xml, nombre) {
  const m = new RegExp(`<${PREF}${nombre}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${PREF}${nombre}>)`, 'u').exec(xml);
  return m ? desescapar(m[1] ?? '').trim() : null;
}

/// Interpreta la respuesta de un servicio → { numRows, filas: [{campo: texto}] } con SOLO los campos de la lista blanca.
export function parsearRespuesta(xml, nombre) {
  if (!Object.hasOwn(SERVICIOS, nombre)) throw new ErrorSinoptico('respuesta', 'Servicio no permitido');
  const texto = String(xml ?? '');
  if (new RegExp(`<${PREF}Fault[\\s>/]`, 'u').test(texto)) {
    const f = etiqueta(texto, 'faultstring') ?? '';
    throw new ErrorSinoptico('fault', `El Sinóptico respondió un Fault${f ? `: ${f.slice(0, 60)}` : ''}`);
  }
  if (!new RegExp(`<${PREF}result[\\s>/]`, 'u').test(texto)) throw new ErrorSinoptico('respuesta', 'Respuesta sin <result>');
  const def = SERVICIOS[nombre];
  const estado = etiqueta(texto, 'returnStatus');
  if (def.salida === 'out') {
    // Un solo bloque <out>; se ignora lo anidado en <rows> (servicios cercanos) y returnStatus 0 no es error.
    const m = new RegExp(`<${PREF}${def.salida}(?:\\s[^>]*)?>([\\s\\S]*?)</${PREF}${def.salida}>`, 'u').exec(texto);
    if (!m) return { numRows: 0, filas: [] };
    const dentro = m[1].replace(new RegExp(`<${PREF}rows(?:\\s[^>]*)?>[\\s\\S]*?</${PREF}rows>`, 'gu'), '');
    const fila = {};
    for (const c of def.campos) {
      const v = etiqueta(dentro, c);
      if (v !== null) fila[c] = v;
    }
    return { numRows: Object.keys(fila).length ? 1 : 0, filas: Object.keys(fila).length ? [fila] : [] };
  }
  if (estado !== null && estado !== '1') throw new ErrorSinoptico('respuesta', `returnStatus ${estado.slice(0, 10)}`);
  const permitidos = new Set(SERVICIOS[nombre].campos);
  const filas = [];
  const reItem = new RegExp(`<${PREF}item(?:\\s[^>]*)?>([\\s\\S]*?)</${PREF}item>`, 'gu');
  const reCampo = new RegExp(`<${PREF}(${NOMBRE})(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${PREF}\\1>)`, 'gu');
  for (const it of texto.matchAll(reItem)) {
    const fila = {};
    for (const c of it[1].matchAll(reCampo)) {
      if (permitidos.has(c[1])) fila[c[1]] = desescapar(c[2] ?? '').trim();
    }
    filas.push(fila);
  }
  const n = Number(etiqueta(texto, 'numRows'));
  return { numRows: Number.isFinite(n) ? n : filas.length, filas };
}

/// '2026-12-08T14:47:55.0000000-03:00' (7 decimales) → ms, o null si no se entiende.
export function fechaGpsMs(s) {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const ms = (m[2] ?? '').padEnd(3, '0').slice(0, 3);
  let zona = m[3] ?? 'Z';
  if (/^[+-]\d{4}$/.test(zona)) zona = `${zona.slice(0, 3)}:${zona.slice(3)}`;
  const t = Date.parse(`${m[1]}.${ms}${zona}`);
  return Number.isFinite(t) ? t : null;
}

/// Número desde texto ('-33.561433', '0.0'); null si viene vacío o no es número.
export function numero(s) {
  if (s == null || String(s).trim() === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export class ClienteSinoptico {
  constructor(usuario, clave, { base = process.env.SNPTC_BASE || BASE_POR_DEFECTO, timeoutMs = TIMEOUT_MS } = {}) {
    this.auth = `Basic ${Buffer.from(`${usuario}:${clave}`).toString('base64')}`;
    this.usuario = usuario;
    this.base = base.endsWith('/') ? base : `${base}/`;
    this.timeoutMs = timeoutMs;
  }

  /// Llama un servicio de la lista cerrada. Devuelve { numRows, filas }.
  async llamar(nombre, valores = {}) {
    const sobre = armarSobre(nombre, valores); // valida la lista cerrada antes de tocar la red
    const ns = `http://sonda.com/snptc/ws/${nombre}/`;
    let r;
    try {
      r = await fetch(`${this.base}${nombre}SOAP`, {
        method: 'POST',
        headers: { Authorization: this.auth, 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${ns}${nombre}"` },
        body: sobre,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new ErrorSinoptico('red', 'Sinóptico: sin conexión o tiempo agotado');
    }
    if (r.status === 401 || r.status === 403) throw new ErrorSinoptico('login', `Sinóptico rechazó el login (HTTP ${r.status})`);
    if (r.status >= 500) {
      // Axis devuelve los Fault con HTTP 500: se distingue del servidor caído.
      const t = await r.text().catch(() => '');
      if (/Fault[\s>/]/.test(t)) return parsearRespuesta(t, nombre); // lanza el Fault
      throw new ErrorSinoptico('red', `Sinóptico con falla (HTTP ${r.status})`);
    }
    if (!r.ok) throw new ErrorSinoptico('respuesta', `Sinóptico respondió HTTP ${r.status}`);
    return parsearRespuesta(await r.text(), nombre);
  }

  detalleBuses(idOperador) {
    return this.llamar('GetDetalleBusesXOperador', { idOperador });
  }

  busesEnTerminal(idOperador, userName = this.usuario) {
    return this.llamar('GetBusesEnTerminal', { idOperador, userName });
  }

  /// Dónde va un bus: `patente` CON guion ('SRPJ-91'). → { codigoRutaConsola, kmRuta, … } o null si no trae datos.
  async dondeEsta(patente, userName = this.usuario) {
    const r = await this.llamar('GetWhereIsTheBus', { InCodigoBus: patente, userName });
    return r.filas[0] ?? null;
  }
}
