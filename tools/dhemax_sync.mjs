// Dhemax (plataforma de los cargadores) → Firestore (dhemax/hoy): las cargas de cada cargador vistas desde el
// propio cargador (aunque se caiga el SGDC o el patio) y el estado en vivo de cada manguera.
// Cliente de solo lectura en dhemax_api.mjs (lista cerrada de rutas: la cuenta puede mandar comandos OCPP).
//
// Usuario y clave NUNCA van en un archivo: variables DHEMAX_USUARIO y DHEMAX_CLAVE (secretos en GitHub).
// El repo es público y sus logs también: el log muestra pistolas, %, kWh y horas (Dhemax no trae patentes).
//
// Modo loop (workflow dhemax.yml, todo el día): ~55 min por corrida y se encadena.
//   node dhemax_sync.mjs --loop --cada 60
//   - en vivo (lineasTerminal) en cada pasada (cada 60 s);
//   - informe de cargas del día de turno de ayer y de hoy cada 5 pasadas (24-11: las cargas aparecen ya en curso,
//     con fin = última lectura del medidor, cada ~5 min, y sf/kwh subiendo hasta que terminan).
// Escribe dhemax/hoy solo si hay cargas nuevas (máximo 1 vez cada 5 min), si una pistola cambia de libre a enchufada
// o de enchufada a libre (estado Available↔otro, o conectado true↔false; máximo 1 vez por minuto, 02-12: el robot del
// patio lo usa para liberar rápido una pistola en operativo, marquesinas_liberar.mjs) y un control cada 30 min.
// El avance de SoC/kW y las cargas en curso no cuentan como cambio; solo esas transiciones.
// Escrituras extra: ~1 por enchufar y ~1 por desenchufar cada bus, unas 200 por día (1-2 cargas por bus y turno).
// `vivoEn` (ms) = hora real de la última lectura buena del vivo. Si la lectura falla (o el login es rechazado) las
// escrituras NO tocan `vivo` ni `vivoEn` (merge), así nadie toma un vivo viejo por nuevo. El vivo de una corrida
// anterior tampoco cuenta como lectura nueva.
// dhemax/hoy = { actualizado, ok, error, dias, cargas: { tr: {...} }, vivo: { pistola: {...} }, medicion }
// Además un control chico en config/dhemax (lo escucha la app para la tira de robots, sin leer dhemax/hoy):
// { ultimaSync, ok, error, cargando, cargas, medicion: {atraso, intervalo, enCurso, n},
//   vivo: { pistola: { soc, dato (ms), si (% inicial real de la carga en curso) } } (solo las que están cargando;
//   dhemax/hoy.vivo en cambio guarda las 26 pistolas, con estado, error, soc, kw, dato y conectado) },
// cada 10 min, si cambia ok o, si cambió el % de alguna que carga, máximo 1 vez cada 3 min.
// Medición (primeros días, para decidir el ritmo): cuántos minutos después de terminar aparece cada carga
// (`ap` = cuándo la vio el robot por primera vez), si aparecen en curso, y cada cuánto cambia el dato en vivo.
// Si falla: sigue intentando en la pasada siguiente; avisa en ERRORES máximo 1 vez por hora (las fallas de red
// no). Si Dhemax rechaza el login, pausa 1 h (pausaHasta) para no bloquear la cuenta.
//
// Órdenes desde la app (iniciar/detener carga, solo admin; 01-12): en modo loop escucha UN documento
// (robot/pedidoDhemax) y manda la orden con el cliente aparte dhemax_comandos.mjs (lista cerrada de 2 rutas).
// Interruptor config/dhemaxComandos.activo. Ver el encabezado de dhemax_comandos.mjs.
//
// Inicio automático (25-12, inicio_auto.mjs), en el loop en vivo. config/inicioAuto (sin documento = apagado): 'simular'
// anota qué carga habría iniciado; 'activo' manda, solo para las pistolas y el turno indicados, la orden de iniciar
// directo (iniciarDelRobot, con tope propio). Mientras insiste o espera que parta (inicioAuto.prisa), entre pasadas lee
// el vivo cada ~15 s (un GET de las 26 pistolas; no lee Firestore ni el informe).
// Con la opción de espera, L y R de un cargador parten de a una (turno_cargador.mjs); una en espera no activa esa prisa.
//
// Probar en el PC (no escribe nada; si faltan, pide usuario y clave):
//   node dhemax_sync.mjs --probar                                   una pasada
//   node dhemax_sync.mjs --probar --loop --cada 60 --minutos 5

