// Sinóptico de SONDA → Firestore (sinoptico/flota): estado de NUESTROS buses (los del semáforo) según el Sinóptico.
// MEDICIÓN: por ahora nadie lo lee (como dhemax/hoy al principio). Solo lectura (ver sinoptico_api.mjs: lista cerrada,
// sin campos mot_* del conductor). El plan del Sinóptico viene vacío (busNoPlanificado=1 en todos): no hay atrasos.
//
// Variables: SNPTC_USUARIO, SNPTC_CLAVE (secretos en GitHub), FIREBASE_SERVICE_ACCOUNT, SNPTC_BASE (opcional).
// El log es PÚBLICO: solo conteos y estados, nunca patentes, coordenadas, nombres ni la URL.
//
//   node sinoptico_sync.mjs --loop --cada 180      (workflow sinoptico.yml, ~55 min y se encadena)
//   node sinoptico_sync.mjs                        una pasada suelta
//   node sinoptico_sync.mjs --probar               no escribe en Firestore, solo log
//
// Cada pasada: 1 GetBusesEnTerminal + 1 GetDetalleBusesXOperador (~366 buses), filtrados a nuestras PPU; después, en serie,
// 1 GetWhereIsTheBus por cada bus nuestro FUERA de CH que transmite (sinTxMin < 15): `ruta` = { serv, sent, km, largo, ubic }
// (sent R = sale de CH, I = vuelve; km = recorridos; largo = el de la variante de ruta, tabla de sinoptico_largos.mjs; ver `largoParaRuta`). ~30 llamadas.
// Escribe sinoptico/flota { buses, faltan, largos, ok, actualizado, control }:
//  - al tiro (máx. 1 cada 3 min) si cambia algo relevante (servicio, enCH, terminal, ultimoPunto, detenido,
//    fueraRecorrido, ruta.serv/sent, o sinTxMin cruza 15 min);
//  - si solo cambian posición/velocidad, máx. cada 15 min (cada 3 min si algún ruta.km cambió ≥ 0,5 km); control cada 15 min.
// Si una pasada falla 2 veces seguidas (no login): ok:false + error corto (máx. 1 vez cada 15 min). No escribe en
// `errores`. Con 3 logins rechazados seguidos: pausa de 1 h (pausa_login.mjs, robot 'sinoptico').

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { leerFlota } from './flota_ppus.mjs';
import { ClienteSinoptico, fechaGpsMs, numero } from './sinoptico_api.mjs';
import { MAX_RECHAZOS_LOGIN, guardarPausa, respetarPausa } from './pausa_login.mjs';
import { recorteSeguro } from './log_seguro.mjs';
import { finDeRuta, inicioDeRuta, largoDeRuta, normalizarCodigoRuta } from './sinoptico_largos.mjs';

export const ID_OPERADOR = '3615'; // U10 - STU US3 (el de CH)
export const TERMINAL_CH = 'U10-TCUV01'; // Camilo Henríquez

/// RESPALDO de largos (km) por servicio + sentido ('T1040 I'), observados el 08-12: solo para una variante de ruta que no está en la
/// tabla `LARGOS_RUTA` (sinoptico_largos.mjs, 10-12). F13c: el Sinóptico solo tiene vigente la I (00I, 8.04 km: regreso Elisa Correa →
/// CH); la R no existe allí (el 3.6 de red.cl del 09-12 no se comprobó y la I de red.cl, 5.5, resultó 2,5 km corta), así que sin R
/// el largo queda null (sin barra) en vez de uno inventado.
export const LARGOS_BASE = {
  'T1040 I': 15.11, 'T1040 R': 14.2, 'T1043 I': 17.12, 'T1043 R': 18.08, 'T1014 R': 17.94, 'T1096 R': 7.86, 'T1043 C0 I': 8.04,
  'T1094 I': 25.31, 'T1094 R': 26.12, // 124 (red.cl, 30-12)
};
const LARGO_MAX_KM = 30; // un kmRuta mayor no se aprende (dato raro)
const AVANCE_KM = 0.5; // ruta.km que cambia ≥ 0,5 km deja escribir como "posición" cada 3 min
const RUTA_FALLAS_SEGUIDAS = 3; // si fallan 3 seguidas en una pasada, se deja de pedir el resto

const ESCRITURA_MIN_MS = 3 * 60 * 1000 - 10000; // máx. 1 escritura cada ~3 min (10 s de holgura)
const CONTROL_MS = 15 * 60 * 1000; // control y cambios solo de posición
const AVISO_ERROR_MS = 15 * 60 * 1000; // ok:false máx. 1 vez cada 15 min
const FALLAS_PARA_ERROR = 2;
const SIN_TX_UMBRAL_MIN = 15;

