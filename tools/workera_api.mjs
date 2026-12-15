// Cliente del reloj control Workera (https://workera.com) para bajar las marcas de asistencia. Lo usa asistencia_sync.mjs.
// Lista CERRADA de rutas (plan tasks/plan-asistencia-workera.md, "Robot de Workera"): nada que modifique datos.
// El log de GitHub es público: ningún error de este archivo lleva clave, cookies, cuerpo cifrado, URL con datos ni CSV.
//
// Login (visto en la página): GET /auth/prepare → GET /auth/key (texto) → POST /auth/login con cuerpo = string JSON
// `key + CryptoJS.AES.encrypt(JSON.stringify({username, password}), key)` (frase de CryptoJS: "Salted__" + sal de 8 bytes,
// EVP_BytesToKey MD5 de 1 vuelta → llave 32 + IV 16, AES-256-CBC, base64). Éxito = 200 + cookie SID.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const BASE_POR_DEFECTO = 'https://workera.com';
export const TIMEOUT_MS = 60000;
/// Empresa por defecto (nickname en Workera; no es secreto). La cuenta tiene también un alias que no se usa.
export const EMPRESA_POR_DEFECTO = 'STURBANO';

/// Lista cerrada: 'MÉTODO /ruta'. Cualquier otra cosa lanza antes de salir a la red.
export const RUTAS = new Set([
  'GET /auth/prepare',
  'GET /auth/key',
  'POST /auth/login',
  'POST /auth/validate-security-settings',
  'GET /auth/get-user-companies',
  'POST /api/rc/attendance-record-external-report',
]);

/// Credenciales rechazadas (o login sin sesión). El robot NO reintenta: pausa 1 h.
export class LoginRechazado extends Error {
  constructor(m = 'Workera rechazó el login') { super(m); this.name = 'LoginRechazado'; }
}
/// Red caída, timeout o 5xx: sirve reintentar.
export class Red extends Error {
  constructor(m = 'falla de red con Workera') { super(m); this.name = 'Red'; }
}
/// Respuesta que no se entiende o con estado inesperado (sin el cuerpo).
export class Respuesta extends Error {
  constructor(m = 'respuesta inesperada de Workera') { super(m); this.name = 'Respuesta'; }
}

// ------------------------------------------------------------------ cifrado (compatible con CryptoJS.AES.encrypt(texto, frase))

/// EVP_BytesToKey (MD5, 1 iteración): llave de 32 bytes + IV de 16 desde la frase y la sal.
function llaveEIv(frase, sal) {
  let previo = Buffer.alloc(0);
  const partes = [];
  let largo = 0;
  while (largo < 48) {
    previo = createHash('md5').update(Buffer.concat([previo, Buffer.from(frase, 'utf8'), sal])).digest();
    partes.push(previo);
    largo += previo.length;
  }
  const todo = Buffer.concat(partes);
  return { llave: todo.subarray(0, 32), iv: todo.subarray(32, 48) };
}

/// base64("Salted__" + sal + AES-256-CBC/PKCS7). La sal es aleatoria (8 bytes) salvo en las pruebas.
export function cifrar(texto, frase, sal = randomBytes(8)) {
  if (sal.length !== 8) throw new Error('la sal debe tener 8 bytes');
  const { llave, iv } = llaveEIv(frase, sal);
  const c = createCipheriv('aes-256-cbc', llave, iv);
  const datos = Buffer.concat([c.update(Buffer.from(texto, 'utf8')), c.final()]);
  return Buffer.concat([Buffer.from('Salted__'), sal, datos]).toString('base64');
}

/// Inverso de [cifrar] (solo para pruebas).
export function descifrar(base64, frase) {
  const b = Buffer.from(base64, 'base64');
  if (b.subarray(0, 8).toString() !== 'Salted__') throw new Error('sin cabecera Salted__');
  const { llave, iv } = llaveEIv(frase, b.subarray(8, 16));
  const d = createDecipheriv('aes-256-cbc', llave, iv);
  return Buffer.concat([d.update(b.subarray(16)), d.final()]).toString('utf8');
}

