// Trae el SoC real de los buses de Camilo Henríquez desde digiCAR (ThingsBoard)
// y lo deja en Firestore (colección "digicar", un documento por PPU).
//
// Los tokens de digiCAR NUNCA van en un archivo: se pasan por variables de entorno.
//   DIGICAR_REFRESH_TOKEN: el "refresh_token" de la sesión (dura 7 días y el robot lo renueva solo).
//   DIGICAR_TOKEN: el "jwt_token" (dura ~2 h; solo para probar).
//
// Probar en el PC (no sube nada, solo muestra):
//   read -s DIGICAR_REFRESH_TOKEN && export DIGICAR_REFRESH_TOKEN   (pega y Enter; no se ve)
//   node digicar_sync.mjs --probar
//
// Subir a Firestore:
//   node digicar_sync.mjs serviceAccount.json
//
// En GitHub Actions: secretos DIGICAR_TOKEN y FIREBASE_SERVICE_ACCOUNT.

import { readFileSync } from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { recorteSeguro } from './log_seguro.mjs';
import { Bitacora } from './bitacora.mjs';
import { SerieDigicar } from './digicar_serie.mjs';
import { leerFlota } from './flota_ppus.mjs';
import { compararPosiciones, crearLectorSinoptico, textoComparacion } from './digicar_sinoptico.mjs';
import { SeguimientoFallas, fallasActuales, resumenLog, evaluarOdometro, odoDelDia } from './digicar_fallas.mjs';
import { SeguimientoVueltas, resumenVueltasLog } from './digicar_vueltas.mjs';
import { autoPieAndinoGps, detectarApoyoSinoptico, autoPieAndinoRuta, autoQuitarOTGps, autoSanCarlosGps, nuevoEstado as nuevoEstadoSanCarlos } from './auto_san_carlos.mjs';
import { calcularTramos, crearSeguimiento } from './ruta_apoyo.mjs';
import { sinDesmentidos } from './ruta_sinoptico.mjs';
import { crearLectorPlanillon, rutaDelSinoptico, rutaFinal, ultimaSalida } from './ruta_planillon.mjs';
import {
  CLAVES_SERIE, CLAVES_ATRIBUTO, leerExtra, ubicarEnTerminal, aprenderGeocerca, kmRutas, campoBateria, saludDeBus, SeguimientoSalud,
} from './digicar_datos.mjs';
import { evaluarGpsPegado, puedeAvisarPegado, textoAvisoPegado } from './gps_pegado.mjs';
import { MAX_RECHAZOS_LOGIN, esRechazoLogin, guardarPausa, respetarPausa } from './pausa_login.mjs';

const BASE = 'https://visual.digicar.cl';
const AVISAR_VENCE_DIAS = 15;

const ppuClave = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const num = (v) => {
  const n = parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
};

const coord = (v) => {
  const n = parseFloat(String(v ?? ''));
  return Number.isFinite(n) && n !== 0 ? n : null;
};

/// Distancia en metros entre dos puntos.
function metros(a, b) {
  const R = 6371000;
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}


/// Lugares fijos donde puede estar un bus. tipo 'taller': todo bus ahí está en taller.
/// Se pueden agregar más en Firestore (config/lugares → lista: [{nombre, lat, lng, radio, tipo, permanenciaMin?}]).
/// `permanenciaMin` (10-12): minutos seguidos dentro del radio para que el bus quede "en" ese lugar (`aqui`, `salioDe`, viaje medido);
/// sin él basta una posición. Es para lugares por donde pasan otras rutas (ver `confirmarPermanencia`).
export const LUGARES = [
  { nombre: 'Taller Santa Cecilia', lat: -33.556244, lng: -70.576561, radio: 200, tipo: 'taller' },
  { nombre: 'Terminal San Carlos', lat: -33.589034870223834, lng: -70.54126717332171, radio: 300, tipo: 'terminal' },
  { nombre: 'Pie Andino', lat: -33.60321443100362, lng: -70.55378241397715, radio: 300, tipo: 'terminal' },
  // Metro Elisa Correa es el cabezal del F13c y el extremo del F09 (09-12): 'cabezal' para que salioDe + viaje medido sirvan al F13c que vuelve
  // (un F09 que sale de ahí no queda "volviendo": `noVuelveDelLugar` en la app). No da OT Pie Andino. Pasan también F13 normal (17–33 m) y F09:
  // solo cuenta si el bus espera >= 3 min (10-12).
  { nombre: 'Metro Elisa Correa', lat: -33.57156, lng: -70.583485, radio: 300, tipo: 'cabezal', permanenciaMin: 3 },
  // Plaza Puente Alto (antes 'Metro Pza. Puente Alto (F12)', 10-12): extremo del F12, pero por encima pasan F10, F13 y F12 (0–82 m).
  // tipo 'paso': lugar por donde pasan rutas, no destino (ni 'cabezal' ni 'taller' ni otro terminal); no da OT Pie Andino.
  { nombre: 'Plaza Puente Alto', lat: -33.609157, lng: -70.575086, radio: 300, tipo: 'paso', permanenciaMin: 3 },
  { nombre: 'Cabezal Juanita', lat: -33.63569611936604, lng: -70.61039566169755, radio: 300, tipo: 'cabezal' },
  { nombre: 'Cabezal Campo de Deportes / Suárez Mujica', lat: -33.46025965727631, lng: -70.60977773917172, radio: 300, tipo: 'cabezal' },
  { nombre: 'Cabezal Providencia / Suecia', lat: -33.42067646471946, lng: -70.60782290455984, radio: 300, tipo: 'cabezal' },
];

/// Nombres que tuvo un lugar fijo y siguen guardados en datos viejos (`aqui`, `salioDe`, `viajes` de digicar/flota): nombre viejo → actual.
/// Todo lo que se lee de Firestore pasa por `nombreLugar`. La app tiene la misma tabla (lib/data/digicar.dart, `nombreLugarActual`).
export const NOMBRES_ANTIGUOS = { 'Metro Pza. Puente Alto (F12)': 'Plaza Puente Alto' };
export const nombreLugar = (n) => (n == null ? n : NOMBRES_ANTIGUOS[n] ?? n);
/// ¿Es un cabezal (de donde parte el viaje de vuelta al terminal)? Por el `tipo` de LUGARES ('Metro Elisa Correa' lo es aunque no se llame
/// 'Cabezal …'); los lugares agregados en Firestore (config/lugares) se reconocen por llamarse 'Cabezal …'. Única definición en los robots:
/// la app tiene la misma lista en lib/data/digicar.dart (`esLugarCabezal`); mantener las dos iguales.
export function esCabezal(nombre) {
  const n = nombreLugar(nombre);
  if (!n) return false;
  const l = LUGARES.find((x) => x.nombre === n);
  return l ? l.tipo === 'cabezal' : /^cabezal\b/i.test(String(n));
}
const RADIO_CERCA = 800; // metros: "Cerca de …"