export const ppuClave = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const horaChile = (d = new Date()) => d.toLocaleTimeString('es-CL', { timeZone: 'America/Santiago', hour: '2-digit', minute: '2-digit', hour12: false });
const redondear = (n, d) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);

/// Resumen de un bus nuestro. `det` = fila de GetDetalleBusesXOperador; `term` = fila de GetBusesEnTerminal o null.
export function resumirBus(det, term = null) {
  const terminal = term?.nombreCortoTerminal ?? '';
  const seg = numero(det.tiempoSinTransmision);
  return {
    servicio: det.nombreServicioAsigna || term?.nombreServicioActual || det.nombreComercial || '',
    ultimoPunto: det.nombreUltimoPuntoControl ?? '',
    lat: numero(det.latitudGPS),
    lng: numero(det.longitudGPS),
    gpsEn: fechaGpsMs(det.fechaGPS),
    vel: redondear(numero(det.velocidadInstantanea), 1),
    enCH: terminal === TERMINAL_CH,
    terminal,
    detenido: det.busDetenido === '1',
    fueraRecorrido: det.fueraRecorrido === '1',
    sinTxMin: seg == null ? null : Math.round(seg / 60),
  };
}

/// Filtra a nuestras PPU (clave sin guion). → { buses: {PPU: resumen}, faltan: [PPU] ordenadas }.
export function armarFlota(detalle, enTerminal, flota) {
  const terminales = new Map();
  for (const t of enTerminal) terminales.set(ppuClave(t.patenteBus), t);
  const buses = {};
  for (const d of detalle) {
    const ppu = ppuClave(d.patenteBus);
    if (!ppu || !flota.has(ppu)) continue;
    buses[ppu] = resumirBus(d, terminales.get(ppu) ?? null);
  }
  const faltan = [...flota].filter((p) => !buses[p]).sort();
  return { buses, faltan };
}

/// Respaldo (c): max(`LARGOS_BASE`, aprendido) por servicio+sentido de un código de ruta normalizado; 0 si no hay.
const respaldoServSent = (largos, cod) => {
  const clave = `${servDeCodigo(cod)} ${cod.slice(-1)}`;
  return Math.max(LARGOS_BASE[clave] ?? 0, largos?.[clave] ?? 0);
};

/// Largo de la variante de ruta de un bus ('T1043 05I'), con la prioridad: (a) tabla `LARGOS_RUTA` (suma de los puntos de GetRuta);
/// (b) aprendido por código completo de variante; (c) respaldo servicio+sentido (`LARGOS_BASE` y lo aprendido antes). Solo lectura.
export function largoParaRuta(largos, codigo) {
  const cod = normalizarCodigoRuta(codigo);
  return largoDeRuta(cod) ?? largos?.[cod] ?? (respaldoServSent(largos, cod) || null);
}

/// Aprende el largo de una variante que NO está en la tabla: parte del respaldo servicio+sentido y crece con el mayor kmRuta visto
/// (≤ 30), clave = código completo (no contamina otras variantes ni el respaldo). Modifica `largos` y devuelve el largo (o null).
export function aprenderLargoRuta(largos, codigo, km) {
  const cod = normalizarCodigoRuta(codigo);
  const fijo = largoDeRuta(cod);
  if (fijo != null) return fijo;
  let v = largos[cod] ?? respaldoServSent(largos, cod);
  if (km != null && km > 0 && km <= LARGO_MAX_KM) v = Math.max(v, km);
  if (v > 0) largos[cod] = Math.round(v * 100) / 100;
  return largos[cod] ?? null;
}

/// Servicio de un codigoRutaConsola: 'T1043 00R' → 'T1043'; con variante, 'T1043 C0 00R' → 'T1043 C0' (F13c, largo propio).
export function servDeCodigo(codigo) {
  const toks = String(codigo ?? '').trim().split(/\s+/);
  return /^C\d+$/i.test(toks[1] ?? '') ? `${toks[0]} ${toks[1].toUpperCase()}` : toks[0];
}