/// Cuerpo del login: string JSON de `key + cifrado`.
export const cuerpoLogin = (key, usuario, clave, sal) =>
  JSON.stringify(key + cifrar(JSON.stringify({ username: usuario, password: clave }), key, sal));

// ------------------------------------------------------------------ cookies

/// Aplica las cabeceras Set-Cookie a un Map nombre → valor (Max-Age=0 o valor vacío la borra).
export function aplicarSetCookie(jar, setCookies) {
  for (const sc of setCookies ?? []) {
    const [par, ...attrs] = String(sc).split(';');
    const i = par.indexOf('=');
    if (i <= 0) continue;
    const nombre = par.slice(0, i).trim();
    const valor = par.slice(i + 1).trim();
    const vence = attrs.some((a) => /^\s*max-age\s*=\s*0*\s*$/i.test(a));
    if (!valor || vence) jar.delete(nombre);
    else jar.set(nombre, valor);
  }
}

const cabeceraCookie = (jar) => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

// ------------------------------------------------------------------ respuesta de get-user-companies

/// Empresa (slug) desde la respuesta de get-user-companies. Se acepta un arreglo o un objeto con un arreglo adentro
/// (data/companies/…), y por empresa se prueba nickname (el valor real de Company), slug, company, code, id. Con [preferida] elige la que la nombre; sin ella,
/// la única. Si no puede, lanza Respuesta SOLO con los nombres de los campos (nunca valores).
export function empresaDe(json, preferida = '') {
  const lista = Array.isArray(json) ? json
    : Object.values(json && typeof json === 'object' ? json : {}).find((v) => Array.isArray(v)) ?? [];
  const campos = ['nickname', 'slug', 'company', 'companyCode', 'code', 'id']; // nickname = lo que va en Company y en /app/<empresa>/
  const claves = (e) => (e && typeof e === 'object' ? campos.map((c) => e[c]).filter((v) => typeof v === 'string' || typeof v === 'number').map(String) : []);
  const quiere = String(preferida ?? '').trim().toLowerCase();
  let elegida = null;
  if (quiere) elegida = lista.find((e) => claves(e).some((v) => v.toLowerCase() === quiere) || Object.values(e ?? {}).some((v) => typeof v === 'string' && v.toLowerCase() === quiere));
  else if (lista.length === 1) elegida = lista[0];
  const slug = elegida ? claves(elegida)[0] : null;
  if (!slug) {
    const k = lista[0] && typeof lista[0] === 'object' ? Object.keys(lista[0]).join(',') : '-';
    throw new Respuesta(`no se pudo elegir la empresa (${lista.length} empresas${quiere ? ', WORKERA_EMPRESA no coincide' : ', defina WORKERA_EMPRESA'}; campos: ${k})`);
  }
  return slug;
}

const FECHA = /^\d{4}-\d{2}-\d{2}$/;

// ------------------------------------------------------------------ cliente

export class ClienteWorkera {
  constructor({ usuario, clave, empresa = '', base = BASE_POR_DEFECTO, fetchFn = globalThis.fetch, ipCliente = '127.0.0.1', sal } = {}) {
    if (!usuario || !clave) throw new LoginRechazado('faltan WORKERA_USUARIO / WORKERA_CLAVE');
    this._usuario = usuario;
    this._clave = clave;
    this.empresaPreferida = empresa || EMPRESA_POR_DEFECTO;
    this.base = String(base).replace(/\/+$/, '');
    this._fetch = fetchFn;
    this._ip = ipCliente;
    this._sal = sal; // solo pruebas
    this.jar = new Map();
    this.empresa = null;
  }

