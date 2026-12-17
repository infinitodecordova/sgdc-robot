// Robot de asistencia: baja las marcas del reloj control de Workera y las guarda en `asistencia/{AAAA-MM}`.
// Plan: tasks/plan-robot-workera.md. Workflow asistencia.yml (solo workflow_dispatch; lo lanza el vigilante o el usuario).
//
// Uso: node asistencia_sync.mjs [--desde AAAA-MM-DD --hasta AAAA-MM-DD] [--pedido <fecha del pedido en ms, 13 dígitos>] [--probar]
//   - Sin fechas: ayer y hoy (hora de Chile). Rango máximo 62 días.
//   - --pedido <ms>: deja el resultado en `robot/pedidoAsistencia` {estado:'ok'|'error', n, en, mensaje} (mensaje corto, sin datos
//     personales), pero SOLO si el `fecha` del documento sigue siendo ese (en una transacción): si hay un pedido más nuevo, no lo pisa.
//   - --probar: NO toca Firestore (ni pausa ni escritura) y muestra por día cuántas marcas y personas (p1, p2…, nunca fichas ni nombres).
// Secretos (env): WORKERA_USUARIO, WORKERA_CLAVE, WORKERA_EQUIPO (JSON {employeeIds:[…], fichas:{"ficha":"idPersona"}}),
//   WORKERA_EMPRESA (opcional; por defecto STURBANO, el nickname de la empresa), FIREBASE_SERVICE_ACCOUNT (como los otros robots).
// Pausa ESCALONADA (cuenta personal del jefe: nunca llegar a 3 logins fallidos, Workera pide captcha/bloquea): todo lo que no sea
//   un login 200 con sesión es un rechazo y se guarda en `privado/pausa_workera` {pausaHasta, rechazos, bloqueado}: 1.º rechazo =
//   pausa 1 h, 2.º = 6 h, 3.º = `bloqueado:true` sin vencimiento (el robot no vuelve a intentar solo). Un login bueno deja rechazos=0.
//   El login NUNCA se reintenta; solo se reintenta (1 vez, a los 30 s) la red en /auth/key y en el export.
//   Para DESBLOQUEAR (tras revisar/cambiar el secreto WORKERA_CLAVE): borrar el documento `privado/pausa_workera` (consola de
//   Firebase o un script local con serviceAccount). Si no se puede guardar la pausa, la corrida sale con código 3.
//   Si no se puede LEER la pausa, no entra (falla cerrado). Avisos en `errores` máx. 1 por hora.
// Escritura: una transacción por mes afectado sobre `asistencia/{mes}` con aplicarRango (nunca toca `justificaciones`) y, en la
// misma transacción, la copia por persona `asistencia/{mes}/personas/{id}` (la lee su dueño; ver tasks/plan-marcas-bombero.md).
// El log de GitHub es público: solo conteos (marcas, personas, días, meses), nunca fichas, nombres, ids ni la clave.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { aplicarRango, copiaDePersona, idCopiaValido, leerCsvWorkera, marcasPorPersona, separarPorMes } from './asistencia_marcas.mjs';
import { ClienteWorkera, LoginRechazado, Red, Respuesta } from './workera_api.mjs';
import { recorteSeguro } from './log_seguro.mjs';
import { diaChile } from './planillon_icr.mjs';

export const MAX_DIAS_RANGO = 62;
const REINTENTO_RED_MS = 30000;
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
export const PEDIDO_VALIDO = /^\d{13}$/; // fecha del pedido en ms
export const MAX_PERSONAS_DOC = 30;
export const MAX_BYTES_DOC = 900000;
export const PAUSAS_MS = [3600000, 6 * 3600000]; // 1.er y 2.º rechazo; el 3.º bloquea

/// Ayer y hoy en hora de Chile.
export function rangoPorDefecto(ahora = new Date()) {
  const hoy = diaChile(ahora);
  const [a, m, d] = hoy.split('-').map(Number);
  return { desde: new Date(Date.UTC(a, m - 1, d - 1)).toISOString().slice(0, 10), hasta: hoy };
}

