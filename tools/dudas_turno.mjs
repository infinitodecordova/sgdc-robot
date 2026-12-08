// "Dudas del turno" de un turno cerrado (plan tasks/plan-dudas-turno.md, tareas 1 y 2). Lógica pura, sin Firestore.
//
// Una duda = un bus + un campo que no cuadra. La arma la revisión (`problemasTurno`, texto + datos que ya tiene a mano) y
// Cuadra (sus pendientes del turno cerrado). Se guarda en turnos/<id>.verificacion.dudas[]:
//   { clave: '<ppu>_<campo>', fuente: 'revision'|'cuadra', ppu, campo: 'pctFinal'|'pctInicial'|'pistola'|'carga'|'otro',
//     texto (corto), anotado: {pistola?, si?, sf?, kwh?}|null,
//     sgdc: {pistola?, si?, sf?, kwh?, ini?, fin?}|null, cargador: {…igual…}|null   (ini/fin en ms),
//     propone: { campo, valor, fuente: 'cargador'|'sgdc' }|null,
//     estado: 'pendiente'|'aplicada'|'bien'|'robot', (aplicada/bien las pone una persona desde la app) en? }
// El robot nunca cambia una duda 'aplicada' o 'bien'; una de Cuadra que deja de venir pasa a 'robot' (se arregló sola).

import { PISTOLAS } from './dhemax_cruce.mjs';

export const MAX_DUDAS = 20;
export const CAMPOS = ['pctFinal', 'pctInicial', 'pistola', 'carga', 'otro'];

const norma = (p) => String(p ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const ms = (x) => {
  const v = x?.toMillis?.() ?? x?.toDate?.()?.getTime?.() ?? (x instanceof Date ? x.getTime() : x);
  return Number.isFinite(v) ? v : null;
};
const num = (v) => (Number.isFinite(v) ? v : null);

/// Quita los campos null/undefined de un objeto (Firestore no guarda undefined); null si queda vacío.
const limpio = (o) => {
  if (!o) return null;
  const r = Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));
  return Object.keys(r).length ? r : null;
};

/// Lo anotado en un bus de la foto.
export const anotadoDe = (b) => (b ? limpio({
  pistola: b.coordenada ?? null, si: num(b.pctInicial), sf: num(b.pctFinal), kwh: num(b.kwh),
}) : null);

/// Una carga del SGDC (inicio/fin Date o Timestamp) o del cargador (`ini`/`fin` en ms) en la forma de la duda.
export const cargaDeSgdc = (c) => (c ? limpio({
  pistola: c.pistola ?? null, si: num(c.socInicio), sf: num(c.socFin), kwh: num(c.kwh),
  ini: ms(c.inicio ?? c.reserva), fin: ms(c.fin),
}) : null);
export const cargaDeCargador = (c) => (c ? limpio({
  pistola: c.pistola ?? null, si: num(c.si), sf: num(c.sf), kwh: num(c.kwh), ini: ms(c.ini), fin: c.enCurso ? null : ms(c.fin),
}) : null);

/// Arma una duda de la revisión (`fuente: 'revision'`). `ppu` puede ser null (carga del cargador sin dueño): la clave usa
/// entonces `pistola`.
export function dudaRevision({ ppu, campo, texto, anotado = null, sgdc = null, cargador = null, propone = null, pistola = null }) {
  const p = ppu ? norma(ppu) : null;
  return {
    clave: `${p ?? pistola ?? 'carga'}_${campo}`, fuente: 'revision', ppu: p, campo, texto,
    anotado: limpio(anotado), sgdc: limpio(sgdc), cargador: limpio(cargador),
    propone: propone && propone.valor != null ? propone : null, estado: 'pendiente',
  };
}

// --- Cuadra: hallazgo → duda ---