/// Dónde está "parado" el bus (un lugar fijo o el terminal), desde cuándo, y de dónde salió por última vez.
/// Si llega al terminal habiendo salido de un lugar fijo hace poco, ese viaje se suma al promedio.
///   aqui: 'Cabezal Juanita' | 'Terminal' | null;  aquiDesde: Timestamp
///   salioDe: { lugar, fecha }  (se mantiene 3 h o hasta llegar al terminal)
function permanencia(a, lugar, enTerminal, f, Timestamp, viajes, conPermanencia = new Set()) {
  const ahora = f.posTs ?? new Date();
  const aqui = lugar && !lugar.cerca ? lugar.nombre : enTerminal ? 'Terminal' : null;
  const aquiAntes = nombreLugar(a?.aqui ?? null); // datos viejos: nombre antiguo del lugar
  const aquiDesde = aqui && aquiAntes === aqui && a?.aquiDesde ? a.aquiDesde : aqui ? Timestamp.fromDate(ahora) : null;
  let salioDe = a?.salioDe ? { ...a.salioDe, lugar: nombreLugar(a.salioDe.lugar) } : null;
  // Acaba de dejar un lugar fijo (no el terminal): anotar la salida.
  if (aquiAntes && aquiAntes !== 'Terminal' && aquiAntes !== aqui) {
    salioDe = { lugar: aquiAntes, fecha: Timestamp.fromDate(ahora) };
  }
  // Acaba de llegar al terminal: si venía de un lugar fijo, medir el viaje.
  if (aqui === 'Terminal' && aquiAntes !== 'Terminal' && salioDe?.fecha?.toDate) {
    const min = (ahora - salioDe.fecha.toDate()) / 60000;
    if (min >= 3 && min <= 180) {
      const v = viajes[salioDe.lugar] ?? { min: 0, n: 0 };
      // Promedio que va olvidando de a poco los viajes viejos.
      const n = Math.min((v.n ?? 0) + 1, 30);
      // `v: 2` (10-12) marca el viaje medido con permanencia: así se distinguen de los viejos, contaminados por buses que solo pasaban.
      viajes[salioDe.lugar] = { min: Math.round(((v.min * (n - 1) + min) / n) * 10) / 10, n, ...(conPermanencia.has(salioDe.lugar) ? { v: 2 } : {}) };
      console.log(`digiCAR: viaje ${salioDe.lugar} → terminal: ${Math.round(min)} min.`);
    }
    salioDe = null;
  }
  const s0 = salioDe?.fecha?.toDate?.();
  if (s0 && ahora - s0 > 3 * 3600 * 1000) salioDe = null;
  return { aqui, aquiDesde, salioDe };
}

/// Viajes medidos limpios (`digicar/flota.viajes` = { lugar: { min, n, v? } }, sin fecha). Se descartan (parten de cero) las entradas de un lugar con
/// `permanenciaMin` que no traen `v: 2` (medidas cuando cualquier bus que pasaba contaba) y las claves con un nombre antiguo (no se migran).
/// La app no necesita filtrar: el robot reescribe `viajes` en cada pasada y esas entradas desaparecen en la primera. No muta la entrada.
export function limpiarViajes(viajes, lugares) {
  const conPermanencia = new Set(lugares.filter((l) => l.permanenciaMin).map((l) => l.nombre));
  const limpios = {};
  for (const [lugar, v] of Object.entries(viajes ?? {})) {
    if (Object.hasOwn(NOMBRES_ANTIGUOS, lugar)) continue;
    if (conPermanencia.has(lugar) && v?.v !== 2) continue;
    limpios[lugar] = v;
  }
  return limpios;
}

/// Lugar fijo donde está el bus ({...lugar, cerca: false}) o cerca del cual va ({..., cerca: true}).
function lugarDe(p, lugares, enCercaniaCH) {
  if (p.lat == null || p.lng == null) return null;
  for (const l of lugares) {
    const m = metros(l, p);
    if (m <= (l.radio ?? 200)) return { ...l, cerca: false, dist: Math.round(m) };
  }
  if (enCercaniaCH) return null; // cerca de Camilo Henríquez manda lo del terminal
  for (const l of lugares) {
    const m = metros(l, p);
    if (m <= RADIO_CERCA) return { ...l, cerca: true, dist: Math.round(m) };
  }
  return null;
}
const GRACIA_PERMANENCIA_MS = 150 * 1000; // un punto suelto fuera del radio (una pasada perdida) no reinicia la cuenta

/// Lugares con `permanenciaMin` (10-12): el bus solo queda "en" el lugar si estuvo dentro del radio esos minutos seguidos (por
/// posiciones válidas); si solo pasa, no queda ni `aqui`, ni `salioDe`, ni viaje medido al terminal. `lugar` = resultado de `lugarDe`;
/// `previo` = el bus en la pasada anterior (si ya estaba "en" el lugar, sigue confirmado); `posMs` = hora de la posición;
/// `memoria` = Map(ppu → { nombre, desde, ultima }) del proceso: **no se guarda en Firestore** (sin lecturas ni escrituras extra);
/// al reiniciar la corrida la cuenta parte de cero. Un punto fuera del radio la mantiene hasta GRACIA_PERMANENCIA_MS.
/// Devuelve el lugar (confirmado) o null: sin confirmar tampoco hay "cerca de" (cada F10/F13 que pasa lo mostraría). Lugares sin
/// `permanenciaMin` se devuelven tal cual.
export function confirmarPermanencia(lugar, ppu, previo, posMs, memoria) {
  const m = memoria.get(ppu);
  if (!lugar?.permanenciaMin) {
    // Fuera de todo lugar con permanencia: la cuenta sigue viva un rato (punto suelto) y luego se borra.
    if (m && posMs - m.ultima > GRACIA_PERMANENCIA_MS) memoria.delete(ppu);
    return lugar;
  }
  if (lugar.cerca) return null; // cerca de un lugar de paso no es información
  if (nombreLugar(previo?.aqui) === lugar.nombre) { // ya estaba aquí (confirmado antes): sigue
    memoria.delete(ppu);
    return lugar;
  }
  let c = m;
  if (!c || c.nombre !== lugar.nombre || posMs - c.ultima > GRACIA_PERMANENCIA_MS) c = { nombre: lugar.nombre, desde: posMs, ultima: posMs };
  c.ultima = Math.max(c.ultima, posMs);
  memoria.set(ppu, c);
  if (c.ultima - c.desde < lugar.permanenciaMin * 60000) return null;
  memoria.delete(ppu);
  return lugar;
}
const MIN_BUSES_TERMINAL = 10; // buses juntos para reconocer dónde está el terminal

/// El terminal es donde hay más buses de la flota juntos. Devuelve su centro, o null
/// si ahora no hay suficientes buses juntos (se sigue usando el centro guardado).
function buscarTerminal(buses) {
  const pts = buses.filter((b) => b.lat != null && b.lng != null);
  let mejor = null;
  for (const p of pts) {
    const cerca = pts.filter((q) => metros(p, q) <= 250);
    if (!mejor || cerca.length > mejor.length) mejor = cerca;
  }
  if (!mejor || mejor.length < MIN_BUSES_TERMINAL) return null;
  return {
    lat: mejor.reduce((s, b) => s + b.lat, 0) / mejor.length,
    lng: mejor.reduce((s, b) => s + b.lng, 0) / mejor.length,
    n: mejor.length,
  };
}

/// Fecha de vencimiento del token (va dentro del mismo token, no hay que preguntarla).
function venceToken(token) {
  try {
    const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return p.exp ? new Date(p.exp * 1000) : null;
  } catch {
    return null;
  }
}

const limpiar = (t) => String(t ?? '').trim().replace(/^Bearer\s+/i, '').replace(/^"|"$/g, '');

