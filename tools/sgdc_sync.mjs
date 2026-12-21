// Trae las cargas del día del terminal Camilo Henríquez desde el reporte público
// de Power BI (SGDC) y las deja en Firestore (colección "sgdc"), para que la app
// las compare con lo anotado en el semáforo.
//
// Uso en el PC (para probar):
//   node sgdc_sync.mjs [serviceAccount.json]      -> sube a Firestore
//   node sgdc_sync.mjs --probar                    -> solo muestra lo que trae, no sube nada
//
// En GitHub Actions la llave va en el secreto FIREBASE_SERVICE_ACCOUNT.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { recorteSeguro } from './log_seguro.mjs';
import { PEDIDOS, escucharPedidos } from './pedidos.mjs';
import { escucharPedidoDuda } from './pedido_duda.mjs';
import { escucharPedidoAsistencia, lanzarAsistenciaSiToca } from './pedido_asistencia.mjs';
import { iniciarSemaforoVivo, lineaSemaforoVivo } from './semaforo_vivo.mjs';
import { leerFlota } from './flota_ppus.mjs';
import { limpiarColgadas, lanzarWorkflow } from './github_respaldo.mjs';
import { SeguimientoCorte, aplicarCorteCompartido, leerCorteAbierto } from './patio_cortes.mjs';
import { sondear } from './patio_sonda.mjs';
import { traerHistorial } from './taller_historial.mjs';

const TERMINAL = 'Camilo Henriquez';
const aqui = dirname(fileURLToPath(import.meta.url));
const C = JSON.parse(readFileSync(join(aqui, 'sgdc_consultas.json'), 'utf8'));

// ------------------------------------------------------------ Historial de publicaciones
// Las últimas horas de datos de cada Power BI (para que la app aprenda cada cuánto publican). Se guarda en la
// MISMA escritura de siempre; el historial previo se lee una sola vez (al arrancar `vigilar`) y queda en memoria.
let historialSgdc = null; // null = todavía no se ha leído
let historialTaller = null;
// Resumen de ingresos a taller y su hash (taller/flota.resumen / historialHash): se toman del documento que ya se lee
// al arrancar y se conservan si el historial falla. undefined = todavía no se ha leído.
let resumenTaller;
let hashTaller;

/// Agrega `nueva` (texto "AAAA-MM-DD HH:mm:ss", Date o Timestamp) al historial: sin repetidos, ordenado,
/// solo las últimas `max`. Devuelve un arreglo nuevo; si `nueva` no sirve, el historial queda igual.
export function agregarHistorial(historial, nueva, max = 8) {
  const valor = (v) => {
    if (v == null) return null;
    const x = typeof v?.toDate === 'function' ? v.toDate() : v;
    const t = x instanceof Date ? x.getTime() : Date.parse(String(x).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(x)) ? '' : 'Z'));
    return Number.isNaN(t) ? null : t;
  };
  const porValor = new Map();
  for (const v of [...(Array.isArray(historial) ? historial : []), nueva]) {
    const t = valor(v);
    if (t == null) continue;
    porValor.set(t, typeof v?.toDate === 'function' ? v.toDate() : v);
  }
  return [...porValor.entries()].sort((a, b) => a[0] - b[0]).slice(-max).map(([, v]) => v);
}

// ------------------------------------------------------------ Decodificar respuesta
// Power BI responde en formato "DSR" comprimido: filas que repiten valores (R),
// nulos (Ø) y diccionarios de textos (ValueDicts).
export function decodificar(resp) {
  const data = resp.results[0].result.data;
  const nombres = Object.fromEntries(data.descriptor.Select.map((s) => [s.Value, s.Name]));
  const ds = data.dsr.DS[0];
  const dicts = ds.ValueDicts ?? {};
  let dm = [];
  for (const ph of ds.PH) for (const [k, v] of Object.entries(ph)) if (k.startsWith('DM')) dm = v;
  let schema = null;
  let previa = null;
  const filas = [];
  for (const fila of dm) {
    if (fila.S) schema = fila.S;
    const C = fila.C ?? [];
    const R = fila.R ?? 0;
    const Z = fila['Ø'] ?? 0;
    let ci = 0;
    const out = {};
    schema.forEach((col, i) => {
      const nombre = nombres[col.N] ?? col.N;
      let v;
      if (fila[col.N] !== undefined) v = fila[col.N]; // valores sueltos (medidas)
      else if ((R >> i) & 1) v = previa[nombre];
      else if ((Z >> i) & 1) v = null;
      else {
        v = C[ci++];
        if (col.DN && typeof v === 'number') v = dicts[col.DN][v];
      }
      out[nombre] = v;
    });
    previa = out;
    filas.push(out);
  }
  return { filas, quedanMas: !!ds.RT };
}

// ------------------------------------------------------------ Fechas
// Power BI entrega la hora "de reloj" de Chile como si fuera UTC: la pasamos a hora real.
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
function horaReal(ms) {
  if (ms == null || typeof ms !== 'number') return null;
  let t = ms - desfase(ms);
  t = ms - desfase(t);
  return new Date(t);
}
/// Hora real de "datos del reporte" del Power BI (viene como número o como texto "2026-11-12 06:13:11").
function horaReporte(v) {
  if (typeof v === 'number') return horaReal(v);
  const m = String(v ?? '').match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  return horaReal(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)));
}
const num = (v) => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

// ------------------------------------------------------------ Consultar Power BI
async function consultar(cuerpo, origen = C, esperaMs = 0) {
  const r = await fetch(origen.url, {
    method: 'POST',
    signal: esperaMs ? AbortSignal.timeout(esperaMs) : undefined,
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      Accept: 'application/json',
      'X-PowerBI-ResourceKey': origen.resourceKey,
      Origin: 'https://app.powerbi.com',
      Referer: 'https://app.powerbi.com/',
      ActivityId: crypto.randomUUID(),
      RequestId: crypto.randomUUID(),
    },
    body: JSON.stringify(cuerpo),
  });
  if (!r.ok) throw new Error(`Power BI respondió ${r.status}: ${recorteSeguro(await r.text())}`);
  return r.json();
}

