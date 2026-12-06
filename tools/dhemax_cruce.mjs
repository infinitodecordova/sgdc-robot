// Cruce de lo anotado en el semáforo con las cargas reales de los cargadores (Dhemax).
// Lo usan revision_turnos.mjs (avisa), cierre_automatico.mjs (corrige si el SGDC no está al día) y
// revisar_con_dhemax.mjs (revisión hacia atrás). Sin Firestore: funciones puras + la descarga de Dhemax.
//
// Dhemax sabe pistola, hora, % y kWh de cada carga, pero NO qué bus cargó. El dueño de cada carga sale de:
//   1. El SGDC: si tiene una carga en la misma pistola que termina a ±5 min (o parte a ±20 min), su patente
//      es la del bus ("confirmada"). Ojo: el SGDC a veces trae la patente mal digitada en el cargador.
//   2. Lo anotado por el bombero: misma pistola y % inicial parecido ("probable"). Si dos cargas de esa
//      pistola calzan casi igual de bien, queda "ambigua" y no se usa para corregir.
// Cargas seguidas en la misma pistola (la siguiente parte a <45 min y en el % donde quedó la anterior) son
// el mismo bus reconectado: se juntan en una sola (primer % inicial → último % final, kWh sumados).
// Carga continuada en otra pistola (SRRW73 20-11: B11-R 80→84 y, por una falla, terminó en B9-L 84→99): si el %
// final anotado no calza con su carga y hay UNA carga sin dueño que parte <90 min después, en el % donde quedó (±2)
// y termina en el % anotado, se juntan (continuadas).
// Los intentos fallidos (<1 kWh) no cuentan. Si un bus no tiene carga en su pistola y en otra hay una sin
// anotar con su mismo % inicial, se sugiere que la pistola se anotó mal (SRPK75 20-11: A1-L → A2-L).
// Cargas en curso: Dhemax ya las trae, con fin = última lectura del medidor (~cada 5 min) y sf/kwh subiendo
// (visto el 24-11). marcarEnCurso() las marca con `enCurso` (pistola "Charging" en el vivo); su % final no es
// definitivo y no se usa para corregir.
// Ojo: cerca del 100 % Dhemax marca 1–3 puntos menos (el último SoC se lee antes del término); quien
// compare % finales tiene que aceptarlo (calzaFinal).
// Comprobado el 24-11-2026: 378/402 cargas del SGDC calzan con Dhemax (las 24 restantes eran de un día
// que no se pidió) y 19/20 cargas completadas a mano desde el registro del cargador son idénticas.

import { SesionDhemax, diaChile } from './dhemax_api.mjs';

export const PISTOLAS = new Set([
  'B7-L', 'B7-R', 'B8-L', 'B8-R', 'B9-L', 'B9-R', 'B10-L', 'B10-R', 'B11-L', 'B11-R',
  'B12-L', 'B12-R', 'B13-L', 'B13-R', 'A1-L', 'A1-R', 'A2-L', 'A2-R', 'A3-L', 'A3-R',
  'A4-L', 'A4-R', 'A5-L', 'A5-R', 'A6-L', 'A6-R',
]);

const MIN = 60000;
const DUENO_FIN_MIN = 5; // SGDC y Dhemax terminan casi al mismo segundo (mediana 0 min)
const DUENO_INICIO_MIN = 20; // el SGDC a veces parte varios minutos tarde
const RECONEXION_MIN = 45; // hueco máximo entre dos cargas del mismo bus en la misma pistola (SRPK28 19-11: 25 min)
const RECONEXION_PCT = 5; // la siguiente parte en el % donde quedó la anterior (±; el último SoC llega atrasado)
const CONTINUA_MIN = 90; // carga continuada en otra pistola: parte a menos de esto del fin de la anterior
const CONTINUA_PCT = 2; // … en el % donde quedó la anterior (±)
const KWH_MIN = 1; // menos que esto es un intento fallido (SRSC39 22-11: 1 min, 0 kWh): no cuenta como carga
export const OTRA_PISTOLA_PCT = 3; // % inicial para sugerir que la pistola se anotó mal
export const PROBABLE_PCT = 5; // % inicial anotado vs el del cargador para "probable"
// Dhemax a veces registra la carga tarde (25-11 en la mañana: 15–35 min) y entonces su % inicial es el de ese
// momento, ya avanzada (4–9 puntos de más). Hasta 12 min de atraso calzó siempre con el SGDC (±1). Vive aquí (sin
// imports cíclicos); dhemax_inicial.mjs lo reexporta.
export const ATRASO_MAX_MIN = 12;
export const ESTRICTO_PCT = 3; // para corregir sin preguntar (cierre automático)
const AMBIGUO_PCT = 2; // si otro reparto calza a menos de esto del mejor y cambia una carga de dueño, es ambigua
const PESO_FINAL = 0.5; // el % final pesa la mitad (a veces se anota la meta), y como máximo 10 puntos
const SIN_CARGA = 12; // costo de dejar un bus sin carga: siempre conviene asignar una que calce
const MAX_REPARTOS = 20000;
const CONSOLIDA_MIN = 15; // tramos de la MISMA patente (misma pistola u otra) con menos que esto entre fin e inicio = una carga
const ANOTADO_HORA_MIN = 10; // hora anotada/del patio vs inicio del tramo del cargador para decidir de quién es
const TOL_INICIO = 2; // el cargador parte más arriba que el SGDC/anotado en más que esto: le falta el primer tramo
const CRUCE_MIN = 5; // dos cargas de una misma patente que se solapan más que esto no pueden ser del mismo bus