import { sinConexionDe, planSinConexion, firmaSinConexion } from './dhemax_sin_conexion.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { ErrorDhemax, SesionDhemax, diaChile, esErrorDeRed } from './dhemax_api.mjs';
import { respaldarWorkflow } from './github_respaldo.mjs';
import { corregirInicialDhemax, siConfiable } from './dhemax_inicial.mjs';
import { ComandosDhemax, escucharComandos, iniciarDelRobot } from './dhemax_comandos.mjs';

const ESCRIBIR_MS = 5 * 60000; // dhemax/hoy: máximo 1 escritura cada 5 min (cargas nuevas)
const TRANSICION_MS = 60000; // dhemax/hoy por enchufar/desenchufar: máximo 1 por minuto
const GUARDAR_MS = 30 * 60000; // dhemax/hoy: control con el vivo aunque no haya cargas nuevas
const CONTROL_MS = 10 * 60000; // config/dhemax (lo escucha la app)
const VIVO_MS = 3 * 60000; // config/dhemax con el % en vivo: máximo 1 cada 3 min (como el SoC de digiCAR)
const AVISO_MS = 60 * 60000; // aviso en ERRORES máximo 1 por hora
const PAUSA_LOGIN_MS = 60 * 60000;
const INFORME_CADA = 5; // el informe (≈100 kB por día) cada 5 pasadas

const esDisponible = (x) => /^available$/i.test(x?.estado ?? '');
// Enchufada = el cargador informa un estado distinto de Available (Preparing, Charging, Finishing, Suspended…).
const enchufada = (x) => !!x?.estado && !esDisponible(x);

/// Pistolas que pasaron de enchufadas a desenchufadas (→ Available, o conectado true→false) entre el vivo guardado
/// y el nuevo. Pistola nueva (sin vivo guardado) no cuenta.
export function desconexiones(vivoGuardado, vivoNuevo) {
  return Object.entries(vivoNuevo ?? {}).filter(([p, n]) => {
    const a = vivoGuardado?.[p];
    return !!a && !!n && ((enchufada(a) && !enchufada(n)) || (a.conectado === true && n.conectado === false));
  }).map(([p]) => p);
}

/// Pistolas que pasaron de libres a enchufadas (Available → otro estado, o conectado false→true).
export function conexiones(vivoGuardado, vivoNuevo) {
  return Object.entries(vivoNuevo ?? {}).filter(([p, n]) => {
    const a = vivoGuardado?.[p];
    return !!a && !!n && ((!enchufada(a) && enchufada(n)) || (a.conectado === false && n.conectado === true));
  }).map(([p]) => p);
}

/// Pistolas con bus enchufado según el cargador en línea: estado ≠ Available y conectado === true. `desde` (ms) se
/// conserva de la pasada anterior mientras siga enchufada y es `ahora` al enchufar. Devuelve { "B11-L": { desde, estado } }.
export function enchufadasDe(vivo, previas, ahora) {
  const r = {};
  for (const p of Object.keys(vivo ?? {}).sort()) {
    const x = vivo[p];
    if (!x || x.conectado !== true || !enchufada(x)) continue;
    const d = previas?.[p]?.desde;
    r[p] = { desde: typeof d === 'number' ? d : ahora, estado: String(x.estado) };
  }
  return r;
}

const hm = (d) => (d ? new Date(d).toLocaleTimeString('es-CL', { timeZone: 'America/Santiago', hour: '2-digit', minute: '2-digit' }) : '—');
const TIC_MS = 15500; // con prisa: algo más que la mitad de los 30 s entre órdenes a una pistola

/// Rechazos seguidos del login, uno por pasada; una lectura buena reinicia la cuenta.
export function contarRechazos() {
  let seguidos = 0;
  return {
    bien() { seguidos = 0; },
    /// true = pausar: login sin token (sin código) al tiro; 401/403 recién al segundo seguido.
    falla(e) { return e.status == null || ++seguidos >= 2; },
  };
}

