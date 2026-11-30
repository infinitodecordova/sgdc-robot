// Cuadra con IA (fase 5): Gemini SOLO redacta una explicación corta de cada hallazgo nuevo y un resumen del turno.
// Las reglas (cuadra.mjs) deciden todo; Gemini nunca corrige ni escribe en el semáforo, y si falla Cuadra usa su
// texto fijo. Nunca lanza: cualquier fallo devuelve null.
//
// Privacidad: en el plan gratis Google puede usar lo que se manda para mejorar sus productos. Por eso a Gemini solo
// va patente, pistola, hora, %, kWh (`limpiar()` quita cualquier otro campo y descarta el hallazgo si en `dice` hay
// correo, RUT o algo que parezca nombre de persona). El log de GitHub Actions es público: nunca se imprime la clave,
// la URL, los headers ni el cuerpo del error.
//
// Config en `config/cuadra`: ia (false apaga), iaModelo (default 'gemini-3.5-flash-lite'), iaTope (llamadas por día,
// default 20: el límite gratis de Google no es público y se ha bajado antes).
// Contador en `privado/cuadra_ia` = { dia: 'AAAA-MM-DD' (hora del Pacífico: ahí reinicia Google su cuota diaria), n }.
// Costo: 1 lectura + 1 escritura por llamada (solo cuando de verdad se va a llamar).

import { readFileSync } from 'node:fs';
import { chile } from './auto_correccion.mjs';
import { recorteSeguro } from './log_seguro.mjs';

const MODELO = 'gemini-3.5-flash-lite';
const TOPE = 20;
const TIMEOUT_MS = 20000;
const MAX_CASOS = 25; // por llamada; los que sobren quedan para la próxima pasada
const MAX_TEXTO = 280;
const MAX_RESUMEN = 300;
const FUENTES = new Set(['sgdc', 'cargador', 'patio', 'digicar', 'anotado']);
const CAMPOS_PROPONE = new Set(['coordenada', 'incidencia', 'pistolaNueva', 'pctCambio', 'pctInicial', 'pctFinal', 'ppu']);

const RE_CORREO = /[^\s@]+@[^\s@]+/;
const RE_RUT = /\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]/;
const RE_NOMBRE = /\p{Lu}\p{Ll}{2,}\s+\p{Lu}\p{Ll}{2,}/u; // dos palabras seguidas con mayúscula inicial: "Nelson Rojas"
const RE_CODIGO = /^[A-Z0-9-]{1,12}$/;
const RE_TIPO = /^[A-Z][A-Z0-9_]{1,24}$/; // tipos de hallazgo: PCT_FINAL, INICIO_SIN_DATO…

let avisoSinClave = false;
/// Solo para las pruebas.
export const _reiniciarIA = () => { avisoSinClave = false; };

let contexto = null;
function leerContexto() {
  contexto ??= readFileSync(new URL('./cuadra_contexto.md', import.meta.url), 'utf8');
  return contexto;
}

const INSTRUCCIONES = `
INSTRUCCIONES DE ESTA TAREA
Recibes un JSON con "resumen" (el estado del turno) y "casos" (hallazgos nuevos, cada uno con id, tipo, nivel, ppu,
pistola, hora, pruebas y lo que propone la regla). Responde SOLO un JSON { "casos": [{ "id", "texto" }], "resumen" }.
- Un "texto" por cada caso recibido, con el mismo id, de máximo ${MAX_TEXTO} caracteres: qué pasó, qué fuente lo dice
  (con la hora) y dónde corregirlo en la app.
- "resumen": máximo ${MAX_RESUMEN} caracteres, el estado del turno en una o dos frases.
- Español chileno simple. No inventes datos que no estén en el caso. No culpes a ninguna persona.`;

// ------------------------------------------------------------------ privacidad

const hhmm = (t) => {
  if (t == null) return null;
  const { hm } = chile(new Date(Number(t)));
  return `${String(Math.floor(hm / 100)).padStart(2, '0')}:${String(hm % 100).padStart(2, '0')}`;
};
const ms = (d) => (d == null ? null : d instanceof Date ? d.getTime() : d?.toDate ? d.toDate().getTime() : Number(d));