/// Avance de un bus a partir del bloque `out` de GetWhereIsTheBus (ya con lista blanca) → { serv, sent, km, largo, fin, ini, ubic } o null.
/// `fin` (10-12) = lugar donde termina su variante de ruta ('Terminal CH', 'Terminal San Carlos'…; `finDeRuta`), null si no se sabe: así
/// la app sabe a dónde va el bus sin suponerlo por el número de ruta (104 y 114 terminan en San Carlos, no en CH).
/// `ini` (10-12) = lugar donde EMPIEZA (`inicioDeRuta`): 104 y 114 en sentido R parten de Terminal San Carlos, no de CH (F10/F13 R sí de CH).
/// FTS (T10TS) o km ≤ 0 sin "En Ruta": sin avance (km y largo null).
export function rutaDesde(out, largos = LARGOS_BASE) {
  const codigo = String(out?.codigoRutaConsola ?? '').trim();
  const serv = servDeCodigo(codigo);
  const ult = codigo.slice(-1).toUpperCase();
  if (!serv || codigo.length < 2 || (ult !== 'I' && ult !== 'R')) return null;
  const ubic = out.descripcionUbicacion ? String(out.descripcionUbicacion).trim() : null;
  const km = numero(out.kmRuta);
  const sinAvance = serv.toUpperCase() === 'T10TS' || km == null || (km <= 0 && ubic !== 'En Ruta');
  const fts = serv.toUpperCase() === 'T10TS';
  const fin = fts ? null : finDeRuta(codigo);
  const ini = fts ? null : inicioDeRuta(codigo);
  if (sinAvance) return { serv, sent: ult, km: null, largo: null, fin, ini, ubic };
  return { serv, sent: ult, km: redondear(km, 2), largo: largoParaRuta(largos, codigo), fin, ini, ubic };
}

const cruza = (a, b) => (a != null && a >= SIN_TX_UMBRAL_MIN) !== (b != null && b >= SIN_TX_UMBRAL_MIN);

/// ¿Cambió algo relevante entre dos mapas { PPU: resumen }? servicio, enCH, terminal, ultimoPunto, detenido,
/// fueraRecorrido, sinTxMin cruzando 15 min, o un bus que aparece/desaparece.
export function cambioRelevante(antes, despues) {
  const a = antes ?? {};
  const d = despues ?? {};
  const ppus = new Set([...Object.keys(a), ...Object.keys(d)]);
  for (const p of ppus) {
    const x = a[p];
    const y = d[p];
    if (!x || !y) return true;
    if (x.servicio !== y.servicio || x.enCH !== y.enCH || x.terminal !== y.terminal || x.ultimoPunto !== y.ultimoPunto ||
        x.detenido !== y.detenido || x.fueraRecorrido !== y.fueraRecorrido || cruza(x.sinTxMin, y.sinTxMin)) return true;
    if ((x.ruta?.serv ?? null) !== (y.ruta?.serv ?? null) || (x.ruta?.sent ?? null) !== (y.ruta?.sent ?? null)) return true;
  }
  return false;
}

/// ¿Algún ruta.km cambió ≥ `minKm` (o apareció/desapareció) respecto de lo escrito? Para que la barra avance.
export function cambioKmRuta(antes, despues, minKm = AVANCE_KM) {
  const a = antes ?? {};
  for (const [p, y] of Object.entries(despues ?? {})) {
    const k0 = a[p]?.ruta?.km ?? null;
    const k1 = y?.ruta?.km ?? null;
    if ((k0 == null) !== (k1 == null) || (k0 != null && Math.abs(k1 - k0) >= minKm)) return true;
  }
  return false;
}

/// ¿Cambió solo posición/velocidad (lat, lng, vel) o ruta.km?
export function cambioPosicion(antes, despues) {
  const a = antes ?? {};
  for (const [p, y] of Object.entries(despues ?? {})) {
    const x = a[p];
    if (x && (x.lat !== y.lat || x.lng !== y.lng || x.vel !== y.vel || (x.ruta?.km ?? null) !== (y.ruta?.km ?? null))) return true;
  }
  return false;
}

/// Cuántos buses tienen un cambio relevante (para el log).
export function contarCambios(antes, despues) {
  let n = 0;
  for (const p of new Set([...Object.keys(antes ?? {}), ...Object.keys(despues ?? {})])) {
    if (cambioRelevante({ [p]: antes?.[p] }, { [p]: despues?.[p] })) n++;
  }
  return n;
}

/// Motivo para escribir (o null). `desdeMs` = ms desde la última escritura. Si no hay nada escrito aún (`antes` null) escribe.
export function motivoEscritura(antes, despues, desdeMs) {
  if (antes == null) return 'primera';
  if (cambioRelevante(antes, despues) && desdeMs >= ESCRITURA_MIN_MS) return 'cambio';
  if (desdeMs >= ESCRITURA_MIN_MS && cambioKmRuta(antes, despues)) return 'posición';
  if (desdeMs >= CONTROL_MS) return cambioPosicion(antes, despues) ? 'posición' : 'control';
  return null;
}