  /// Un pedido de la lista cerrada. Devuelve {status, texto}. Nunca incluye la URL ni el cuerpo en los errores.
  async _pedir(metodo, ruta, { cuerpo, cabeceras = {} } = {}) {
    if (!RUTAS.has(`${metodo} ${ruta}`)) throw new Error('ruta fuera de la lista cerrada de Workera');
    const h = {
      accept: 'application/json, text/plain, */*', origin: this.base, referer: `${this.base}/app/login`, ...cabeceras,
    };
    const c = cabeceraCookie(this.jar);
    if (c) h.cookie = c;
    if (cuerpo !== undefined) h['content-type'] = 'application/json';
    let res;
    try {
      res = await this._fetch(`${this.base}${ruta}`, {
        method: metodo, headers: h, body: cuerpo, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new Red();
    }
    aplicarSetCookie(this.jar, res.headers?.getSetCookie?.() ?? []);
    let texto;
    try {
      texto = await res.text();
    } catch {
      throw new Red();
    }
    if (res.status >= 500) throw new Red(`Workera respondió ${res.status}`);
    return { status: res.status, texto, tipo: res.headers?.get?.('content-type') ?? '' };
  }

  /// Entra y deja la empresa fijada. LoginRechazado = no reintentar.
  async login() {
    this.jar.clear();
    await this._pedir('GET', '/auth/prepare');
    this.jar.clear(); // prepare limpia las cookies de la página
    const k = await this._pedir('GET', '/auth/key');
    const key = k.texto.trim();
    if (k.status !== 200 || !key) throw new Respuesta('Workera no entregó la llave de login');
    const cuerpo = () => cuerpoLogin(key, this._usuario, this._clave, this._sal);
    const cab = { recaptcha: 'null' };
    // Desde aquí el POST de login puede haber salido: NUNCA se reintenta (cada intento fallido cuenta para el captcha/bloqueo
    // de la cuenta). Todo error que salga de este tramo lleva `noReintentar`.
    try {
      const l = await this._pedir('POST', '/auth/login', { cuerpo: cuerpo(), cabeceras: cab });
      // Todo lo que no sea 200 (+ cookie SID) es un rechazo (400/401/403/422/429/3xx…); solo la red y los 5xx son Red.
      if (l.status !== 200 || !this.jar.has('SID')) throw new LoginRechazado(l.status === 200 ? 'login sin sesión (SID)' : undefined);
      const v = await this._pedir('POST', '/auth/validate-security-settings', { cuerpo: cuerpo(), cabeceras: cab });
      if (v.status !== 200) throw new LoginRechazado();
      const e = await this._pedir('GET', '/auth/get-user-companies', { cabeceras: { company: 'null', ip_client: this._ip } });
      if (e.status !== 200) throw new Respuesta(`get-user-companies respondió ${e.status}`);
      let json;
      try {
        json = JSON.parse(e.texto);
      } catch {
        throw new Respuesta('get-user-companies no devolvió JSON');
      }
      this.empresa = empresaDe(json, this.empresaPreferida);
    } catch (err) {
      err.noReintentar = true;
      throw err;
    }
    this.jar.set('company', this.empresa);
  }

  /// CSV (formato 11) de las marcas de [employeeIds] entre [desde] y [hasta] ('AAAA-MM-DD'). Devuelve el texto.
  async exportarMarcas({ desde, hasta, employeeIds }) {
    if (!this.empresa) throw new Error('falta login()');
    if (!FECHA.test(desde) || !FECHA.test(hasta) || desde > hasta) throw new Error('rango de fechas inválido');
    if (!Array.isArray(employeeIds) || !employeeIds.length) throw new Error('faltan employeeIds');
    const cuerpo = JSON.stringify({
      start: desde, end: hasta,
      filters: {
        status: 'ACTIVO', branchOfficeIds: null, departmentIds: null, costCenterIds: null, attTypeId: null, text: null,
        initHour: '', endHour: '', employeeIds,
      },
      sort: { field: 'datetime', type: 'DESC' }, page: 1, perPage: 10, recordExportTypeId: '11', extension: 'csv',
    });
    const r = await this._pedir('POST', '/api/rc/attendance-record-external-report', {
      cuerpo,
      cabeceras: {
        company: this.empresa, ip_client: this._ip,
        referer: `${this.base}/app/${this.empresa}/ac/report/attendance?tab=attendance-record`,
      },
    });
    if ([401, 403].includes(r.status)) throw new LoginRechazado('sesión de Workera no válida');
    if (r.status !== 200) throw new Respuesta(`export respondió ${r.status}`);
    if (/json/i.test(r.tipo)) throw new Respuesta('el export devolvió JSON en vez de CSV');
    return r.texto;
  }
}