/// ¿El texto trae algo que parezca dato personal?
export function sospechoso(texto) {
  const t = String(texto ?? '');
  return RE_CORREO.test(t) || RE_RUT.test(t) || RE_NOMBRE.test(t) || t.length > 160;
}

const valorSeguro = (v) => v == null || (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && RE_CODIGO.test(v.toUpperCase()));

/// Deja solo lo permitido de un hallazgo para mandarlo a Gemini. Devuelve null si no es seguro mandarlo.
export function limpiar(h) {
  if (!h || typeof h !== 'object') return null;
  const tipo = String(h.tipo ?? '');
  const nivel = String(h.nivel ?? '');
  if (!RE_TIPO.test(tipo) || !['seguro', 'propuesta', 'dudoso'].includes(nivel)) return null;
  const ppu = h.ppu == null ? null : String(h.ppu).toUpperCase();
  const pistola = h.pistola == null ? null : String(h.pistola).toUpperCase();
  if ((ppu != null && !RE_CODIGO.test(ppu)) || (pistola != null && !RE_CODIGO.test(pistola))) return null;
  const pruebas = [];
  for (const p of Array.isArray(h.pruebas) ? h.pruebas : []) {
    if (!FUENTES.has(p?.fuente)) return null;
    const dice = String(p.dice ?? '');
    if (sospechoso(dice)) return null;
    pruebas.push({ fuente: p.fuente, dice, hora: hhmm(p.hora) });
  }
  const propone = {};
  for (const [k, v] of Object.entries(h.propone ?? {})) {
    if (!CAMPOS_PROPONE.has(k)) continue; // campo no permitido: se quita
    if (!valorSeguro(v)) return null;
    propone[k] = v;
  }
  const hora = hhmm(pruebas.length ? ms(h.pruebas[0]?.hora) : h.visto);
  return { id: String(h.id), tipo, nivel, ppu, pistola, hora, pruebas, propone: Object.keys(propone).length ? propone : null };
}

/// Lo que identifica "el contenido" de un hallazgo para saber si hay que volver a explicarlo.
export const claveIA = (h) => [h.tipo, h.nivel, h.ppu ?? '', h.pistola ?? ''].join('|');

/// ¿Hay que explicarlo? Abierto, con algo que decir, y sin explicación o con contenido distinto al explicado.
export const esNuevo = (h) => h.estado === 'abierto' && !h.informativo && h.id != null && (!h.textoIA || h.iaClave !== claveIA(h));

// ------------------------------------------------------------------ cuota diaria

const diaPacifico = (ahora) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(ahora);

/// Reserva una llamada del día. Devuelve false si ya se llegó al tope. (Cuenta antes de llamar: más seguro.)
async function reservar(db, tope, ahora) {
  const ref = db.doc('privado/cuadra_ia');
  const dia = diaPacifico(ahora);
  const d = (await ref.get()).data() ?? {};
  const n = d.dia === dia ? Number(d.n) || 0 : 0;
  if (n >= tope) return false;
  await ref.set({ dia, n: n + 1 });
  return true;
}

// ------------------------------------------------------------------ llamada

const ESQUEMA = {
  type: 'object',
  properties: {
    casos: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, texto: { type: 'string' } }, required: ['id', 'texto'] } },
    resumen: { type: 'string' },
  },
  required: ['casos', 'resumen'],
};

/// Error con mensaje fijo (nunca trae trozos de lo que respondió Gemini).
class ErrorFijo extends Error {}