/// Documento de Firestore (gpsEn como Timestamp).
function aDocumento(buses, faltan, largos, FS) {
  const out = {};
  for (const [p, b] of Object.entries(buses)) out[p] = { ...b, gpsEn: b.gpsEn == null ? null : FS.Timestamp.fromMillis(b.gpsEn) };
  return { buses: out, faltan, largos };
}

/// Una pasada: 2 llamadas al Sinóptico + 1 GetWhereIsTheBus por bus nuestro fuera de CH que transmite (en serie).
/// Una falla de un bus lo deja sin `ruta` (null) y no tumba la pasada (solo un login rechazado se relanza).
/// Devuelve { buses, faltan, total, rutaOk, rutaIntentos }. `largos` se actualiza con lo aprendido.
export async function leerSinoptico(cliente, flota, largos = {}) {
  const term = await cliente.busesEnTerminal(ID_OPERADOR);
  const det = await cliente.detalleBuses(ID_OPERADOR);
  const { buses, faltan } = armarFlota(det.filas, term.filas, flota);
  const patentes = new Map(); // PPU → patente con guion, como la da el detalle
  for (const d of det.filas) patentes.set(ppuClave(d.patenteBus), String(d.patenteBus ?? '').trim());
  let rutaOk = 0;
  let rutaIntentos = 0;
  let seguidas = 0;
  for (const [ppu, b] of Object.entries(buses)) {
    b.ruta = null;
    if (b.enCH || b.sinTxMin == null || b.sinTxMin >= SIN_TX_UMBRAL_MIN || !patentes.get(ppu)) continue;
    if (seguidas >= RUTA_FALLAS_SEGUIDAS) continue;
    rutaIntentos++;
    try {
      const out = await cliente.dondeEsta(patentes.get(ppu));
      seguidas = 0;
      const cod = String(out?.codigoRutaConsola ?? '').trim();
      const ult = cod.slice(-1).toUpperCase();
      if (out && (ult === 'I' || ult === 'R')) {
        const km = numero(out.kmRuta);
        if (servDeCodigo(cod).toUpperCase() !== 'T10TS') aprenderLargoRuta(largos, cod, km);
        b.ruta = rutaDesde(out, largos);
        if (b.ruta) rutaOk++;
      }
    } catch (e) {
      if (e.login) throw e;
      seguidas++;
    }
  }
  return { buses, faltan, total: det.filas.length, rutaOk, rutaIntentos };
}

/// Mezcla lo aprendido que guardó Firestore con la base: max por clave; ignora basura.
/// Claves que ya no valen y no deben volver desde lo guardado en Firestore: 'T1043 C0 R' = 3.6 (red.cl 09-12, no comprobado; el
/// Sinóptico no tiene R vigente para F13c, 10-12). Sin esto `respaldoServSent` lo reviviría.
export const LARGOS_RETIRADOS = ['T1043 C0 R'];

export function mezclarLargos(guardados) {
  const out = {};
  for (const [k, v] of Object.entries(guardados ?? {})) {
    if (LARGOS_RETIRADOS.includes(k)) continue;
    if (typeof v === 'number' && v > 0 && v <= LARGO_MAX_KM) out[k] = v;
  }
  for (const [k, v] of Object.entries(LARGOS_BASE)) out[k] = Math.max(out[k] ?? 0, v);
  return out;
}