/// Espera entre pasadas. Mientras [prisa]() lo pida, cada [paso] ms llama a [tic] (leer el vivo) sin hacer la pasada.
export async function esperarConPrisa({ ms, paso = TIC_MS, prisa, tic, dormir, ahora = Date.now }) {
  const fin = ahora() + ms;
  let fallo = false; // [tic] devolvió false: no se insiste hasta la próxima pasada completa
  while (ahora() < fin) {
    if (fallo || !prisa()) return dormir(Math.max(0, fin - ahora()));
    await dormir(paso);
    if (ahora() < fin) fallo = (await tic()) === false;
  }
}

/// Las líneas en vivo de la API como { pistola: { estado, error, soc, kw, dato, conectado } }.
const vivoDeLineas = (lineas) => Object.fromEntries(lineas.filter((m) => m.pistola).map((m) => [m.pistola, {
  estado: m.estado, error: m.error, soc: m.soc, kw: m.kw, dato: m.dato ? m.dato.getTime() : null, conectado: m.conectado,
}]));

const aMs = (t) => (t?.toMillis ? t.toMillis() : typeof t === 'number' ? t : null);
const ayer = (d) => diaChile(new Date(d.getTime() - 86400000));
const mediana = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);

function preguntar(texto, oculto = false) {
  return new Promise((ok) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (oculto) rl._writeToOutput = (s) => { if (s.includes(texto)) rl.output.write(texto); };
    rl.question(texto, (r) => { rl.close(); if (oculto) process.stdout.write('\n'); ok(r.trim()); });
  });
}

const SIN_CONEXION_CADA_MS = 5 * 60000; // un get de marquesinas/estado cada 5 min (≈ 290 lecturas/día)

/// Aviso en ERRORES: el patio muestra un bus y el cargador no registró nada (uno por pistola y día; create no pisa
/// uno ya existente). Sin patentes en el log.
async function avisarSinConexion(db, pistola, info) {
  const { FieldValue } = await import('firebase-admin/firestore');
  const ref = db.collection('errores').doc(`sin_conexion_${pistola}_${info.dia}`);
  await ref.create({
    origen: 'robot Dhemax', donde: 'GitHub Actions · sgdc-robot',
    mensaje: `${pistola}: el patio muestra ${info.bus} desde las ${hm(info.desde)} y el cargador no registró nada. ` +
      'Revisa en el cargador antes de anotar el % final (el del patio puede ser de la carga anterior).',
    stack: '', plataforma: 'GitHub', ultima: FieldValue.serverTimestamp(), ultimoUsuario: 'robot',
    usuarios: ['robot'], veces: 1, resuelto: false,
  }).catch(async () => {
    // Ya existe (mismo día): si estaba resuelto y la pistola vuelve a fallar, se reabre.
    if ((await ref.get()).data()?.resuelto === true) {
      await ref.update({ resuelto: false, veces: FieldValue.increment(1), ultima: FieldValue.serverTimestamp() });
    }
  }).catch(() => {});
}

async function resolverSinConexion(db, pistola, dia) {
  await db.collection('errores').doc(`sin_conexion_${pistola}_${dia}`).update({ resuelto: true }).catch(() => {});
}

async function anotarError(db, e) {
  if (!db) return;
  const { FieldValue } = await import('firebase-admin/firestore');
  const dia = diaChile().replace(/-/g, '');
  await db.collection('errores').doc(`${dia}_robot_dhemax`).set({
    origen: 'robot Dhemax', donde: 'GitHub Actions · sgdc-robot',
    mensaje: String(e.message).slice(0, 1500), stack: String(e.stack ?? '').slice(0, 4000),
    plataforma: 'GitHub', ultima: FieldValue.serverTimestamp(), ultimoUsuario: 'robot',
    usuarios: FieldValue.arrayUnion('robot'), veces: FieldValue.increment(1), resuelto: false,
  }, { merge: true }).catch(() => {});
}

/// Carga para Firestore (claves cortas: el documento lleva ~200 por día).
/// Firma de las cargas para saber si hay nuevas, sin importar el orden en que Dhemax las devuelve. Solo lo que
/// no cambia: las cargas en curso vienen con fin = última lectura (cada ~5 min) y sf/kwh subiendo (visto el 24-11),
/// así que eso no cuenta como cambio; los valores finales quedan en la escritura siguiente.
/// Además cambia UNA vez cuando la carga deja de actualizarse (≥ 10 min sin lectura = terminó): así se guarda con su
/// % final ~10 min después de terminar y no a los 30 del control (la pestaña Dhemax lo usa para comparar).
const TERMINO_MS = 10 * 60000;
const firma = (cargas) => Object.fromEntries(Object.keys(cargas).sort()
  .map((k) => {
    const { p, ini, si, dia, fin } = cargas[k];
    return [k, JSON.stringify({ p, ini, si, dia, t: fin != null && Date.now() - fin >= TERMINO_MS })];
  }));