/// La misma consulta de la tabla del reporte, pero solo para nuestro terminal.
function consultaCargas() {
  const b = structuredClone(C.cargas);
  const q = b.queries[0].Query.Commands[0].SemanticQueryDataShapeCommand.Query;
  q.Where = [
    ...(q.Where ?? []),
    {
      Condition: {
        In: {
          Expressions: [{ Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'terminal' } }],
          Values: [[{ Literal: { Value: `'${TERMINAL}'` } }]],
        },
      },
    },
  ];
  return b;
}

export function aCarga(f) {
  const ppuSgdc = String(f['cargas_hist.ppu'] ?? '').trim().toUpperCase();
  const inicio = horaReal(f['cargas_hist.hr_inicio_carga']);
  const reserva = horaReal(f['cargas_hist.hr_reserva']);
  const ppu = ppuSgdc.replace(/[^A-Z0-9]/g, ''); // igual que en el semáforo: SRPJ80
  return {
    // Una carga = un bus + su hora de inicio. (El número de secuencia del SGDC cambia
    // de una hora a otra, y con él la misma carga quedaba guardada varias veces.)
    id: `${ppu}_${(inicio ?? reserva)?.getTime() ?? String(f['cargas_hist.secuencia_id'])}`,
    secuencia: String(f['cargas_hist.secuencia_id'] ?? ''),
    ppu,
    ppuSgdc,
    terminal: f['cargas_hist.terminal'] ?? null,
    pistola: f['cargas_hist.pistola'] ?? null,
    reserva,
    inicio,
    fin: horaReal(f['cargas_hist.hr_fin_carga']),
    cuando: inicio ?? reserva, // para buscar por turno
    socInicio: num(f['Sum(cargas_hist.soc_inicio)']),
    socFin: num(f['Sum(cargas_hist.soc_fin)']),
    soh: num(f['Sum(cargas_hist.soh)']),
    kwh: num(f['Sum(cargas_hist.kwh_carga)']),
    minutos: num(f['Sum(cargas_hist.tiempo_carga)']),
    estado: f['cargas_hist.Estado carga'] ?? null,
  };
}

let db = null; // Firestore, si ya se conectó (para anotar errores)

async function conectarFirestore(llave) {
  const { default: admin } = await import('firebase-admin');
  const credencial = process.env.FIREBASE_SERVICE_ACCOUNT
    ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
    : JSON.parse(readFileSync(llave ?? 'serviceAccount.json', 'utf8'));
  admin.initializeApp({ credential: admin.credential.cert(credencial) });
  db = admin.firestore();
  return admin;
}

/// Deja el error en la colección "errores" para que el admin lo vea en la app.
async function anotarError(e, origen = 'robot SGDC') {
  if (!db) return;
  const { FieldValue } = await import('firebase-admin/firestore');
  const ahora = new Date();
  const dia = ahora.toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }).replace(/-/g, '');
  const mensaje = String(e?.message ?? e).slice(0, 1500);
  let h = 0x811c9dc5;
  for (const c of mensaje.split('\n')[0]) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  await db.collection('errores').doc(`${dia}_robot_${h.toString(16)}`).set({
    origen,
    donde: 'GitHub Actions · sgdc-robot',
    mensaje,
    stack: String(e?.stack ?? '').slice(0, 4000),
    plataforma: 'GitHub',
    ultima: FieldValue.serverTimestamp(),
    ultimoUsuario: 'robot',
    usuarios: FieldValue.arrayUnion('robot'),
    veces: FieldValue.increment(1),
    resuelto: false,
  }, { merge: true });
}


// ------------------------------------------------------------ Resumen mensual del SGDC
// sgdcMes/AAAA-MM = { datos: '{"SRPJ80_1731...": [ppu, pistola, inicio, fin, cuando, socI, socF, soh, kwh, estado, min]}' }
// Va como texto JSON porque así no gasta índices de Firestore y cabe un mes completo (<1 MB).

const msDe = (v) => (v?.toMillis ? v.toMillis() : v instanceof Date ? v.getTime() : v ?? null);

/// "2026-11" según la hora de Chile.
function claveMes(d) {
  const f = d instanceof Date ? d : d?.toDate?.() ?? new Date();
  return f.toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }).slice(0, 7);
}

function filaMes(c) {
  return [c.ppu ?? null, c.pistola ?? null, msDe(c.inicio), msDe(c.fin), msDe(c.cuando),
    c.socInicio ?? null, c.socFin ?? null, c.soh ?? null, c.kwh ?? null, c.estado ?? null, c.minutos ?? null];
}

/// Lee (o arma por primera vez) el resumen de cada mes que aparece en las cargas.
async function leerMeses(db, cargas) {
  const meses = new Map();
  for (const k of new Set(cargas.map((c) => claveMes(c.cuando)))) {
    const g = await db.doc(`sgdcMes/${k}`).get();
    if (g.exists) {
      let datos = {};
      try { datos = JSON.parse(g.data().datos ?? '{}'); } catch {}
      meses.set(k, { datos, cambio: false });
      continue;
    }
    // Primera vez: se arma con lo que ya está guardado de ese mes (una sola vez por mes).
    const [y, m] = k.split('-').map(Number);
    const desde = new Date(Date.UTC(y, m - 1, 1, 3)); // 00:00 de Chile aprox.; el filtro fino es claveMes
    const hasta = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1, 6));
    const s = await db.collection('sgdc').where('cuando', '>=', desde).where('cuando', '<', hasta).get();
    const datos = {};
    for (const d of s.docs) {
      const c = d.data();
      if (claveMes(c.cuando) === k) datos[d.id] = filaMes(c);
    }
    console.log(`SGDC: resumen de ${k} armado por primera vez con ${Object.keys(datos).length} cargas.`);
    meses.set(k, { datos, cambio: true });
  }
  return meses;
}