export async function correrSinoptico({
  db = null, probar = false, cada = 180, minutos = 55, vueltas = null, cliente = null, flota = null, dormir = null,
} = {}) {
  const usuario = process.env.SNPTC_USUARIO ?? '';
  const clave = process.env.SNPTC_CLAVE ?? '';
  if (!cliente && (!usuario || !clave)) {
    console.log('Sinóptico: sin usuario/clave (SNPTC_USUARIO y SNPTC_CLAVE), se omite.');
    return;
  }
  const escribe = !probar && !!db;
  const FS = escribe ? await import('firebase-admin/firestore') : null;
  const ref = escribe ? db.doc('sinoptico/flota') : null;
  const inicio = Date.now();
  const finMs = inicio + minutos * 60000;
  const esperar = dormir ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  if (db && await respetarPausa(db, 'sinoptico', finMs, { esperar: vueltas == null })) return;
  const fl = flota ?? (db ? await leerFlota(db) : null);
  if (!fl) {
    console.log('Sinóptico: sin Firestore no hay lista de buses nuestros (--probar necesita credenciales de Firebase).');
    return;
  }
  const cli = cliente ?? new ClienteSinoptico(usuario, clave);

  let largos = mezclarLargos(null);
  if (db) { // 1 lectura al inicio de la corrida (~cada 55 min): los largos aprendidos
    try {
      largos = mezclarLargos((await db.doc('sinoptico/flota').get()).data()?.largos);
    } catch {
      console.warn('Sinóptico: no se pudieron leer los largos guardados; se parte de la base.');
    }
  }
  let escritos = null; // buses de la última escritura
  let ultimaEscritura = 0;
  let ultimoError = 0;
  let fallas = 0;
  let rechazos = 0;
  let escrituras = 0;
  let n = 0;
  while (true) {
    const t0 = Date.now();
    n++;
    try {
      const { buses, faltan, total, rutaOk, rutaIntentos } = await leerSinoptico(cli, fl, largos);
      fallas = 0;
      rechazos = 0;
      const desde = Date.now() - ultimaEscritura;
      const motivo = motivoEscritura(escritos, buses, desde);
      const cambios = contarCambios(escritos ?? {}, buses);
      const enCH = Object.values(buses).filter((b) => b.enCH).length;
      const resumen = `Sinóptico ${horaChile()}: ${Object.keys(buses).length}/${fl.size} buses, ${enCH} en CH, ` +
        `ruta: ${rutaOk}/${rutaIntentos} buses, ${cambios} cambios${total ? '' : ' (el Sinóptico no trajo buses)'}`;
      if (motivo) {
        if (escribe) {
          await ref.set({ ...aDocumento(buses, faltan, largos, FS), ok: true, actualizado: FS.FieldValue.serverTimestamp(), control: motivo === 'control' });
          escrituras++;
        }
        escritos = buses;
        ultimaEscritura = Date.now();
        console.log(`${resumen}, ${escribe ? 'escribe' : 'escribiría (--probar)'} (${motivo})`);
      } else {
        console.log(`${resumen}, no escribe`);
      }
    } catch (e) {
      if (e.login) {
        rechazos++;
        console.warn(`Sinóptico ${horaChile()}: login rechazado (${rechazos}/${MAX_RECHAZOS_LOGIN})`);
        if (rechazos >= MAX_RECHAZOS_LOGIN) {
          if (escribe) await guardarPausa(db, 'sinoptico', FS).catch(() => console.warn('Sinóptico: no se pudo guardar la pausa'));
          console.error('Sinóptico: login rechazado varias veces seguidas; pausa de 1 h y termina la corrida.');
          throw e;
        }
      } else {
        fallas++;
        console.warn(`Sinóptico ${horaChile()}: falla ${fallas} (${recorteSeguro(e.message, 80)})`);
        if (fallas >= FALLAS_PARA_ERROR && Date.now() - ultimoError >= AVISO_ERROR_MS) {
          ultimoError = Date.now();
          if (escribe) {
            await ref.set({ ok: false, error: recorteSeguro(e.message, 120), actualizado: FS.FieldValue.serverTimestamp() }, { merge: true })
              .catch(() => console.warn('Sinóptico: no se pudo escribir ok:false'));
            escrituras++;
          }
          console.log(`Sinóptico ${horaChile()}: ok:false ${escribe ? 'escrito' : '(--probar: no escribe)'}`);
        }
      }
    }
    if (vueltas != null && n >= vueltas) break;
    const espera = cada * 1000 - (Date.now() - t0);
    if (Date.now() + espera > finMs) break;
    await esperar(Math.max(0, espera));
  }
  console.log(`Sinóptico: fin de la corrida · ${n} pasadas en ${Math.round((Date.now() - inicio) / 60000)} min · ${escrituras} escrituras${escribe ? '' : ' (--probar)'}.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const probar = args.includes('--probar');
  const valor = (k) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const conValor = new Set(['--cada', '--minutos']);
  const llave = args.find((a, i) => !a.startsWith('--') && !conValor.has(args[i - 1]));
  (async () => {
    const loop = args.includes('--loop');
    let db = null;
    if (!probar || process.env.FIREBASE_SERVICE_ACCOUNT) {
      const admin = (await import('firebase-admin')).default;
      const cred = process.env.FIREBASE_SERVICE_ACCOUNT
        ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
        : JSON.parse(readFileSync(llave ?? 'serviceAccount.json', 'utf8'));
      admin.initializeApp({ credential: admin.credential.cert(cred) });
      db = admin.firestore();
    }
    try {
      await correrSinoptico({
        db, probar,
        cada: loop ? Math.max(60, Number(valor('--cada')) || 180) : 180,
        minutos: Math.max(1, Math.min(58, Number(valor('--minutos')) || 55)),
        vueltas: loop ? null : 1,
      });
    } catch (e) {
      console.error('Falló sinóptico:', recorteSeguro(e.message, 120));
      process.exit(1);
    }
  })();
}
