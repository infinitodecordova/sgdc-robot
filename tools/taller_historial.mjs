// Historial de ingresos a taller (90 días) de los buses del semáforo, para la ficha del bus.
// Fuente: tabla `busesTaller_Historial` del mismo Power BI público de "Estado buses taller" (taller_consultas.json).
// Todo lo de aquí es lógica pura (sin Firestore ni red propia): sgdc_sync.mjs pone la consulta y escribe.
// El log de GitHub Actions es público: nada de aquí imprime motivos ni textos, solo conteos.
import crypto from 'node:crypto';

export const DIAS_HISTORIAL = 90;
export const MAX_TEXTO = 240;
const DIA_MS = 24 * 3600 * 1000;

/// Lista blanca CERRADA de columnas que se piden. Nunca agregar conductor, ficha, usuario ni correos.
export const COLUMNAS_HISTORIAL = [
  'idbustaller', 'ppu', 'fechaInicio', 'fechaAtencion', 'fechaFinalizacion',
  'Estado', 'motivo1', 'obsFinalizado', 'panne_ruta', 'kilometraje', 'num_ot',
];

// ------------------------------------------------------------ Fechas
// Power BI entrega la hora "de reloj" de Chile como si fuera UTC: se pasa a hora real (misma lógica de
// `horaReal` en sgdc_sync.mjs, aquí en milisegundos).
function desfase(t) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Santiago', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(t)).map((x) => [x.type, x.value]),
  );
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
}

/// Milisegundos reales (epoch) de una fecha del reporte; null si no es un número válido.
export function horaRealMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  let t = ms - desfase(ms);
  t = ms - desfase(t);
  return t;
}

/// Lo contrario: milisegundos reales → "hora de reloj de Chile como UTC" (para filtrar en el reporte).
function relojChileComoUtc(msReal) {
  return msReal + desfase(msReal);
}