const norma = (p) => String(p ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const ms = (d) => (d == null ? null : d instanceof Date ? d.getTime() : d?.toDate ? d.toDate().getTime() : Number(d));

// ------------------------------------------------------------------ descarga

let sesion = null;
const porDia = new Map(); // día de turno → { p: Promise<cargas>, t } (una descarga por día cada 5 min)
const CACHE_MS = 5 * MIN; // el vigilante vive ~55 min: sin esto la revisión usaría lo bajado en el cierre

/// ¿Hay usuario y clave de Dhemax en esta corrida?
export const hayDhemax = () => !!(process.env.DHEMAX_USUARIO && process.env.DHEMAX_CLAVE);

/// Días de turno de Dhemax (AAAA-MM-DD) que hay que pedir para cargas que parten en [a, b) (ms): desde el día anterior a `a`
/// hasta el día de `b`, todos los intermedios (tope 40 días).
export function diasParaPedir(a, b) {
  const dias = new Set();
  for (let t = a - 86400000, n = 0; n < 40; t += 86400000, n++) {
    dias.add(diaChile(new Date(Math.min(t, b))));
    if (t >= b) break;
  }
  dias.add(diaChile(new Date(b)));
  return [...dias];
}

/// Cargas de Dhemax que parten en [desde, hasta). Pide los días de turno que tocan (el día de turno de
/// Dhemax incluye la madrugada siguiente), cada uno una sola vez por corrida. Lanza si Dhemax falla.
export async function cargasDhemaxEntre(desde, hasta) {
  if (!hayDhemax()) throw new Error('Faltan DHEMAX_USUARIO / DHEMAX_CLAVE');
  sesion ??= new SesionDhemax(process.env.DHEMAX_USUARIO, process.env.DHEMAX_CLAVE);
  const a = ms(desde), b = ms(hasta);
  const dias = diasParaPedir(a, b);
  const listas = await Promise.all(dias.map((d) => {
    if (!porDia.has(d) || Date.now() - porDia.get(d).t > CACHE_MS) {
      const p = sesion.cargasDelDia(d);
      p.catch(() => porDia.delete(d)); // si falla, que se pueda reintentar
      porDia.set(d, { p, t: Date.now() });
    }
    return porDia.get(d).p;
  }));
  const unicas = new Map();
  for (const c of listas.flat()) {
    const i = ms(c.inicio);
    if (c.tr == null || i == null || i < a || i >= b || !c.pistola) continue;
    unicas.set(String(c.tr), { ...c }); // copia: marcarEnCurso no toca la caché
  }
  return [...unicas.values()].sort((x, y) => ms(x.inicio) - ms(y.inicio));
}

/// Le pone `ap` (cuándo el robot de Dhemax vio la carga por primera vez, de `dhemax/hoy`) a cada carga, para saber si
/// Dhemax la registró tarde y su % inicial no sirve. 1 lectura. Si no se puede leer o la carga ya no está en
/// `dhemax/hoy` queda sin `ap` (se trata como siempre). Nunca lanza.
let hoyCache = null; // { t, cargas }: una sola lectura de dhemax/hoy por pasada
const HOY_CACHE_MS = 2 * 60000;
export async function anotarAperturas(db, cargas, ahora = Date.now()) {
  try {
    if (!hoyCache || ahora - hoyCache.t > HOY_CACHE_MS) {
      hoyCache = { t: ahora, cargas: (await db.doc('dhemax/hoy').get()).data()?.cargas ?? {} };
    }
    for (const c of cargas) if (hoyCache.cargas[String(c.tr)]?.ap != null) c.ap = hoyCache.cargas[String(c.tr)].ap;
  } catch { /* sin `ap`: como antes */ }
  return cargas;
}
/// Solo para pruebas: olvida la caché de dhemax/hoy.
export const olvidarAperturas = () => { hoyCache = null; };

const EN_CURSO_SIN_VIVO_MIN = 10; // sin el vivo: en curso si la última lectura es de hace menos que esto

/// Marca `enCurso` en las cargas que siguen cargando: la última de cada pistola que está "Charging" en el vivo.
/// Si el vivo no responde, las que tienen la última lectura de hace menos de 10 min (por si acaso).
/// Devuelve cuántas marcó. Solo hace falta cerca del fin del turno (cierre automático).
export async function marcarEnCurso(cargas, ahora = Date.now()) {
  let cargando = null;
  try {
    sesion ??= new SesionDhemax(process.env.DHEMAX_USUARIO, process.env.DHEMAX_CLAVE);
    cargando = new Set((await sesion.enVivo()).filter((m) => m.pistola && /charg/i.test(m.estado ?? '')).map((m) => m.pistola));
  } catch {
    cargando = null;
  }
  const ultima = new Map();
  for (const c of cargas) {
    const u = ultima.get(c.pistola);
    if (!u || ms(c.inicio) > ms(u.inicio)) ultima.set(c.pistola, c);
  }
  let n = 0;
  for (const c of cargas) {
    c.enCurso = cargando
      ? cargando.has(c.pistola) && ultima.get(c.pistola) === c
      : ms(c.fin ?? c.inicio) > ahora - EN_CURSO_SIN_VIVO_MIN * MIN;
    if (c.enCurso) n++;
  }
  return n;
}

// ------------------------------------------------------------------ cruce

/// Une las cargas seguidas del mismo bus en la misma pistola (reconexiones).
function sesiones(cargas) {
  const porPistola = new Map();
  for (const c of [...cargas].sort((x, y) => ms(x.inicio) - ms(y.inicio))) {
    const l = porPistola.get(c.pistola) ?? [];
    const u = l[l.length - 1];
    const sigue = u && ms(c.inicio) - ms(u.fin ?? u.inicio) < RECONEXION_MIN * MIN &&
      c.socIni != null && u.sf != null && Math.abs(c.socIni - u.sf) <= RECONEXION_PCT &&
      (!u.ppuSgdc || !c.ppuSgdc || u.ppuSgdc === c.ppuSgdc);
    if (sigue) {
      u.corte ??= { pct: u.sf, hora: u.fin }; // se cortó y se reconectó en la misma pistola (la primera vez)
      u.sf = c.socFin ?? u.sf;
      u.fin = ms(c.fin) ?? u.fin;
      u.kwh = Math.round(((u.kwh ?? 0) + (c.kwh ?? 0)) * 100) / 100;
      u.tr.push(c.tr);
      u.ppuSgdc ??= c.ppuSgdc ?? null;
      u.siSgdc ??= c.siSgdc ?? null;
      u.enCurso = !!c.enCurso;
      u.ap ??= c.ap ?? null;
    } else {
      l.push({
        pistola: c.pistola, si: c.socIni, sf: c.socFin, kwh: c.kwh, ini: ms(c.inicio), fin: ms(c.fin),
        tr: [c.tr], ppuSgdc: c.ppuSgdc ?? null, siSgdc: c.siSgdc ?? null, enCurso: !!c.enCurso,
        ap: c.ap ?? null,
        // Registrada tarde por Dhemax: su % inicial no sirve (ver ATRASO_MAX_MIN).
        siTarde: c.ap != null && ms(c.inicio) != null && c.ap - ms(c.inicio) > ATRASO_MAX_MIN * MIN,
      });
    }
    porPistola.set(c.pistola, l);
  }
  return [...porPistola.values()].flat();
}

/// Patente del SGDC para cada carga de Dhemax (misma pistola, términos a ±5 min o inicios a ±20 min).
function duenosSgdc(dhemax, sgdc) {
  const out = dhemax.map((d) => ({ ...d, ppuSgdc: null, siSgdc: null }));
  for (const d of out) {
    let mejor = null;
    for (const g of sgdc) {
      if (g.pistola !== d.pistola) continue;
      const dFin = g.fin && d.fin ? Math.abs(ms(g.fin) - ms(d.fin)) : Infinity;
      const dIni = g.inicio && d.inicio ? Math.abs(ms(g.inicio) - ms(d.inicio)) : Infinity;
      if (dFin > DUENO_FIN_MIN * MIN && dIni > DUENO_INICIO_MIN * MIN) continue;
      const score = Math.min(dFin, dIni);
      if (!mejor || score < mejor.score) mejor = { score, ppu: norma(g.ppu), si: g.socInicio ?? null };
    }
    d.ppuSgdc = mejor?.ppu ?? null;
    d.siSgdc = mejor?.si ?? null;
  }
  return out;
}

/// Dueño de cada carga por HORA (Dhemax no sabe el bus): 1) el SGDC (misma pistola, ya resuelto en duenosSgdc);
/// 2) el patio ([{ ppu, pistola, desde, hasta }]: qué patente estaba en esa pistola a esa hora; opcional);
/// 3) lo anotado: el bus anotado en esa pistola cuya hora de inicio (`cargaInicio`) cae a ±10 min del inicio de la
/// carga. El % NO empareja: solo confirma. Deja `s.dueno = { ppu, fuente: 'sgdc'|'patio'|'anotado' }`.
function asignarDuenos(ses, buses, patio = []) {
  for (const s of ses) s.dueno = s.ppuSgdc ? { ppu: s.ppuSgdc, fuente: 'sgdc' } : null;
  const holgura = ANOTADO_HORA_MIN * MIN;
  for (const s of ses) {
    if (s.dueno || s.ini == null) continue;
    const quienes = new Set(patio.filter((x) => x.pistola === s.pistola && ms(x.desde) != null &&
      s.ini >= ms(x.desde) - holgura && (x.hasta == null || s.ini <= ms(x.hasta) + holgura)).map((x) => norma(x.ppu)));
    if (quienes.size === 1) s.dueno = { ppu: [...quienes][0], fuente: 'patio' };
  }
  for (const b of buses) {
    const ini = ms(b.cargaInicio);
    const ppu = norma(b.ppu ?? b.id);
    if (ini == null || !ppu) continue;
    if (ses.some((s) => s.dueno?.ppu === ppu && s.ini != null && Math.abs(s.ini - ini) <= holgura)) continue;
    const pistolas = [b.coordenada, b.incidencia === 'CAMBIO' ? b.pistolaNueva : null].filter(Boolean);
    const cand = ses.filter((s) => !s.dueno && s.ini != null && pistolas.includes(s.pistola) && Math.abs(s.ini - ini) <= holgura)
      .sort((x, y) => Math.abs(x.ini - ini) - Math.abs(y.ini - ini));
    if (cand.length && (cand.length === 1 || Math.abs(cand[0].ini - ini) < Math.abs(cand[1].ini - ini))) {
      cand[0].dueno = { ppu, fuente: 'anotado' };
    }
  }
  // Primer tramo de un bus anotado: un tramo sin dueño en la pistola del bus que empieza a ±15 min de su hora anotada, o que
  // termina menos de 15 min antes de su tramo ya identificado, es parte de la MISMA carga (reconexión antes de anotarla).
  // Si dos buses lo reclaman no se adivina.
  for (const s of ses) {
    if (s.dueno || s.ini == null) continue;
    const reclaman = new Set();
    for (const b of buses) {
      const ini = ms(b.cargaInicio);
      const ppu = norma(b.ppu ?? b.id);
      if (ini == null || !ppu) continue;
      const pistolas = [b.coordenada, b.incidencia === 'CAMBIO' ? b.pistolaNueva : null].filter(Boolean);
      if (!pistolas.includes(s.pistola)) continue;
      const suyas = ses.filter((x) => x.dueno?.ppu === ppu && x.ini != null);
      const antes = suyas.some((x) => x.dueno.fuente !== 'sgdc' && x.ini > s.ini && x.ini - (s.fin ?? s.ini) < CONSOLIDA_MIN * MIN);
      if (antes || (!suyas.length && Math.abs(s.ini - ini) <= CONSOLIDA_MIN * MIN)) reclaman.add(ppu);
    }
    if (reclaman.size === 1) s.dueno = { ppu: [...reclaman][0], fuente: 'anotado' };
  }
  // Una patente no puede tener dos cargas que se cruzan en hora: la que sale solo del patio o de lo anotado cede
  // (las del SGDC con la misma patente en dos pistolas a la vez las avisa la revisión de turnos como "dobles").
  const porPpu = new Map();
  for (const s of ses) if (s.dueno) (porPpu.get(s.dueno.ppu) ?? porPpu.set(s.dueno.ppu, []).get(s.dueno.ppu)).push(s);
  for (const l of porPpu.values()) {
    for (const a of l) {
      for (const z of l) {
        if (a === z || a.dueno?.fuente === 'sgdc' || !a.dueno || !z.dueno || a.ini == null || z.ini == null) continue;
        const cruza = Math.min(a.fin ?? a.ini, z.fin ?? z.ini) - Math.max(a.ini, z.ini) > CRUCE_MIN * MIN;
        if (cruza && (z.dueno.fuente === 'sgdc' || z.ini < a.ini)) a.dueno = null;
      }
    }
  }
}

/// Junta los tramos seguidos de la MISMA patente (misma pistola u otra, menos de 15 min entre el fin de uno y el
/// inicio del siguiente) en UNA carga: % inicial del primero, % final del último, kWh sumados, inicio del primero y
/// fin del último. Sin dueño no se junta (eso lo hace sesiones() por pistola y %).
function consolidar(ses) {
  const out = [];
  const porPpu = new Map();
  for (const s of [...ses].sort((x, y) => (x.ini ?? 0) - (y.ini ?? 0))) {
    if (!s.dueno) {
      out.push(s);
      continue;
    }
    const l = porPpu.get(s.dueno.ppu) ?? [];
    const u = l[l.length - 1];
    if (u && s.ini - (u.fin ?? u.ini) < CONSOLIDA_MIN * MIN) {
      u.tramos ??= [{ pistola: u.pistola, ini: u.ini, fin: u.fin, si: u.si, sf: u.sf, kwh: u.kwh }];
      u.tramos.push({ pistola: s.pistola, ini: s.ini, fin: s.fin, si: s.si, sf: s.sf, kwh: s.kwh });
      if (s.pistola === u.pistola || s.pistola === (u.continuaEn ?? u.pistola)) u.corte ??= { pct: u.sf, hora: u.fin };
      else {
        u.continuaEn = s.pistola;
        u.cambio ??= { pct: u.sf, hora: u.fin };
      }
      u.sf = s.sf ?? u.sf;
      u.fin = s.fin ?? u.fin;
      u.kwh = Math.round(((u.kwh ?? 0) + (s.kwh ?? 0)) * 100) / 100;
      u.tr.push(...s.tr);
      u.siSgdc ??= s.siSgdc ?? null;
      u.enCurso = !!s.enCurso;
      continue;
    }
    l.push(s);
    porPpu.set(s.dueno.ppu, l);
    out.push(s);
  }
  return out.sort((x, y) => (x.ini ?? 0) - (y.ini ?? 0));
}

/**
 * Empareja los buses anotados con las cargas de Dhemax de un turno.
 * @param buses [{ id, ppu, coordenada, pctInicial, pctFinal }] (la foto del turno o el semáforo)
 * @param dhemax cargas de Dhemax del turno (de cargasDhemaxEntre)
 * @param sgdc cargas del SGDC del turno [{ ppu, pistola, inicio, fin, socInicio? }] (puede ir vacío si el SGDC cayó)
 * @param patio (opcional) qué patente estuvo en cada pistola y cuándo [{ ppu, pistola, desde, hasta }]; la bitácora
 *   del patio llega en la fase 2. Los buses pueden traer `cargaInicio` (hora anotada de inicio) para decidir por hora.
 * @returns { porBus: Map(id → resultado), sinAnotar: [sesión], continuadas: [texto], cargas: [sesión], usadas: Set }
 *   resultado = { estado: 'confirmada'|'probable'|'ambigua'|'sin_carga', estricta, carga, opciones }
 *   carga = { pistola, si, sf, kwh, ini, fin (ms), tr: [..], ppuSgdc, enCurso }
 */
export function emparejar(buses, dhemax, sgdc = [], patio = []) {
  // Error de reserva anotado: la carga del SGDC a nombre de esa otra patente (en la pistola del bus) es del bus.
  const reservas = buses.filter((b) => b.incidencia === 'RESERVA' && b.ppuReserva);
  if (reservas.length) {
    sgdc = sgdc.map((g) => {
      const r = reservas.find((b) => norma(b.ppuReserva) === norma(g.ppu) &&
        (g.pistola === b.coordenada || g.pistola === b.pistolaNueva));
      return r ? { ...g, ppu: r.ppu ?? r.id } : g;
    });
  }
  let ses = sesiones(duenosSgdc(dhemax.filter((c) => (c.kwh ?? 0) >= KWH_MIN), sgdc));
  // Dueño de cada tramo por hora (SGDC → patio → anotado) y tramos seguidos de la misma patente = una carga.
  asignarDuenos(ses, buses, patio);
  ses = consolidar(ses);
  const usadas = new Set();
  const porBus = new Map();
  const conPistola = buses.filter((b) => PISTOLAS.has(b.coordenada));
  const ppus = new Set(conPistola.map((b) => norma(b.ppu ?? b.id)));

  // 1. Con dueño por hora (SGDC, patio o lo anotado): la carga de esa pistola tiene la patente del bus.
  const enPistola = (s, b) => (s.tramos ?? [s]).some((t) => t.pistola === b.coordenada) ||
    (b.incidencia === 'CAMBIO' && s.pistola === b.pistolaNueva);
  for (const b of conPistola) {
    const ppu = norma(b.ppu ?? b.id);
    const c = ses.filter((s) => s.dueno?.ppu === ppu && enPistola(s, b) && !usadas.has(s))
      .sort((x, y) => Math.abs((x.si ?? 0) - (b.pctInicial ?? x.si ?? 0)) - Math.abs((y.si ?? 0) - (b.pctInicial ?? y.si ?? 0)))[0];
    if (!c) continue;
    usadas.add(c);
    // Para corregir sin preguntar, además el % inicial tiene que calzar (si el bus cargó dos veces en el turno,
    // esta puede no ser la primera).
    // Si el cargador parte más arriba que el SGDC (o que lo anotado) le falta el primer tramo: "inicio sin dato", no
    // una diferencia. Se usa el inicial del SGDC o el anotado.
    const ref = c.dueno.fuente === 'sgdc' && c.siSgdc != null ? c.siSgdc : b.pctInicial;
    // Si Dhemax la registró tarde (`siTarde`, ver sesiones) su % inicial no sirve ni para descartar ni para corregir:
    // se decide por pistola + horario + % final, y solo si el dueño no sale únicamente de lo anotado.
    const tardeOk = c.siTarde && c.dueno.fuente !== 'anotado' && b.pctFinal != null && c.sf != null &&
      calzaFinal(b.pctFinal, c.sf);
    const inicioSinDato = !c.siTarde && ref != null && c.si != null && c.si - ref > TOL_INICIO;
    if (inicioSinDato) {
      c.inicioSinDato = true;
      c.siRef = ref;
    }
    const estricta = !inicioSinDato && (tardeOk || b.pctInicial == null || c.si == null || Math.abs(c.si - b.pctInicial) <= ESTRICTO_PCT);
    // Por lo anotado no es evidencia independiente: queda "probable".
    porBus.set(b.id ?? ppu, {
      estado: c.dueno.fuente === 'anotado' ? 'probable' : 'confirmada', estricta, carga: c, opciones: [c],
      fuente: c.dueno.fuente, inicioSinDato,
    });
  }

  // 2. Las demás, pistola por pistola: el reparto de sus cargas libres entre sus buses que mejor calza en
  //    conjunto (% inicial y, con menos peso, % final; así 60→89 y 59→85 no se cruzan como el 09-11 en B11-L).
  //    Si otro reparto calza casi igual de bien (a menos de AMBIGUO_PCT) y cambia de dueño una carga, esos buses
  //    quedan "ambigua": no se adivina. Solo cargas sin dueño en el SGDC o con un dueño que no está anotado
  //    (patente mal digitada).
  const libre = (s) => !usadas.has(s) && (!s.dueno || !ppus.has(s.dueno.ppu));
  //    Los buses sin % inicial anotado no entran al reparto (le quitarían la certeza a los demás, 08-11): van
  //    al final y solo se quedan con una carga si es la única que sobra en su pistola.
  const porPistola = new Map();
  const sinInicial = [];
  for (const b of conPistola) {
    if (porBus.has(b.id ?? norma(b.ppu))) continue;
    if (b.pctInicial == null) {
      sinInicial.push(b);
      continue;
    }
    if (!porPistola.has(b.coordenada)) porPistola.set(b.coordenada, []);
    porPistola.get(b.coordenada).push(b);
  }
  for (const [pistola, bs] of porPistola) {
    const cand = ses.filter((x) => x.pistola === pistola && libre(x));
    if (!cand.length) continue;
    const costo = (b, x) => {
      // Carga registrada tarde: su % inicial no sirve; solo vale si el % final anotado calza.
      const fin = b.incidencia === 'CAMBIO' ? b.pctCambio : b.pctFinal; // con cambio de pistola, esta parte termina en el % del cambio
      if (x.siTarde) return fin != null && x.sf != null && calzaFinal(fin, x.sf) ? 0 : null;
      if (x.si == null) return null;
      let c = Math.abs(x.si - b.pctInicial);
      if (c > PROBABLE_PCT) return null;
      if (fin != null && x.sf != null) c += PESO_FINAL * Math.min(Math.abs(x.sf - fin), 10);
      return c;
    };
    // Todos los repartos posibles (cada bus: una carga distinta o ninguna). Son pocos: ≤4 buses y ≤6 cargas.
    const repartos = [];
    const rec = (i, tomadas, total, asig) => {
      if (repartos.length >= MAX_REPARTOS) return;
      if (i === bs.length) {
        repartos.push({ total, asig });
        return;
      }
      rec(i + 1, tomadas, total + SIN_CARGA, [...asig, null]);
      for (const x of cand) {
        if (tomadas.has(x)) continue;
        const c = costo(bs[i], x);
        if (c == null) continue;
        tomadas.add(x);
        rec(i + 1, tomadas, total + c, [...asig, x]);
        tomadas.delete(x);
      }
    };
    rec(0, new Set(), 0, []);
    repartos.sort((a, z) => a.total - z.total);
    const mejor = repartos[0];
    const cerca = repartos.filter((r) => r.total < mejor.total + AMBIGUO_PCT);
    bs.forEach((b, i) => {
      const x = mejor.asig[i];
      if (!x) return;
      // ¿Hay un reparto casi igual de bueno en que este bus se lleva otra carga, o esta carga va a otro bus?
      const otras = new Set(cerca.map((r) => r.asig[i]).filter((y) => y && y !== x));
      const duenos = new Set(cerca.map((r) => r.asig.indexOf(x)).filter((k) => k >= 0));
      const id = b.id ?? norma(b.ppu);
      if (otras.size || duenos.size > 1) {
        porBus.set(id, { estado: 'ambigua', estricta: false, carga: null, opciones: [x, ...otras] });
        return;
      }
      usadas.add(x);
      porBus.set(id, { estado: 'probable', estricta: !x.siTarde && Math.abs(x.si - b.pctInicial) <= ESTRICTO_PCT, carga: x, opciones: [x] });
    });
  }
  // Sin % inicial: solo si en su pistola sobra una única carga libre (y ningún otro bus sin % la pide).
  for (const b of sinInicial) {
    const libres = ses.filter((x) => x.pistola === b.coordenada && libre(x));
    const otros = sinInicial.filter((y) => y !== b && y.coordenada === b.coordenada);
    if (libres.length === 1 && !otros.length) {
      usadas.add(libres[0]);
      porBus.set(b.id ?? norma(b.ppu), { estado: 'probable', estricta: false, carga: libres[0], opciones: [libres[0]] });
    }
  }

  for (const b of conPistola) {
    const id = b.id ?? norma(b.ppu);
    if (!porBus.has(id)) porBus.set(id, { estado: 'sin_carga', estricta: false, carga: null, opciones: [] });
  }

  // 2b. Carga continuada en otra pistola: el % final anotado no calza con su carga, pero sí con una sin dueño que
  //     parte poco después justo donde quedó la suya. Solo si hay una única candidata.
  const continuadas = [];
  const enAmbiguas0 = new Set([...porBus.values()].flatMap((r) => (r.estado === 'ambigua' ? r.opciones : [])));
  for (const b of conPistola) {
    const id = b.id ?? norma(b.ppu);
    const r = porBus.get(id);
    const c = r?.carga;
    // Cambio de pistola anotado por el bombero: la parte en la pistola nueva, sin adivinar (parte < 90 min después
    // y en el % del cambio ±5).
    if (c && c.fin != null && b.incidencia === 'CAMBIO' && PISTOLAS.has(b.pistolaNueva)) {
      const ref = b.pctCambio ?? c.sf;
      // Solo si hay UNA candidata (con dos no se adivina cuál es: sigue al flujo normal, como la rama general).
      const cands = ses.filter((y) => libre(y) && !enAmbiguas0.has(y) && y.pistola === b.pistolaNueva && y.ini != null &&
          y.ini > c.ini && y.ini - c.fin <= CONTINUA_MIN * MIN && y.si != null && ref != null &&
          Math.abs(y.si - ref) <= PROBABLE_PCT);
      const x = cands.length === 1 ? cands[0] : null;
      if (x) {
        usadas.add(x);
        const junta = {
          ...c, sf: x.sf, fin: x.fin, kwh: Math.round(((c.kwh ?? 0) + (x.kwh ?? 0)) * 100) / 100,
          tr: [...c.tr, ...x.tr], continuaEn: x.pistola, enCurso: !!x.enCurso, cambio: { pct: c.sf, hora: c.fin },
        };
        porBus.set(id, { ...r, carga: junta, opciones: [junta] });
        continuadas.push(`${norma(b.ppu ?? b.id)}: cambio anotado ${c.pistola} ${c.si}→${c.sf} % → ${x.pistola} ${x.si}→${x.sf} %`);
        continue;
      }
    }
    if (!c || b.pctFinal == null || c.sf == null || c.fin == null || calzaFinal(b.pctFinal, c.sf)) continue;
    const cand = ses.filter((x) => libre(x) && !enAmbiguas0.has(x) && x !== c && x.ini != null && x.si != null &&
      x.ini > c.fin && x.ini - c.fin <= CONTINUA_MIN * MIN && Math.abs(x.si - c.sf) <= CONTINUA_PCT &&
      calzaFinal(b.pctFinal, x.sf));
    if (cand.length !== 1) continue;
    const x = cand[0];
    usadas.add(x);
    const junta = {
      ...c, sf: x.sf, fin: x.fin, kwh: Math.round(((c.kwh ?? 0) + (x.kwh ?? 0)) * 100) / 100,
      tr: [...c.tr, ...x.tr], continuaEn: x.pistola, enCurso: !!x.enCurso, cambio: { pct: c.sf, hora: c.fin },
    };
    porBus.set(id, { ...r, carga: junta, opciones: [junta] });
    continuadas.push(`${norma(b.ppu ?? b.id)}: ${c.pistola} ${c.si}→${c.sf} % y siguió en ${x.pistola} ${x.si}→${x.sf} %`);
  }

  // 3. Cargas que no son de ningún bus anotado ni tienen patente en el SGDC: alguien cargó y no quedó anotado.
  //    (Las que el SGDC sí tiene las revisa la revisión de turnos con la patente.) Solo cargas de verdad.
  const enAmbiguas = new Set([...porBus.values()].flatMap((r) => (r.estado === 'ambigua' ? r.opciones : [])));
  let sinAnotar = ses.filter((s) => !usadas.has(s) && !enAmbiguas.has(s) && !s.ppuSgdc &&
    (s.kwh ?? 0) >= 3 && s.si != null && s.sf != null && s.sf - s.si >= 2);

  // 4. ¿Pistola mal anotada? Bus sin carga en su pistola + una sola carga sin anotar con su % inicial. Una carga, un
  //    dueño: si dos buses la piden, se la lleva el de % inicial más parecido (y con empate, ninguno).
  const pedidas = new Map(); // carga → [{ r, d }]
  for (const b of conPistola) {
    const r = porBus.get(b.id ?? norma(b.ppu));
    // También lo que anotó el bombero antes de completarla a mano (rescate.anotadoInicial).
    const refs = [b.pctInicial, b.rescate?.anotadoInicial].filter((v) => v != null);
    if (r.estado !== 'sin_carga' || !refs.length) continue;
    const ppu = norma(b.ppu ?? b.id);
    const c = sinAnotar.filter((s) => (!s.dueno || s.dueno.ppu === ppu) && refs.some((v) => Math.abs(s.si - v) <= OTRA_PISTOLA_PCT));
    if (c.length === 1) {
      const d = Math.min(...refs.map((v) => Math.abs(c[0].si - v)));
      pedidas.set(c[0], [...(pedidas.get(c[0]) ?? []), { r, d }]);
    }
  }
  for (const [x, l] of pedidas) {
    l.sort((p, q) => p.d - q.d);
    if (l.length === 1 || l[0].d < l[1].d) l[0].r.otraPistola = x;
  }
  // 4b. Pistola mal anotada confirmada por el SGDC: el bus sin carga en su pistola tiene una carga a su nombre en el
  //     SGDC, en otra pistola, con su % inicial (±ESTRICTO_PCT) y una sola. Sirve para proponer la corrección.
  for (const b of conPistola) {
    const r = porBus.get(b.id ?? norma(b.ppu));
    if (r.estado !== 'sin_carga' || b.pctInicial == null) continue;
    const ppu = norma(b.ppu ?? b.id);
    const c = ses.filter((s) => s.ppuSgdc === ppu && s.pistola !== b.coordenada && PISTOLAS.has(s.pistola) &&
      !usadas.has(s) && s.si != null && Math.abs(s.si - b.pctInicial) <= ESTRICTO_PCT);
    if (c.length === 1) r.enOtraPistola = c[0];
  }
  const sugeridas = new Set([...porBus.values()].map((r) => r.otraPistola).filter(Boolean));
  sinAnotar = sinAnotar.filter((s) => !sugeridas.has(s));
  // `cargas` (consolidadas, con dueño por hora) y `usadas` las usa Cuadra para ver cargas con dueño sin anotar.
  return { porBus, sinAnotar, continuadas, cargas: ses, usadas };
}

/// El % final del cargador no cuadra con la energía (más de 5 kWh por punto, o no subió con energía de verdad): dato
/// malo de Dhemax, no se usa para acusar ni corregir (B13-L 24-11: 50→80 % con 178 kWh, que alcanzan para ~50 puntos).
/// Igual que CargaDhemax.finalDudoso en la app.
export function finalDudoso(c) {
  if (!c || c.enCurso || c.si == null || c.sf == null || (c.kwh ?? 0) < 10) return false;
  const puntos = c.sf - c.si;
  return puntos <= 0 || c.kwh / puntos > 5;
}

/// ¿El % final anotado calza con el del cargador? ±tol, y cerca del 100 % hasta 3 puntos más (Dhemax lee el
/// último SoC un poco antes de que termine: 20-11, el registro del cargador decía 100 donde Dhemax 98–99).
export function calzaFinal(anotado, cargador, tol = 2) {
  if (anotado == null || cargador == null) return true;
  const d = anotado - cargador;
  return Math.abs(d) <= tol || (cargador >= 94 && d > 0 && d <= 3);
}

/// "B12-R 08:58–09:45 72→100 % 99,65 kWh" (para logs y avisos). [hm] formatea una fecha en hora de Chile.
export function textoCarga(c, hm) {
  if (!c) return '—';
  return `${c.pistola} ${hm(new Date(c.ini))}–${c.fin && !c.enCurso ? hm(new Date(c.fin)) : '…'} ${c.si ?? '—'}→${c.sf ?? '—'} %` +
    `${c.kwh != null ? ` ${String(c.kwh).replace('.', ',')} kWh` : ''}${c.enCurso ? ' (sigue cargando)' : ''}`;
}

/// Resultado para guardar en Firestore (dhemaxTurnos/{turno}): lo que usa la app en "Cargas sin SGDC".
export function paraFirestore({ porBus, sinAnotar }) {
  const c = (s) => (s ? {
    p: s.pistola, si: s.si, sf: s.sf, kwh: s.kwh, ini: s.ini, fin: s.fin, tr: s.tr, ppuSgdc: s.ppuSgdc,
    ...(s.continuaEn ? { pc: s.continuaEn } : {}),
    ...(s.inicioSinDato ? { sd: true } : {}),
    ...(s.dueno && !s.ppuSgdc ? { pp: s.dueno.ppu } : {}), // patente propuesta por el patio / lo anotado
  } : null);
  return {
    buses: Object.fromEntries([...porBus].map(([id, r]) => [id, {
      estado: r.estado, estricta: r.estricta, carga: c(r.carga), opciones: r.opciones.slice(0, 4).map(c),
      otraPistola: c(r.otraPistola ?? null),
    }])),
    sinAnotar: sinAnotar.map(c),
  };
}