/// Lee y valida el rango: devuelve {desde, hasta} o lanza con un mensaje corto.
export function validarRango(desde, hasta, ahora = new Date()) {
  if (!desde && !hasta) return rangoPorDefecto(ahora);
  if (!FECHA.test(desde ?? '') || !FECHA.test(hasta ?? '')) throw new Error('fechas inválidas (use AAAA-MM-DD)');
  const dias = (Date.parse(hasta) - Date.parse(desde)) / 86400000;
  if (!(dias >= 0)) throw new Error('el rango está al revés');
  if (dias + 1 > MAX_DIAS_RANGO) throw new Error(`el rango pasa de ${MAX_DIAS_RANGO} días`);
  return { desde, hasta };
}

/// Interpreta WORKERA_EQUIPO. Los mensajes de error no llevan el contenido.
export function leerEquipo(texto) {
  let e;
  try {
    e = JSON.parse(texto ?? '');
  } catch {
    throw new Error('WORKERA_EQUIPO no es JSON');
  }
  const ids = e?.employeeIds;
  const fichas = e?.fichas;
  if (!Array.isArray(ids) || !ids.length || !fichas || typeof fichas !== 'object' || Array.isArray(fichas)
    || !Object.keys(fichas).length) throw new Error('WORKERA_EQUIPO incompleto (employeeIds y fichas)');
  return { employeeIds: ids, fichas };
}

/// Marcas, personas y días de lo que se va a guardar (solo conteos).
export function resumen(porPersona) {
  const dias = new Set();
  let marcas = 0;
  for (const l of Object.values(porPersona)) for (const m of l) { marcas++; dias.add(m.f.slice(0, 10)); }
  return { marcas, personas: Object.keys(porPersona).length, dias: dias.size };
}

/// Líneas del modo --probar: por día, marcas y personas, con alias p1, p2… (el orden sale del id, no se muestra).
export function lineasProbar(porPersona) {
  const alias = new Map(Object.keys(porPersona).sort().map((id, i) => [id, `p${i + 1}`]));
  const porDia = {};
  for (const [id, l] of Object.entries(porPersona)) {
    for (const m of l) {
      const d = (porDia[m.f.slice(0, 10)] ??= {});
      d[alias.get(id)] = (d[alias.get(id)] ?? 0) + 1;
    }
  }
  return Object.keys(porDia).sort().map((dia) => {
    const p = porDia[dia];
    const total = Object.values(p).reduce((s, n) => s + n, 0);
    const det = Object.keys(p).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))).map((k) => `${k}=${p[k]}`).join(', ');
    return `  ${dia}: marcas=${total} personas=${Object.keys(p).length} (${det})`;
  });
}