// ------------------------------------------------------------ Limpieza de texto libre
// Guiones: normal, largo (–) y raya (—). Los números van sin pegarse a otros dígitos ((?<!\d) y (?!\d)).
const PATRONES_PRIVADOS = [
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, // correos
  /\bRUT[\s.:Nº°#-]*\d[\d.\s–—-]*[\dkK]?/giu, // todo número que siga a la palabra RUT
  /(?<!\d)\d{1,2}(?:\.\d{3}){2}\s*[-–—]\s*[\dkK](?![\dkK])/gu, // RUT con puntos: 12.345.678-9
  /(?<!\d)\d{7,8}\s*[-–—]\s*[\dkK](?![\dkK])/gu, // RUT sin puntos: 12345678-9
  /(?<!\d)(?:\+\s*)?56[\s-]?\(?\d\)?[\s-]?\d{4}[\s-]?\d{4}(?!\d)/gu, // +56 9 1234 5678, 56 9 1234 5678, 56 2 …
  /(?<!\d)9[\s-]?\d{4}[\s-]?\d{4}(?!\d)/gu, // celular: 9 1234 5678 o 912345678
  /(?<!\d)2[\s-]\d{4}[\s-]\d{4}(?!\d)|(?<!\d)2\d{8}(?!\d)/gu, // fijo de Santiago: 2 2345 6789 o 223456789
];

// Nombres de quien asiste ("ASISTE <NOMBRE APELLIDO> EN GRÚA", "PRIMER ASISTENTE <NOMBRE>", "ASISTEN <A> Y <B>").
// El texto viene en mayúsculas (o en minúsculas), así que el nombre se reconoce por lo que sigue al verbo: palabras
// seguidas que no son palabras técnicas de la lista. Se saca el nombre y se deja el resto de la frase.
const PALABRAS_NO_NOMBRE = new Set([
  'EN', 'CON', 'SE', 'BUS', 'A', 'AL', 'DE', 'DEL', 'LA', 'EL', 'LOS', 'LAS', 'UN', 'UNA', 'NO', 'SI', 'POR', 'PARA',
  'MAQUINA', 'MÁQUINA', 'MAQUINAS', 'CAMIONETA', 'GRUA', 'GRÚA', 'TERRENO', 'TALLER', 'PRESENTA', 'ES', 'LO', 'QUE',
  'REVISAR', 'REVISION', 'REVISIÓN', 'TESTIGO', 'RUEDA', 'ESPEJO', 'FILTRO', 'OB', 'TELEFONICAMENTE', 'TELEFÓNICAMENTE',
  'TELEFONICA', 'TELEFÓNICA', 'REMOTO', 'REMOTAMENTE', 'FALLA', 'SOLUCIONA', 'REPARA', 'CAMBIA', 'CAMBIO', 'ESTE',
  'ESTA', 'BUSES', 'TECNICA', 'TÉCNICA', 'MECANICA', 'MECÁNICA', 'ELECTRICA', 'ELÉCTRICA', 'REMOTA', 'CARGADOR',
  'UNIDAD', 'VEHICULO', 'VEHÍCULO', 'MOVIL', 'MÓVIL', 'SERVICIO', 'RUTA', 'TECNICO', 'TÉCNICO', 'MEC', 'MECANICO',
  'MECÁNICO', 'OP', 'OPERADOR', 'CONDUCTOR', 'CHOFER', 'SUPERVISOR', 'DON', 'DOÑA', 'SR', 'SRA',
]);
// Cargos que pueden ir entre el verbo y el nombre: se saltan (quedan en el texto) y no cortan.
const CARGOS = new Set([
  'TECNICO', 'TÉCNICO', 'MEC', 'MECANICO', 'MECÁNICO', 'OP', 'OPERADOR', 'CONDUCTOR', 'CHOFER', 'SUPERVISOR',
]);
const RELLENO = new Set(['EL', 'LA', 'DE', 'DON', 'DOÑA', 'SR', 'SRA']);
const esPalabraNombre = (w) => /^\p{L}{3,}$/u.test(w) && !PALABRAS_NO_NOMBRE.has(w.toUpperCase());
const VERBO = /\b(?:ASISTE(?:N|NTES?)?|ASISTI[OÓ]|ASISTENCIA\s+DE|\d\S{0,3}\s+ASISTENCIA)(?!\p{L})/giu;
const LARGO_COLA = 120;

// Mira lo que sigue al verbo (`cola`) y devuelve [desde, hasta) de lo que hay que quitar, o null.
function tramoDeNombres(cola) {
  const ficha = /\s*([:.,&]|\p{L}+)/uy;
  let pos = 0;
  let desde = 0;
  let tel = false;
  let cargo = false;
  let nombres = 0;
  let hasta = 0;
  let conector = false;
  for (;;) {
    ficha.lastIndex = pos;
    const m = ficha.exec(cola);
    if (!m) break;
    const w = m[1];
    const W = w.toUpperCase();
    if (nombres === 0) {
      // Antes del primer nombre: se saltan signos, "TELEFÓNICAMENTE", relleno y cargos.
      if (/^[:.,&]$/.test(w) || RELLENO.has(W)) { /* se salta */ }
      else if (/^TELEF[OÓ]NICAMENTE$/.test(W)) tel = true;
      else if (CARGOS.has(W)) cargo = true;
      else if (esPalabraNombre(w)) { nombres = 1; desde = pos; hasta = m.index + m[0].length; pos = hasta; continue; }
      else break;
      pos = m.index + m[0].length;
      continue;
    }
    if (/^[,&]$/.test(w) || W === 'Y' || W === 'E') { conector = true; pos = m.index + m[0].length; continue; }
    if (!esPalabraNombre(w) || nombres >= 6) break;
    nombres++;
    conector = false;
    hasta = m.index + m[0].length;
    pos = hasta;
  }
  void conector;
  // Con "TELEFÓNICAMENTE" o un cargo antes, una palabra suelta casi siempre es técnica ("… RUEDA"): se piden ≥ 2.
  if (!nombres || ((tel || cargo) && nombres < 2)) return null;
  return [desde, hasta];
}

/// Quita el nombre que sigue a "ASISTE/ASISTEN/ASISTENTE/ASISTIÓ", "ASISTENCIA DE" y "<n>ª ASISTENCIA" (con o sin
/// "TELEFÓNICAMENTE", "DON", un cargo, ":" o "." en medio). Une varios nombres con "," "Y" "E" o "&". Se repite
/// (tope 5 vueltas) por si el texto nombra a otra persona después ("ASISTE A B TELEFÓNICAMENTE C D").
function quitarNombresDeAsistentes(texto) {
  let t = texto;
  for (let vuelta = 0; vuelta < 5; vuelta++) {
    const cortes = [];
    for (const v of t.matchAll(VERBO)) {
      const ini = v.index + v[0].length;
      const tramo = tramoDeNombres(t.slice(ini, ini + LARGO_COLA));
      if (tramo) cortes.push([ini + tramo[0], ini + tramo[1]]);
    }
    if (!cortes.length) break;
    for (const [d, h] of cortes.reverse()) {
        const resto = t.slice(h);
        t = `${t.slice(0, d).trimEnd()}${/^\s*[.,;:]/.test(resto) ? '' : ' '}${resto.trimStart()}`;
      }
  }
  return t;
}

/// Texto libre del taller sin datos personales (correos, RUT, teléfonos, nombres de quien asiste), con espacios
/// colapsados y recortado. No toca números normales ("ORDEN: 60794 KM: 250986"). Devuelve '' si no hay texto.
/// Primero se recorta la entrada (2000 caracteres) para que las expresiones no se hagan lentas con textos enormes.
export function limpiarTexto(valor, max = MAX_TEXTO) {
  let t = String(valor ?? '').slice(0, 2000).toWellFormed().normalize('NFC');
  t = quitarNombresDeAsistentes(t);
  for (const p of PATRONES_PRIVADOS) t = t.replace(p, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  if (t.length > max) t = `${t.slice(0, max - 1).trimEnd()}…`;
  return t.toWellFormed();
}

// ------------------------------------------------------------ Consulta
const col = (fuente, propiedad) => ({ Column: { Expression: { SourceRef: { Source: fuente } }, Property: propiedad } });
const ppuClave = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/// Cuerpo de la consulta al historial. `ppus` = patentes (sin guion); `desdeMs` = milisegundos reales del
/// inicio de la ventana (solo ingresos desde ahí), o `hastaMs` = solo ingresos ANTERIORES a esa hora.
/// Pide únicamente `COLUMNAS_HISTORIAL`, más nuevo primero, hasta `max` filas.
export function consultaHistorial(T, ppus, { desdeMs = null, hastaMs = null, max = 4000 } = {}) {
  const Select = COLUMNAS_HISTORIAL.map((p) => ({ ...col('h', p), Name: p }));
  const Where = [{
    Condition: {
      In: {
        Expressions: [col('h', 'ppu')],
        Values: [...ppus].sort().map((p) => [{ Literal: { Value: `'${ppuClave(p)}'` } }]),
      },
    },
  }];
  const fecha = (ms) => new Date(relojChileComoUtc(ms)).toISOString().slice(0, 19);
  if (desdeMs != null) Where.push(filtroFecha(2, fecha(desdeMs))); // >=
  if (hastaMs != null) Where.push(filtroFecha(3, fecha(hastaMs))); // <
  const Query = {
    Version: 2,
    From: [{ Name: 'h', Entity: 'busesTaller_Historial', Type: 0 }],
    Select,
    Where,
    OrderBy: [{ Direction: 2, Expression: col('h', 'fechaInicio') }],
  };
  return {
    version: '1.0.0',
    queries: [{
      Query: {
        Commands: [{
          SemanticQueryDataShapeCommand: {
            Query,
            Binding: {
              Primary: { Groupings: [{ Projections: Select.map((_, i) => i) }] },
              DataReduction: { DataVolume: 3, Primary: { Window: { Count: max } } },
              Version: 1,
            },
            ExecutionMetricsKind: 1,
          },
        }],
      },
      QueryId: '',
      ApplicationContext: T.buses.queries[0].ApplicationContext,
    }],
    cancelQueries: [],
    modelId: T.buses.modelId,
  };
}

// ComparisonKind: 2 = mayor o igual, 3 = menor que.
function filtroFecha(kind, iso) {
  return {
    Condition: {
      Comparison: {
        ComparisonKind: kind,
        Left: col('h', 'fechaInicio'),
        Right: { Literal: { Value: `datetime'${iso}'` } },
      },
    },
  };
}

// ------------------------------------------------------------ Filas -> historial
const aMs = (v) => horaRealMs(v);
const textoOnull = (v) => {
  const t = limpiarTexto(v);
  return t === '' ? null : t;
};

// N° de OT: solo letras, dígitos y guion (hasta 15) y sin forma de RUT; si no, null.
function otValida(v) {
  const t = String(v ?? '').trim();
  if (t === '' || t === '0') return null;
  if (!/^[A-Z0-9-]{1,15}$/i.test(t)) return null;
  if (/^\d{7,8}-[\dkK]$/i.test(t)) return null;
  return t;
}

/// Una fila del reporte -> { i, a, f, m, r, km, ot, p } (null si no sirve: sin ingreso o anulada).
export function filaAIngreso(f) {
  if (String(f.Estado ?? '').trim().toLowerCase() === 'anulado') return null;
  const i = aMs(f.fechaInicio);
  if (i == null) return null;
  const km = typeof f.kilometraje === 'number' ? f.kilometraje : parseFloat(String(f.kilometraje ?? '').replace(',', '.'));
  const ot = otValida(f.num_ot);
  const fila = {
    i,
    a: aMs(f.fechaAtencion),
    f: aMs(f.fechaFinalizacion),
    m: limpiarTexto(f.motivo1),
    r: textoOnull(f.obsFinalizado),
    km: Number.isFinite(km) ? km : null,
    ot,
  };
  if (/^s[ií]$/i.test(String(f.panne_ruta ?? '').trim())) fila.p = true;
  return fila;
}

// Orden fijo: más nuevo primero; si empatan, el id más alto.
function porNuevo(x, y) {
  return (y.fila.i - x.fila.i) || ((Number(y.id) || 0) - (Number(x.id) || 0));
}

/// Filas del reporte -> { porBus: { PPU: [ingresos, más nuevo primero] }, n }.
/// Solo patentes de `flota` (Set sin guion; null = todas), sin anuladas; ingresos desde `desdeMs`.
/// Con `abiertas` (filas anteriores a la ventana) se suma la más nueva SIN fin de cada bus de `enTaller`
/// (Set) que no tenga ya un ingreso abierto en la ventana; esas no cuentan en `n`.
export function armarHistorial(filas, { flota = null, desdeMs, abiertas = [], enTaller = new Set() }) {
  const acum = new Map();
  const poner = (f, marca) => {
    const ppu = ppuClave(f.ppu);
    if (!ppu || (flota && !flota.has(ppu))) return;
    const fila = filaAIngreso(f);
    if (!fila) return;
    if (!acum.has(ppu)) acum.set(ppu, []);
    acum.get(ppu).push({ fila, id: f.idbustaller, antiguo: marca });
  };
  for (const f of filas) {
    const ms = aMs(f.fechaInicio);
    if (ms != null && ms >= desdeMs) poner(f, false);
  }
  let n = [...acum.values()].reduce((s, l) => s + l.length, 0);
  const candidatas = new Map();
  for (const f of abiertas) {
    const ppu = ppuClave(f.ppu);
    if (!enTaller.has(ppu) || candidatas.has(ppu)) continue;
    const ms = aMs(f.fechaInicio);
    if (ms == null || ms >= desdeMs || aMs(f.fechaFinalizacion) != null) continue;
    if (acum.get(ppu)?.some((x) => x.fila.f == null)) continue;
    candidatas.set(ppu, f);
  }
  for (const f of candidatas.values()) poner(f, true);
  const porBus = {};
  for (const ppu of [...acum.keys()].sort()) {
    porBus[ppu] = acum.get(ppu).sort(porNuevo).map((x) => x.fila);
  }
  return { porBus, n };
}

/// Resumen por bus: ingreso más reciente (por `i` mayor) y cuántos hay en la ventana (`desdeMs`).
export function resumenDe(porBus, desdeMs) {
  const r = {};
  for (const ppu of Object.keys(porBus).sort()) {
    const lista = porBus[ppu];
    if (!lista.length) continue;
    const u = lista.reduce((a, b) => (b.i > a.i ? b : a));
    const p = { n: lista.filter((x) => x.i >= desdeMs).length, i: u.i, f: u.f, m: u.m };
    if (u.p) p.p = true;
    r[ppu] = p;
  }
  return r;
}

/// Hash corto y estable del JSON (buses y filas ya vienen en orden fijo; no entra ninguna hora de pasada).
export const hashDe = (json) => crypto.createHash('sha1').update(json).digest('hex').slice(0, 12);

// ------------------------------------------------------------ Traer todo
/// Trae y arma el historial. `consultar(cuerpo)` devuelve { filas, quedanMas } ya decodificado y con su
/// propio timeout. Devuelve { ok:true, json, hash, resumen, n, buses, desdeMs } o { ok:false, motivo } si algo
/// falla, viene vacío o incompleto (quedanMas): quien llama conserva lo anterior. Nunca lanza.
export async function traerHistorial({ T, consultar, flota, enTaller = new Set(), ahora = Date.now() }) {
  try {
    const ppus = [...(flota ?? [])];
    if (!ppus.length) return { ok: false, motivo: 'sin flota' };
    const desdeMs = ahora - DIAS_HISTORIAL * DIA_MS;
    const r = await consultar(consultaHistorial(T, ppus, { desdeMs }));
    if (!r.filas?.length) return { ok: false, motivo: 'respuesta vacía' };
    if (r.quedanMas) return { ok: false, motivo: 'quedan más filas (incompleto)' };
    const con = armarHistorial(r.filas, { flota, desdeMs, enTaller }); // cuántos tienen ya fila abierta
    // Segunda consulta, pequeña, solo por los buses hoy en taller sin ingreso abierto dentro de la ventana.
    const faltan = [...enTaller].filter((p) => flota.has(p) && !con.porBus[p]?.some((x) => x.f == null));
    let abiertas = [];
    if (faltan.length) {
      try {
        const a = await consultar(consultaHistorial(T, faltan, { hastaMs: desdeMs, max: 200 }));
        if (!a.quedanMas) abiertas = a.filas ?? [];
      } catch {
        abiertas = []; // sin esa fila el historial igual sirve
      }
    }
    const { porBus, n } = armarHistorial(r.filas, { flota, desdeMs, abiertas, enTaller });
    const json = JSON.stringify(porBus);
    return {
      ok: true, json, hash: hashDe(json), resumen: resumenDe(porBus, desdeMs), n,
      buses: Object.keys(porBus).length, desdeMs,
    };
  } catch (e) {
    return { ok: false, motivo: e?.name === 'TimeoutError' ? 'tiempo agotado' : 'error de consulta' };
  }
}