/// Consigue un token de acceso vigente.
/// - DIGICAR_TOKEN: token de sesión directo (dura ~2 h; sirve para probar).
/// - Si no, usa el "refresh token" (dura 7 días y se renueva solo cada vez que se usa):
///   se toma el más nuevo entre el secreto DIGICAR_REFRESH_TOKEN y el guardado en
///   Firestore (privado/digicar, que la app no puede leer), y se guarda el renovado.
async function obtenerToken(db) {
  // 1) Usuario y contraseña (lo normal en el robot): inicia sesión en cada pasada.
  const usuario = (process.env.DIGICAR_USUARIO ?? '').trim();
  const clave = process.env.DIGICAR_CLAVE ?? '';
  if (usuario && clave) {
    const r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ username: usuario, password: clave }),
    });
    if (r.status === 401) {
      const e = new Error('digiCAR respondió 401 al iniciar sesión: usuario o contraseña de digiCAR incorrectos (¿cambiaron la contraseña?)');
      e.rechazo = true; // credenciales rechazadas: cuenta para la pausa de 1 h
      throw e;
    }
    if (!r.ok) {
      const e = new Error(`digiCAR respondió ${r.status} al iniciar sesión: ${recorteSeguro(await r.text())}`);
      e.rechazo = esRechazoLogin(r.status);
      throw e;
    }
    const j = await r.json();
    if (!j.token) throw new Error('digiCAR no devolvió token al iniciar sesión');
    return { token: j.token, vence: null, fuente: 'usuario y contraseña' };
  }

  // 2) Token directo o refresh token (respaldo).
  const directo = limpiar(process.env.DIGICAR_TOKEN);
  if (directo) {
    const v = venceToken(directo);
    if (!v || v > new Date()) return { token: directo, vence: v, fuente: 'token directo' };
    console.log('digiCAR: el DIGICAR_TOKEN ya venció, pruebo con el refresh token.');
  }

  const candidatos = [];
  const deSecreto = limpiar(process.env.DIGICAR_REFRESH_TOKEN);
  if (deSecreto) candidatos.push(deSecreto);
  let ref = null;
  if (db) {
    ref = db.doc('privado/digicar');
    const d = await ref.get();
    if (d.exists && d.data().refreshToken) candidatos.push(d.data().refreshToken);
  }
  const vigentes = candidatos
    .map((t) => ({ t, v: venceToken(t) }))
    .filter((x) => !x.v || x.v > new Date())
    .sort((a, b) => (b.v?.getTime() ?? 0) - (a.v?.getTime() ?? 0));
  if (!vigentes.length) {
    if (!candidatos.length) return null;
    throw new Error('digiCAR: el refresh token venció (pasó más de 7 días sin renovarse)');
  }

  const r = await fetch(`${BASE}/api/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ refreshToken: vigentes[0].t }),
  });
  if (r.status === 401) throw new Error('digiCAR respondió 401 al renovar: el refresh token venció o lo anularon');
  if (!r.ok) throw new Error(`digiCAR respondió ${r.status} al renovar: ${recorteSeguro(await r.text())}`);
  const j = await r.json();
  if (!j.token) throw new Error('digiCAR no devolvió token al renovar');
  if (ref && j.refreshToken) {
    const { FieldValue, Timestamp } = await import('firebase-admin/firestore');
    const v = venceToken(j.refreshToken);
    await ref.set({
      refreshToken: j.refreshToken,
      vence: v ? Timestamp.fromDate(v) : null,
      renovado: FieldValue.serverTimestamp(),
    });
  }
  return { token: j.token, vence: venceToken(j.refreshToken ?? ''), fuente: 'refresh token' };
}

/// Todos los buses que el usuario ve en digiCAR, con su nombre y último SoC.
/// Con [ids] pide solo esos equipos (mucho más liviano: 48 en vez de ~658).
let extraOk = true; // si digiCAR rechaza las claves extra (400), se vuelve a las 4 de siempre
async function consultarDigicar(token, ids = null) {
  const filas = [];
  const ahoraMs = Date.now();
  for (let page = 0; page < 20; page++) {
    const r = await fetch(`${BASE}/api/entitiesQuery/find`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        entityFilter: ids
          ? { type: 'entityList', entityType: 'DEVICE', entityList: ids }
          : { type: 'entityType', resolveMultiple: true, entityType: 'DEVICE' },
        pageLink: {
          page,
          pageSize: 500,
          sortOrder: { key: { type: 'ENTITY_FIELD', key: 'name' }, direction: 'ASC' },
        },
        entityFields: [
          { type: 'ENTITY_FIELD', key: 'name' },
          { type: 'ENTITY_FIELD', key: 'label' },
        ],
        latestValues: [
          { type: 'TIME_SERIES', key: 'DigicarSoc' },
          { type: 'TIME_SERIES', key: 'DigicarOdometer' },
          { type: 'TIME_SERIES', key: 'PositionLatitude' },
          { type: 'TIME_SERIES', key: 'PositionLongitude' },
          // Datos extra en la MISMA consulta (sin llamadas por bus): ver digicar_datos.mjs.
          ...(extraOk ? CLAVES_SERIE.map((key) => ({ type: 'TIME_SERIES', key })) : []),
          ...(extraOk ? CLAVES_ATRIBUTO.map((key) => ({ type: 'SERVER_ATTRIBUTE', key })) : []),
        ],
      }),
    });
    if (r.status === 400 && extraOk) {
      extraOk = false;
      console.warn('digiCAR: rechazó las claves extra (400); sigo solo con SoC, odómetro y posición.');
      return consultarDigicar(token, ids);
    }
    if (r.status === 401) {
      throw Object.assign(new Error('digiCAR respondió 401: el token de digiCAR venció o lo anularon'), { status: 401 });
    }
    if (r.status === 403) {
      throw Object.assign(new Error('digiCAR respondió 403: el token de digiCAR no tiene permiso para ver los buses'), { status: 403 });
    }
    if (!r.ok) {
      throw Object.assign(new Error(`digiCAR respondió ${r.status}: ${recorteSeguro(await r.text())}`), { status: r.status });
    }
    const j = await r.json();
    for (const d of j.data ?? []) {
      const f = d.latest?.ENTITY_FIELD ?? {};
      const t = d.latest?.TIME_SERIES ?? {};
      filas.push({
        id: d.entityId?.id,
        nombre: f.name?.value ?? '',
        etiqueta: f.label?.value ?? '',
        soc: num(t.DigicarSoc?.value),
        socTs: t.DigicarSoc?.ts ? new Date(Number(t.DigicarSoc.ts)) : null,
        odometro: num(t.DigicarOdometer?.value),
        lat: coord(t.PositionLatitude?.value),
        lng: coord(t.PositionLongitude?.value),
        posTs: t.PositionLatitude?.ts ? new Date(Number(t.PositionLatitude.ts)) : null,
        ...leerExtra(t, d.latest?.SERVER_ATTRIBUTE ?? {}, ahoraMs),
      });
    }
    if (!j.hasNext) break;
  }
  return filas;
}

/// Encuentra la PPU del bus: puede venir en el nombre o en la etiqueta del equipo.
function ppuDe(fila, flota) {
  for (const texto of [fila.nombre, fila.etiqueta]) {
    const k = ppuClave(texto);
    if (flota.has(k)) return k;
    // por si el nombre trae algo más, ej. "SPBF-22 (Foton)"
    for (const p of flota) if (k.includes(p)) return p;
  }
  return null;
}

/// Pregunta en la terminal (la contraseña no se ve al escribir/pegar).
export function preguntar(texto, oculto = false) {
  return new Promise((ok) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (oculto) {
      rl._writeToOutput = (s) => {
        if (s.includes(texto)) rl.output.write(texto);
      };
    }
    rl.question(texto, (r) => {
      rl.close();
      if (oculto) process.stdout.write('\n');
      ok(r.trim());
    });
  });
}

/// Para probar en el PC: si no hay credenciales en el ambiente, las pide.
export async function pedirCredencialesSiFaltan() {
  if (process.env.DIGICAR_USUARIO && process.env.DIGICAR_CLAVE) return;
  if (process.env.DIGICAR_TOKEN || process.env.DIGICAR_REFRESH_TOKEN) return;
  if (!process.stdin.isTTY) return;
  process.env.DIGICAR_USUARIO = await preguntar('Usuario (correo) de digiCAR: ');
  process.env.DIGICAR_CLAVE = await preguntar('Contraseña de digiCAR (no se ve): ', true);
}

/// Lugares fijos (los de aquí + los agregados en Firestore: config/lugares).
async function leerLugares(db) {
  let extras = [];
  try {
    extras = (await db.doc('config/lugares').get()).data()?.lista ?? [];
  } catch (e) {
    console.warn('no se pudieron leer los lugares extra (config/lugares), se usan los fijos:', e.message);
  }
  return [...LUGARES, ...extras.filter((l) => l?.lat != null && l?.lng != null && l?.nombre)];
}

/// Trazados F10, F13, 114, 104, F09 y F12 (se bajan de red.cl una vez al día).
async function leerRutas(db, FieldValue) {
  try {
    const { cargarRutas } = await import('./rutas_red.mjs');
    return await cargarRutas(db, FieldValue);
  } catch (e) {
    console.warn('Rutas Red:', e.message);
    return null;
  }
}

/// Calcula el estado de cada bus comparando con la pasada anterior ([anterior] = lo último guardado
/// o, en el loop, la lectura anterior en memoria). Devuelve { buses, terminal, viajes }.
const avisosPegado = new Map(); // ppu → última vez que se avisó en el log (máx. 1 por hora)

/// Ruta previa para ubicarEnRuta: el recorrido de la pasada anterior o, si no iba en ruta (terminal, lugar fijo), la última ruta
/// F10/F13/114/104 de las últimas 12 h (la de F09/F12 no sirve: ubicarEnRuta no las decide por cercanía).
function previoDeRuta(bus, ahoraMs) {
  if (bus?.recorrido?.ruta) return bus.recorrido;
  const u = bus?.ultimaRuta;
  if (!u?.ruta || ['F09', 'F12'].includes(u.ruta) || !(u.hasta?.toMillis?.() > ahoraMs - 12 * 3600 * 1000)) return null;
  return { ruta: u.ruta, sentido: u.sentido };
}

export async function calcularBuses(mios, anterior, lugares, rutas, Timestamp, { ahoraMs = Date.now(), log = console.log, sinoptico = null, memoria = new Map() } = {}) {
  // Centro del terminal: se recalcula cuando hay hartos buses juntos; si no, se usa el guardado.
  let terminal = buscarTerminal(mios);
  if (!terminal) terminal = anterior.terminal ?? null;
  // Nombre de la geocerca del terminal, aprendido de los buses que digiCAR ve dentro de ella estando en el terminal.
  const geocercaTerminal = aprenderGeocerca(
    mios.map((f) => ({
      geoDentro: f.geoDentro, geoNombre: f.geoNombre, geoTs: f.geoTs,
      dist: terminal && f.lat != null && f.lng != null && !f.posInvalida ? metros(terminal, f) : null,
    })),
    anterior.geocercaTerminal ?? null, ahoraMs,
  );
  const buses = {};
  // Tiempos de viaje aprendidos de cada lugar al terminal: { 'Cabezal Juanita': { min, n } }.
  const viajes = limpiarViajes(structuredClone(anterior.viajes ?? {}), lugares);
  const conPermanencia = new Set(lugares.filter((l) => l.permanenciaMin).map((l) => l.nombre));
  const { ubicarEnRuta } = await import('./rutas_red.mjs');
  for (const f of mios) {
    if (f.soc == null) continue;
    // GPS pegado: posición vieja pero el odómetro sube. No se afirma dónde está (ver gps_pegado.mjs).
    const gp = evaluarGpsPegado({ posTs: f.posTs, odometro: f.odometro, anterior: anterior.buses?.[f.ppu], ahoraMs });
    if (gp.pegado && puedeAvisarPegado(avisosPegado, f.ppu, ahoraMs)) {
      log(textoAvisoPegado(f.ppu, ahoraMs - f.posTs.getTime(), gp.km));
    }
    // Posición no confiable: GPS pegado (el odómetro sube) o PositionValid false reciente.
    const noConfiable = gp.pegado || f.posInvalida === true;
    const tienePos = f.lat != null && f.lng != null && !noConfiable;
    const dist = terminal && tienePos ? Math.round(metros(terminal, f)) : null;
    const distPos = terminal && f.lat != null && f.lng != null ? Math.round(metros(terminal, f)) : null;
    // ¿En el terminal? Posición confiable manda; si no, la geocerca fresca de digiCAR (ver ubicarEnTerminal).
    const ub = ubicarEnTerminal({
      dist, distPos, noConfiable, geo: { dentro: f.geoDentro, nombre: f.geoNombre, ts: f.geoTs }, geocercaTerminal, ahoraMs,
    });
    const enTerminal = ub.enTerminal;
    // Lugar fijo; los de paso (permanenciaMin) solo cuentan tras esperar esos minutos (memoria del proceso).
    const lugar = noConfiable ? null
      : confirmarPermanencia(lugarDe(f, lugares, dist != null && dist <= 800), f.ppu, anterior.buses?.[f.ppu], f.posTs?.getTime() ?? ahoraMs, memoria);
    // Odómetro pegado (el bus anda y el odómetro no sube) y odómetro de la primera lectura del día (km de hoy).
    const prev = anterior.buses?.[f.ppu];
    const enRuta = tienePos && dist > RADIO_CERCA && !lugar;
    const od = evaluarOdometro({
      odometro: f.odometro, soc: f.soc, lat: f.lat, lng: f.lng, enTerminal, enRuta, anterior: prev, ahoraMs,
    });
    const tsOd = (v) => (v == null ? null : Timestamp.fromDate(new Date(v)));
    buses[f.ppu] = {
      ...odoDelDia({ odometro: f.odometro, anterior: prev, ahoraMs }),
      odoFecha: tsOd(od.odoFecha),
      odoSoc: od.odoSoc,
      odoAndaDesde: tsOd(od.odoAndaDesde),
      odoRef: od.odoRef, // odómetro de referencia con que quedó (un pegado solo cierra si avanza ≥ 0,5 km)
      odoPegado: od.pegado,
      soc: f.soc,
      fecha: f.socTs ? Timestamp.fromDate(f.socTs) : null,
      odometro: f.odometro,
      lat: f.lat,
      lng: f.lng,
      posFecha: f.posTs ? Timestamp.fromDate(f.posTs) : null,
      gpsPegado: gp.pegado,
      gpsPegadoDesde: gp.pegado ? Timestamp.fromDate(f.posTs) : null,
      gpsRefOdo: gp.refOdo, // odómetro en que se congeló la posición
      dist, // metros al terminal
      // -1 se acerca al terminal, 1 se aleja, 0 igual o sin dato (comparado con la pasada anterior)
      tendencia: (() => {
        const antes = anterior.buses?.[f.ppu]?.dist;
        if (dist == null || antes == null || Math.abs(dist - antes) < 50) return anterior.buses?.[f.ppu]?.tendencia ?? 0;
        return dist < antes ? -1 : 1;
      })(),
      enTerminal,
      // Datos extra de digiCAR: encendido, posición inválida, geocerca, consumo, km del día y batería.
      encendido: f.encendido ?? null,
      estadoVehiculo: f.estadoVehiculo ?? null,
      posInvalida: f.posInvalida === true,
      geoTerminal: ub.fuente === 'geocerca' ? ub.enTerminal === true : f.geoDentro === true && !!geocercaTerminal && f.geoNombre === geocercaTerminal,
      consumoKm: f.consumoKm ?? null,
      kmHoy: f.kmHoy ?? null,
      actividad: f.actividadMs != null ? Timestamp.fromDate(new Date(f.actividadMs)) : null,
      bat: (() => {
        const c = campoBateria(f, ahoraMs);
        return c ? { ...c, fecha: Timestamp.fromDate(new Date(c.fecha)) } : null;
      })(),
      // Última salida del terminal: hora y SoC con que se fue (para avisar si salió a ruta con poca carga).
      salida: (() => {
        const a = anterior.buses?.[f.ppu];
        const ahoraDentro = enTerminal;
        if (a?.enTerminal === true && ahoraDentro === false) {
          // El SoC solo sirve si el dato del digiCAR es reciente (el bus pudo haber cargado después).
          const socTs = f.socTs ?? a.fecha?.toDate?.() ?? null;
          const fresco = socTs && Date.now() - socTs < 30 * 60 * 1000;
          return { fecha: Timestamp.fromDate(f.posTs ?? new Date()), soc: fresco ? Math.max(a.soc ?? 0, f.soc ?? 0) || null : null };
        }
        const previa = a?.salida;
        const f0 = previa?.fecha?.toDate?.();
        return f0 && Date.now() - f0 < 6 * 3600 * 1000 ? previa : null;
      })(),
      // Con GPS pegado no se mide ningún viaje ni se anota salida de lugar: queda sin lugar.
      ...(noConfiable
        ? { aqui: null, aquiDesde: null, salioDe: null }
        : permanencia(anterior.buses?.[f.ppu], lugar, enTerminal, f, Timestamp, viajes, conPermanencia)),
      // En qué recorrido y sentido va, y cuántos km le faltan (solo en ruta: ni en el terminal ni en un lugar fijo).
      recorrido: noConfiable || enTerminal === true || (lugar && !lugar.cerca)
        ? null
        : ubicarEnRuta(rutas, f, anterior.buses?.[f.ppu], previoDeRuta(anterior.buses?.[f.ppu], ahoraMs)),
      lugar: lugar?.nombre ?? null,
      lugarTipo: lugar?.tipo ?? null,
      lugarCerca: lugar?.cerca ?? false,
      lugarDist: lugar?.dist ?? null,
      // -1 se acerca al lugar, 1 se aleja (comparado con la pasada anterior en el mismo lugar)
      lugarTendencia: (() => {
        const antes = anterior.buses?.[f.ppu];
        if (!lugar || antes?.lugar !== lugar.nombre || antes?.lugarDist == null) return 0;
        if (Math.abs(lugar.dist - antes.lugarDist) < 50) return antes.lugarTendencia ?? 0;
        return lugar.dist < antes.lugarDist ? -1 : 1;
      })(),
    };
  }
  // Última ruta recorrida (F10/F13/114/104 y sentido), para la ruta automática del semáforo: el recorrido se borra al entrar
  // al terminal, esta queda (12 h). `hasta` = última vez que se lo vio en esa ruta. Una lectura no confirmada (tramo compartido)
  // no cambia la que ya había (07-12). El planillón y F09/F12 la corrigen después (aplicarRutas). No cuenta para decidir si se
  // escribe: se guarda junto con lo demás.
  for (const [ppu, b] of Object.entries(buses)) {
    b.ultimaRuta = rutaFinal({ recorrido: b.recorrido, anterior: anterior.buses?.[ppu]?.ultimaRuta, sinop: rutaDelSinoptico(b, sinoptico, ppu), ahoraMs, hasta: () => Timestamp.now() });
  }
  return { buses, terminal, viajes, geocercaTerminal };
}

export async function sincronizarDigicar({ db, dbToken = null, probar = false, flota = null }) {
  const acceso = await obtenerToken(dbToken ?? db);
  if (!acceso) {
    console.log('digiCAR: sin credenciales (DIGICAR_USUARIO y DIGICAR_CLAVE), se omite.');
    return null;
  }
  const { token, fuente } = acceso;
  const vence = fuente === 'token directo' ? acceso.vence : null; // el refresh se renueva solo
  console.log(`digiCAR: usando ${fuente}.`);
  const filas = await consultarDigicar(token);
  const conSoc = filas.filter((f) => f.soc != null);
  console.log(`digiCAR: ${filas.length} buses visibles, ${conSoc.length} con SoC.` +
    (vence ? ` Token vence: ${vence.toLocaleDateString('es-CL', { timeZone: 'America/Santiago' })}` : ''));

  if (probar) {
    console.log('Ejemplos (nombre | etiqueta | SoC | hora):');
    const nuestros = filas.filter((f) => /^SR/.test(ppuClave(f.nombre)) || /^SR/.test(ppuClave(f.etiqueta)));
    for (const f of (nuestros.length ? nuestros : filas).slice(0, 12)) {
      console.log(`  ${f.nombre} | ${f.etiqueta} | ${f.soc ?? '-'}% | ` +
        `${f.socTs?.toLocaleString('es-CL', { timeZone: 'America/Santiago' }) ?? '-'}`);
    }
  }

  // Nuestra flota: las PPU del semáforo (o todas si se está probando sin Firestore).
  let mios = filas;
  if (flota) {
    mios = [];
    for (const f of filas) {
      const ppu = ppuDe(f, flota);
      if (ppu) mios.push({ ...f, ppu });
    }
    console.log(`digiCAR: ${mios.length} de ${flota.size} buses de Camilo Henríquez encontrados.`);
  }
  if (probar) {
    const t = buscarTerminal(flota ? mios : mios.filter((f) => /^SR/.test(ppuClave(f.nombre))));
    console.log(t
      ? `Terminal reconocido: ${t.n} buses juntos en ${t.lat.toFixed(5)}, ${t.lng.toFixed(5)} ` +
        `→ https://www.google.com/maps?q=${t.lat},${t.lng}`
      : 'Terminal: ahora no hay suficientes buses juntos para reconocerlo.');
  }
  if (probar || !db) return { vence, filas: mios };

  const { FieldValue, Timestamp } = await import('firebase-admin/firestore');
  const batch = db.batch();
  // Todos los buses van en UN solo documento (digicar/flota): 1 escritura por pasada.
  const refFlota = db.collection('digicar').doc('flota');
  const anterior = (await refFlota.get()).data() ?? {};
  const lugares = await leerLugares(db);
  const rutas = await leerRutas(db, FieldValue);
  const sinoptico = await crearLectorSinoptico(db)(); // nunca lanza; null si falta o está viejo
  const { buses, terminal, viajes, geocercaTerminal } = await calcularBuses(mios, anterior, lugares, rutas, Timestamp, { sinoptico });
  const n = Object.keys(buses).length;
  batch.set(refFlota, {
    buses, terminal, viajes, geocercaTerminal, rutasKm: kmRutas(rutas), ...(sinoptico ? { sinoptico } : {}),
    actualizado: FieldValue.serverTimestamp(),
  });
  if (terminal) {
    const dentro = Object.values(buses).filter((b) => b.enTerminal).length;
    console.log(`digiCAR: ${dentro} buses en el terminal y ${n - dentro} fuera ` +
      `(centro ${terminal.lat.toFixed(5)}, ${terminal.lng.toFixed(5)}).`);
  } else {
    console.log('digiCAR: todavía no se reconoce dónde está el terminal (faltan buses juntos).');
  }
  batch.set(db.doc('config/digicar'), {
    ultimaSync: FieldValue.serverTimestamp(),
    buses: mios.length,
    tokenVence: vence ? Timestamp.fromDate(vence) : null,
  }, { merge: true });
  await batch.commit();
  console.log(`digiCAR: SoC de ${n} buses guardado en Firestore.`);

  if (vence && vence - Date.now() > 86400000) {
    const dias = Math.floor((vence - Date.now()) / 86400000);
    if (dias <= AVISAR_VENCE_DIAS) {
      const e = new Error(`El token de digiCAR vence en ${dias} días ` +
        `(${vence.toLocaleDateString('es-CL', { timeZone: 'America/Santiago' })}).`);
      e.soloAviso = true;
      throw e;
    }
  }
  return { vence, filas: mios };
}