/// De "A1-L 20→95 %", "B12-R 15:23–17:03 42→99 % 210,43 kWh" saca pistola, % y kWh; con la hora de inicio (ms) y los
/// HH:MM del texto calcula el fin (la diferencia no depende de la zona horaria).
export function datosDePrueba(p) {
  if (!p) return null;
  const dice = String(p.dice ?? '');
  const pist = dice.match(/\b([AB]\d{1,2}-[LR])\b/)?.[1] ?? null;
  const pc = dice.match(/(\d{1,3})\s*→\s*(\d{1,3})\s*%/);
  const kwh = dice.match(/([\d.]+(?:,\d+)?)\s*kWh/);
  const hh = dice.match(/(\d{2}):(\d{2})\s*[–-]\s*(\d{2}):(\d{2})/);
  const ini = ms(p.hora);
  let fin = null;
  if (hh && ini != null) {
    const d = ((+hh[3] * 60 + +hh[4]) - (+hh[1] * 60 + +hh[2]) + 1440) % 1440;
    fin = ini + d * 60000;
  }
  return limpio({
    pistola: pist, si: pc ? +pc[1] : null, sf: pc ? +pc[2] : null,
    kwh: kwh ? Number(kwh[1].replace(/\./g, '').replace(',', '.')) || null : null, ini, fin,
  });
}

const CAMPO_DE_TIPO = {
  PCT_FINAL: 'pctFinal', PCT_META: 'pctFinal', PCT_INICIAL: 'pctInicial', PISTOLA: 'pistola',
  SIN_ANOTAR: 'carga', SIN_CARGA: 'carga',
};

/// Duda de Cuadra a partir de un hallazgo del juicio del turno cerrado (`h` completo, con `pruebas` y `propone`).
/// `bus` = el bus de la foto (si se conoce) para lo anotado. Hallazgo sin ppu ni pistola: null.
export function dudaDeHallazgo(h, bus = null) {
  if (!h || (!h.ppu && !h.pistola)) return null;
  const campo = CAMPO_DE_TIPO[h.tipo] ?? 'otro';
  const pr = (f) => h.pruebas?.find((p) => p.fuente === f);
  const sgdc = datosDePrueba(pr('sgdc'));
  const cargador = datosDePrueba(pr('cargador'));
  const anotado = anotadoDe(bus) ?? datosDePrueba(pr('anotado'));
  let propone = null;
  const fuente = cargador ? 'cargador' : sgdc ? 'sgdc' : null;
  if (fuente) {
    if (campo === 'pctFinal' && h.propone?.pctFinal != null) propone = { campo, valor: h.propone.pctFinal, fuente };
    else if (campo === 'pctInicial' && h.propone?.pctInicial != null) propone = { campo, valor: h.propone.pctInicial, fuente };
    else if (campo === 'pistola' && h.propone?.coordenada) propone = { campo, valor: h.propone.coordenada, fuente };
  }
  const p = h.ppu ? norma(h.ppu) : null;
  return {
    clave: `${p ?? h.pistola}_${campo}`, fuente: 'cuadra', ppu: p, campo, texto: String(h.texto ?? '').slice(0, 220),
    anotado: limpio(anotado), sgdc, cargador, propone, estado: 'pendiente',
  };
}

/// Dudas de Cuadra de un turno cerrado: una por cada pendiente del `informe` (ids) con su hallazgo completo.
export function dudasDeCuadra(informe, hallazgos, buses = []) {
  const porPpu = new Map((buses ?? []).map((b) => [norma(b.ppu ?? b.id), b]));
  const out = [];
  for (const p of informe?.pendientes ?? []) {
    const h = hallazgos?.[p.id];
    if (!h) continue;
    const d = dudaDeHallazgo(h, porPpu.get(norma(h.ppu)) ?? null);
    if (d) out.push(d);
  }
  return out;
}

// --- Mezcla ---

const PRIORIDAD = { pendiente: 0, aplicada: 1, bien: 1, robot: 2 };