const ppuClave = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

async function sincronizarSgdc(probar) {
  const resp = await consultar(consultaCargas());
  const { filas, quedanMas } = decodificar(resp);
  const cargas = filas.map(aCarga).filter((c) => c.id && c.ppu && c.terminal === TERMINAL);
  if (quedanMas) console.warn('Ojo: Power BI dice que hay más filas que las 500 que entrega.');

  let actualizado = null;
  try {
    const u = decodificar(await consultar(C.actualizacion));
    actualizado = Object.values(u.filas[0] ?? {})[0] ?? null;
  } catch (e) {
    console.warn('No pude leer la hora de actualización del reporte:', e.message);
  }

  console.log(`SGDC: ${cargas.length} cargas de ${TERMINAL} (datos del reporte: ${actualizado ?? '?'})`);
  if (probar) {
    for (const c of cargas.slice(0, 15)) {
      console.log(c.ppuSgdc, c.pistola, c.inicio?.toLocaleString('es-CL', { timeZone: 'America/Santiago' }),
        `${c.socInicio}% → ${c.socFin}%`, `${c.kwh} kWh`, c.estado);
    }
    return;
  }

  const { FieldValue } = await import('firebase-admin/firestore');
  const ahora = FieldValue.serverTimestamp();

  // Solo se escriben las cargas nuevas o que cambiaron (ahorra escrituras del plan gratis).
  // Para saber cuáles cambiaron NO se relee cada carga (eran cientos de lecturas por hora):
  // se compara contra el resumen del mes (sgdcMes/AAAA-MM), que es UN documento.
  const refs = cargas.map((c) => db.collection('sgdc').doc(c.id.replace(/\//g, '_')));
  const meses = await leerMeses(db, cargas);

  let batch = db.batch();
  let n = 0;
  cargas.forEach((c, i) => {
    const mes = meses.get(claveMes(c.cuando));
    const nueva = filaMes(c);
    const antes = mes?.datos[refs[i].id];
    if (antes && JSON.stringify(antes) === JSON.stringify(nueva)) return;
    if (mes) {
      mes.datos[refs[i].id] = nueva;
      mes.cambio = true;
    }
    const { id, ...resto } = c;
    batch.set(refs[i], { ...resto, actualizado: ahora }, { merge: true });
    n++;
    // El SoH de cada carga terminada queda como lectura en el historial de SoH del bus.
    if (c.estado === 'Finalizada' && c.soh != null && c.soh > 0 && c.soh <= 100) {
      batch.set(db.collection('soh').doc(`sgdc_${refs[i].id}`), {
        ppu: c.ppu,
        valor: c.soh,
        fecha: c.fin ?? c.inicio ?? new Date(),
        nombre: 'SGDC',
        origen: 'sgdc',
      });
    }
  });
  // Resumen liviano en UN documento que ven todos: sirve para avisar en el semáforo
  // que un bus ya presenta carga en el SGDC antes de cargarlo de nuevo.
  const resumen = {};
  for (const c of cargas) {
    (resumen[c.ppu] ??= []).push({
      inicio: c.inicio ?? c.reserva ?? null,
      fin: c.fin ?? null,
      pistola: c.pistola ?? null,
      socInicio: c.socInicio ?? null,
      socFin: c.socFin ?? null,
      estado: c.estado ?? null,
      kwh: c.kwh ?? null,
      soh: c.soh ?? null,
    });
  }
  batch.set(db.doc('sgdcResumen/hoy'), { cargas: resumen, datosReporte: actualizado, actualizado: ahora });
  // Resumen del mes (lo usan Estadísticas: 1 lectura en vez de miles).
  for (const [k, m] of meses) {
    if (m.cambio) batch.set(db.doc(`sgdcMes/${k}`), { datos: JSON.stringify(m.datos), n: Object.keys(m.datos).length, actualizado: ahora });
  }
  if (historialSgdc == null) historialSgdc = (await db.doc('config/sgdc').get()).data()?.historialDatos ?? [];
  historialSgdc = agregarHistorial(historialSgdc, actualizado);
  batch.set(db.doc('config/sgdc'), {
    ultimaSync: ahora,
    datosReporte: actualizado,
    historialDatos: historialSgdc,
    cargasHoy: cargas.length,
  }, { merge: true });
  await batch.commit();
  console.log(`SGDC: ${n} cargas nuevas o cambiadas guardadas (de ${cargas.length}).`);

  // La corrección automática corre en main(), DESPUÉS del cierre automático.
  return { cargas, datos: horaReporte(actualizado) };
}

/// PPU del semáforo (privado/flota, 1 lectura; se rehace una vez al día): ver flota_ppus.mjs.
const obtenerFlota = () => (db ? leerFlota(db) : null);

// ------------------------------------------------------------ Buses en taller
// Reporte público "Estado buses taller" (STP operaciones). Solo se guardan los buses
// del semáforo que están No Operativos, todos en UN documento (taller/flota).
async function sincronizarTaller(probar) {
  const T = JSON.parse(readFileSync(join(aqui, 'taller_consultas.json'), 'utf8'));
  const cuerpo = structuredClone(T.buses);
  const q = cuerpo.queries[0].Query.Commands[0].SemanticQueryDataShapeCommand.Query;
  q.Where = [
    ...(q.Where ?? []),
    {
      Condition: {
        In: {
          Expressions: [{ Column: { Expression: { SourceRef: { Source: 's' } }, Property: 'Terminal v2' } }],
          Values: [[{ Literal: { Value: "'Camilo henriquez'" } }]],
        },
      },
    },
  ];
  const { filas, quedanMas } = decodificar(await consultar(cuerpo, T));
  if (quedanMas) console.warn('Ojo: el reporte de taller dice que hay más filas que las 500 que entrega.');

  let datos = null;
  try {
    const u = decodificar(await consultar(T.actualizacion, T));
    datos = horaReal(Object.values(u.filas[0] ?? {})[0]);
  } catch (e) {
    console.warn('No pude leer la hora de actualización del taller:', e.message);
  }

  const flota = await obtenerFlota();
  const buses = {};
  for (const f of filas) {
    const ppu = ppuClave(f['stp_portal buses_inventario.PPU1']);
    const estado = f['Base_taller.Estado'];
    if (!ppu || !estado || estado === 'Operativo') continue;
    if (flota && !flota.has(ppu)) continue; // solo las patentes del semáforo
    buses[ppu] = {
      estado,
      detalle: f['idpanneRutaEstado.Detalle'] ?? null,
      ingreso: horaReal(f['Base_taller.Fecha_I']),
    };
  }
  const n = Object.keys(buses).length;
  console.log(`Taller: ${filas.length} buses del terminal en el reporte, ${n} del semáforo en taller ` +
    `(datos: ${datos?.toLocaleString('es-CL', { timeZone: 'America/Santiago' }) ?? '?'})`);
  // Historial de ingresos a taller (90 días): una falla o respuesta vacía no frena lo de siempre.
  const ppusHist = flota ?? new Set(filas.map((f) => ppuClave(f['stp_portal buses_inventario.PPU1'])).filter(Boolean));
  const hist = await traerHistorial({
    T, flota: ppusHist, enTaller: new Set(Object.keys(buses)),
    consultar: async (c) => decodificar(await consultar(c, T, 20000)),
  });
  if (!hist.ok) console.warn(`Taller historial: no se pudo traer (${recorteSeguro(hist.motivo)}), queda lo anterior`);
  if (probar) {
    for (const [ppu, b] of Object.entries(buses)) {
      console.log(' ', ppu, b.estado, '·', b.detalle, '· ingresó',
        b.ingreso?.toLocaleString('es-CL', { timeZone: 'America/Santiago' }));
    }
    if (hist.ok) console.log(`Taller historial: ${hist.n} ingresos de ${hist.buses} buses (90 días), ${(hist.json.length / 1024).toFixed(0)} KB`);
    return;
  }
  const { FieldValue, Timestamp } = await import('firebase-admin/firestore');
  if (historialTaller == null || resumenTaller === undefined) {
    const previo = (await db.doc('taller/flota').get()).data();
    historialTaller = previo?.historialDatos ?? [];
    resumenTaller = previo?.resumen ?? null;
    hashTaller = previo?.historialHash ?? null;
  }
  if (hist.ok) {
    if (hist.hash === hashTaller) {
      resumenTaller = hist.resumen;
      console.log(`Taller historial: ${hist.n} ingresos de ${hist.buses} buses (90 días), sin cambios`);
    } else {
      try {
        // Primero el historial; si falla, no se guarda el hash nuevo en taller/flota (así se reintenta).
        await db.doc('taller/historial').set({
          datos: hist.json, desde: Timestamp.fromMillis(hist.desdeMs), n: hist.n, actualizado: FieldValue.serverTimestamp(),
        });
        resumenTaller = hist.resumen;
        hashTaller = hist.hash;
        console.log(`Taller historial: ${hist.n} ingresos de ${hist.buses} buses (90 días), guardado`);
      } catch (e) {
        console.warn(`Taller historial: no se pudo guardar (${recorteSeguro(e.message)})`);
      }
    }
  }
  historialTaller = agregarHistorial(historialTaller, datos);
  const doc = { buses, datos, historialDatos: historialTaller, actualizado: FieldValue.serverTimestamp() };
  if (resumenTaller != null) doc.resumen = resumenTaller;
  if (hashTaller != null) doc.historialHash = hashTaller;
  try {
    await db.doc('taller/flota').set(doc);
  } catch (e) {
    // Lo de siempre no puede quedar sin guardar por el resumen: se reintenta una vez sin resumen ni hash.
    if (!('resumen' in doc) && !('historialHash' in doc)) throw e;
    console.warn(`Taller: no se pudo guardar con el resumen del historial (${recorteSeguro(e.message)}); se reintenta sin él`);
    delete doc.resumen;
    delete doc.historialHash;
    await db.doc('taller/flota').set(doc);
  }
  console.log(`Taller: ${n} buses guardados en Firestore.`);
}

/// Una pasada: SGDC y/o taller y, si se trajo el SGDC, cierre automático y corrección (en ese orden).
/// Devuelve { fallo, sgdc } (sgdc = { cargas, datos } o null).
async function pasada({ hacerSgdc, hacerTaller, probar = false }) {
  let fallo = false;
  let sgdc = null;
  if (hacerSgdc) {
    try {
      sgdc = await sincronizarSgdc(probar);
    } catch (e) {
      fallo = true;
      console.error('Falló el SGDC:', e.message);
      await anotarError(e, 'robot SGDC').catch(() => {});
    }
  }
  if (hacerTaller) {
    try {
      await sincronizarTaller(probar);
      if (!probar) fallo = (await corregirTaller()) || fallo;
    } catch (e) {
      fallo = true;
      console.error('Falló el taller:', e.message);
      await anotarError(e, 'robot taller').catch(() => {});
    }
  }
  // Cierre automático del turno si nadie lo cerró (después del SGDC y el taller, con los datos frescos).
  if (hacerSgdc && !probar) fallo = (await cerrarSiFalta(sgdc)) || fallo;
  // Corrección automática del turno en curso (si el admin la dejó activada). Va DESPUÉS del cierre:
  // así el cierre no se lleva a su foto cargas del turno nuevo, ni las borra al limpiar.
  if (sgdc && !probar) fallo = (await corregir(sgdc)) || fallo;
  // Quitar OT a los buses que volvieron a cargar aquí (interruptor config/autoOT; no marca fallo).
  if (sgdc && !probar) await quitarOT(sgdc);
  // (Las propuestas de incidencia con Dhemax van solo en la pasada de las :40: una vez por hora basta y cada una
  // lee los 48 buses.)
  // Revisión de los turnos ya cerrados contra el SGDC (solo avisa; va al final, con todo ya corregido).
  if (sgdc && !probar) fallo = (await revisar(sgdc)) || fallo;
  // Cuadra (asistente de lo anotado contra cargadores/SGDC/patio/digiCAR): al final, con todo ya corregido.
  if (sgdc && !probar) fallo = (await cuadra(sgdc)) || fallo;
  // Lista "Carga offline" de los cortes del patio ya cerrados (nunca tumba la pasada).
  if (sgdc && !probar) await cargaOffline(sgdc);
  return { fallo, sgdc };
}

/// Revisión de turnos cerrados con las cargas ya traídas. Devuelve true si falló.
async function revisar(sgdc) {
  try {
    const { revisarTurnos } = await import('./revision_turnos.mjs');
    await revisarTurnos(db, sgdc.cargas, sgdc.datos);
    return false;
  } catch (e) {
    console.error('Falló la revisión de turnos:', e.message);
    await anotarError(e, 'robot SGDC').catch(() => {});
    return true;
  }
}

/// Cuadra: revisa lo anotado del turno en curso (después de la revisión de turnos). Devuelve true si falló.
async function cuadra(sgdc) {
  try {
    const { correrCuadra } = await import('./cuadra.mjs');
    const leer = leerBuses();
    await correrCuadra(db, { sgdc, buses: leer ? await leer() : null });
    return false;
  } catch (e) {
    console.error('Falló Cuadra:', e.message);
    await anotarError(e, 'robot SGDC').catch(() => {}); // un solo aviso por mensaje y día (id por hash)
    return true;
  }
}

/// Carga offline de los cortes del patio (lista para gerencia + aviso). No marca fallo: nunca tumba el vigilante.
async function cargaOffline(sgdc) {
  try {
    const { cargaOfflineSiToca } = await import('./carga_offline.mjs');
    await cargaOfflineSiToca(db, { sgdc });
  } catch (e) {
    console.error('Falló la carga offline:', e.message);
  }
}

/// Cuadra en vivo: cada ≥ 15 min mira si hay cargas nuevas o terminadas en Dhemax y solo entonces corre.
async function cuadraEnVivo(sgdc, estado) {
  try {
    const { cuadraSiCambio } = await import('./cuadra.mjs');
    return await cuadraSiCambio(db, sgdc, estado, { leerBuses: leerBuses() });
  } catch (e) {
    console.error('Falló Cuadra (en vivo):', e.message);
    if (!esRed(e)) await anotarError(e, 'robot SGDC').catch(() => {});
    return false;
  }
}
const esRed = (e) => /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|network|socket/i.test(String(e?.message ?? e));

/// Propuestas de incidencia con los cargadores (Dhemax). Devuelve true si falló.
async function proponer(cargasSgdc = []) {
  try {
    const { proponerIncidencias } = await import('./propuestas.mjs');
    await proponerIncidencias(db, cargasSgdc, { leerBuses: leerBuses() });
    return false;
  } catch (e) {
    console.error('Fallaron las propuestas de incidencia:', e.message);
    await anotarError(e, 'robot SGDC').catch(() => {});
    return true;
  }
}

/// Corrección automática de la jornada PT con el reporte de taller recién traído. Devuelve true si falló.
async function corregirTaller() {
  try {
    const { autoCorregirTaller } = await import('./auto_correccion.mjs');
    await autoCorregirTaller(db, { leerBuses: leerBuses() });
    return false;
  } catch (e) {
    console.error('Falló la corrección automática del taller:', e.message);
    await anotarError(e, 'robot taller').catch(() => {});
    return true;
  }
}

/// Quita el OT a los buses que volvieron a cargar en Camilo Henríquez (config/autoOT). Nunca tumba el vigilante.
async function quitarOT(sgdc) {
  try {
    const { autoQuitarOT } = await import('./auto_ot.mjs');
    await autoQuitarOT(db, sgdc.cargas, { leerBuses: leerBuses() });
  } catch (e) {
    console.error('Falló quitar OT:', e.code ?? e.name); // el detalle va a errores, no al log público
    if (!esRed(e)) await anotarError(e, 'robot SGDC').catch(() => {});
  }
}

/// Corrección automática con las cargas ya traídas. Devuelve true si falló.
async function corregir(sgdc) {
  try {
    const { autoCorregir } = await import('./auto_correccion.mjs');
    // Turno especial (después del cierre del diurno, antes de las 20:00): aviso al admin; la corrección no las asigna.
    try {
      const { avisarTurnoEspecial } = await import('./turno_especial.mjs');
      await avisarTurnoEspecial(db, sgdc.cargas);
    } catch (e) {
      console.warn('No se pudo avisar el turno especial:', e.message);
    }
    await autoCorregir(db, sgdc.cargas, { leerBuses: leerBuses() });
    return false;
  } catch (e) {
    console.error('Falló la corrección automática:', e.message);
    await anotarError(e, 'robot SGDC').catch(() => {});
    return true;
  }
}

/// Cierre automático con las cargas ya traídas. Devuelve true si falló.
async function cerrarSiFalta(sgdc) {
  try {
    const { cierreAutomatico } = await import('./cierre_automatico.mjs');
    await cierreAutomatico(db, sgdc?.cargas ?? null, sgdc?.datos ?? null, { leerBuses: leerBuses() });
    // El cierre escribe el semáforo (limpia): se deja que el listener lo traiga antes de que corrija o proponga.
    await semaforoVivo?.asentar();
    return false;
  } catch (e) {
    console.error('Falló el cierre automático:', e.message);
    await anotarError(e, 'cierre automático').catch(() => {});
    return true;
  }
}

// ------------------------------------------------------------ Vigilar los Power BI
// Los dos Power BI (SGDC y taller) se actualizan ~1 vez por hora (~:25–:32). En vez de esperar un cron
// que GitHub atrasa o se salta, cada 2 min se consulta SOLO la hora de actualización de cada reporte
// (consulta liviana) y, apenas cambia, se trae ese reporte. A las :40 de cada hora se hace igual la
// pasada de siempre (cierre automático y corrección), con lo que ya está en memoria si es reciente.

/// Hora "datos del reporte" del SGDC, tal como viene (para comparar con config/sgdc.datosReporte).
async function horaDatosSgdc() {
  const u = decodificar(await consultar(C.actualizacion));
  return Object.values(u.filas[0] ?? {})[0] ?? null;
}

/// Hora de los datos del reporte de taller (para comparar con taller/flota.datos).
async function horaDatosTaller() {
  const T = JSON.parse(readFileSync(join(aqui, 'taller_consultas.json'), 'utf8'));
  const u = decodificar(await consultar(T.actualizacion, T));
  return horaReal(Object.values(u.filas[0] ?? {})[0]);
}

let minutoForzado = null; // solo pruebas

/// Minuto de la hora de Chile y una clave por hora ("2026111320").
function horaChileAhora() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santiago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  const minuto = minutoForzado ?? Number(p.minute);
  return { minuto, clave: `${p.year}${p.month}${p.day}${p.hour}`, texto: `${p.hour}:${String(minuto).padStart(2, '0')}` };
}

// ------------------------------------------------------------ Respaldo: patio y digiCAR en vivo
// El cron de GitHub se salta pasadas (el 13-11 el patio nocturno nunca arrancó). Cada 4 min el
// vigilante pregunta a GitHub si marquesinas.yml, digicar.yml, planillon.yml, dhemax.yml y sinoptico.yml tienen una corrida
// andando o en cola (cada uno en su horario); si no, la lanza. No toca Firestore.
// Necesita GH_TOKEN y GITHUB_REPOSITORY.
function hmChileAhora(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santiago', hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return Number(p.hour) * 100 + Number(p.minute);
}

/// Horario de turno de los robots en vivo: 08:15–18:15 y 21:45–07:45 (hora de Chile).
function enHorarioEnVivo(d = new Date()) {
  const hm = hmChileAhora(d);
  return (hm >= 815 && hm < 1815) || hm >= 2145 || hm < 745;
}

const ROBOTS_EN_VIVO = [
  ['marquesinas.yml', enHorarioEnVivo],
  ['digicar.yml', () => true], // 24/7 desde el 04-12 (solo el patio sigue en su horario)
  ['planillon.yml', () => true], // 24 h desde el 06-12 (servicio 1004 de madrugada)
  ['dhemax.yml', () => true], // todo el día (las cargas son de día y de noche)
  // 24 h. Con pausa de login (pausa_login.mjs) la corrida queda "en curso" esperando la pausa, así que no se relanza.
  ['sinoptico.yml', () => true],
];

const estadoEnVivo = {}; // por workflow: { cancelados, ultimo } (corridas ya canceladas y último lanzamiento)

/// Lanza los robots en vivo que no estén corriendo ni en cola. Una corrida colgada (runner perdido, paso pasado de su
/// timeout) se cancela y se lanza otra. Devuelve los textos de lo que hizo.
async function revisarRobotsEnVivo() {
  if (!process.env.GH_TOKEN || !process.env.GITHUB_REPOSITORY) return [];
  const lanzados = [];
  for (const [wf, enHorario] of ROBOTS_EN_VIVO) {
    try {
      if (!enHorario()) continue;
      const est = (estadoEnVivo[wf] ??= {});
      const { quedan, colgadas } = await limpiarColgadas(wf, est);
      for (const x of colgadas) console.log(`Respaldo: ${x.forzada ? 'forcé la cancelación de' : 'cancelé'} ${wf} colgada (paso '${x.paso}' lleva ${x.min} min)`);
      if (quedan.length) continue; // otra corrida andando o en cola: al cancelar la colgada, esa sigue sola
      // Tras cancelar, GitHub tarda en sacar la corrida colgada: no lanzar otra si ya lancé hace < 10 min.
      if (est.ultimo != null && Date.now() - est.ultimo < 10 * 60000) continue;
      await lanzarWorkflow(wf);
      est.ultimo = Date.now();
      const x = colgadas[0];
      lanzados.push(x ? `${wf} (cancelé una colgada: paso '${x.paso}' lleva ${x.min} min, y lancé otra)` : `${wf} (no estaba corriendo)`);
    } catch (e) {
      console.warn(`Respaldo de ${wf}: no se pudo revisar (${recorteSeguro(e.message)})`);
    }
  }
  return lanzados;
}

// ------------------------------------------------------------ Sonda del patio (señal propia de "posible corte")
// Cada 4 min, a cualquier hora (24/7 desde el 04-12), un GET sin credenciales a Marquesinas: si no responde 10 min seguidos se abre un
// corte con fuente 'sonda' en patioCortes/AAAA-MM (privado/patioSonda guarda el abierto para que otro vigilante lo herede).
// Costo: 0 lecturas por sonda; 1 lectura al arrancar el vigilante; escrituras solo al abrir/cerrar (2+2). Nunca lanza.
let sondaSeg = null; // SeguimientoCorte de la sonda (null = no creado o sin Firestore)
let sondaFS = null;

async function iniciarSonda() {
  if (!db || sondaSeg) return;
  try {
    sondaFS = await import('firebase-admin/firestore');
    sondaSeg = new SeguimientoCorte({ abierto: await leerCorteAbierto(db, 'sonda') });
  } catch (e) {
    sondaSeg = null;
    console.warn('Sonda patio: no se pudo leer el corte en curso:', e.message);
  }
}

const aplicarCorteSonda = (a) => aplicarCorteCompartido({ db, FS: sondaFS, fuente: 'sonda', etiqueta: 'Sonda patio' }, a);

/// Una sonda (24/7, sin horario): sondea y alimenta el seguimiento; el corte se cierra con la primera respuesta buena.
async function sondaPatio(ahora = new Date()) {
  try {
    if (!db) return '';
    if (!sondaSeg) await iniciarSonda();
    if (!sondaSeg) return '';
    const r = await sondear();
    await aplicarCorteSonda(r.estado === 'ok' ? sondaSeg.buena(ahora.getTime()) : sondaSeg.mala(ahora.getTime(), 'red'));
    await aplicarCorteSonda(sondaSeg.dejarSiToca()); // con el corte abierto guarda ultimaMala cada ~20 min (1 escritura)
    return r.estado === 'ok' ? `sonda patio: responde (${r.ms}ms)` : `sonda patio: no responde (${r.motivo})`;
  } catch (e) {
    console.warn('Sonda patio: falló (se ignora):', e.message);
    return '';
  }
}

/// Atiende un pedido de la app (robot/pedido*): lanza su workflow. Nunca tumba al vigilante.
async function atenderPedido(nombre) {
  if (!process.env.GH_TOKEN || !process.env.GITHUB_REPOSITORY) return;
  const lanzados = [];
  try {
    for (const [wf, inputs] of PEDIDOS[nombre]) {
      await lanzarWorkflow(wf, inputs);
      lanzados.push(wf);
    }
    console.log(`Pedido de la app: lanzó ${lanzados.join(' y ')}`);
  } catch (e) {
    console.warn(`Pedido de la app: no se pudo lanzar (${lanzados.join(' y ') || 'ninguno'} listo):`, e.message);
    await anotarError(e, 'robot SGDC').catch(() => {});
  }
}

/// Semáforo en memoria (solo dentro de `vigilar`; null en pasada única → cada módulo hace get() como siempre).
let semaforoVivo = null;
const leerBuses = () => (semaforoVivo ? () => semaforoVivo.docs() : null);

async function vigilar({ minutos = 55, cadaMin = 2, escala = 1 } = {}) {
  const fin = Date.now() + minutos * 60000 * escala;
  // Las mismas 2 lecturas de siempre; de paso queda en memoria el historial de publicaciones.
  const docSgdc = (await db.doc('config/sgdc').get()).data();
  const docTaller = (await db.doc('taller/flota').get()).data();
  let ultSgdc = docSgdc?.datosReporte ?? null;
  let ultTaller = docTaller?.datos?.toMillis?.() ?? null;
  historialSgdc = docSgdc?.historialDatos ?? [];
  historialTaller = docTaller?.historialDatos ?? [];
  resumenTaller = docTaller?.resumen ?? null;
  hashTaller = docTaller?.historialHash ?? null;
  let sgdc = null; // última pasada del SGDC (cargas en memoria)
  let horaSync = 0;
  let tickHecho = null; // hora en que ya se hizo la pasada de las :40
  let fallosSeguidos = 0;
  let fallo = false;
  let revisoEnVivo = 0; // última revisión del patio y digiCAR en vivo
  const estadoCuadra = {}; // { t, firma }: última vuelta de Cuadra por cambios en Dhemax
  console.log(`Vigilando los Power BI cada ${cadaMin} min (SGDC: ${ultSgdc ?? '—'}).`);
  // Pedidos de la app (botones Actualizar y Iniciar turno): listeners de 3 documentos, 1 lectura por cambio.
  const cerrarPedidos = db
    ? await escucharPedidos(db, (nombre) => { atenderPedido(nombre); },
        { alError: (e, n) => console.warn(`No se pudo escuchar robot/${n}:`, e.message) })
    : () => {};
  // Dudas del turno que resuelve un supervisor (robot/pedidoDuda): 1 documento; el supervisor ya no escribe en turnos.
  let cerrarPedidoDuda = () => {};
  try {
    if (db) cerrarPedidoDuda = await escucharPedidoDuda(db);
  } catch (e) {
    console.warn('No se pudo escuchar robot/pedidoDuda:', e.message);
  }
  // Asistencia (Workera) a pedido de la app (robot/pedidoAsistencia, 1 documento) y a horas fijas (estadoAsistencia, sin lecturas).
  let cerrarPedidoAsistencia = () => {};
  const estadoAsistencia = {};
  try {
    if (db) cerrarPedidoAsistencia = await escucharPedidoAsistencia(db);
  } catch (e) {
    console.warn('No se pudo escuchar robot/pedidoAsistencia:', e.message);
  }
  // Semáforo en memoria: 1 listener (48 lecturas + 1 por cambio) en vez de get() de los 48 buses en cada revisión.
  try {
    semaforoVivo = db ? iniciarSemaforoVivo(db) : null;
  } catch (e) {
    console.warn('No se pudo escuchar el semáforo (se lee con get()):', e.message);
  }
  while (Date.now() < fin) {
    const t0 = Date.now();
    const h = horaChileAhora();
    const hizo = [];
    try {
      const hs = await horaDatosSgdc();
      if (hs != null && JSON.stringify(hs) !== JSON.stringify(ultSgdc)) {
        const r = await pasada({ hacerSgdc: true, hacerTaller: false });
        fallo = r.fallo || fallo;
        if (r.sgdc) {
          sgdc = r.sgdc;
          horaSync = Date.now();
          ultSgdc = hs;
          hizo.push(`SGDC nuevo (datos ${hs})`);
        }
      }
      const ht = await horaDatosTaller();
      if (ht && ht.getTime() !== ultTaller) {
        await sincronizarTaller(false);
        ultTaller = ht.getTime();
        fallo = (await corregirTaller()) || fallo;
        hizo.push(`taller nuevo (datos ${ht.toLocaleTimeString('es-CL', { timeZone: 'America/Santiago' })})`);
      }
      fallosSeguidos = 0;
    } catch (e) {
      fallosSeguidos++;
      console.warn(`[${h.texto}] No se pudo revisar el Power BI (${fallosSeguidos} seguidas):`, e.message);
      if (fallosSeguidos === 3) await anotarError(e, 'robot SGDC').catch(() => {});
    }
    // La pasada de las :40 (como el cron de siempre): cierre automático y corrección.
    if (h.minuto >= 40 && tickHecho !== h.clave) {
      tickHecho = h.clave;
      if (sgdc && Date.now() - horaSync < 25 * 60000 * escala) {
        fallo = (await cerrarSiFalta(sgdc)) || fallo;
        fallo = (await corregir(sgdc)) || fallo;
        fallo = (await proponer(sgdc.cargas)) || fallo;
        fallo = (await cuadra(sgdc)) || fallo;
        await cargaOffline(sgdc);
        hizo.push('pasada de las :40 (con el SGDC recién traído)');
      } else {
        const r = await pasada({ hacerSgdc: true, hacerTaller: true });
        fallo = r.fallo || fallo;
        if (r.sgdc) {
          sgdc = r.sgdc;
          horaSync = Date.now();
        }
        hizo.push('pasada de las :40 (SGDC y taller completos)');
      }
    }
    // Cuadra con cada carga nueva o terminada de Dhemax (~5 min), como máximo cada 15 min; usa el último SGDC en memoria.
    if (db && await cuadraEnVivo(sgdc, estadoCuadra)) hizo.push('Cuadra (cargas nuevas en Dhemax)');
    if (Date.now() - revisoEnVivo >= 4 * 60000 * escala) {
      revisoEnVivo = Date.now();
      try {
        const l = await revisarRobotsEnVivo();
        if (l.length) hizo.push(`lanzó ${l.join(' y ')}`);
      } catch (e) {
        console.warn(`[${h.texto}] No se pudo revisar los robots en vivo (patio, digiCAR, planillón):`, e.message);
      }
      if (await lanzarAsistenciaSiToca(estadoAsistencia, { cadaMin: 4 * escala })) hizo.push('lanzó asistencia (hora fija)');
      const txtSonda = await sondaPatio();
      if (txtSonda) hizo.push(txtSonda);
    }
    console.log(`[${h.texto}] ${hizo.length ? hizo.join(' · ') : 'sin datos nuevos'}`);
    const espera = cadaMin * 60000 * escala - (Date.now() - t0);
    if (Date.now() + espera >= fin) break;
    await new Promise((ok) => setTimeout(ok, Math.max(0, espera)));
  }
  cerrarPedidos();
  cerrarPedidoDuda();
  cerrarPedidoAsistencia();
  // La corrida termina con un corte de la sonda abierto: deja su última falla para que la siguiente lo acote bien.
  if (sondaSeg) await aplicarCorteSonda(sondaSeg.terminar(null, false)).catch(() => {});
  if (semaforoVivo) {
    semaforoVivo.detener();
    console.log(lineaSemaforoVivo(semaforoVivo.estadisticas()));
    semaforoVivo = null;
  }
  console.log('Vigilancia terminada.');
  return fallo;
}

/// Solo para las pruebas simuladas (no se usa en el robot).
export const _paraPruebas = { vigilar, usarDb: (x) => { db = x; }, minuto: (m) => { minutoForzado = m; } };

async function main() {
  const args = process.argv.slice(2);
  const probar = args.includes('--probar');
  const conValor = new Set(['--minutos']);
  const llave = args.find((a, i) => !a.startsWith('--') && !conValor.has(args[i - 1]));
  const solo = (x) => args.includes(`--solo-${x}`);
  const alguno = solo('sgdc') || solo('digicar') || solo('taller');
  const hacerSgdc = alguno ? solo('sgdc') : true;
  const hacerTaller = alguno ? solo('taller') : true;
  const hacerDigicar = alguno ? solo('digicar') : !args.includes('--sin-digicar');
  if (!probar) await conectarFirestore(llave);

  // --vigilar: ~55 min revisando los Power BI (workflow sgdc.yml); termina con error si algo falló.
  if (args.includes('--vigilar') && !probar) {
    const i = args.indexOf('--minutos');
    const minutos = i >= 0 ? Math.max(1, Math.min(58, Number(args[i + 1]) || 55)) : 55;
    if (await vigilar({ minutos })) process.exit(1);
    return;
  }

  let { fallo } = await pasada({ hacerSgdc, hacerTaller, probar });
  if (hacerDigicar) {
    try {
      const flota = await obtenerFlota();
      const { sincronizarDigicar, pedirCredencialesSiFaltan } = await import('./digicar_sync.mjs');
      if (probar) await pedirCredencialesSiFaltan();
      await sincronizarDigicar({ db: probar ? null : db, dbToken: db, probar, flota });
    } catch (e) {
      if (!e.soloAviso) fallo = true;
      console.error(e.soloAviso ? 'Aviso digiCAR:' : 'Falló digiCAR:', e.message);
      await anotarError(e, 'robot digiCAR').catch(() => {});
    }
  }
  if (fallo) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(async (e) => {
    console.error('Falló la sincronización:', e.message);
    try {
      await anotarError(e, 'robot');
    } catch (x) {
      console.error('Tampoco pude anotar el error en Firestore:', x.message);
    }
    process.exit(1);
  });
}