// ---------------------------------------------------------------- En vivo (loop)
// Lee digiCAR cada 60 s (cada bus manda dato nuevo ~1 vez por minuto) durante ~55 min (todo el día, sin ventana), y decide cuándo escribir digicar/flota (cada escritura = 1 lectura
// por celular con la app abierta):
//   - al tiro (máx. 1 por minuto) si un bus entra/sale del terminal, llega/sale de un lugar fijo
//     o cambia de recorrido/sentido;
//   - si solo cambian SoC, posición o km que faltan: cada 3 min;
//   - control cada 5 min aunque no cambie nada.
// config/digicar (barra de datos de la app) se escribe cada 5 min.

const DC_IMPORTANTE_MS = 60 * 1000;
const DC_MENOR_MS = 3 * 60 * 1000;
const DC_CONTROL_MS = 5 * 60 * 1000;
const DC_CONFIG_MS = 5 * 60 * 1000;
const DC_MAX_FALLOS_LOGIN = 3;
const DC_MAX_FALLOS_LECTURA = 10;

/// digiCAR corre 24/7 (decisión del usuario, 04-12): siempre está "en horario". Solo el patio sigue con su ventana de turno.
export function enHorario() {
  return true;
}

const horaChile = (d = new Date()) => d.toLocaleTimeString('es-CL', { timeZone: 'America/Santiago', hour12: false });
const ms = (t) => (t?.toMillis ? t.toMillis() : null);