const distintas = (a, b) => new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => a[k] !== b[k])).size;

const cargaDoc = (c, ap) => ({
  p: c.pistola ?? `${c.cargador}/${c.manguera}`,
  ini: c.inicio ? c.inicio.getTime() : null,
  fin: c.fin ? c.fin.getTime() : null,
  si: c.socIni, sf: c.socFin, kwh: c.kwh, dia: c.dia,
  ap, // cuándo la vio el robot por primera vez (ms)
});

export async function correrDhemax({ db = null, probar = false, cada = 60, minutos = 55, vueltas = null } = {}) {
  const usuario = process.env.DHEMAX_USUARIO ?? '';
  const clave = process.env.DHEMAX_CLAVE ?? '';
  if (!usuario || !clave) {
    console.log('Dhemax: sin usuario/clave (DHEMAX_USUARIO y DHEMAX_CLAVE), se omite.');
    return;
  }
  const escribe = !probar && !!db;
  const FS = escribe ? await import('firebase-admin/firestore') : null;
  const ref = escribe ? db.doc('dhemax/hoy') : null;
  const finMs = Date.now() + minutos * 60000;

  const previo = escribe ? (await ref.get()).data() ?? {} : {};
  const pausa = aMs(previo.pausaHasta);
  if (pausa && pausa > Date.now()) {
    console.log(`Dhemax: en pausa hasta las ${hm(pausa)} (rechazó el login).`);
    if (vueltas != null) return;
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(pausa, finMs) - Date.now())));
    if (Date.now() >= finMs - cada * 1000) return;
  }

  const s = new SesionDhemax(usuario, clave);
  // Estado en memoria (se parte de lo guardado para no perder la medición entre corridas).
  let cargas = { ...(previo.cargas ?? {}) };
  let vivo = { ...(previo.vivo ?? {}) };
  let vivoLeido = null; // cuándo el robot leyó el vivo por última vez (ms; lo usan las órdenes)
  const datosVivo = new Map(); // pistola → hora del último dato visto (ms)
  for (const [p, v] of Object.entries(vivo)) if (v?.dato) datosVivo.set(p, v.dato);
  const intervalos = [...(previo.medicion?.intervalos ?? [])].slice(-200); // segundos entre datos en vivo
  const atrasos = [...(previo.medicion?.atrasos ?? [])].slice(-200); // min entre fin de carga y aparición
  let enCurso = previo.medicion?.enCurso ?? 0;
  let escrito = firma(cargas);
  let ultimaEscritura = aMs(previo.actualizado) ?? 0;
  let ultimaTransicion = 0; // última escritura por enchufar/desenchufar (ms)
  let vivoGuardado = { ...(previo.vivo ?? {}) }; // el vivo que quedó en dhemax/hoy
  let ultimoAviso = aMs(previo.avisoError) ?? 0;
  let primeraVez = Object.keys(cargas).length === 0; // sin historial: lo que ya está no cuenta como "nuevo"
  const respaldoSgdc = {}; // { reviso, ultimo }: última revisión y último lanzamiento del vigilante SGDC
  let ok = true;
  let error = null;
  let escrituras = 0;
  let ultimoControl = 0;
  let okControl = null;
  let vivoControl = null;
  let sinConexion = {}; // pistolas con bus en el patio y sin nada en Dhemax (se escribe en config/dhemax)
  let enchufadasPrev = {}; // enchufadas de la última lectura buena (conserva `desde`)
  if (escribe) {
    try {
      const prev = (await db.doc('config/dhemax').get()).data();
      enchufadasPrev = prev?.enchufadas ?? {};
      sinConexion = prev?.sinConexion ?? {}; // las marcas siguen entre corridas (para resolver sus avisos)
    } catch { /* sin previas */ }
  }
  let ultimoPatio = 0;
  const control = async (datos) => {
    if (!escribe) return;
    await db.doc('config/dhemax').set({ ...datos, ultimaSync: FS.FieldValue.serverTimestamp() });
    ultimoControl = Date.now();
    okControl = datos.ok;
  };
  let n = 0;
  // Órdenes de la app: solo en el robot en vivo (loop) y escribiendo; en --probar nunca.
  let cerrarOrdenes = () => {};
  let escuchando = false; // sin escucha de órdenes, el inicio automático no pide nada
  const vivoDe = (p) => (vivo[p] && vivoLeido ? { estado: vivo[p].estado, leido: vivoLeido } : null);
  if (escribe && vueltas == null) {
    try {
      cerrarOrdenes = await escucharComandos(db, s, { vivoDe });
      escuchando = true;
    } catch (e) {
      console.log(`Dhemax: no pude escuchar las órdenes de la app (${String(e.message).slice(0, 80)})`);
    }
  }

  // Inicio automático: import dinámico para que una falla suya nunca bote este robot.
  let inicioAuto = null;
  if (escribe && vueltas == null) {
    try {
      const { SimuladorInicio, dependenciasFirestore } = await import('./inicio_auto.mjs');
      const comandos = new ComandosDhemax(s);
      const mandar = (p) => iniciarDelRobot(db, comandos, p, { ahora: Date.now, log: console.log, vivoDe });
      inicioAuto = new SimuladorInicio({ ...dependenciasFirestore(db), escuchando, mandar });
    } catch (e) {
      console.log(`Inicio auto: no se pudo cargar (${String(e.code ?? e.name).slice(0, 40)})`);
    }
  }

  const rechazos = contarRechazos();
  for (;;) {
    const ahora = new Date();
    let vivoFresco = false; // ¿esta pasada leyó bien el vivo?
    try {
      // En vivo, en cada pasada.
      const v = await s.enVivo();
      rechazos.bien();
      const nuevoVivo = vivoDeLineas(v);
      for (const [p, x] of Object.entries(nuevoVivo)) {
        const antes = datosVivo.get(p);
        if (x.dato && antes && x.dato > antes && /charg/i.test(x.estado ?? '')) intervalos.push(Math.round((x.dato - antes) / 1000));
        if (x.dato) datosVivo.set(p, x.dato);
      }
      vivo = nuevoVivo;
      vivoLeido = Date.now();
      vivoFresco = true;
      const cargando = Object.entries(vivo).filter(([, x]) => /charg/i.test(x.estado ?? ''));

      // Informe de cargas cada INFORME_CADA pasadas (y siempre en la primera).
      let nuevas = [];
      const inicial = primeraVez; // la primera carga de todas: lo que ya estaba no es "nuevo"
      if (n % INFORME_CADA === 0) {
        const dias = [ayer(ahora), diaChile(ahora)];
        const lista = [...(await s.cargasDelDia(dias[0])), ...(await s.cargasDelDia(dias[1]))];
        const siguen = {};
        // Respuesta vacía de Dhemax en los dos días = sin datos (no "no hubo cargas"): se conservan las anteriores.
        const vacia = lista.length === 0 && Object.keys(cargas).length > 0;
        if (vacia) console.log(`${hm(ahora)} · Dhemax devolvió el informe vacío (ayer y hoy): se conservan las ${Object.keys(cargas).length} cargas anteriores.`);
        for (const c of vacia ? [] : lista) {
          if (c.tr == null) continue;
          const k = String(c.tr);
          const ap = cargas[k]?.ap ?? ahora.getTime();
          if (!cargas[k]) {
            nuevas.push(c);
            if (!c.fin) enCurso++;
            else if (!primeraVez) atrasos.push(Math.round((ahora - c.fin) / 60000));
          }
          siguen[k] = cargaDoc(c, ap);
        }
        if (!vacia) cargas = siguen; // solo las de los dos días pedidos (las más viejas se van solas)
        primeraVez = false;
      }
      ok = true;
      error = null;

      const linea = `${hm(ahora)} · ${Object.keys(cargas).length} cargas · cargando ${cargando.length}` +
        (n % INFORME_CADA === 0 ? ` · ${nuevas.length} ${inicial ? 'ya estaban' : 'nuevas'}` : '');
      console.log(linea);
      for (const c of inicial ? [] : nuevas.slice(0, 20)) {
        console.log(`   + ${c.pistola ?? c.cargador} tr ${c.tr} · ${hm(c.inicio)} → ${c.fin ? hm(c.fin) : 'en curso'} · ` +
          `${c.socIni ?? '—'}→${c.socFin ?? '—'} % · ${c.kwh ?? '—'} kWh` +
          (c.fin && n > 0 ? ` · apareció ${Math.round((ahora - c.fin) / 60000)} min después de terminar` : ''));
      }
      for (const [p, x] of cargando) console.log(`   ⚡ ${p} ${x.soc ?? '—'} % · ${x.kw ?? '—'} kW · dato ${hm(x.dato)}`);
      for (const [p, x] of Object.entries(vivo).filter(([, y]) => y.error)) console.log(`   ⚠️ ${p} alarma ${x.error}`);
      // % inicial del bus anotado en esa pistola con el de Dhemax (el ⚡ se toca antes de que parta la carga).
      if (escribe && !inicial && nuevas.length) {
        try {
          await corregirInicialDhemax(db, nuevas.map((c) => cargaDoc(c, ahora.getTime())), cargas, ahora);
        } catch (e) {
          console.log(`   % inicial Dhemax: falló (${String(e.message).slice(0, 200)})`);
        }
      }
    } catch (e) {
      ok = false;
      error = esErrorDeRed(e) ? 'Dhemax no respondió (red)' : String(e.message).slice(0, 300);
      console.log(`${hm(ahora)} · falló: ${error}`);
      const loginRechazado = e instanceof ErrorDhemax && /rechazó el usuario/i.test(e.message);
      if (!esErrorDeRed(e) && Date.now() - ultimoAviso > AVISO_MS) {
        ultimoAviso = Date.now();
        if (escribe) await anotarError(db, e);
      }
      if (loginRechazado && rechazos.falla(e) && escribe) {
        await ref.set({ ok: false, error, pausaHasta: FS.Timestamp.fromMillis(Date.now() + PAUSA_LOGIN_MS),
          avisoError: FS.Timestamp.fromMillis(ultimoAviso), actualizado: FS.FieldValue.serverTimestamp() }, { merge: true });
        await control({ ok: false, error: `${error} (en pausa 1 h)`, cargando: 0, cargas: Object.keys(cargas).length, medicion: null });
        console.log('Dhemax: rechazó el login; pausa 1 h para no bloquear la cuenta.');
        cerrarOrdenes();
        await inicioAuto?.terminar();
        return;
      }
    }

    // Escritura: solo si hay cargas nuevas o cambiadas (máx. 1 cada 5 min) o control cada 30 min.
    const ahoraFirma = firma(cargas);
    const cambiadas = distintas(ahoraFirma, escrito);
    const desde = Date.now() - ultimaEscritura;
    const motivo = cambiadas > 0 && desde >= ESCRIBIR_MS ? `${cambiadas} cargas nuevas o terminadas`
      : desde >= GUARDAR_MS ? 'control' : null;
    let motivoFinal = motivo;
    if (!motivoFinal && vivoFresco && Date.now() - ultimaTransicion >= TRANSICION_MS) {
      const [des, con] = [desconexiones(vivoGuardado, vivo), conexiones(vivoGuardado, vivo)];
      if (des.length || con.length) {
        motivoFinal = [des.length ? `desconectó ${des.join(', ')}` : '', con.length ? `enchufó ${con.join(', ')}` : '']
          .filter(Boolean).join(' · ');
        ultimaTransicion = Date.now();
      }
    }
    const medicion = {
      atrasos: atrasos.slice(-200),
      intervalos: intervalos.slice(-200),
      enCurso,
      atrasoMediano: mediana(atrasos),
      intervaloMediano: mediana(intervalos),
    };
    if (motivoFinal) {
      if (escribe) {
        const base = {
          ok, error, dias: [ayer(ahora), diaChile(ahora)], cargas, medicion,
          avisoError: ultimoAviso ? FS.Timestamp.fromMillis(ultimoAviso) : null,
          pausaHasta: null, actualizado: FS.FieldValue.serverTimestamp(),
        };
        // Sin lectura buena del vivo en esta pasada: no se reescribe el vivo viejo como si fuera nuevo.
        if (vivoFresco) await ref.set({ ...base, vivo, vivoEn: vivoLeido });
        else await ref.set(base, { merge: true });
        escrituras++;
      }
      if (!escribe && cambiadas > 0 && cambiadas < 30) {
        for (const k of Object.keys({ ...ahoraFirma, ...escrito }).filter((k) => ahoraFirma[k] !== escrito[k])) {
          const [x, y] = [JSON.parse(escrito[k] ?? '{}'), JSON.parse(ahoraFirma[k] ?? '{}')];
          const campos = Object.keys({ ...x, ...y }).filter((c) => JSON.stringify(x[c]) !== JSON.stringify(y[c]));
          console.log(`   ~ ${y.p ?? x.p} tr ${k}: ` + campos.map((c) => `${c} ${c === 'ini' || c === 'fin' || c === 'ap' ? hm(x[c]) : x[c]}→${c === 'ini' || c === 'fin' || c === 'ap' ? hm(y[c]) : y[c]}`).join(', '));
        }
      }
      escrito = ahoraFirma;
      if (vivoFresco) vivoGuardado = vivo;
      ultimaEscritura = Date.now();
      console.log(`   ${escribe ? 'guardado' : '(probar: no guarda)'} dhemax/hoy (${motivoFinal}) · ` +
        `aparecen ${medicion.atrasoMediano ?? '—'} min después de terminar (mediana de ${atrasos.length}) · ` +
        `en curso: ${enCurso} · dato en vivo cada ${medicion.intervaloMediano ?? '—'} s (mediana de ${intervalos.length})`);
    }

    // Control chico para la app (con `enchufadas`: pistolas con bus enchufado, para el aviso de reserva): cada 10 min, si cambió ok o (máx. 1 cada 3 min) si cambió el % de las que cargan.
    // % inicial real de la carga en curso de cada pistola (del informe): el patio muestra 95/100 falso al conectar,
    // Dhemax no. Es la última carga de esa pistola con lectura reciente (< 10 min), si Dhemax la registró a tiempo
    // (registrada tarde, su inicial es de cuando ya iba avanzada: ver siConfiable).
    const inicialEnCurso = (p) => {
      let u = null;
      for (const c of Object.values(cargas)) if (c.p === p && (!u || c.ini > u.ini)) u = c;
      return u && siConfiable(u) && u.fin != null && Date.now() - u.fin < 10 * 60000 ? u.si : null;
    };
    const vivoApp = Object.fromEntries(Object.entries(vivo)
      .filter(([, x]) => /charg/i.test(x?.estado ?? '') && x.soc != null && x.soc > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, x]) => [p, { soc: x.soc, dato: x.dato, si: inicialEnCurso(p) }]));
    // Con la pasada fallida no se reescriben enchufadas viejas (se manda vacío; la app tampoco confía si ok=false).
    const enchufadas = vivoFresco ? enchufadasDe(vivo, enchufadasPrev, vivoLeido) : {};
    // Patio con bus y Dhemax sin conexión (solo en vivo): un get cada 5 min; con patio viejo o falla no se cambia nada.
    if (escribe && vueltas == null && vivoFresco && Date.now() - ultimoPatio >= SIN_CONEXION_CADA_MS) {
      ultimoPatio = Date.now();
      try {
        const d = (await db.doc('marquesinas/estado').get()).data();
        const patioViejo = !(d && aMs(d.actualizado) && Date.now() - aMs(d.actualizado) < 10 * 60000);
        const patioBuses = patioViejo ? {} : Object.fromEntries(Object.entries(d.buses ?? {})
          .map(([k, b]) => [k, { pistola: b.pistola, ppu: k, estado: b.estado, desde: aMs(b.desde) }]));
        const nuevo = patioViejo ? {} : sinConexionDe({ patioBuses, vivo, cargas, ahora: Date.now() });
        const plan = planSinConexion({ previas: sinConexion, nuevo, patioViejo, dia: diaChile().replace(/-/g, '') });
        for (const p of plan.avisar) {
          console.log(`   ⚠️ ${p}: el patio muestra un bus y el cargador no registró nada`);
          await avisarSinConexion(db, p, plan.actual[p]);
        }
        for (const { pistola, dia } of plan.resolver) await resolverSinConexion(db, pistola, dia);
        sinConexion = plan.actual;
      } catch (e) {
        console.log(`   sin conexión Dhemax: no pude leer el patio (${String(e.message).slice(0, 80)})`);
      }
    }
    if (vivoFresco) enchufadasPrev = enchufadas;
    const firmaVivo = JSON.stringify([Object.entries(vivoApp).map(([p, x]) => [p, x.soc, x.si]),
      Object.entries(enchufadas).map(([p, x]) => [p, x.estado]), firmaSinConexion(sinConexion)]);
    const desdeControl = Date.now() - ultimoControl;
    if (desdeControl >= CONTROL_MS || okControl !== ok || (firmaVivo !== vivoControl && desdeControl >= VIVO_MS)) {
      vivoControl = firmaVivo;
      await control({
        ok, error, vivo: vivoApp, enchufadas, sinConexion,
        cargando: Object.values(vivo).filter((x) => /charg/i.test(x?.estado ?? '')).length,
        cargas: Object.keys(cargas).length,
        medicion: { atraso: medicion.atrasoMediano, intervalo: medicion.intervaloMediano, enCurso, n: atrasos.length },
      });
    }

    // Respaldo cruzado: si el vigilante SGDC no está corriendo ni en cola, lo lanza (cada ~5 min; no falla).
    if (escribe && vueltas == null && await respaldarWorkflow('sgdc.yml', { vigilar: 'true' }, respaldoSgdc)) {
      console.log('Dhemax: lanzó el vigilante SGDC (no estaba corriendo)');
    }

    // Lo que tarde (tope ~15 s) se descuenta de la espera: la pasada no se alarga.
    const antesInicio = Date.now();
    // En las últimas 2 pasadas no pide inicios: la orden tiene que alcanzar a atenderse y confirmarse en esta corrida.
    // `cargas` y `enchufadas` de esta misma pasada: para no iniciar si en esta conexión ya hubo una carga.
    const enviar = Date.now() + 2 * cada * 1000 < finMs;
    if (vivoFresco) await inicioAuto?.pasada(vivo, vivoLeido, { enviar, cargas, enchufadas });
    const gastoInicio = Date.now() - antesInicio;

    n++;
    if (vueltas != null && n >= vueltas) break;
    if (Date.now() + cada * 1000 > finMs) break;
    await esperarConPrisa({
      ms: Math.max(0, cada * 1000 - gastoInicio),
      prisa: () => vivoFresco && inicioAuto?.prisa === true,
      dormir: (t) => new Promise((r) => setTimeout(r, t)),
      tic: async () => {
        try {
          vivo = vivoDeLineas(await s.enVivo());
        } catch {
          return false; // la pasada completa anota la falla
        }
        vivoLeido = Date.now();
        enchufadasPrev = enchufadasDe(vivo, enchufadasPrev, vivoLeido);
        const enviar = Date.now() + 2 * cada * 1000 < finMs;
        await inicioAuto.pasada(vivo, vivoLeido, { enviar, cargas, enchufadas: enchufadasPrev });
      },
    });
  }
  cerrarOrdenes();
  await inicioAuto?.terminar();
  console.log(`Dhemax: ${n} pasadas, ${escrituras} escrituras${escribe ? '' : ' (--probar)'}.`);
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
    if (probar && !(process.env.DHEMAX_USUARIO && process.env.DHEMAX_CLAVE) && process.stdin.isTTY) {
      process.env.DHEMAX_USUARIO = await preguntar('Usuario (correo) de Dhemax: ');
      process.env.DHEMAX_CLAVE = await preguntar('Contraseña de Dhemax (no se ve): ', true);
    }
    let db = null;
    let admin = null;
    if (!probar) {
      admin = (await import('firebase-admin')).default;
      const cred = process.env.FIREBASE_SERVICE_ACCOUNT
        ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
        : JSON.parse(readFileSync(llave ?? 'serviceAccount.json', 'utf8'));
      // databaseURL: inicio_auto lee el patio de RTDB (la conexión se abre recién al leer).
      admin.initializeApp({ credential: admin.credential.cert(cred), databaseURL: 'https://semaforo-ch-stu-default-rtdb.firebaseio.com' });
      db = admin.firestore();
    }
    try {
      await correrDhemax({
        db, probar,
        cada: loop ? Math.max(30, Number(valor('--cada')) || 60) : 60,
        minutos: Math.max(1, Math.min(58, Number(valor('--minutos')) || 55)),
        vueltas: loop ? null : 1,
      });
    } catch (e) {
      console.error('Falló Dhemax:', e.message);
      await admin?.app().delete().catch(() => {}); // cierra RTDB (si no, Node no sale)
      process.exit(1);
    }
    await admin?.app().delete().catch(() => {}); // sin esto la conexión de RTDB deja el proceso colgado
  })();
}