/// Texto corto de un error desconocido para log/aviso/pedido: sin secretos, sin usuario/clave ni números largos (fichas, RUT).
export function textoSeguro(mensaje, env = process.env, max = 100) {
  let t = String(mensaje ?? '');
  for (const s of [env.WORKERA_CLAVE, env.WORKERA_USUARIO]) if (s) t = t.split(s).join('[oculto]');
  t = t.replace(/personas\/[^\s/'"`]+/g, 'personas/[oculto]'); // ruta de una copia (id de persona): antes de recortar
  return recorteSeguro(t, max)
    .replace(/`[^`]*`/g, '[oculto]') // texto entre backticks (ids, nombres)
    .replace(/\b[a-z]+-[a-z-]+\b/g, '[oculto]') // slugs de persona (ana-perez)
    .replace(/\d{6,}/g, '#');
}

async function anotarAviso(db, FS, mensaje, ahora = new Date()) {
  if (!db) return;
  const hora = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Santiago', hourCycle: 'h23', hour: '2-digit' }).format(ahora);
  const id = `${diaChile(ahora).replace(/-/g, '')}_${hora}_robot_workera`; // un doc por hora: máx. 1 aviso por hora
  await db.collection('errores').doc(id).set({
    origen: 'robot asistencia', donde: 'GitHub Actions · sgdc-robot', mensaje: String(mensaje).slice(0, 300), stack: '',
    plataforma: 'GitHub', ultima: FS.FieldValue.serverTimestamp(), ultimoUsuario: 'robot',
    usuarios: FS.FieldValue.arrayUnion('robot'), veces: FS.FieldValue.increment(1), resuelto: false,
  }, { merge: true }).catch(() => {});
}

const aMs = (t) => (t == null ? null : t.toMillis ? t.toMillis() : t.toDate ? t.toDate().getTime() : Number(t) || null);

/// Estado de la pausa: { bloqueado, hasta (ms|null), rechazos }. Si no se puede leer, LANZA (la corrida no entra).
export async function leerEstadoPausa(db) {
  const d = (await db.doc('privado/pausa_workera').get()).data() ?? {};
  return { bloqueado: d.bloqueado === true, hasta: aMs(d.pausaHasta), rechazos: Number(d.rechazos) || 0 };
}

/// Guarda un rechazo más: 1.º 1 h, 2.º 6 h, 3.º bloqueado sin vencimiento. Devuelve el estado nuevo.
export async function registrarRechazo(db, FS, previo, ahoraMs) {
  const rechazos = (previo?.rechazos ?? 0) + 1;
  const bloqueado = rechazos >= 3;
  const hasta = bloqueado ? null : ahoraMs + PAUSAS_MS[rechazos - 1];
  await db.doc('privado/pausa_workera').set({
    pausaHasta: hasta == null ? null : FS.Timestamp.fromMillis(hasta), rechazos, bloqueado,
    motivo: 'Workera rechazó el login del robot de asistencia', fecha: FS.FieldValue.serverTimestamp(),
  });
  return { bloqueado, hasta, rechazos };
}

/// Deja el resultado en robot/pedidoAsistencia solo si el pedido sigue siendo el que se lanzó (misma `fecha` en ms).
async function marcarPedido(db, FS, pedido, datos) {
  if (!db || !PEDIDO_VALIDO.test(String(pedido))) return;
  const ref = db.doc('robot/pedidoAsistencia');
  await db.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data();
    if (!d || aMs(d.fecha) !== Number(pedido)) return;
    tx.set(ref, { ...datos, en: FS.FieldValue.serverTimestamp() }, { merge: true });
  }).catch(() => {});
}

/// 'AAAA-MM-DDTHH:MM:SS' en hora de Chile (formato de `actualizado` en compartido: texto local, sin zona).
export function textoHoraChile(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santiago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

/// Guarda lo nuevo en los meses afectados (una transacción por mes). Devuelve la lista de meses escritos.
/// En la misma transacción regenera la copia de cada persona con marcas o justificaciones (`asistencia/{mes}/personas/{id}`,
/// set completo): el bombero lee solo la suya. Se regeneran aunque las marcas no cambien (así se corrigen solas). `info.copias`
/// = cuántas copias se escribieron (solo conteo: el log es público).
export async function guardarMeses(db, FS, porPersona, desde, hasta, ahora = new Date(), info = {}) {
  const escritos = [];
  info.copias = 0;
  info.copiasSaltadas = 0;
  for (const [mes, delMes] of Object.entries(separarPorMes(porPersona))) {
    const ref = db.doc(`asistencia/${mes}`);
    let copias = 0, saltadas = 0;
    await db.runTransaction(async (tx) => {
      copias = 0;
      saltadas = 0;
      const previo = (await tx.get(ref)).data() ?? null; // única lectura: todas las escrituras van después
      const r = aplicarRango(previo ?? { mes }, delMes, desde, hasta);
      let doc = r.doc;
      let escribeMes = false;
      if (r.cambio) {
        if (Object.keys(r.doc.marcas).length > MAX_PERSONAS_DOC || Buffer.byteLength(JSON.stringify(r.doc)) > MAX_BYTES_DOC) {
          throw new Error('el documento de asistencia queda demasiado grande; no se escribe');
        }
        // merge: solo cambian mes/fuente/actualizado/marcas; `justificaciones` no se toca
        doc = { ...r.doc, mes, fuente: 'robot', actualizado: textoHoraChile(ahora) };
        tx.set(ref, { mes, fuente: 'robot', actualizado: doc.actualizado, marcas: r.doc.marcas }, { merge: true });
        escribeMes = true;
      }
      const idsDe = (d) => [
        ...Object.keys(d?.marcas ?? {}),
        ...Object.keys(d?.justificaciones ?? {}).map((k) => k.split('|')[0]).filter(Boolean),
      ];
      const enPrevio = new Set(idsDe(previo));
      const ids = new Set([...idsDe(doc), ...enPrevio]);
      for (const id of ids) {
        if (!idCopiaValido(id)) { // un id raro rompería la ruta y haría fallar todo el mes: se salta (solo conteo, sin el id)
          saltadas++;
          continue;
        }
        const copia = copiaDePersona({ ...doc, mes }, id);
        // quien tenía datos y quedó sin nada: copia vacía (set completo), para que no quede un dato desfasado
        if (!enPrevio.has(id) && !copia.marcas.length && !Object.keys(copia.justificaciones).length) continue;
        tx.set(db.doc(`asistencia/${mes}/personas/${id}`), copia); // set completo, sin merge
        copias++;
      }
      if (escribeMes) escritos.push(mes);
    });
    info.copias += copias;
    info.copiasSaltadas += saltadas;
  }
  return escritos;
}

/// Una pasada. Devuelve {ok, marcas, escrito, mensaje}. `crearCliente` y `dormir` se inyectan en las pruebas.
export async function correrAsistencia({
  db = null, FS = null, probar = false, pedido = '', desde, hasta, env = process.env, log = console.log,
  crearCliente = (o) => new ClienteWorkera(o), dormir = (ms) => new Promise((r) => setTimeout(r, ms)), ahora = () => new Date(),
} = {}) {
  const escribe = !probar && !!db;
  const fin = async (r) => {
    if (pedido && escribe) {
      await marcarPedido(db, FS, pedido, { estado: r.ok ? 'ok' : 'error', n: r.marcas ?? 0, mensaje: r.mensaje ?? '' });
    }
    return r;
  };
  let rango, equipo;
  try {
    rango = validarRango(desde, hasta, ahora());
    if (!env.WORKERA_USUARIO || !env.WORKERA_CLAVE) throw new Error('faltan los secretos WORKERA_USUARIO / WORKERA_CLAVE');
    equipo = leerEquipo(env.WORKERA_EQUIPO);
  } catch (e) {
    log(`Workera: ${e.message}`);
    return fin({ ok: false, marcas: 0, escrito: false, mensaje: textoSeguro(e.message, env) });
  }
  let pausaPrevia = { bloqueado: false, hasta: null, rechazos: 0 };
  if (escribe) {
    pausaPrevia = await leerEstadoPausa(db); // si no se puede leer, lanza y la corrida no entra
    if (pausaPrevia.bloqueado) {
      log('Workera: BLOQUEADO tras 3 logins rechazados; no se intenta. Revisar WORKERA_CLAVE y borrar privado/pausa_workera.');
      return fin({ ok: false, marcas: 0, escrito: false, mensaje: 'Robot bloqueado por login rechazado: revisar la clave de Workera' });
    }
    if (pausaPrevia.hasta && pausaPrevia.hasta > ahora().getTime()) {
      log('Workera: en pausa (rechazaron el login); no se intenta.');
      return fin({ ok: false, marcas: 0, escrito: false, mensaje: 'Workera en pausa por login rechazado; se reintenta más tarde' });
    }
  }
  const cliente = crearCliente({ usuario: env.WORKERA_USUARIO, clave: env.WORKERA_CLAVE, empresa: env.WORKERA_EMPRESA ?? '' });
  const conReintento = async (f) => {
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof Red) || e.noReintentar) throw e; // un login que ya salió nunca se repite
      log('Workera: falla de red, se reintenta en 30 s.');
      await dormir(REINTENTO_RED_MS);
      return f();
    }
  };
  try {
    await conReintento(() => cliente.login());
    if (escribe && pausaPrevia.rechazos > 0) {
      // login bueno: se borra la cuenta de rechazos (si falla no es grave: solo quedaría una cuenta de más)
      await db.doc('privado/pausa_workera').set({ pausaHasta: null, rechazos: 0, bloqueado: false }).catch(() => {});
    }
    const csv = await conReintento(() => cliente.exportarMarcas({ ...rango, employeeIds: equipo.employeeIds }));
    const lectura = leerCsvWorkera(csv);
    if (lectura.marcas.length === 0 && lectura.lineasMalas > 0) throw new Respuesta('el export no es el CSV esperado');
    const { marcas: porPersona, descartadas } = marcasPorPersona(lectura, equipo.fichas);
    const r = resumen(porPersona);
    if (probar) {
      log(`Workera (--probar): líneas malas=${lectura.lineasMalas} fichas ajenas descartadas=${descartadas}; no se escribe nada.`);
      for (const l of lineasProbar(porPersona)) log(l);
    }
    let escritos = [];
    const info = { copias: 0 };
    if (escribe) escritos = await guardarMeses(db, FS, porPersona, rango.desde, rango.hasta, ahora(), info);
    const meses = Object.keys(separarPorMes(porPersona)).sort().join(',') || '-';
    log(`Workera: marcas=${r.marcas} personas=${r.personas} días=${r.dias} meses=${meses} escrito=${escritos.length ? 'sí' : 'no'} copias=${info.copias}${info.copiasSaltadas ? ` saltadas=${info.copiasSaltadas}` : ''}`);
    return fin({ ok: true, marcas: r.marcas, escrito: escritos.length > 0, mensaje: '' });
  } catch (e) {
    if (e instanceof LoginRechazado) {
      let estado = null;
      if (escribe) {
        try {
          estado = await registrarRechazo(db, FS, pausaPrevia, ahora().getTime());
        } catch {
          log('Workera: login rechazado y no se pudo guardar la pausa.');
          await fin({ ok: false, marcas: 0, escrito: false, mensaje: 'Workera rechazó el login y no se pudo guardar la pausa' });
          return { ok: false, marcas: 0, escrito: false, mensaje: 'no se pudo guardar la pausa', codigo: 3 };
        }
        await anotarAviso(db, FS, 'Workera rechazó el login: revisar la clave de Workera (secreto WORKERA_CLAVE). '
          + (estado.bloqueado ? 'Robot BLOQUEADO hasta borrar privado/pausa_workera.' : `Pausa ${estado.rechazos === 1 ? '1 h' : '6 h'}.`), ahora());
      }
      log(estado?.bloqueado ? 'Workera: login rechazado por 3.ª vez; robot bloqueado, sin reintentar.'
        : `Workera: login rechazado; pausa de ${estado?.rechazos === 2 ? '6 h' : '1 h'}, sin reintentar.`);
      return fin({
        ok: false, marcas: 0, escrito: false,
        mensaje: estado?.bloqueado ? 'Workera rechazó el login 3 veces; robot bloqueado: revisar la clave de Workera' : 'Workera rechazó el login; en pausa',
      });
    }
    const corto = e instanceof Red ? 'sin conexión con Workera' : textoSeguro(e.message, env);
    log(`Workera: falló (${e?.name ?? 'Error'}): ${corto}`);
    if (escribe && !(e instanceof Red)) await anotarAviso(db, FS, `Robot de asistencia: ${corto}`, ahora());
    return fin({ ok: false, marcas: 0, escrito: false, mensaje: corto });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const valor = (k) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  (async () => {
    const probar = args.includes('--probar');
    let db = null;
    let FS = null;
    if (!probar) {
      const admin = (await import('firebase-admin')).default;
      FS = await import('firebase-admin/firestore');
      let cred;
      try {
        cred = process.env.FIREBASE_SERVICE_ACCOUNT
          ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
          : JSON.parse(readFileSync('serviceAccount.json', 'utf8'));
      } catch {
        throw new Error('no se pudo leer la credencial de Firebase');
      }
      admin.initializeApp({ credential: admin.credential.cert(cred) });
      db = admin.firestore();
    }
    const pedido = valor('--pedido') ?? '';
    if (args.includes('--pedido') && !PEDIDO_VALIDO.test(pedido)) throw new Error('--pedido debe ser la fecha del pedido en ms (13 dígitos)');
    const r = await correrAsistencia({
      db, FS, probar, pedido, desde: valor('--desde') || undefined, hasta: valor('--hasta') || undefined,
    });
    process.exit(r.codigo ?? (r.ok ? 0 : 1));
  })().catch((e) => {
    console.error('Falló asistencia:', textoSeguro(e.message, process.env, 120));
    process.exit(1);
  });
}