/// Lo importante de cada bus: terminal, lugar fijo, salidas y recorrido.
function firmaImportante(buses) {
  const r = {};
  for (const [ppu, b] of Object.entries(buses ?? {})) {
    r[ppu] = [b.enTerminal, b.aqui, b.lugar, b.lugarCerca, ms(b.salida?.fecha), b.salioDe?.lugar,
      b.recorrido?.ruta, b.recorrido?.sentido, b.gpsPegado === true].join('|');
  }
  return r;
}
/// Lo menor: SoC, posición (~100 m) y km que faltan.
const firmaMenor = (buses) => JSON.stringify(Object.entries(buses ?? {}).map(([ppu, b]) => [ppu, b.soc,
  b.lat == null ? null : Math.round(b.lat * 1000), b.lng == null ? null : Math.round(b.lng * 1000), b.recorrido?.faltaKm]));

/// "SRPK10 salió del terminal, SRRY13 llegó a Cabezal Juanita" (respecto a lo último escrito).
function describirCambios(antes, ahora, buses) {
  const l = [];
  for (const [ppu, f] of Object.entries(ahora)) {
    if (antes[ppu] === f) continue;
    const [t0, aqui0] = (antes[ppu] ?? '').split('|');
    const [t1, aqui1] = f.split('|');
    if (f.split('|')[8] === 'true' && (antes[ppu] ?? '').split('|')[8] !== 'true') l.push(`${ppu} GPS sin actualizar, se mueve`);
    else if (t0 !== t1 && t1 === 'true') l.push(`${ppu} llegó al terminal`);
    else if (t0 !== t1 && t1 === 'false') l.push(`${ppu} salió del terminal`);
    else if (aqui0 !== aqui1 && aqui1) l.push(`${ppu} en ${aqui1}`);
    else if (aqui0 !== aqui1 && aqui0) l.push(`${ppu} salió de ${aqui0}`);
    else if (buses[ppu]?.recorrido) l.push(`${ppu} ${buses[ppu].recorrido.ruta} ${buses[ppu].recorrido.sentido}`);
    else l.push(`${ppu} cambió`);
  }
  return l.length > 6 ? [...l.slice(0, 6), `y ${l.length - 6} más`] : l;
}

