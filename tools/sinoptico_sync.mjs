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
// Cada pasada: 1 GetBusesEnTerminal + 1 GetDetalleBusesXOperador (~366 buses), filtrados a nuestras PPU.
// Escribe sinoptico/flota { buses, faltan, ok, actualizado, control }:
//  - al tiro (máx. 1 cada 3 min) si cambia algo relevante (servicio, enCH, terminal, ultimoPunto, detenido,
//    fueraRecorrido, o sinTxMin cruza 15 min);
//  - si solo cambian posición/velocidad, máx. cada 15 min; control cada 15 min aunque no cambie nada.
// Si una pasada falla 2 veces seguidas (no login): ok:false + error corto (máx. 1 vez cada 15 min). No escribe en
// `errores`. Con 3 logins rechazados seguidos: pausa de 1 h (pausa_login.mjs, robot 'sinoptico').

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { leerFlota } from './flota_ppus.mjs';
import { ClienteSinoptico, fechaGpsMs, numero } from './sinoptico_api.mjs';
import { MAX_RECHAZOS_LOGIN, guardarPausa, respetarPausa } from './pausa_login.mjs';
import { recorteSeguro } from './log_seguro.mjs';

export const ID_OPERADOR = '3615'; // U10 - STU US3 (el de CH)
export const TERMINAL_CH = 'U10-TCUV01'; // Camilo Henríquez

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
  }
  return false;
}

/// ¿Cambió solo posición/velocidad (lat, lng, vel)?
export function cambioPosicion(antes, despues) {
  const a = antes ?? {};
  for (const [p, y] of Object.entries(despues ?? {})) {
    const x = a[p];
    if (x && (x.lat !== y.lat || x.lng !== y.lng || x.vel !== y.vel)) return true;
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
  if (desdeMs >= CONTROL_MS) return cambioPosicion(antes, despues) ? 'posición' : 'control';
  return null;
}

/// Documento de Firestore (gpsEn como Timestamp).
function aDocumento(buses, faltan, FS) {
  const out = {};
  for (const [p, b] of Object.entries(buses)) out[p] = { ...b, gpsEn: b.gpsEn == null ? null : FS.Timestamp.fromMillis(b.gpsEn) };
  return { buses: out, faltan };
}

/// Una pasada: 2 llamadas al Sinóptico. Devuelve { buses, faltan, total }.
export async function leerSinoptico(cliente, flota) {
  const term = await cliente.busesEnTerminal(ID_OPERADOR);
  const det = await cliente.detalleBuses(ID_OPERADOR);
  return { ...armarFlota(det.filas, term.filas, flota), total: det.filas.length };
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
      const { buses, faltan, total } = await leerSinoptico(cli, fl);
      fallas = 0;
      rechazos = 0;
      const desde = Date.now() - ultimaEscritura;
      const motivo = motivoEscritura(escritos, buses, desde);
      const cambios = contarCambios(escritos ?? {}, buses);
      const enCH = Object.values(buses).filter((b) => b.enCH).length;
      const resumen = `Sinóptico ${horaChile()}: ${Object.keys(buses).length}/${fl.size} buses, ${enCH} en CH, ` +
        `${cambios} cambios${total ? '' : ' (el Sinóptico no trajo buses)'}`;
      if (motivo) {
        if (escribe) {
          await ref.set({ ...aDocumento(buses, faltan, FS), ok: true, actualizado: FS.FieldValue.serverTimestamp(), control: motivo === 'control' });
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