/// Mezcla las dudas guardadas con las nuevas, sin duplicar por `clave`:
///  - una duda 'aplicada' o 'bien' (la resolvió una persona) nunca cambia;
///  - una existente 'pendiente'/'robot' se actualiza con la nueva (si reaparece vuelve a 'pendiente');
///  - una 'pendiente' de Cuadra que ya no viene en `nuevas` pasa a 'robot' (se arregló sola) cuando `cuadraVigente` es true
///    (hay un juicio de Cuadra reciente; la revisión no se recalcula, así que sus dudas no se tocan);
///  - tope MAX_DUDAS (primero las pendientes).
/// Devuelve la lista nueva (o la misma `viejas` si nada cambió, para poder comparar con ===).
export function mezclarDudas(viejas, nuevas, { cuadraVigente = true, en = null } = {}) {
  const v = viejas ?? [];
  const porClave = new Map();
  for (const d of nuevas ?? []) if (!porClave.has(d.clave)) porClave.set(d.clave, d); // dentro de las nuevas gana la primera
  const vistas = new Set();
  const out = [];
  for (const d of v) {
    vistas.add(d.clave);
    if (d.estado === 'aplicada' || d.estado === 'bien') { out.push(d); continue; }
    const n = porClave.get(d.clave);
    if (n && n.fuente !== d.fuente) {
      // La misma duda la vieron la revisión y Cuadra: manda la primera que la guardó.
      out.push(d.estado === 'robot' ? { ...d, estado: 'pendiente' } : d);
    } else if (n) {
      // Sigue igual: se conserva tal cual (así no cambia nada si no hay novedades). Si estaba 'robot' y reaparece, vuelve a pendiente.
      out.push(d.estado === 'pendiente' && igual(n, d) ? d : { ...n, estado: 'pendiente' });
    } else if (d.fuente === 'cuadra' && d.estado === 'pendiente' && cuadraVigente) {
      out.push({ ...d, estado: 'robot', ...(en != null ? { en } : {}) });
    } else out.push(d);
  }
  for (const [clave, d] of porClave) if (!vistas.has(clave)) out.push(d);
  out.sort((a, b) => (PRIORIDAD[a.estado] ?? 3) - (PRIORIDAD[b.estado] ?? 3));
  const r = out.slice(0, MAX_DUDAS);
  return igual(r, v) ? viejas : r;
}

/// Compara dos valores JSON ignorando el orden de las claves.
export function igual(a, b) {
  return JSON.stringify(ordenado(a)) === JSON.stringify(ordenado(b));
}
function ordenado(x) {
  if (Array.isArray(x)) return x.map(ordenado);
  if (x && typeof x === 'object' && !x.toMillis && !x.toDate) {
    return Object.fromEntries(Object.keys(x).sort().map((k) => [k, ordenado(x[k])]));
  }
  return x;
}

/// Una duda 'pendiente' cuya propuesta ya está en la foto (alguien la corrigió, o la consolidó el robot) pasa a 'robot'.
/// Solo pistola y % (con propone). Pura; devuelve la misma lista si nada cambió.
export function resolverLasQueYaCuadran(dudas, buses, en = null) {
  const porPpu = new Map((buses ?? []).map((b) => [norma(b.ppu ?? b.id), b]));
  let cambio = false;
  const r = (dudas ?? []).map((d) => {
    if (d.estado !== 'pendiente' || !d.propone || !d.ppu) return d;
    const b = porPpu.get(d.ppu);
    if (!b) return d;
    const { campo, valor } = d.propone;
    const ya = campo === 'pistola' ? b.coordenada === valor
      : campo === 'pctFinal' ? Number.isFinite(b.pctFinal) && Math.abs(b.pctFinal - valor) <= 0.5
        : campo === 'pctInicial' ? Number.isFinite(b.pctInicial) && Math.abs(b.pctInicial - valor) <= 0.5 : false;
    if (!ya) return d;
    cambio = true;
    return { ...d, estado: 'robot', ...(en != null ? { en } : {}) };
  });
  return cambio ? r : dudas;
}

// --- Aplicar una duda desde un pedido (supervisor): mismas reglas que lib/data/dudas_turno.dart ---

const CAMPO_BUS = { pctFinal: 'pctFinal', pctInicial: 'pctInicial', pistola: 'coordenada' };
const CLAVE_ANOTADO = { pctFinal: 'sf', pctInicial: 'si', pistola: 'pistola' };
const NOMBRE_CAMPO = { pctFinal: '% final', pctInicial: '% inicial', pistola: 'pistola' };
const txt = (v) => (typeof v === 'number' ? String(Math.round(v * 10) / 10).replace('.', ',') : String(v ?? '—'));