/**
 * digiCAR en vivo: lee cada [cada] s y escribe solo cuando hace falta (ver arriba).
 * @param escala solo para pruebas: acelera todos los tiempos.
 */
export async function correrDigicarEnVivo({
  db, flota = null, cada = 60, minutos = 55, respetarHorario = true, escala = 1,
} = {}) {
  const T = {
    cada: cada * 1000 * escala, imp: DC_IMPORTANTE_MS * escala, menor: DC_MENOR_MS * escala,
    control: DC_CONTROL_MS * escala, config: DC_CONFIG_MS * escala, min: 60000 * escala,
  };
  const inicio = Date.now();
  let finMs = inicio + minutos * T.min;

  const { FieldValue, Timestamp } = await import('firebase-admin/firestore');
  // Si rechazaron el login 3 veces seguidas, hay 1 h de pausa: espera dentro de la corrida y no intenta.
  if (await respetarPausa(db, 'digicar', finMs)) return;
  flota ??= await leerFlota(db);
  const refFlota = db.collection('digicar').doc('flota');
  // Lo último guardado (una lectura por corrida); después la pasada anterior queda en memoria.
  const guardado = (await refFlota.get()).data() ?? {};
  let anterior = guardado;
  const lugares = await leerLugares(db);
  const rutas = await leerRutas(db, FieldValue);
  // F09/F12 (apoyo a Pie Andino): tramos exclusivos calculados una vez por corrida; el avance de cada bus queda en memoria.
  let apoyo = crearSeguimiento([]);
  try {
    const tramosApoyo = calcularTramos(rutas);
    apoyo = crearSeguimiento(tramosApoyo, rutas);
    console.log(`F09/F12: ${tramosApoyo.length} tramos exclusivos (>= 1 km).`);
  } catch (e) {
    console.warn('F09/F12: no se pudieron calcular los tramos exclusivos:', e.message);
  }
  let apoyoAvisado = false;
  const leerPlanillon = crearLectorPlanillon(db); // planillon/hoy con caché de 10 min (ruta por planillón)
  const leerSinoptico = crearLectorSinoptico(db); // sinoptico/flota con caché de 3 min (campo `sinoptico` de digicar/flota)

  let ultimaComparacion = 0; // medición posición digiCAR vs Sinóptico: máx. 1 línea de log cada 15 min
  let firmaImpEscrita = firmaImportante(guardado.buses);
  let firmaMenEscrita = firmaMenor(guardado.buses);
  let ultimaEscritura = ms(guardado.actualizado) ?? 0;
  let ultimaConfig = 0;
  let escrituras = 0;

  let token = null;
  let ids = null; // ids de nuestros buses en digiCAR, si se puede pedir solo esos
  let probadoLista = false;
  let fallosLogin = 0;
  let rechazosLogin = 0; // rechazos de credenciales seguidos (pausa de 1 h al tercero)
  let fallosLectura = 0;
  let n = 0;
  // Bitácora del turno (privado/bitacora_*_digicar): 1 lectura aquí y escrituras agrupadas cada 5 min.
  const bitacora = new Bitacora({ db, tipo: 'digicar', anotarError: (e) => anotarErrorDigicar(db, e), escala });
  await bitacora.iniciar();
  // Serie de posición/odómetro del turno (digicarSerie/<turno>): 1 lectura por corrida, ~4 escrituras/h (ver digicar_serie.mjs).
  const serie = new SerieDigicar({ db, FieldValue });
  await serie.iniciar(Date.now());
  // Registro de fallas (digicar/fallas): 1 lectura del registro y 1 del reporte de taller por corrida.
  const fallas = await iniciarFallas(db);
  // Vueltas (digicar/vueltas): 1 lectura por corrida; se escribe al cerrar vueltas (agrupado, máx. 1 cada 5 min).
  const vueltas = await iniciarVueltas(db);
  const estadoSanCarlos = nuevoEstadoSanCarlos(); // OT San Carlos por GPS: qué llegadas ya se procesaron
  const estadoVuelta = nuevoEstadoSanCarlos(); // quitar OT al volver a CH (>= 5 min en el terminal)
  const memoriaLugares = new Map(); // permanencia en lugares de paso (confirmarPermanencia): solo en memoria
  const estadoPieAndino = nuevoEstadoSanCarlos(); // OT Pie Andino (GPS, F09/F12 y Sinóptico): qué llegadas y tramos ya se procesaron
  estadoPieAndino.sinop = new Map(); // racha del Sinóptico en apoyo por bus (2 lecturas distintas >= 3 min)
  // Salud de la batería y pastillas (digicar/salud): 1 lectura por corrida; se escribe como mucho 1 vez por hora.
  const salud = await iniciarSalud(db);
  let pasadaAnteriorMs = ms(guardado.actualizado) ?? 0; // hora de la pasada de `anterior` (para no medir con datos viejos)

  while (true) {
    const t0 = Date.now();
    n++;
    try {
      if (!token) {
        try {
          const acceso = await obtenerToken(db);
          if (!acceso) throw new Error('digiCAR: sin credenciales (DIGICAR_USUARIO y DIGICAR_CLAVE)');
          token = acceso.token; // dura ~2 h: se reusa entre lecturas
          fallosLogin = 0;
          rechazosLogin = 0;
        } catch (e) {
          fallosLogin++;
          if (e.rechazo) rechazosLogin++;
          e.login = true;
          throw e;
        }
      }
      let filas;
      const t1 = Date.now();
      try {
        filas = await consultarDigicar(token, ids);
      } catch (e) {
        if (e.status === 401) {
          token = null;
          e.vencido = true;
        } else if (ids && e.status) {
          // digiCAR respondió con error: puede que no acepte la lista. Una falla de red no cuenta.
          console.log(`[${horaChile()}] digiCAR: falló la consulta solo de nuestros buses (${e.status}); vuelvo a la completa.`);
          ids = null;
        }
        throw e;
      }
      const demora = Date.now() - t1;
      fallosLectura = 0;
      const mios = [];
      for (const f of filas) {
        const ppu = ppuDe(f, flota);
        if (ppu) mios.push({ ...f, ppu });
      }
      // Primera lectura: ¿se puede pedir solo nuestros buses? (mucho más liviano para digiCAR)
      if (!probadoLista) {
        probadoLista = true;
        const lista = mios.map((f) => f.id).filter(Boolean);
        try {
          const r = await consultarDigicar(token, lista);
          if (r.length === lista.length) {
            ids = lista;
            console.log(`digiCAR: se piden solo nuestros ${lista.length} buses (en vez de ${filas.length}).`);
          } else {
            console.log(`digiCAR: pedir solo los nuestros trajo ${r.length} de ${lista.length}; sigo con la consulta completa.`);
          }
        } catch (e) {
          console.log(`digiCAR: no se puede pedir solo los nuestros (${e.message}); sigo con la consulta completa.`);
        }
      }

      const previos = Date.now() - pasadaAnteriorMs <= 15 * 60 * 1000 ? anterior.buses : {};
      const antesBuses = anterior.buses; // para la ruta final: lo guardado antes de esta pasada
      const sinopticoRuta = await leerSinoptico(Date.now()); // caché de 3 min (misma que al escribir), nunca lanza
      const { buses, terminal, viajes, geocercaTerminal } = await calcularBuses(mios, anterior, lugares, rutas, Timestamp, { sinoptico: sinopticoRuta, memoria: memoriaLugares });
      anterior = { buses, terminal, viajes, geocercaTerminal };
      const ahoraMs = Date.now();
      if (ahoraMs - ultimaComparacion >= 15 * 60 * 1000) { // solo log, con el doc de la caché (sin lectura extra)
        try {
          const r = compararPosiciones(mios.filter((f) => !f.posInvalida), leerSinoptico.ultimoDoc(), ahoraMs);
          if (r) {
            console.log(textoComparacion(r));
            ultimaComparacion = ahoraMs;
          }
        } catch { /* nunca tumba la pasada */ }
      }
      pasadaAnteriorMs = ahoraMs;
      // F09/F12 (>= 1 km exclusivos; no si el Sinóptico dice servicio real) y planillón con salida real <= 3 h corrigen la ruta (ruta_planillon.mjs); antes de las vueltas.
      let detectados = [];
      try {
        // Un bus que el Sinóptico fresco tiene en F10/F13/114/104 no es apoyo aunque recorra calles de F09/F12 (10-12).
        detectados = sinDesmentidos(apoyo.registrar(buses, ahoraMs), buses, sinopticoRuta);
        const planillon = await leerPlanillon(ahoraMs); // caché de 10 min, nunca lanza
        for (const [ppu, b] of Object.entries(buses)) {
          b.ultimaRuta = rutaFinal({
            recorrido: b.recorrido, anterior: antesBuses?.[ppu]?.ultimaRuta, salida: ultimaSalida(planillon, ppu, ahoraMs),
            sinop: rutaDelSinoptico(b, sinopticoRuta, ppu),
            apoyo: apoyo.actual(ppu), ahoraMs, hasta: () => Timestamp.now(),
          });
        }
      } catch (e) {
        if (!apoyoAvisado) console.warn('F09/F12 / planillón: falló el seguimiento de ruta:', e.message);
        apoyoAvisado = true;
      }
      await pasadaVueltas({ db, vueltas, buses, previos, ahoraMs, FieldValue }); // nunca lanza
      // OT San Carlos si lleva >= 10 min en el Terminal San Carlos; sin lecturas si no hay candidato; nunca lanza
      await autoSanCarlosGps(db, buses, { ahora: new Date(ahoraMs), estado: estadoSanCarlos });
      // OT Pie Andino: >= 10 min en el lugar, o F09/F12 por >= 1 km seguido en tramos exclusivos; nunca lanza
      await autoPieAndinoGps(db, buses, { ahora: new Date(ahoraMs), estado: estadoPieAndino });
      await autoQuitarOTGps(db, buses, { ahora: new Date(ahoraMs), estado: estadoVuelta }); // >= 5 min en CH con OT San Carlos/Pie Andino; nunca lanza
      try {
        const porSinoptico = detectarApoyoSinoptico(sinopticoRuta, buses, { ahoraMs, memoria: estadoPieAndino.sinop }); // sin lecturas nuevas
        await autoPieAndinoRuta(db, [...detectados, ...porSinoptico], { ahora: new Date(ahoraMs), estado: estadoPieAndino }); // reintenta también las pendientes (sin lecturas si no hay)
      } catch (e) {
        console.warn('F09/F12: falló la OT Pie Andino:', e.message);
      }
      await bitacora.registrar(buses, ahoraMs); // nunca lanza
      serie.registrar(buses, ahoraMs);
      await serie.guardar(ahoraMs); // nunca lanza
      await pasadaFallas({ db, fallas, flota, mios, buses, ahoraMs, FieldValue }); // nunca lanza
      await pasadaSalud({ db, salud, mios, ahoraMs, FieldValue }); // nunca lanza
      const fImp = firmaImportante(buses);
      const fMen = firmaMenor(buses);
      const cambioImp = JSON.stringify(fImp) !== JSON.stringify(firmaImpEscrita);
      const cambioMen = fMen !== firmaMenEscrita;
      const desde = ahoraMs - ultimaEscritura;
      let motivo = null;
      let espera = '';
      if (cambioImp && desde >= T.imp) motivo = describirCambios(firmaImpEscrita, fImp, buses).join(', ');
      else if (cambioImp) espera = 'cambio importante, espera 1 min desde la última';
      else if (cambioMen && desde >= T.menor) motivo = 'SoC / posición';
      else if (desde >= T.control) motivo = 'control (sin cambios)';
      else espera = cambioMen ? `SoC/posición cambió, espera ${Math.ceil((T.menor - desde) / 1000 / escala)} s` : 'sin cambios';

      const dentro = Object.values(buses).filter((b) => b.enTerminal).length;
      const resumen = `${mios.length} buses, ${dentro} en terminal · consulta ${demora} ms`;
      if (motivo) {
        const sinoptico = await leerSinoptico(ahoraMs); // caché de 3 min (la misma de la ruta), nunca lanza
        await refFlota.set({
          buses, terminal, viajes, geocercaTerminal, rutasKm: kmRutas(rutas), ...(sinoptico ? { sinoptico } : {}),
          actualizado: FieldValue.serverTimestamp(),
        });
        escrituras++;
        ultimaEscritura = ahoraMs;
        firmaImpEscrita = fImp;
        firmaMenEscrita = fMen;
        console.log(`[${horaChile()}] ${resumen} · ESCRIBIÓ #${escrituras} (${motivo})`);
      } else {
        console.log(`[${horaChile()}] ${resumen} · no escribe (${espera})`);
      }
      if (ahoraMs - ultimaConfig >= T.config) {
        await db.doc('config/digicar').set({
          ultimaSync: FieldValue.serverTimestamp(), buses: mios.length, tokenVence: null,
        }, { merge: true });
        ultimaConfig = ahoraMs;
      }
    } catch (e) {
      let fatal;
      if (e.login) {
        console.warn(`[${horaChile()}] digiCAR: falló el inicio de sesión (${fallosLogin}/${DC_MAX_FALLOS_LOGIN}):`, e.message);
        fatal = fallosLogin >= DC_MAX_FALLOS_LOGIN;
        if (fatal && rechazosLogin >= MAX_RECHAZOS_LOGIN) {
          await guardarPausa(db, 'digicar', { Timestamp, FieldValue }).catch((e) => console.warn('no se pudo guardar la pausa:', e.message));
          console.error('digiCAR: rechazaron el login 3 veces; pausa de 1 h (no se vuelve a intentar antes).');
        }
      } else {
        fallosLectura++;
        console.warn(`[${horaChile()}] digiCAR: ${e.vencido ? 'el token venció' : 'falló la lectura'} ` +
          `(${fallosLectura}/${DC_MAX_FALLOS_LECTURA}):`, e.message);
        fatal = fallosLectura >= DC_MAX_FALLOS_LECTURA;
      }
      if (fatal) {
        await bitacora.flush(Date.now(), true);
        await serie.guardar(Date.now(), true);
        await guardarVueltasAlFinal(db, vueltas, FieldValue);
        throw e;
      }
      if (e.vencido && fallosLectura === 1) continue; // vuelve a entrar al tiro
    }
    if (Date.now() + T.cada > finMs) break;
    await new Promise((r) => setTimeout(r, Math.max(0, T.cada - (Date.now() - t0))));
  }
  await bitacora.flush(Date.now(), true);
  await serie.guardar(Date.now(), true);
  await guardarVueltasAlFinal(db, vueltas, FieldValue);
  const dur = Math.round((Date.now() - inicio) / T.min);
  console.log(`digiCAR: fin de la corrida · ${n} lecturas en ${dur} min · ${escrituras} escrituras.`);
}

