// SOLO LECTURA: descubre qué datos (telemetría y atributos) ofrece digiCAR para unos buses, además de los 4 que
// ya usamos. No escribe en Firestore ni envía comandos (RPC prohibido). Lo corre el usuario en su PC:
//
//   read -rp 'Usuario: ' DIGICAR_USUARIO; read -rs -p 'Clave: ' DIGICAR_CLAVE; echo; export DIGICAR_USUARIO DIGICAR_CLAVE
//   node tools/digicar_claves.mjs [PPU ...]
//
// Sin PPU toma los 2 primeros buses SR de la cuenta. Nunca imprime usuario, clave ni token.
// Rutas permitidas (lista cerrada, ver rutaPermitida): login (POST), búsqueda de equipos (POST entitiesQuery/find, solo
// lee) y GET de /api/plugins/telemetry/DEVICE/{id}/(keys|values)/(timeseries|attributes).

import { pathToFileURL } from 'node:url';
import { CLAVES_SERIE, CLAVES_ATRIBUTO } from './digicar_datos.mjs';

const BASE = 'https://visual.digicar.cl';
export const USADAS = ['DigicarSoc', 'DigicarOdometer', 'PositionLatitude', 'PositionLongitude', ...CLAVES_SERIE, ...CLAVES_ATRIBUTO];
export const SCOPES = ['CLIENT_SCOPE', 'SHARED_SCOPE', 'SERVER_SCOPE'];

const ID = '[0-9a-fA-F-]{36}';
const PERMITIDAS = [
  ['POST', /^\/api\/auth\/login$/],
  ['POST', /^\/api\/entitiesQuery\/find$/],
  ['GET', new RegExp(`^/api/plugins/telemetry/DEVICE/${ID}/keys/timeseries$`)],
  ['GET', new RegExp(`^/api/plugins/telemetry/DEVICE/${ID}/values/timeseries$`)],
  ['GET', new RegExp(`^/api/plugins/telemetry/DEVICE/${ID}/keys/attributes(/(CLIENT|SHARED|SERVER)_SCOPE)?$`)],
  ['GET', new RegExp(`^/api/plugins/telemetry/DEVICE/${ID}/values/attributes(/(CLIENT|SHARED|SERVER)_SCOPE)?$`)],
];
export const rutaPermitida = (metodo, ruta) => PERMITIDAS.some(([m, re]) => m === metodo && re.test(ruta));

// ---- funciones puras ----
const reNombre = /^\p{Lu}\p{Ll}+(\s+\p{Lu}\p{Ll}+){1,3}$/u;
const reRut = /\b\d{1,2}\.?\d{3}\.?\d{3}-?[\dkK]\b/;
const reCorreo = /\S+@\S+\.\S+/;
const reTelefono = /(?:\+?56\s?)?9[\s-]?\d{4}[\s-]?\d{4}\b/;

/// Texto para mostrar: números tal cual; textos recortados a 40; datos personales → "[oculto]".
export function mostrarValor(v) {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return String(v);
  let t = typeof v === 'string' ? v : JSON.stringify(v);
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) return v.trim();
  const s = t.trim();
  if (reRut.test(s) || reCorreo.test(s) || reTelefono.test(s) || reNombre.test(s)) return '[oculto]';
  t = t.replace(/\s+/g, ' ');
  return t.length > 40 ? `${t.slice(0, 40)}…` : t;
}

export const horaChile = (ms) =>
  ms ? new Date(ms).toLocaleString('es-CL', { timeZone: 'America/Santiago', hour12: false }) : '—';

export function haceTexto(ms, ahora = Date.now()) {
  if (!ms) return '—';
  const min = Math.max(0, Math.round((ahora - ms) / 60000));
  if (min < 120) return `hace ${min} min`;
  if (min < 2880) return `hace ${Math.round(min / 60)} h`;
  return `hace ${Math.round(min / 1440)} d`;
}

const ppuClave = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/// Une las filas de todos los buses: nombre → { usada, tipos:Set }.
export function unirNombres(filasPorBus) {
  const m = new Map();
  for (const filas of filasPorBus) {
    for (const f of filas) {
      const e = m.get(f.nombre) ?? { nombre: f.nombre, usada: USADAS.includes(f.nombre), tipos: new Set() };
      e.tipos.add(f.tipo);
      m.set(f.nombre, e);
    }
  }
  return [...m.values()].sort((a, b) => a.nombre.localeCompare(b.nombre));
}