/// Resuelve una duda de `turno` ({buses, verificacion.dudas}) sin tocar el original. `accion` 'aplicar' (usar lo que propone)
/// o 'bien' (dejar como está); `quien` {uid, nombre}; `en` = hora que se anota en la duda.
/// Devuelve {buses, dudas, detalle, ppu, pendientes} o {error: 'motivo para el usuario'}.
export function aplicarDudaEnTurno(turno, clave, accion, quien, en) {
  if (accion !== 'aplicar' && accion !== 'bien') return { error: 'Acción no válida.' };
  const dudas = (turno?.verificacion?.dudas ?? []).map((d) => ({ ...d }));
  const buses = (turno?.buses ?? []).map((b) => ({ ...b }));
  const i = dudas.findIndex((d) => d.clave === clave);
  if (i < 0) return { error: 'Esa duda ya no está en el turno.' };
  const duda = dudas[i];
  if ((duda.estado ?? 'pendiente') !== 'pendiente') return { error: 'Esa duda ya estaba resuelta.' };
  const ppu = duda.ppu ? String(duda.ppu) : String(duda.clave);
  const marcada = (estado) => ({ ...duda, estado, por: quien.uid, porNombre: quien.nombre, en });
  const pendientes = () => dudas.filter((d, k) => k !== i && (d.estado ?? 'pendiente') === 'pendiente').length;
  if (accion === 'bien') {
    dudas[i] = marcada('bien');
    const campo = duda.campo === 'carga' || duda.campo === 'otro' ? 'revisado' : NOMBRE_CAMPO[duda.campo] ?? 'revisado';
    return { buses, dudas, detalle: `${ppu} ${campo}: dejado como estaba`, ppu, pendientes: pendientes() };
  }
  const p = duda.propone;
  if (!p || typeof p !== 'object') return { error: 'Esta duda no trae una propuesta para aplicar.' };
  const campoBus = CAMPO_BUS[p.campo];
  const claveAn = CLAVE_ANOTADO[p.campo];
  if (!campoBus || !claveAn) return { error: 'Esta propuesta no se puede aplicar aquí.' };
  if (p.campo === 'pistola') {
    if (typeof p.valor !== 'string' || !PISTOLAS.has(p.valor)) return { error: 'La pistola propuesta no es válida.' };
  } else if (typeof p.valor !== 'number' || !(p.valor >= 0 && p.valor <= 100)) {
    return { error: 'El porcentaje propuesto no es válido.' };
  }
  const b = duda.ppu ? buses.findIndex((x) => norma(x.ppu ?? x.id) === norma(duda.ppu)) : -1;
  if (b < 0) return { error: 'No se encontró el bus en el turno.' };
  const esperado = duda.anotado?.[claveAn] ?? null;
  const actual = buses[b][campoBus] ?? null;
  const calza = p.campo === 'pistola' ? String(actual ?? '') === String(esperado ?? '')
    : (actual == null && esperado == null) || (typeof actual === 'number' && typeof esperado === 'number' && Math.abs(actual - esperado) <= 0.5);
  if (!calza) return { error: 'Lo anotado ya cambió en el turno: no se aplicó. Revisa el dato actual.' };
  buses[b][campoBus] = p.valor;
  dudas[i] = marcada('aplicada');
  const fuente = p.fuente === 'sgdc' ? 'SGDC' : 'cargador';
  return {
    buses, dudas, ppu, pendientes: pendientes(),
    detalle: `${ppu} ${NOMBRE_CAMPO[p.campo]} ${txt(esperado)} → ${txt(p.valor)} (${fuente})`,
  };
}

// --- Contador `verificacion.cuadra` a partir de las dudas ---
// Regla (08-12): con `verificacion.dudas`, cuadra.pendientes = dudas con estado 'pendiente' y cuadra.ok = (pendientes == 0).

/// Cuántas dudas siguen pendientes (sin estado = pendiente).
export const dudasPendientes = (dudas) => (Array.isArray(dudas) ? dudas : []).filter((d) => (d?.estado ?? 'pendiente') === 'pendiente').length;

/// `verificacion.cuadra` nuevo: conserva las otras claves, recalcula ok/pendientes desde las dudas y pone `en`.
export function cuadraConDudas(cuadra, dudas, en) {
  const pendientes = dudasPendientes(dudas);
  return { ...(cuadra && typeof cuadra === 'object' ? cuadra : {}), ok: pendientes === 0, pendientes, en };
}

/// ¿El contador guardado no calza con las dudas? Solo si el turno tiene `dudas` y ya tiene `cuadra` (si Cuadra aún no juzgó, no se inventa).
export function contadorDesfasado(verificacion) {
  const c = verificacion?.cuadra;
  if (!Array.isArray(verificacion?.dudas) || !c || typeof c !== 'object') return false;
  const pendientes = dudasPendientes(verificacion.dudas);
  return c.pendientes !== pendientes || c.ok !== (pendientes === 0);
}