/// Seguimiento de fallas de digiCAR: lee el registro guardado y los buses del reporte de taller (1 vez por corrida).
async function iniciarFallas(db) {
  try {
    const reg = (await db.doc('digicar/fallas').get()).data() ?? {};
    const taller = (await db.doc('taller/flota').get()).data()?.buses ?? {};
    return {
      seguimiento: new SeguimientoFallas({ registro: reg, ultimaEscrituraMs: ms(reg.act) ?? 0 }),
      taller: new Set(Object.keys(taller).map(ppuClave)),
    };
  } catch (e) {
    console.warn('digiCAR: no se pudo leer el registro de fallas:', e.message);
    return null;
  }
}

/// Salud (digicar/salud): lee el documento una vez por corrida para no repetir la escritura de la hora.
async function iniciarSalud(db) {
  try {
    const doc = (await db.doc('digicar/salud').get()).data() ?? null;
    return new SeguimientoSalud({ doc, ultimaEscrituraMs: ms(doc?.act) ?? 0 });
  } catch (e) {
    console.warn('digiCAR: no se pudo leer digicar/salud:', e.message);
    return null;
  }
}

/// Una pasada de salud: junta SoH, celdas y pastillas de cada bus. Nunca rompe la sincronización.
async function pasadaSalud({ db, salud, mios, ahoraMs, FieldValue }) {
  if (!salud) return;
  try {
    const buses = {};
    for (const f of mios) {
      const s = saludDeBus(f);
      if (s) buses[f.ppu] = { ...s, act: f.actividadMs ?? null };
    }
    const r = salud.evaluar(buses, ahoraMs);
    if (r.escribir) {
      await db.doc('digicar/salud').set({ ...r.doc, act: FieldValue.serverTimestamp() });
      console.log(`digiCAR: salud de ${Object.keys(buses).length} buses guardada (1 por hora).`);
    }
  } catch (e) {
    console.warn('digiCAR: falló el registro de salud:', e.message);
  }
}