// ---- red ----
async function pedir(metodo, ruta, { token, cuerpo, query } = {}) {
  if (!rutaPermitida(metodo, ruta)) throw new Error(`ruta no permitida: ${metodo} ${ruta.replace(new RegExp(ID, 'g'), '{id}')}`);
  const url = `${BASE}${ruta}${query ? `?${new URLSearchParams(query)}` : ''}`;
  let r;
  try {
    r = await fetch(url, {
      method: metodo,
      headers: {
        Accept: 'application/json',
        ...(cuerpo ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { 'X-Authorization': `Bearer ${token}` } : {}),
      },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
  } catch {
    throw Object.assign(new Error('sin conexión con digiCAR'), { red: true });
  }
  if (r.status === 401) throw Object.assign(new Error('digiCAR respondió 401 (credenciales o token rechazados)'), { status: 401 });
  if (!r.ok) throw Object.assign(new Error(`digiCAR respondió ${r.status}`), { status: r.status });
  return r.json();
}

async function login() {
  const usuario = (process.env.DIGICAR_USUARIO ?? '').trim();
  const clave = process.env.DIGICAR_CLAVE ?? '';
  if (!usuario || !clave) throw new Error('faltan DIGICAR_USUARIO y DIGICAR_CLAVE en el entorno');
  let j;
  try {
    j = await pedir('POST', '/api/auth/login', { cuerpo: { username: usuario, password: clave } });
  } catch (e) {
    if (e.status === 401) throw new Error('digiCAR rechazó el usuario o la clave');
    throw e;
  }
  if (!j.token) throw new Error('digiCAR no devolvió token');
  return j.token;
}

async function listarBuses(token) {
  const filas = [];
  for (let page = 0; page < 20; page++) {
    const j = await pedir('POST', '/api/entitiesQuery/find', {
      token,
      cuerpo: {
        entityFilter: { type: 'entityType', resolveMultiple: true, entityType: 'DEVICE' },
        pageLink: { page, pageSize: 500, sortOrder: { key: { type: 'ENTITY_FIELD', key: 'name' }, direction: 'ASC' } },
        entityFields: [{ type: 'ENTITY_FIELD', key: 'name' }, { type: 'ENTITY_FIELD', key: 'label' }],
        latestValues: [],
      },
    });
    for (const d of j.data ?? []) {
      const f = d.latest?.ENTITY_FIELD ?? {};
      filas.push({ id: d.entityId?.id, nombre: f.name?.value ?? '', etiqueta: f.label?.value ?? '' });
    }
    if (!j.hasNext) break;
  }
  return filas;
}

const lista = (x) => (Array.isArray(x) ? x : []);

async function datosDeBus(token, id) {
  const base = `/api/plugins/telemetry/DEVICE/${id}`;
  const filas = [];
  const avisos = [];
  const intentar = async (what, fn) => {
    try {
      return await fn();
    } catch (e) {
      avisos.push(`${what}: ${e.status ? `ruta no disponible (${e.status})` : e.message}`);
      return null;
    }
  };
  const claves = lista(await intentar('claves de telemetría', () => pedir('GET', `${base}/keys/timeseries`, { token })));
  if (claves.length) {
    const v = await intentar('valores de telemetría', () =>
      pedir('GET', `${base}/values/timeseries`, { token, query: { keys: claves.join(',') } }));
    for (const k of claves) {
      const p = v?.[k]?.[0];
      filas.push({ nombre: k, tipo: 'telemetría', valor: p?.value, ts: p?.ts ? Number(p.ts) : null });
    }
  }
  for (const sc of SCOPES) {
    const ks = lista(await intentar(`claves ${sc}`, () => pedir('GET', `${base}/keys/attributes/${sc}`, { token })));
    if (!ks.length) continue;
    const v = await intentar(`valores ${sc}`, () =>
      pedir('GET', `${base}/values/attributes/${sc}`, { token, query: { keys: ks.join(',') } }));
    const porClave = new Map(lista(v).map((a) => [a.key, a]));
    for (const k of ks) {
      const a = porClave.get(k);
      filas.push({ nombre: k, tipo: `atributo ${sc.replace('_SCOPE', '')}`, valor: a?.value, ts: a?.lastUpdateTs ?? null });
    }
  }
  return { filas, avisos };
}

function imprimirTabla(filas) {
  const ahora = Date.now();
  const cols = filas
    .sort((a, b) => a.tipo.localeCompare(b.tipo) || a.nombre.localeCompare(b.nombre))
    .map((f) => [`${USADAS.includes(f.nombre) ? '* ' : '  '}${f.nombre}`, f.tipo, mostrarValor(f.valor), horaChile(f.ts), haceTexto(f.ts, ahora)]);
  const cab = ['dato (* = ya lo usamos)', 'tipo', 'último valor', 'hora Chile', 'antigüedad'];
  const w = cab.map((c, i) => Math.max(c.length, ...cols.map((r) => r[i].length)));
  const linea = (r) => r.map((c, i) => c.padEnd(w[i])).join('  ');
  console.log(linea(cab));
  for (const r of cols) console.log(linea(r));
}

async function main() {
  const pedidas = process.argv.slice(2).map(ppuClave).filter(Boolean);
  const token = await login();
  const todos = await listarBuses(token);
  let elegidos;
  if (pedidas.length) {
    elegidos = pedidas.map((p) => todos.find((f) => ppuClave(f.nombre) === p || ppuClave(f.etiqueta) === p));
    pedidas.forEach((p, i) => { if (!elegidos[i]) console.log(`No encontré el bus ${p} en digiCAR.`); });
    elegidos = elegidos.filter(Boolean);
  } else {
    elegidos = todos.filter((f) => /^SR/.test(ppuClave(f.nombre))).slice(0, 2);
  }
  if (!elegidos.length) throw new Error('no hay buses para consultar');
  const porBus = [];
  for (const b of elegidos) {
    console.log(`\n=== ${b.nombre} ===`);
    const { filas, avisos } = await datosDeBus(token, b.id);
    imprimirTabla(filas);
    avisos.forEach((a) => console.log(`(aviso) ${a}`));
    porBus.push(filas);
  }
  console.log(`\n=== Unión de nombres (${elegidos.length} buses) ===`);
  for (const e of unirNombres(porBus)) console.log(`${e.usada ? '* ' : '  '}${e.nombre}  [${[...e.tipos].join(', ')}]`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  });
}