/// POST a Gemini (la clave solo va en el header). Devuelve la respuesta; el que llama revisa `ok`.
async function llamar({ modelo, clave, cuerpo, fetchImpl, timeoutMs }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await (fetchImpl ?? globalThis.fetch)(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': clave },
      body: JSON.stringify(cuerpo),
      signal: ctl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/// Explica los hallazgos nuevos con Gemini (una sola llamada). Devuelve { casos: { id: texto }, resumen } o null.
/// `db` solo se usa para el tope diario. Nunca lanza.
export async function explicar({ hallazgos, resumen, config = {}, db, fetchImpl, ahora = new Date(), timeoutMs = TIMEOUT_MS }) {
  const clave = process.env.GEMINI_API_KEY;
  try {
    if (config?.ia === false) return null;
    if (!clave) {
      if (!avisoSinClave) console.log('Cuadra: sin IA (sin clave)');
      avisoSinClave = true;
      return null;
    }
    const casos = [];
    for (const h of Object.values(hallazgos ?? {})) {
      if (casos.length >= MAX_CASOS) break;
      if (!esNuevo(h)) continue;
      const c = limpiar(h);
      if (c) casos.push(c);
    }
    if (!casos.length) return null;
    const tope = Math.min(Number(config?.iaTope) || TOPE, 100);
    if (!(await reservar(db, tope, ahora))) {
      console.log(`Cuadra: sin IA (tope diario de ${tope} llamadas)`);
      return null;
    }
    const modelo = typeof config?.iaModelo === 'string' && /^[\w.-]+$/.test(config.iaModelo) ? config.iaModelo : MODELO;
    const r = resumen ?? {};
    const entrada = {
      resumen: { estado: r.estado, linea: r.linea, porRevisar: r.porRevisar, corregidas: r.corregidas, descartadas: r.descartadas },
      casos,
    };
    const cuerpo = {
      systemInstruction: { parts: [{ text: `${leerContexto()}\n${INSTRUCCIONES}` }] },
      contents: [{ role: 'user', parts: [{ text: JSON.stringify(entrada) }] }],
      generationConfig: {
        maxOutputTokens: Math.min(4000, 400 + 120 * casos.length),
        responseMimeType: 'application/json',
        responseJsonSchema: ESQUEMA,
        thinkingConfig: { thinkingLevel: 'MINIMAL' },
      },
    };
    const res = await llamar({ modelo, clave, cuerpo, fetchImpl, timeoutMs });
    if (!res?.ok) {
      console.log(`Cuadra: IA no respondió (HTTP ${Number(res?.status) || '?'}); se usa el texto fijo.`);
      return null;
    }
    const j = await res.json();
    const texto = (j?.candidates?.[0]?.content?.parts ?? []).map((p) => p?.text ?? '').join('');
    let out;
    try {
      out = JSON.parse(texto);
    } catch {
      throw new ErrorFijo('respuesta no es JSON');
    }
    if (!Array.isArray(out?.casos) || typeof out?.resumen !== 'string') throw new ErrorFijo('respuesta sin el formato pedido');
    const ids = new Set(casos.map((c) => c.id));
    const salida = {};
    for (const c of out.casos) {
      if (!ids.has(c?.id) || typeof c?.texto !== 'string' || !c.texto.trim()) throw new ErrorFijo('caso desconocido o vacío');
      salida[c.id] = c.texto.trim().slice(0, MAX_TEXTO);
    }
    if (!Object.keys(salida).length) return null;
    return { casos: salida, resumen: out.resumen.trim().slice(0, MAX_RESUMEN) };
  } catch (e) {
    const crudo = clave ? String(e?.message ?? e).split(clave).join('[oculto]') : String(e?.message ?? e);
    const m = e?.name === 'AbortError' ? 'tiempo agotado' : e instanceof ErrorFijo ? e.message : recorteSeguro(crudo);
    console.log(`Cuadra: IA falló (${m}); se usa el texto fijo.`);
    return null;
  }
}

// ------------------------------------------------------------------ informe semanal

const MAX_SEMANA = 400;
const INSTRUCCIONES_SEMANA = `
INSTRUCCIONES DE ESTA TAREA
Recibes un JSON "informe" con la semana anterior de la electrolinera: "pistolas" (cortes y fallas por pistola), "errores"
(tipos de hallazgo de Cuadra y cuántas veces), "bajoMeta" (buses que terminaron bajo la meta y cuántas veces) y
"correcciones". Responde SOLO un JSON { "resumen" } de máximo ${MAX_SEMANA} caracteres, en tono de compañero de equipo
("Esta semana B11-R fue la que más cortó…"): lo más importante primero, qué mirar la próxima semana. Español chileno
simple. Usa solo los datos recibidos. No culpes a ninguna persona. Nombra a una pistola como "la que más cortó" solo si
está sola en la lista de "pistolas" o tiene más problemas que las demás; si hay empate, dilo sin elegir una. Si
"pistolas" viene vacía, di que no hubo pistolas con problemas repetidos. Los tipos de "errores" dilos con palabras
humanas (PISTOLA = pistola mal anotada, SIN_ANOTAR = carga sin anotar, PCT_FINAL = % final distinto), no con el código.`;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/// Del informe semanal deja solo pistolas, tipos, patentes y números (si algo no calza el código, se descarta esa fila).
export function limpiarSemana(inf) {
  const filas = (l, f) => (Array.isArray(l) ? l : []).map(f).filter(Boolean).slice(0, 10);
  const cod = (v) => (typeof v === 'string' && RE_CODIGO.test(v.toUpperCase()) ? v.toUpperCase() : null);
  const c = inf?.correcciones ?? {};
  return {
    pistolas: filas(inf?.pistolas, (x) => (cod(x?.pistola) ? { pistola: cod(x.pistola), cortes: num(x.cortes), fallas: num(x.fallas) } : null)),
    errores: filas(inf?.errores, (x) => (RE_TIPO.test(String(x?.tipo)) ? { tipo: x.tipo, n: num(x.n) } : null)),
    bajoMeta: filas(inf?.bajoMeta, (x) => (cod(x?.ppu) ? { ppu: cod(x.ppu), n: num(x.n) } : null)),
    correcciones: { aplicadas: num(c.aplicadas), descartadas: num(c.descartadas), corregidas: num(c.corregidas) },
  };
}

/// Resumen de la semana con Gemini (una llamada, cuenta en el tope diario). Devuelve el texto o null. Nunca lanza.
export async function explicarSemana({ informe, config = {}, db, fetchImpl, ahora = new Date(), timeoutMs = TIMEOUT_MS }) {
  const clave = process.env.GEMINI_API_KEY;
  try {
    if (config?.ia === false || !clave) return null;
    const entrada = limpiarSemana(informe);
    if (!entrada.pistolas.length && !entrada.errores.length && !entrada.bajoMeta.length) return null;
    const tope = Math.min(Number(config?.iaTope) || TOPE, 100);
    if (!(await reservar(db, tope, ahora))) {
      console.log(`Cuadra: sin IA para la semana (tope diario de ${tope} llamadas)`);
      return null;
    }
    const modelo = typeof config?.iaModelo === 'string' && /^[\w.-]+$/.test(config.iaModelo) ? config.iaModelo : MODELO;
    const cuerpo = {
      systemInstruction: { parts: [{ text: `${leerContexto()}\n${INSTRUCCIONES_SEMANA}` }] },
      contents: [{ role: 'user', parts: [{ text: JSON.stringify({ informe: entrada }) }] }],
      generationConfig: {
        maxOutputTokens: 800,
        responseMimeType: 'application/json',
        responseJsonSchema: { type: 'object', properties: { resumen: { type: 'string' } }, required: ['resumen'] },
        thinkingConfig: { thinkingLevel: 'MINIMAL' },
      },
    };
    const res = await llamar({ modelo, clave, cuerpo, fetchImpl, timeoutMs });
    if (!res?.ok) {
      console.log(`Cuadra: IA no respondió para la semana (HTTP ${Number(res?.status) || '?'}); se usa el texto fijo.`);
      return null;
    }
    const j = await res.json();
    const texto = (j?.candidates?.[0]?.content?.parts ?? []).map((p) => p?.text ?? '').join('');
    let out;
    try {
      out = JSON.parse(texto);
    } catch {
      throw new ErrorFijo('respuesta no es JSON');
    }
    const t = typeof out?.resumen === 'string' ? out.resumen.trim().slice(0, MAX_SEMANA) : '';
    if (!t) throw new ErrorFijo('respuesta sin el formato pedido');
    if (RE_CORREO.test(t) || RE_RUT.test(t) || RE_NOMBRE.test(t)) throw new ErrorFijo('texto con algo que parece dato personal');
    return t;
  } catch (e) {
    const crudo = clave ? String(e?.message ?? e).split(clave).join('[oculto]') : String(e?.message ?? e);
    const m = e?.name === 'AbortError' ? 'tiempo agotado' : e instanceof ErrorFijo ? e.message : recorteSeguro(crudo);
    console.log(`Cuadra: IA falló en la semana (${m}); se usa el texto fijo.`);
    return null;
  }
}