/// Medición de vueltas: lee digicar/vueltas (con las vueltas abiertas de la corrida anterior).
async function iniciarVueltas(db) {
  try {
    const doc = (await db.doc('digicar/vueltas').get()).data() ?? null;
    return new SeguimientoVueltas({ doc, ultimaEscrituraMs: ms(doc?.act) ?? 0 });
  } catch (e) {
    console.warn('digiCAR: no se pudo leer digicar/vueltas:', e.message);
    return null;
  }
}

async function pasadaVueltas({ db, vueltas, buses, previos, ahoraMs, FieldValue }) {
  if (!vueltas) return;
  try {
    const r = vueltas.evaluar(buses, previos, ahoraMs);
    if (r.cerradas) console.log(resumenVueltasLog(r.porRuta));
    if (r.escribir) await db.doc('digicar/vueltas').set({ ...r.doc, act: FieldValue.serverTimestamp() });
  } catch (e) {
    console.warn('digiCAR: falló la medición de vueltas:', e.message);
  }
}

/// Al terminar la corrida deja guardadas las vueltas abiertas (se retoman en la siguiente).
async function guardarVueltasAlFinal(db, vueltas, FieldValue) {
  if (!vueltas) return;
  try {
    const r = vueltas.alFinal(Date.now());
    if (r.escribir) await db.doc('digicar/vueltas').set({ ...r.doc, act: FieldValue.serverTimestamp() });
  } catch (e) {
    console.warn('digiCAR: no se pudieron guardar las vueltas abiertas:', e.message);
  }
}

/// Una pasada del registro de fallas. Nunca rompe la sincronización.
async function pasadaFallas({ db, fallas, flota, mios, buses, ahoraMs, FieldValue }) {
  if (!fallas) return;
  try {
    const filas = new Map(mios.map((f) => [f.ppu, f]));
    const enLugarTaller = new Set(Object.entries(buses).filter(([, b]) => b.lugarTipo === 'taller').map(([p]) => p));
    const abiertas = fallas.seguimiento.registro.abiertas;
    const actuales = fallasActuales({ flota, filas, buses, taller: fallas.taller, enLugarTaller, abiertas, ahoraMs });
    const { escribir, registro } = fallas.seguimiento.evaluar(actuales, ahoraMs);
    const linea = resumenLog(actuales);
    if (linea !== fallas.ultimaLinea) console.log(linea); // al empezar y cuando cambia (no una por minuto)
    fallas.ultimaLinea = linea;
    if (escribir) await db.doc('digicar/fallas').set({ ...registro, act: FieldValue.serverTimestamp() });
  } catch (e) {
    console.warn('digiCAR: falló el registro de fallas:', e.message);
  }
}

async function anotarErrorDigicar(db, e) {
  if (!db) return;
  const { FieldValue } = await import('firebase-admin/firestore');
  const dia = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }).replace(/-/g, '');
  const mensaje = String(e?.message ?? e).slice(0, 1500);
  let h = 0x811c9dc5;
  for (const c of mensaje.split('\n')[0]) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  await db.collection('errores').doc(`${dia}_robot_${h.toString(16)}`).set({
    origen: 'robot digiCAR', donde: 'GitHub Actions · sgdc-robot', mensaje,
    stack: String(e?.stack ?? '').slice(0, 4000), plataforma: 'GitHub',
    ultima: FieldValue.serverTimestamp(), ultimoUsuario: 'robot',
    usuarios: FieldValue.arrayUnion('robot'), veces: FieldValue.increment(1), resuelto: false,
  }, { merge: true }).catch(() => {});
}

// ---------------------------------------------------------------- Uso directo
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const probar = args.includes('--probar');
  const conValor = new Set(['--cada', '--minutos']);
  const llave = args.find((a, i) => !a.startsWith('--') && !conValor.has(args[i - 1]));
  const valor = (k) => {
    const i = args.indexOf(k);
    return i >= 0 ? Number(args[i + 1]) : NaN;
  };
  // --loop: digiCAR en vivo (workflow digicar.yml). Necesita Firestore (no se usa con --probar).
  if (args.includes('--loop')) {
    (async () => {
      const siempre = args.includes('--siempre');
      if (!siempre && !enHorario()) {
        console.log(`digiCAR: fuera de horario (${horaChile()}): no se lee nada.`);
        return;
      }
      await pedirCredencialesSiFaltan();
      const admin = (await import('firebase-admin')).default;
      const cred = process.env.FIREBASE_SERVICE_ACCOUNT
        ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
        : JSON.parse(readFileSync(llave ?? 'serviceAccount.json', 'utf8'));
      admin.initializeApp({ credential: admin.credential.cert(cred) });
      const db = admin.firestore();
      try {
        await correrDigicarEnVivo({
          db,
          cada: Math.max(20, valor('--cada') || 60),
          minutos: Math.max(1, Math.min(58, valor('--minutos') || 55)),
          respetarHorario: !siempre,
        });
      } catch (e) {
        console.error('Falló digiCAR:', e.message);
        await anotarErrorDigicar(db, e);
        process.exit(1);
      }
    })();
  } else (async () => {
    let db = null;
    let admin = null;
    let flota = null;
    if (!probar || llave) {
      admin = (await import('firebase-admin')).default;
      const cred = process.env.FIREBASE_SERVICE_ACCOUNT
        ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
        : JSON.parse(readFileSync(llave ?? 'serviceAccount.json', 'utf8'));
      admin.initializeApp({ credential: admin.credential.cert(cred) });
      db = admin.firestore();
      flota = await leerFlota(db);
    }
    await sincronizarDigicar({ db: probar ? null : db, dbToken: db, probar, flota });
  })().catch((e) => {
    console.error('Falló digiCAR:', e.message);
    process.exit(1);
  });
}
