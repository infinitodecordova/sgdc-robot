// Cuadra (fase 3): el asistente que revisa en vivo que lo anotado en el semáforo cuadre con los cargadores (Dhemax),
// el SGDC, el patio y digiCAR. Corre dentro del vigilante del SGDC (sgdc_sync.mjs), DESPUÉS de la revisión de turnos
// (orden: cierre → corrección → revisión → Cuadra). Los textos salen de reglas fijas (`texto`); Gemini (cuadra_ia.mjs)
// solo agrega una explicación (`textoIA`, `ia: true`) a los hallazgos nuevos y `resumenIA` en el detalle. Nunca decide.
//
// Núcleo PURO (probado en cuadra.test.mjs): revisarCuadra({ buses, dhemax, sgdc, bitacora, ahora, turno, sgdcAlDia })
//   → { hallazgos: { id: hallazgo }, resumen }.
// Hallazgo = { id, tipo, nivel: 'seguro'|'propuesta'|'dudoso', estado: 'abierto'|'corregido'|'aplicado'|'descartado'|
//   'resuelto', ppu?, pistola?, grave?, informativo?, visto, texto, propone: { campo: valor }|null,
//   pruebas: [{ fuente: 'sgdc'|'cargador'|'patio'|'digicar'|'anotado', dice, hora }] }.
// Tipos: SIN_ANOTAR, SIN_CARGA, CORTE_CONTINUO, PISTOLA, PCT_INICIAL, PCT_FINAL, PCT_META, PATENTE, INICIO_SIN_DATO, TALLER
// (TALLER: solo informativo, bus marcado PT que cargó y el reporte de taller al día ya no tiene; sin `propone`).
//
// Nivel de prueba (prompt_cuadra.md §3):
//   seguro   = el SGDC y el cargador coinciden (misma patente por hora en el SGDC, cargador consolidado ±3 y fin ±3), o
//              sin SGDC las TRES pruebas: digiCAR (el bus estaba en el terminal), patio o lo anotado (la patente en
//              esa pistola) y cargador (hora y % inicial ±3 con lo anotado).
//   propuesta = falta alguna prueba pero nada se contradice.   dudoso = las fuentes se contradicen o no hay patente.
//
// Firestore (todo en cuadra/, solo el robot escribe salvo `acciones`, que escribe el admin desde la app):
//   cuadra/{turno}                  resumen chico (lo lee todo usuario activo)
//   cuadra/{turno}/detalle/todo     { hallazgos, firma, act, informe? }  (lo lee el admin)
//   cuadra/{turno}/detalle/acciones { [id]: { estado: 'aplicado'|'descartado', por, nombre, fecha } }  (admin)
//   config/cuadra                   { auto: bool }  autocorrección de los hallazgos 'seguro' (apagada por defecto)
//
// Rehacer el informe de una semana a mano (sobrescribe `cuadra/semana_AAAA-Www`; lo corre el usuario en su PC con
// tools/serviceAccount.json, o con FIREBASE_SERVICE_ACCOUNT; la IA solo si hay GEMINI_API_KEY):
//   cd tools && node cuadra.mjs --semana 2026-W48 --rehacer             (agrega --probar para solo ver el texto, sin
//                                                                         escribir, y --sin-ia para no pedir la IA)
// Solo se escribe si cambió el contenido (firma sin `act`). Costo de lecturas por corrida: ver correrCuadra.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { enTerminal, leerBitacora, patioParaEmparejar } from './bitacora.mjs';
import { cercaDePistola, ubicarGps } from './pistola_gps.mjs';
import { calzaFinal, cargasDhemaxEntre, emparejar, finalDudoso, hayDhemax, marcarEnCurso, PISTOLAS, textoCarga } from './dhemax_cruce.mjs';
import { chile, condicionDe, crearEsEspecial, ventanaManual, estadoTaller, turnoACorregir, turnoAnteriorEnEspera, turnoDe, turnoManual, ultimoCierre, yaCerrado } from './auto_correccion.mjs';
import { turnoAnterior, ventana } from './cierre_automatico.mjs';
import { avisarEspeciales, partirEspeciales } from './turno_especial.mjs';
import { autoCorrigeSola, metaYMargen } from './propuestas.mjs';
import { claveIA, esNuevo, explicar as explicarIA, explicarSemana } from './cuadra_ia.mjs';

const MIN = 60000;
const SIN_CARGA_MIN = 15; // anotado sin carga en el cargador: se espera esto desde su inicio anotado
const SIN_ANOTAR_MIN = 15; // carga sin anotar: se espera esto para que el bombero alcance a anotarla
const GPS_VIGENCIA_MIN = 10; // el GPS de digiCAR solo sirve si es de hace ≤ esto
const SIN_ANOTAR_PATIO_MIN = 25; // con patente conectada según el patio y aún no anotada: se espera más
const HORA_MIN = 10; // hora anotada / del patio vs inicio de la carga
const TOL = 3; // % inicial y final contra el consolidado
const TOL_META = 2;
const SGDC_AL_DIA_MIN = 90; // el SGDC publica cada ~hora (:30): más viejo que esto = atrasado
const IA_REINTENTO_MIN = 15; // tras un fallo de la IA, no se vuelve a pedir antes de esto
const MAX_AUTO = 10; // correcciones solas por pasada
const MIN_ENTRE_CORRIDAS = 3 * MIN;
const UMBRAL_PISTOLA = 2; // cortes + fallas en el turno para marcar una pistola "con problema"
const MAX_PISTOLAS = 4;
export const MIN_MIN_SEGURO = 15; // una sesión del cargador más corta que esto no basta para corregir sola (04-12: 3 de 6 cambios malos)
export const MIN_KWH_SEGURO = 15; // … ni una que entregue menos kWh que esto
const DIF_KWH_SGDC = 0.2; // kWh del SGDC vs cargador: más de 20 % de diferencia = el SGDC la ve distinta
const SIGUE_MIN = 90; // otra sesión que parte a menos de esto del fin de la carga, en su % final (±SIGUE_PCT), la continúa
const SIGUE_PCT = 5;
const REVISAR_CADA_MIN = 30; // aunque los cargadores no cambien, se mira de nuevo (los bomberos editan el semáforo)

// Dónde se edita un bus en la app (detalle del bus → botón Editar). Solo se menciona cuando el hallazgo no trae `propone`.
const EDITAR = 'Semáforo → toca el bus → Editar';

const norma = (p) => String(p ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const ms = (d) => (d == null ? null : d instanceof Date ? d.getTime() : d?.toDate ? d.toDate().getTime() : Number(d));
const hm = (t) => {
  if (t == null) return '—';
  const { hm: h } = chile(new Date(t));
  return `${String(Math.floor(h / 100)).padStart(2, '0')}:${String(h % 100).padStart(2, '0')}`;
};
const minutoDe = (t) => Math.floor((t ?? 0) / MIN);
const pc = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v * 10) / 10) : '—'); // solo números: nada de texto libre hacia la IA

// ------------------------------------------------------------------ núcleo puro

/// Reglas que bajan una corrección de 'seguro' a 'dudoso' (decisión del usuario 04-12). Devuelve el motivo corto o null.
///  a) carga corta: < MIN_MIN_SEGURO min o < MIN_KWH_SEGURO kWh.
///  b) `otras`: otras sesiones del cargador que continúan esta (hay que mirar el conjunto, no un trozo).
///  c) `kwhSgdc`: kWh del SGDC que difieren > 20 % de los del cargador.
///  d) `bajaDeMeta`: la corrección baja un % que estaba en meta a bajo la meta; solo vale si el SGDC lo confirma (`sgdcConfirma`).
export function motivoNoSeguro(c, { otras = [], kwhSgdc = null, bajaDeMeta = false, sgdcConfirma = false } = {}) {
  const dur = c.fin != null && c.ini != null ? (c.fin - c.ini) / MIN : null;
  const kwh = typeof c.kwh === 'number' ? c.kwh : null;
  if ((dur != null && dur < MIN_MIN_SEGURO) || (kwh != null && kwh < MIN_KWH_SEGURO)) {
    return `carga corta (${dur != null ? `${Math.round(dur)} min` : '—'}, ${kwh != null ? `${pc(kwh)} kWh` : '—'})`;
  }
  if (otras.length) return 'sigue otra sesión del cargador (carga partida)';
  if (kwhSgdc != null && kwh != null && kwh > 0 && Math.abs(kwhSgdc - kwh) / kwh > DIF_KWH_SGDC) {
    return `el SGDC marca ${pc(kwhSgdc)} kWh y el cargador ${pc(kwh)}`;
  }
  if (bajaDeMeta && !sgdcConfirma) return 'bajaría un % que estaba en meta y el SGDC no lo confirma';
  return null;
}

/// Hallazgos "crudos" (todos abiertos) de lo anotado frente a las demás fuentes.
export function detectar({ buses, dhemax, sgdc = [], bitacora = {}, ahora, sgdcAlDia = false, taller = null, gps = null }) {
  const now = ms(ahora);
  const digicar = bitacora.digicar ?? [];
  const patio = bitacora.patio ?? [];
  const res = emparejar(buses, dhemax, sgdc, patioParaEmparejar(patio));
  const sg = (sgdc ?? []).map((g) => ({ ...g, ppu: norma(g.ppu), ini: ms(g.inicio), fin: ms(g.fin) }));
  const porPpu = new Map(buses.map((b) => [norma(b.ppu ?? b.id), b]));
  const sal = [];
  const agregar = (h) => {
    sal.push({ estado: 'abierto', grave: false, informativo: false, propone: null, ...h });
  };

  const patioDe = (ppu, pistola, t) => patio.find((i) => norma(i.p) === ppu && (!pistola || i.g === pistola) &&
    ms(i.d) - HORA_MIN * MIN <= t && (i.h == null || t <= ms(i.h) + HORA_MIN * MIN));
  const pDigicar = (ppu, t) => {
    const v = enTerminal(digicar, ppu, t);
    return { fuente: 'digicar', dice: v === true ? 'estaba en el terminal' : v === false ? 'no estaba en el terminal' : 'sin dato', hora: t };
  };
  // Solo una pistola con formato válido va a la prueba (lo que escriben los usuarios no pasa).
  const pist = (c) => (/^[AB]\d{1,2}-[LR]$/.test(String(c ?? '')) ? c : '—');
  const pAnotado = (b) => ({
    fuente: 'anotado', dice: `${pist(b.coordenada)} ${pc(b.pctInicial)}→${pc(b.pctFinal)} %`, hora: ms(b.cargaInicio),
  });
  const pCargador = (c) => ({ fuente: 'cargador', dice: textoCarga(c, (d) => hm(d.getTime())), hora: c.ini });
  const pSgdc = (g) => ({
    fuente: 'sgdc', dice: `${g.pistola} ${hm(g.ini)}–${hm(g.fin)} ${pc(g.socInicio)}→${pc(g.socFin)} %`, hora: g.ini,
  });
  const pPatio = (i) => ({ fuente: 'patio', dice: `${i.g} desde ${hm(ms(i.d))}${i.h ? ` hasta ${hm(ms(i.h))}` : ''}`, hora: ms(i.d) });

  /// Las SGDC de esa patente que cubren la carga (ventana ±20 min al inicio, +5 min al fin).
  const sgdcDe = (ppu, c) => sg.filter((g) => g.ppu === ppu && g.ini != null && g.ini >= c.ini - 20 * MIN && g.ini <= (c.fin ?? c.ini) + 5 * MIN)
    .sort((x, y) => x.ini - y.ini);

  /// Las tres pruebas sin SGDC (a: digiCAR, b: patio/anotado en esa pistola, c: hora y % inicial del cargador).
  const tres = (b, ppu, c) => {
    const t0 = ms(b.cargaInicio) ?? c.ini;
    const pat = patioDe(ppu, c.pistola, c.ini);
    const a = enTerminal(digicar, ppu, t0) === true;
    const anotadoAhi = b.coordenada === c.pistola && b.cargaInicio != null && Math.abs(ms(b.cargaInicio) - c.ini) <= HORA_MIN * MIN;
    const bb = !!pat || anotadoAhi;
    const horaOk = (b.cargaInicio != null && Math.abs(ms(b.cargaInicio) - c.ini) <= HORA_MIN * MIN) ||
      (pat != null && Math.abs(ms(pat.d) - c.ini) <= HORA_MIN * MIN);
    const cc = b.pctInicial != null && c.si != null && Math.abs(c.si - b.pctInicial) <= TOL && horaOk;
    return { ok: a && bb && cc, pat };
  };

  const buscaDigicar = (t) => {
    const cand = buses.filter((b) => !PISTOLAS.has(b.coordenada) && enTerminal(digicar, norma(b.ppu ?? b.id), t) === true);
    return cand.length === 1 ? norma(cand[0].ppu ?? cand[0].id) : null;
  };

  /// Último recurso (solo carga en curso): buses sin pistola anotada, en el terminal, con GPS de ≤ 10 min cerca de la pistola
  /// (marquesina y fila ±1). Solo vale si queda exactamente uno. Devuelve { ppu, posMs, u } o null.
  const buscaGps = (s) => {
    if (!gps || !s.enCurso) return null;
    const cand = [];
    for (const b of buses) {
      const ppu = norma(b.ppu ?? b.id);
      if (PISTOLAS.has(b.coordenada) || enTerminal(digicar, ppu, s.ini) !== true) continue;
      const g = gps.get?.(ppu);
      if (!g || g.posMs == null || now - g.posMs > GPS_VIGENCIA_MIN * MIN || now < g.posMs - MIN) continue;
      if (cercaDePistola(g.lat, g.lng, s.pistola)) cand.push({ ppu, posMs: g.posMs, u: ubicarGps(g.lat, g.lng) });
    }
    return cand.length === 1 ? cand[0] : null;
  };

  /// Otras sesiones del cargador que continúan esta carga (parten poco después, en su % final, sin dueño o del mismo bus).
  const otrasDe = (ppu, c) => res.cargas.filter((s) => s !== c && s.ini != null && c.fin != null && c.sf != null && s.si != null &&
    s.ini >= c.fin - 5 * MIN && s.ini - c.fin <= SIGUE_MIN * MIN && Math.abs(s.si - c.sf) <= SIGUE_PCT && (!s.dueno || s.dueno.ppu === ppu));
  /// kWh que el SGDC le anota a esta carga (suma de sus tramos), o null si no los trae.
  const kwhSgdcDe = (gs) => {
    const k = gs.map((g) => g.kwh).filter((v) => typeof v === 'number');
    return k.length ? k.reduce((a, v) => a + v, 0) : null;
  };

  const multicarga = (ppu, c) => res.cargas.some((s) => s !== c && s.dueno?.ppu === ppu);

  for (const b of buses) {
    const ppu = norma(b.ppu ?? b.id);
    const r = res.porBus.get(b.id ?? ppu);
    if (!r || !PISTOLAS.has(b.coordenada)) continue;

    // --- anotado sin carga / pistola mal anotada
    if (r.estado === 'sin_carga') {
      const o = r.enOtraPistola ?? r.otraPistola;
      if (o && o.pistola !== b.coordenada && !o.enCurso) {
        const porSgdc = !!r.enOtraPistola;
        const pat = patioDe(ppu, o.pistola, o.ini);
        const pr = [pAnotado(b), pCargador(o)];
        if (porSgdc) pr.push(...sgdcDe(ppu, o).map(pSgdc));
        pr.push(pDigicar(ppu, ms(b.cargaInicio) ?? o.ini));
        if (pat) pr.push(pPatio(pat));
        let nivel = porSgdc ? 'seguro' : tres({ ...b, coordenada: o.pistola, cargaInicio: b.cargaInicio }, ppu, o).ok && pat ? 'seguro' : 'propuesta';
        const gso = sgdcDe(ppu, o);
        const noSeg = nivel === 'seguro' ? motivoNoSeguro(o, { kwhSgdc: kwhSgdcDe(gso) }) : null;
        if (noSeg) nivel = 'dudoso';
        agregar({
          id: `PISTOLA_${ppu}_${minutoDe(o.ini)}`, tipo: 'PISTOLA', nivel, ppu, pistola: o.pistola, iniMs: o.ini,
          propone: { coordenada: o.pistola }, pruebas: pr,
          texto: `${ppu} quedó anotado en ${b.coordenada}, pero ${porSgdc ? 'el SGDC y el cargador lo muestran' : 'el cargador muestra una carga con su % inicial'} en ${o.pistola} ` +
            `(${hm(o.ini)}, ${pc(o.si)}→${pc(o.sf)} %). Quedó mal anotada la pistola.${noSeg ? ` No se corrige sola: ${noSeg}.` : ''}`,
        });
        continue;
      }
      // Sin carga: pasaron 15 min del inicio anotado, nadie lo ve cargando y el SGDC tampoco tiene carga suya ahí.
      const ini = ms(b.cargaInicio);
      const cargandoEnPatio = patio.some((i) => norma(i.p) === ppu && i.h == null && (i.e ?? []).some((e) => e[0] === 'cargando'));
      const hayEnCurso = res.cargas.some((s) => s.pistola === b.coordenada && s.enCurso);
      const sgdcLaTiene = sg.some((g) => g.ppu === ppu && g.pistola === b.coordenada && g.ini != null && g.ini >= (ini ?? now) - 30 * MIN);
      if (ini == null || now - ini < SIN_CARGA_MIN * MIN || b.motivo || cargandoEnPatio || hayEnCurso || sgdcLaTiene) continue;
      const pat = patioDe(ppu, b.coordenada, ini);
      agregar({
        id: `SIN_CARGA_${ppu}_${minutoDe(ini)}`, tipo: 'SIN_CARGA', nivel: 'dudoso', grave: true, ppu, pistola: b.coordenada, iniMs: ini,
        pruebas: [pAnotado(b), { fuente: 'cargador', dice: `sin carga en ${pist(b.coordenada)} desde las ${hm(ini)}`, hora: now }, ...(pat ? [pPatio(pat)] : []), pDigicar(ppu, ini)],
        texto: `${ppu} está anotado en ${b.coordenada} desde las ${hm(ini)} y el cargador no registra ninguna carga. Puede que no haya quedado bien conectado ` +
          `o que la pistola quedó mal anotada. Revísalo con el bus y, si no cargó, corrígelo en ${EDITAR} → Estado del bus.`,
      });
      continue;
    }
    const c = r.carga;
    if (!c || !['confirmada', 'probable'].includes(r.estado)) continue;

    // --- patente mal digitada en el SGDC (la carga calza con este bus pero el SGDC la tiene a nombre de otra)
    const sgdcPropio = c.dueno?.fuente === 'sgdc' && c.dueno.ppu === ppu;
    if (c.dueno?.fuente === 'sgdc' && c.dueno.ppu !== ppu) {
      agregar({
        id: `PATENTE_${ppu}_${minutoDe(c.ini)}`, tipo: 'PATENTE', nivel: 'propuesta', ppu, pistola: c.pistola, iniMs: c.ini,
        pruebas: [pAnotado(b), pCargador(c), ...sgdcDe(c.dueno.ppu, c).map(pSgdc)],
        texto: `El SGDC tiene la carga de ${c.pistola} (${hm(c.ini)}) a nombre de ${c.dueno.ppu}, pero calza con ${ppu} (misma pistola y % inicial). ` +
          `Quedó mal digitada la patente en el SGDC; el cargador respalda a ${ppu}. Se ve en Comparar con vigilantes.`,
      });
    }

    const gs = sgdcPropio ? sgdcDe(ppu, c) : [];
    const gIni = gs[0]?.socInicio ?? null;
    const gEst = gs[gs.length - 1];
    const gFin = gEst && (!gEst.estado || gEst.estado === 'Finalizada') ? gEst.socFin ?? null : null;
    const coincFin = gFin != null && c.sf != null && calzaFinal(gFin, c.sf, TOL);
    const coincIni = gIni != null && c.si != null && Math.abs(gIni - c.si) <= TOL;
    const coinciden = sgdcPropio && coincFin && (r.inicioSinDato || coincIni);
    const prSgdc = gs.map(pSgdc);
    const base = [pAnotado(b), pCargador(c), ...prSgdc];
    const pat = patioDe(ppu, c.pistola, c.ini);
    if (pat) base.push(pPatio(pat));
    base.push(pDigicar(ppu, ms(b.cargaInicio) ?? c.ini));
    // Nivel base y, si sale 'seguro', las reglas de carga corta / partida / SGDC en contra / bajar un % en meta (motivoNoSeguro).
    let noSeguro = null;
    const nivelDe = (bajaDeMeta = false) => {
      noSeguro = null;
      let n;
      if (coinciden) n = 'seguro';
      else if (!sgdcPropio || !sgdcAlDia) n = tres(b, ppu, c).ok ? 'seguro' : 'propuesta';
      else return 'dudoso'; // el SGDC la tiene y no coincide con el cargador
      if (n !== 'seguro') return n;
      noSeguro = motivoNoSeguro(c, { otras: otrasDe(ppu, c), kwhSgdc: kwhSgdcDe(gs), bajaDeMeta, sgdcConfirma: coinciden });
      return noSeguro ? 'dudoso' : 'seguro';
    };
    const nota = () => (noSeguro ? ` No se corrige sola: ${noSeguro}.` : '');
    const fuentes = coinciden ? 'el SGDC y el cargador' : 'el cargador';

    if (r.inicioSinDato) {
      agregar({
        id: `INICIO_SIN_DATO_${ppu}_${minutoDe(c.ini)}`, tipo: 'INICIO_SIN_DATO', nivel: 'propuesta', informativo: true, ppu, pistola: c.pistola, iniMs: c.ini,
        pruebas: base,
        texto: `${ppu}: el cargador parte en ${c.si} % pero el bus venía en ${pc(c.siRef)} %; al cargador le falta el primer tramo. No hay nada que corregir.`,
      });
    }

    // --- carga cortada que siguió (la propuesta CORTE/CAMBIO ya la pone propuestas.mjs en la tarjeta: aquí solo se avisa)
    if ((c.corte || (c.continuaEn && c.continuaEn !== b.coordenada)) && !b.incidencia && !b.propuesta) {
      const cambio = c.continuaEn && c.continuaEn !== b.coordenada;
      agregar({
        id: `CORTE_CONTINUO_${ppu}_${minutoDe(c.ini)}`, tipo: 'CORTE_CONTINUO', nivel: 'propuesta', informativo: true, ppu, pistola: c.pistola, iniMs: c.ini,
        propone: cambio ? { incidencia: 'CAMBIO', pistolaNueva: c.continuaEn, pctCambio: c.cambio?.pct ?? null } : { incidencia: 'CORTE' },
        pruebas: base,
        texto: cambio
          ? `${ppu}: la carga siguió en ${c.continuaEn} desde ${pc(c.cambio?.pct)} % (${hm(c.cambio?.hora)}). Es un cambio de pistola.`
          : `${ppu}: la carga se cortó en ${pc(c.corte.pct)} % (${hm(c.corte.hora)}) y se reconectó. Las dos partes ya se juntaron en una sola.`,
      });
    }

    // --- % inicial y final contra el consolidado (si el bus cargó una sola vez en el turno)
    if (c.enCurso || multicarga(ppu, c)) continue;
    const realIni = r.inicioSinDato ? null : (coincIni && coinciden ? gIni : c.si);
    // Si el SGDC de este bus calza con lo anotado (±TOL), el % inicial está bien: el `si` del cargador puede venir corrido.
    const sgdcCalzaIni = sgdcDe(ppu, c).some((g) => g.socInicio != null && Math.abs(g.socInicio - b.pctInicial) <= TOL);
    if (b.pctInicial != null && realIni != null && Math.abs(b.pctInicial - realIni) > TOL && !sgdcCalzaIni) {
      agregar({
        id: `PCT_INICIAL_${ppu}_${minutoDe(c.ini)}`, tipo: 'PCT_INICIAL', nivel: nivelDe(), ppu, pistola: c.pistola, iniMs: c.ini,
        propone: { pctInicial: realIni }, pruebas: base,
        texto: `${ppu} quedó con el % inicial mal anotado: dice ${b.pctInicial} % y ${fuentes} ${coinciden ? 'marcan' : 'marca'} ${realIni} % (${hm(c.ini)}).${nota()}`,
      });
    }
    const realFin = c.sf == null || finalDudoso(c) ? null : (coinciden ? gFin : c.sf);
    if (b.pctFinal != null && realFin != null) {
      const { meta } = metaYMargen(chile(new Date(c.ini)).hm);
      const baja = b.pctFinal >= meta - TOL_META && realFin < meta - TOL_META; // bajaría un % que llegó a meta
      if (b.pctFinal === meta && !calzaFinal(b.pctFinal, realFin, TOL_META)) {
        agregar({
          id: `PCT_META_${ppu}_${minutoDe(c.ini)}`, tipo: 'PCT_META', nivel: nivelDe(baja), ppu, pistola: c.pistola, iniMs: c.ini,
          propone: { pctFinal: realFin }, pruebas: base,
          texto: `${ppu} quedó con la meta (${meta} %) anotada como % final, pero ${fuentes} dice que la carga terminó en ${realFin} % (${hm(c.fin)}).${nota()}`,
        });
      } else if (!calzaFinal(b.pctFinal, realFin, TOL)) {
        agregar({
          id: `PCT_FINAL_${ppu}_${minutoDe(c.ini)}`, tipo: 'PCT_FINAL', nivel: nivelDe(baja), ppu, pistola: c.pistola, iniMs: c.ini,
          propone: { pctFinal: realFin }, pruebas: base,
          texto: `${ppu} quedó con el % final mal anotado: dice ${b.pctFinal} % y ${fuentes} ${coinciden ? 'marcan' : 'marca'} ${realFin} % (${hm(c.fin)}).${nota()}`,
        });
      }
    }
  }

  // --- marcado PT que cargó, pero el reporte de taller (al día y con buses) ya no lo tiene: informativo, nada se aplica solo.
  // Sin reporte de taller en la pasada (`taller` nulo o no ok) se salta. Un PT puesto a mano por una persona no se acusa.
  if (taller?.ok) {
    for (const b of buses) {
      const ppu = norma(b.ppu ?? b.id);
      const porPersona = b.condicionPor?.uid && b.condicionPor.uid !== 'robot';
      if (condicionDe(b) !== 'PT' || porPersona || taller.enTaller.has(ppu)) continue;
      if (!PISTOLAS.has(b.coordenada) || b.pctInicial == null) continue;
      agregar({
        id: `TALLER_${ppu}`, tipo: 'TALLER', nivel: 'propuesta', informativo: true, ppu, pistola: b.coordenada,
        pruebas: [pAnotado(b)],
        texto: `${ppu} sigue marcado en taller (PT) pero cargó en ${pist(b.coordenada)} y el reporte de taller ya no lo tiene. ` +
          'Si ya salió, se quita en Semáforo → toca el bus → Editar → Estado del bus → condición (o en Comparar con vigilantes → Taller).',
      });
    }
  }

  // --- cargas del cargador que nadie anotó
  const ambiguas = new Set([...res.porBus.values()].flatMap((r) => (r.estado === 'ambigua' ? r.opciones : [])));
  const enSugeridas = new Set([...res.porBus.values()].map((r) => r.otraPistola).filter(Boolean));
  const sinAnotar = (s) => !res.usadas.has(s) && !ambiguas.has(s) && !enSugeridas.has(s) && (s.kwh ?? 0) >= 3 && s.si != null && s.sf != null &&
    s.sf - s.si >= 2;
  for (const s of res.cargas) {
    if (!sinAnotar(s)) continue;
    const dueno = s.dueno?.ppu ?? null;
    const duenoAnotado = dueno ? porPpu.get(dueno) : null;
    if (dueno && duenoAnotado && PISTOLAS.has(duenoAnotado.coordenada)) continue; // su segunda carga: no es de este aviso
    // Espera para que el bombero alcance a anotarla: más si el patio ya dice qué bus está conectado.
    if (now - s.ini < (s.dueno?.fuente === 'patio' ? SIN_ANOTAR_PATIO_MIN : SIN_ANOTAR_MIN) * MIN) continue;
    const pr = [pCargador(s), ...(s.ppuSgdc ? sgdc.filter((g) => norma(g.ppu) === s.ppuSgdc && g.pistola === s.pistola).map((g) => pSgdc({ ...g, ini: ms(g.inicio), fin: ms(g.fin) })) : [])];
    let ppuProp = null;
    let nivel = 'dudoso';
    let por = '';
    if (s.dueno?.fuente === 'sgdc') {
      if (!duenoAnotado) {
        agregar({
          id: `PATENTE_${s.pistola}_${minutoDe(s.ini)}`, tipo: 'PATENTE', nivel: 'dudoso', pistola: s.pistola, iniMs: s.ini, pruebas: pr,
          texto: `El SGDC tiene una carga en ${s.pistola} (${hm(s.ini)}, ${s.si}→${s.sf} %) a nombre de ${dueno}, que no está en el semáforo. ` +
            'Puede ser una patente mal digitada en el SGDC. Se ve en Comparar con vigilantes.',
        });
        continue;
      }
      ppuProp = dueno;
      nivel = 'seguro';
      por = 'el SGDC y el cargador';
    } else if (s.dueno?.fuente === 'patio') {
      ppuProp = dueno;
      nivel = 'propuesta';
      const pat = patioDe(dueno, s.pistola, s.ini);
      if (pat) pr.push(pPatio(pat));
      por = 'el patio';
    } else {
      const d = buscaDigicar(s.ini);
      if (d) {
        ppuProp = d;
        nivel = 'propuesta';
        pr.push(pDigicar(d, s.ini));
        por = 'digiCAR (único bus en el terminal sin carga anotada)';
      } else {
        const g = buscaGps(s);
        if (g) {
          ppuProp = g.ppu;
          nivel = 'dudoso'; // nunca se aplica solo: el GPS solo acota (marquesina y fila ±1)
          pr.push({ fuente: 'digicar', dice: `GPS en marquesina ${g.u.marquesina}, fila ~${g.u.fila}`, hora: g.posMs });
          por = 'la ubicación GPS (aproximada: marquesina y fila ±1)';
        }
      }
    }
    agregar({
      id: `SIN_ANOTAR_${s.pistola}_${minutoDe(s.ini)}`, tipo: 'SIN_ANOTAR', nivel, grave: true, ppu: ppuProp ?? null, pistola: s.pistola, iniMs: s.ini,
      propone: ppuProp ? { ppu: ppuProp, coordenada: s.pistola, pctInicial: s.si, pctFinal: s.enCurso ? null : s.sf } : null,
      pruebas: pr,
      texto: (s.dueno?.fuente === 'patio'
        ? `${ppuProp} está conectado en ${s.pistola} desde las ${hm(s.ini)} (${s.si} %) y aún no está anotado.`
        : '') ||
        (`El cargador ${s.pistola} registra una carga (${hm(s.ini)}, ${s.si}→${s.sf} %${s.enCurso ? ', sigue cargando' : ''}) que nadie anotó. ` +
        (ppuProp ? `Según ${por}, sería ${ppuProp}. ` : 'No hay cómo saber de qué bus es. ') +
        (ppuProp ? '' : `Se anota en ${EDITAR}, o se mira en Comparar con vigilantes.`)).trim(),
    });
  }
  return sal;
}

/// Junta los hallazgos de esta pasada con los anteriores y las acciones del admin. Los que ya no aparecen quedan
/// 'resuelto'; lo 'corregido' por el robot y lo 'descartado' no vuelve a abrirse (no se vuelve a proponer).
/// Devuelve { id: hallazgo }.
export function fusionar(crudos, previos = {}, accionesCrudas = {}, ahora = Date.now()) {
  // Solo se aceptan 'estado' (aplicado/descartado) y 'nombre' (texto de hasta 60 caracteres); el resto se ignora.
  const acciones = {};
  for (const [id, a] of Object.entries(accionesCrudas ?? {})) {
    if (!a || typeof a !== 'object') continue;
    const n = {};
    if (a.estado === 'aplicado' || a.estado === 'descartado') n.estado = a.estado;
    if (typeof a.nombre === 'string') n.nombre = a.nombre.slice(0, 60);
    acciones[id] = n;
  }
  const out = {};
  const vistos = new Set();
  for (const h of crudos) {
    vistos.add(h.id);
    const p = previos[h.id];
    const a = acciones[h.id];
    const x = { ...h, visto: p?.visto ?? ahora };
    if (p?.estado === 'corregido') {
      x.estado = 'corregido';
      x.por = p.por;
      x.corregidoEn = p.corregidoEn;
      if (p.antes) x.antes = p.antes;
    } else if (a?.estado === 'descartado') { // sin acción = el admin la deshizo: se vuelve a abrir
      x.estado = 'descartado';
      x.por = a?.nombre ?? p?.por;
    } else if (a?.estado === 'aplicado') {
      x.estado = 'aplicado';
      x.por = a.nombre ?? p?.por;
    }
    out[h.id] = x;
  }
  for (const [id, p] of Object.entries(previos)) {
    if (vistos.has(id)) continue;
    const a = acciones[id];
    if (p.estado === 'abierto') out[id] = { ...p, estado: 'resuelto', por: a?.nombre ?? 'en el turno' };
    else out[id] = a?.estado === 'descartado' && p.estado !== 'descartado' ? { ...p, estado: 'descartado', por: a.nombre } : p;
  }
  return out;
}

/// Frase corta (≤ 80 caracteres, sin nombres de personas) de lo que no cuadra: la ve todo usuario en el resumen.
export function fraseCorta(h) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v * 10) / 10} %` : null);
  const f = {
    SIN_ANOTAR: `Carga en ${h.pistola ?? 'un cargador'} que nadie anotó`,
    SIN_CARGA: `Anotado en ${h.pistola ?? 'una pistola'}, el cargador no ve carga`,
    PISTOLA: h.propone?.coordenada ? `Pistola mal anotada: cargó en ${h.propone.coordenada}` : 'Pistola mal anotada',
    PCT_INICIAL: num(h.propone?.pctInicial) ? `% inicial real: ${num(h.propone.pctInicial)}` : '% inicial mal anotado',
    PCT_FINAL: num(h.propone?.pctFinal) ? `% final real: ${num(h.propone.pctFinal)}` : '% final mal anotado',
    PCT_META: num(h.propone?.pctFinal) ? `Terminó en ${num(h.propone.pctFinal)}, no en la meta` : 'Anotó la meta y no terminó ahí',
    PATENTE: 'Patente mal digitada en el SGDC',
    TALLER: 'Marcado en taller, pero ya no figura',
  }[h.tipo] ?? 'Algo no cuadra con el cargador';
  return f.slice(0, 80);
}

/// Resumen chico del turno (lo que lee todo usuario activo). `act` lo pone quien escribe.
/// `ppus` = hasta 3 patentes por revisar y `porRevisarCorto` = hasta 5 { ppu, pistola, tipo, frase }: así el bombero ve qué
/// revisar sin leer el detalle (que solo lee el admin).
export function resumir(hallazgos, { turno, sgdcAlDia = false } = {}) {
  const l = Object.values(hallazgos);
  const abiertos = l.filter((h) => h.estado === 'abierto' && !h.informativo);
  const corregidas = l.filter((h) => h.estado === 'corregido').length;
  const descartadas = l.filter((h) => h.estado === 'descartado').length;
  const aplicadas = l.filter((h) => h.estado === 'aplicado').length;
  const informativos = l.filter((h) => h.estado === 'abierto' && h.informativo).length;
  const grave = abiertos.some((h) => h.nivel === 'dudoso' || h.grave);
  const estado = grave ? 'alerta' : abiertos.length ? 'revisar' : 'ok';
  const n = abiertos.length;
  const linea = estado === 'ok'
    ? (corregidas ? `✓ Todo cuadra (${corregidas} corregida${corregidas === 1 ? '' : 's'} sola${corregidas === 1 ? '' : 's'})` : '✓ Todo cuadra')
    : `${estado === 'alerta' ? '⚠ ' : ''}${n} carga${n === 1 ? '' : 's'} por revisar`;
  // Graves primero y, dentro, por hora de inicio.
  const orden = [...abiertos].sort((a, b) => (b.grave || b.nivel === 'dudoso') - (a.grave || a.nivel === 'dudoso') || (a.iniMs ?? 0) - (b.iniMs ?? 0));
  const ppus = [...new Set(orden.map((h) => h.ppu).filter(Boolean))].slice(0, 3);
  const porRevisarCorto = orden.slice(0, 5).map((h) => ({ ppu: h.ppu ?? '', pistola: h.pistola ?? '', tipo: h.tipo, frase: fraseCorta(h) }));
  return { turno, estado, corregidas, porRevisar: n, descartadas, aplicadas, informativos, linea, sgdcAlDia: !!sgdcAlDia, ppus, porRevisarCorto };
}

const PISTOLA_OK = /^[AB]\d{1,2}-[LR]$/;

/// Cortes y fallas por pistola en el turno. Cortes = cargas consolidadas que se cortaron y volvieron a la misma pistola
/// o que cambiaron de pistola (cuenta la que dejaron), o CORTE/CAMBIO anotados (vale el mayor de los dos, no se suman:
/// suelen ser el mismo hecho). Fallas = FALLA_CARGADOR anotadas o veces que la pistola figuró deshabilitada en el patio
/// (también el mayor). Devuelve [{ pistola, cortes, fallas }] solo con algo > 0, de más a menos problemas.
export function conteoPistolas({ buses, dhemax, sgdc = [], bitacora = {} }) {
  const res = emparejar(buses, dhemax, sgdc, patioParaEmparejar(bitacora.patio ?? []));
  const det = new Map(); // cortes vistos en el cargador
  const sumar = (m, p, n = 1) => { if (PISTOLA_OK.test(String(p ?? ''))) m.set(p, (m.get(p) ?? 0) + n); };
  // Las cargas ya unidas por el cruce (con continuaEn) reemplazan a sus tramos sueltos.
  const unidas = [...res.porBus.values()].map((r) => r.carga).filter((c) => c && (c.cambio || c.tramos));
  const vistos = new Set(unidas.flatMap((c) => c.tr ?? []));
  const todas = [...new Set(unidas)];
  for (const c of res.cargas) if (!(c.tr ?? []).some((x) => vistos.has(x))) todas.push(c);
  for (const c of todas) {
    if (c.tramos?.length > 1) {
      for (let i = 0; i < c.tramos.length - 1; i++) sumar(det, c.tramos[i].pistola); // misma pistola = corte; otra = cambio
    } else if (c.cambio || c.corte) sumar(det, c.pistola);
  }
  const anotCorte = new Map();
  const anotFalla = new Map();
  for (const b of buses) {
    if (b.incidencia === 'CORTE' || b.incidencia === 'CAMBIO') sumar(anotCorte, b.coordenada);
    else if (b.incidencia === 'FALLA_CARGADOR') sumar(anotFalla, b.coordenada);
  }
  const deshab = new Map();
  for (const i of bitacora.patio ?? []) sumar(deshab, i.g, (i.e ?? []).filter((e) => e?.[0] === 'deshabilitada').length);
  const ids = new Set([...det.keys(), ...anotCorte.keys(), ...anotFalla.keys(), ...deshab.keys()]);
  return [...ids].map((pistola) => ({
    pistola,
    cortes: Math.max(det.get(pistola) ?? 0, anotCorte.get(pistola) ?? 0),
    fallas: Math.max(anotFalla.get(pistola) ?? 0, deshab.get(pistola) ?? 0),
  })).filter((x) => x.cortes + x.fallas > 0)
    .sort((a, b) => b.cortes + b.fallas - (a.cortes + a.fallas) || a.pistola.localeCompare(b.pistola));
}

/// Las pistolas con cortes + fallas ≥ 2 (máx 4) con su frase corta (≤ 70) para el resumen del turno.
export function pistolasProblema(conteo) {
  const s = (n) => (n === 1 ? '' : 's');
  return conteo.filter((x) => x.cortes + x.fallas >= UMBRAL_PISTOLA).slice(0, MAX_PISTOLAS).map(({ pistola, cortes, fallas }) => {
    const texto = fallas === 0 ? `${pistola} cortó ${cortes} carga${s(cortes)} en el turno, ojo con ese cargador.`
      : cortes === 0 ? `${pistola} tuvo ${fallas} falla${s(fallas)} en el turno, ojo con ese cargador.`
        : `${pistola}: ${cortes} corte${s(cortes)} y ${fallas} falla${s(fallas)} en el turno, ojo con ese cargador.`;
    return { pistola, cortes, fallas, texto: texto.slice(0, 70) };
  });
}

/// Un cierre de turno sin "Limpiar semáforo" deja en los buses la pistola y los % del turno anterior. Si lo anotado es
/// de antes del último cierre/limpieza (`cierreMs`), para los hallazgos de ESTE turno el bus cuenta como sin carga
/// anotada (se conserva lo demás: condición, ruta, etc.). La hora de lo anotado: la más reciente entre `cargaInicio` y
/// `cargaFin`; si no hay, la de la última edición del bus (`actualizado`); si tampoco, se toma como de este turno.
/// No se usa en el informe del turno cerrado (trabaja sobre la foto del turno).
export function sinCargaVieja(b, cierreMs) {
  if (cierreMs == null) return b;
  const hay = !!b.coordenada || b.pctInicial != null || b.pctFinal != null;
  if (!hay) return b;
  const horas = [ms(b.cargaInicio), ms(b.cargaFin)].filter((x) => x != null && Number.isFinite(x));
  const hora = horas.length ? Math.max(...horas) : ms(b.actualizado);
  if (hora == null || !Number.isFinite(hora) || hora > cierreMs) return b;
  return { ...b, coordenada: null, pctInicial: null, pctFinal: null, cargaInicio: null, cargaFin: null };
}

/// Núcleo completo: detecta, junta con lo anterior y resume. `previos` y `acciones` son opcionales.
/// `pistolas` = conteo completo por pistola (va al detalle, lo usa el informe semanal).
export function revisarCuadra({ buses: busesCrudos, dhemax, sgdc = [], bitacora = {}, ahora, turno, sgdcAlDia = false, previos = {}, acciones = {}, taller = null, cierreMs = null, gps = null }) {
  const buses = cierreMs == null ? busesCrudos : busesCrudos.map((b) => sinCargaVieja(b, cierreMs));
  const crudos = detectar({ buses, dhemax, sgdc, bitacora, ahora, sgdcAlDia, taller, gps });
  const hallazgos = fusionar(crudos, previos, acciones, ms(ahora));
  const pistolas = conteoPistolas({ buses, dhemax, sgdc, bitacora });
  return { hallazgos, pistolas, resumen: { ...resumir(hallazgos, { turno, sgdcAlDia }), pistolasProblema: pistolasProblema(pistolas) } };
}

/// Texto estable de lo que se guarda (sin `act`): sirve para escribir solo si cambió.
export function firmaDe(resumen, hallazgos, extra = null) {
  const orden = (o) => (Array.isArray(o) ? o.map(orden) : o && typeof o === 'object'
    ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, orden(o[k])])) : o);
  const { act: _a, ...r } = resumen ?? {};
  // La explicación de la IA no cuenta: que llegue sola no debe provocar una escritura (se escribe aparte si es nueva).
  const h = Object.fromEntries(Object.entries(hallazgos ?? {}).map(([id, x]) => {
    const { textoIA: _t, ia: _i, iaClave: _c, ...resto } = x ?? {};
    return [id, resto];
  }));
  return JSON.stringify(orden({ r, h, ...(extra ? { x: extra } : {}) }));
}

/// Un hallazgo ya explicado por la IA conserva su explicación entre pasadas (fusionar arma cada hallazgo de cero).
export function conservarIA(hallazgos, previos = {}) {
  for (const [id, h] of Object.entries(hallazgos)) {
    const p = previos[id];
    if (p?.textoIA && !h.textoIA) Object.assign(h, { textoIA: p.textoIA, ia: true, iaClave: p.iaClave });
  }
  return hallazgos;
}

/// Pide a la IA la explicación de los hallazgos nuevos y la pone en ellos. Devuelve { resumenIA, nuevos } o null.
async function explicarNuevos(db, hallazgos, resumen, cfg, ahora) {
  // Si la IA falló (o no hay cupo), no se insiste en cada pasada: se espera antes de volver a intentarlo.
  if (ahora.getTime() - memo.iaT < IA_REINTENTO_MIN * MIN || !Object.values(hallazgos).some(esNuevo)) return null;
  const r = await explicarIA({ hallazgos, resumen, config: cfg, db, ahora });
  if (!r) {
    memo.iaT = ahora.getTime();
    return null;
  }
  let nuevos = 0;
  for (const [id, texto] of Object.entries(r.casos)) {
    const h = hallazgos[id];
    if (!h) continue;
    Object.assign(h, { textoIA: texto, ia: true, iaClave: claveIA(h) });
    nuevos++;
  }
  return nuevos ? { resumenIA: r.resumen, nuevos } : null;
}

// ------------------------------------------------------------------ escritura

const memo = { iaT: 0, turno: null, todo: null, firma: null, ult: 0, gate: null, gateT: 0, cierre: null, cierreT: 0, informes: new Set(), semanas: new Set(), practica: new Set(), acum: [] };
/// Solo para las pruebas.
export const _reiniciar = () => { Object.assign(memo, { iaT: 0, turno: null, todo: null, firma: null, ult: 0, gate: null, gateT: 0, cierre: null, cierreT: 0, informes: new Set(), semanas: new Set(), practica: new Set(), acum: [] }); };

const conGuiones = (dia) => `${dia.slice(0, 4)}-${dia.slice(4, 6)}-${dia.slice(6, 8)}`;
const firmaCargas = (cargas) => cargas.map((c) => `${c.tr}${c.enCurso ? '*' : ''}`).sort().join(',');

/// Última hora de cierre/limpieza (`ultimoCierre`: 10 turnos + limpieza, guardada 10 min).
async function cierreVigente(db, ahoraMs) {
  if (memo.cierre !== undefined && memo.cierreT && ahoraMs - memo.cierreT < 10 * MIN) return memo.cierre;
  memo.cierre = ms(await ultimoCierre(db)); // misma regla que los demás robots (limit 10: varios anulados seguidos no la rompen)
  memo.cierreT = ahoraMs;
  return memo.cierre;
}

const enVentana = (c, desde, hasta) => {
  const i = ms(c.inicio);
  return c.pistola && i != null && i >= desde && i < hasta && /camilo/i.test(String(c.terminal ?? 'Camilo'));
};

/// Filtros de la autocorrección (los usa autocorregir y el modo práctica): devuelve { d, b, cambios } o null.
function cambiosDe(h, docsBus, { cierreMs, sgdcCorrige }) {
  if (h.estado !== 'abierto' || h.nivel !== 'seguro' || !h.propone || !['PCT_INICIAL', 'PCT_FINAL', 'PCT_META', 'PISTOLA'].includes(h.tipo)) return null;
  if (cierreMs != null && h.iniMs != null && h.iniMs <= cierreMs) return null; // una carga pertenece al turno que la cerró
  // Si el SGDC la cubre y la corrección automática del SGDC la va a hacer sola (`autoCorrigeSola`: encendida y, en modo
  // "fuera de turno", sin admin en turno), la hace ese robot.
  if (sgdcCorrige) return null;
  const d = docsBus.find((x) => norma(x.data().ppu ?? x.id) === h.ppu);
  if (!d) return null;
  const b = d.data();
  const cambios = {};
  for (const [k, v] of Object.entries(h.propone)) if ((b[k] ?? null) !== v) cambios[k] = { antes: b[k] ?? null, despues: v };
  return Object.keys(cambios).length ? { d, b, cambios } : null;
}

/// Modo práctica (autocorrección apagada): lo que autocorregir habría hecho, mismos filtros y tope, sin escribir.
/// Devuelve [{ ppu, tipo, antes, despues, en }].
export function planPractica(hallazgos, docsBus, { cierreMs = null, sgdcCubre = false, cfgSgdc = {}, sgdcCorrige = cfgSgdc.activo === true && sgdcCubre, max = MAX_AUTO, ahora = null }) {
  const sal = [];
  for (const h of Object.values(hallazgos)) {
    if (sal.length >= max) break;
    const x = cambiosDe(h, docsBus, { cierreMs, sgdcCorrige });
    if (!x) continue;
    // Una entrada por campo cambiado (hoy cada hallazgo propone uno solo).
    for (const c of Object.values(x.cambios)) sal.push({ ppu: h.ppu, tipo: h.tipo, antes: c.antes, despues: c.despues, en: ahora });
  }
  return sal;
}

const MAX_PRACTICA = 30;
/// Junta la práctica nueva con la acumulada por `tipo|ppu|despues` (conserva el `en` de la primera vez); tope: las más nuevas.
/// Una lista nueva vacía no borra lo acumulado.
export function acumularPractica(acum = [], nuevas = []) {
  const m = new Map();
  for (const x of [...acum, ...nuevas]) {
    const k = `${x.tipo}|${x.ppu}|${x.despues}`;
    m.set(k, m.has(k) ? { ...x, en: m.get(k).en } : x);
  }
  return [...m.values()].sort((a, b) => (a.en ?? 0) - (b.en ?? 0)).slice(-MAX_PRACTICA);
}

/// Hallazgos que Cuadra corrige solo: nivel 'seguro', con cambios y solo % y pistola. Devuelve cuántos corrigió.
async function autocorregir(db, hallazgos, docsBus, { cierreMs, sgdcCubre, max = MAX_AUTO, ahora }) {
  const sgdcCorrige = sgdcCubre && await autoCorrigeSola(db, new Date(ahora));
  const { FieldValue } = await import('firebase-admin/firestore');
  let n = 0;
  for (const h of Object.values(hallazgos)) {
    if (n >= max) break;
    const x = cambiosDe(h, docsBus, { cierreMs, sgdcCorrige });
    if (!x) continue;
    const { d, b, cambios } = x;
    const campos = Object.fromEntries(Object.entries(cambios).map(([k, v]) => [k, v.despues]));
    const detalle = Object.entries(cambios).map(([k, v]) => `${k}: ${pc(v.antes)} → ${pc(v.despues)}`).join(' · ');
    const batch = db.batch();
    batch.update(d.ref, { ...campos, actualizado: FieldValue.serverTimestamp(), actualizadoPor: 'robot', actualizadoPorNombre: 'Asistente Cuadra' });
    batch.set(d.ref.collection('historial').doc(), { fecha: FieldValue.serverTimestamp(), usuario: 'robot', nombre: 'Asistente Cuadra', cambios });
    batch.set(db.collection('actividad').doc(), {
      fecha: FieldValue.serverTimestamp(), uid: 'robot', nombre: 'Asistente Cuadra', tipo: 'Corrigió con Cuadra', detalle, ppu: h.ppu,
    });
    await batch.commit();
    Object.assign(b, campos);
    h.estado = 'corregido';
    h.antes = Object.fromEntries(Object.entries(cambios).map(([k, v]) => [k, v.antes]));
    h.por = 'Asistente Cuadra';
    h.corregidoEn = ahora;
    n++;
    console.log(`Cuadra: corrigió ${h.tipo} de ${h.ppu} (${detalle}).`);
  }
  return n;
}

/// Una corrida de Cuadra sobre el turno en curso (y, una vez por turno, el informe del que acaba de cerrarse).
/// `sgdc` = { cargas, datos } de la última pasada del SGDC (puede ser null). `forzar` salta el filtro de "nada cambió".
/// Lecturas por corrida (turno ya iniciado): config/cuadra 1, config/app 1, semáforo 48, bitácora 2, acciones 1,
/// cierres 4 (cada 10 min), taller/flota 1, todo 1 (solo la primera vez del turno en el proceso) y config/autoSgdc 1 (solo si hay algo
/// que corregir). Si nada cambió desde la última (cargadores, SGDC) y pasaron < 30 min, solo las 2 primeras.
/// Escrituras: 2 (resumen + detalle), solo si cambió la firma.
export async function correrCuadra(db, { sgdc = null, probar = false, forzar = false, ahora = new Date(), buses = null, deps = {} } = {}) {
  const { cargasDhemax = cargasDhemaxEntre, marcar = marcarEnCurso, hay = hayDhemax } = deps; // deps: solo para pruebas
  if (!hay()) return console.log('Cuadra: sin DHEMAX_USUARIO / DHEMAX_CLAVE, no se revisa.');
  const now = ahora.getTime();
  if (!forzar && now - memo.ult < MIN_ENTRE_CORRIDAS) return null;
  const cfg = (await db.doc('config/cuadra').get()).data() ?? {};
  try {
    await informeSemanal(db, { ahora, probar, config: cfg, deps });
  } catch (e) {
    console.warn('Cuadra: no se pudo armar el informe semanal:', e.message);
  }
  const manual = await turnoManual(db);
  const turno = await turnoACorregir(db, ahora, manual);
  if (!turno) return console.log('Cuadra: no hay turno iniciado.');
  const [dia, t] = turno.split('_');
  try {
    await informeDelAnterior(db, { ahora, sgdc, probar, cargasDhemax });
  } catch (e) {
    console.warn('Cuadra: no se pudo armar el informe del turno anterior:', e.message);
  }
  if (!manual.manual) {
    const previo = turnoAnteriorEnEspera(turno, ahora);
    if (previo && !(await yaCerrado(db, previo.split('_')[1], previo.split('_')[0]))) {
      return console.log(`Cuadra: el turno anterior (${previo}) aún no se cierra; se espera al cierre.`);
    }
  }
  memo.ult = now;
  // Turnos manuales con turno abierto: desde su inicio real hasta ahora, sin tope en el fin de la ventana por hora.
  let [desde, hasta] = ventana(t, dia);
  if (manual.manual) [desde, hasta] = ventanaManual(manual, ahora);
  const cargasTodas = await cargasDhemax(desde, new Date(Math.min(now, hasta.getTime())));
  // Turno especial (después del cierre del diurno y antes de las 20:00): no es de ningún turno; se avisa y no se juzga.
  const esEspecial = crearEsEspecial(db, manual);
  const { normales: cargas, especiales } = await partirEspeciales(cargasTodas, esEspecial);
  const sgdcPartido = await partirEspeciales(sgdc?.cargas, esEspecial);
  if (!probar) await avisarEspeciales(db, [...especiales, ...sgdcPartido.especiales]).catch((e) => console.warn('Cuadra: no se pudo avisar el turno especial:', e.message));
  if (!cargas.length) return console.log('Cuadra: Dhemax sin cargas en el turno (sin datos); no se juzga.');
  await marcar(cargas, now);
  const sgdcTurno = sgdcPartido.normales.filter((c) => enVentana(c, desde.getTime(), hasta.getTime()));
  const datos = ms(sgdc?.datos);
  const sgdcAlDia = datos != null && sgdcTurno.length > 0 && now - datos <= SGDC_AL_DIA_MIN * MIN;
  // ¿Cambió algo? (cargas que parten o terminan, SGDC nuevo). Si no y hace poco que se miró, no se lee más.
  const gate = `${turno}|${firmaCargas(cargas)}|${datos}|${sgdcTurno.length}`;
  if (!forzar && gate === memo.gate && now - memo.gateT < REVISAR_CADA_MIN * MIN) return null;

  const cierreMs = await cierreVigente(db, now);
  const nuevas = cargas.filter((c) => cierreMs == null || ms(c.inicio) > cierreMs);
  const sgdcNuevo = sgdcTurno.filter((c) => cierreMs == null || ms(c.inicio) > cierreMs);
  const docsBus = buses ?? (await db.collection('semaforoch').get()).docs;
  const listaBuses = docsBus.map((d) => ({ id: d.id, ...d.data() }));
  const bitacora = await leerBitacora(db, turno);
  const acciones = (await db.doc(`cuadra/${turno}/detalle/acciones`).get()).data() ?? {};
  if (memo.turno !== turno) {
    memo.turno = turno;
    memo.practica.clear();
    memo.todo = (await db.doc(`cuadra/${turno}/detalle/todo`).get()).data() ?? null;
    memo.firma = memo.todo?.firma ?? null;
    memo.acum = Array.isArray(memo.todo?.practica) ? memo.todo.practica : []; // lo acumulado antes (sin lectura extra: va en detalle/todo)
  }
  // Reporte de taller (1 lectura por revisión): si no se puede leer o está atrasado/vacío, se salta el hallazgo TALLER.
  let taller = null;
  try {
    taller = estadoTaller((await db.doc('taller/flota').get()).data() ?? {}, ahora);
  } catch (e) {
    console.warn('Cuadra: no se pudo leer el reporte de taller, se salta TALLER:', e.message);
  }
  const revisar = (gps) => revisarCuadra({
    buses: listaBuses, dhemax: nuevas, sgdc: sgdcNuevo, bitacora, ahora, turno, sgdcAlDia,
    previos: memo.todo?.hallazgos ?? {}, acciones, taller, cierreMs, gps,
  });
  let revision = revisar(null);
  // Último recurso: si queda una carga en curso sin dueño, se lee digicar/flota (1 lectura, solo en ese caso) para usar el GPS.
  if (nuevas.some((c) => c.enCurso) && Object.values(revision.hallazgos).some((h) => h.tipo === 'SIN_ANOTAR' && h.estado === 'abierto' && !h.ppu)) {
    try {
      const flota = (await db.doc('digicar/flota').get()).data()?.buses ?? {};
      const gps = new Map(Object.entries(flota).filter(([, v]) => v?.lat != null && v?.lng != null && v?.posFecha)
        .map(([ppu, v]) => [norma(ppu), { lat: v.lat, lng: v.lng, posMs: v.posFecha.toMillis?.() ?? ms(v.posFecha) }]));
      revision = revisar(gps);
    } catch (e) {
      console.warn('Cuadra: no se pudo leer digicar/flota para el GPS, se sigue sin él:', e.message);
    }
  }
  const { hallazgos, resumen, pistolas } = revision;
  let auto = 0;
  let practica = [];
  const hayQue = Object.values(hallazgos).some((h) => h.estado === 'abierto' && h.nivel === 'seguro' && h.propone);
  if (cfg.auto === true && !probar) {
    if (hayQue) {
      auto = await autocorregir(db, hallazgos, docsBus, { cierreMs, sgdcCubre: sgdcAlDia, ahora: now });
      if (auto) Object.assign(resumen, resumir(hallazgos, { turno, sgdcAlDia }));
    }
  } else if (hayQue) {
    // Modo práctica (autocorrección apagada): se calcula lo que habría corregido, sin escribir en los buses.
    const sgdcCorrige = sgdcAlDia && await autoCorrigeSola(db, ahora);
    practica = planPractica(hallazgos, docsBus, { cierreMs, sgdcCubre: sgdcAlDia, sgdcCorrige, ahora: now });
    memo.acum = acumularPractica(memo.acum, practica);
    for (const x of practica) {
      const clave = `${turno}|${x.tipo}|${x.ppu}|${x.despues}`;
      if (memo.practica.has(clave)) continue; // una línea por cambio, no una por pasada
      memo.practica.add(clave);
      const h = Object.values(hallazgos).find((y) => y.ppu === x.ppu && y.tipo === x.tipo && y.estado === 'abierto');
      const por = h?.pruebas?.some((p) => p.fuente === 'sgdc') ? 'SGDC y cargador' : 'cargador, patio y digiCAR';
      console.log(`Cuadra práctica ${turno}: habría corregido ${x.ppu} ${x.tipo} ${x.antes ?? '—'}→${x.despues ?? '—'} (${por})`);
    }
  }
  conservarIA(hallazgos, memo.todo?.hallazgos ?? {});
  let resumenIA = memo.todo?.resumenIA ?? null;
  let iaNueva = false;
  if (!probar) {
    const ia = await explicarNuevos(db, hallazgos, resumen, cfg, ahora);
    if (ia) {
      resumenIA = ia.resumenIA;
      iaNueva = true;
    }
  }
  const firma = firmaDe(resumen, hallazgos, pistolas);
  memo.gate = gate; // solo si todo salió bien: si falla, la próxima corrida reintenta
  memo.gateT = now;
  console.log(`Cuadra ${turno}: ${resumen.linea} · ${resumen.porRevisar} por revisar, ${resumen.corregidas} corregidas, ` +
    `${resumen.descartadas} descartadas${cfg.auto === true ? '' : ' (autocorrección apagada)'}${sgdcAlDia ? '' : ' (SGDC no al día)'}.`);
  if (firma === memo.firma && !iaNueva) {
    memo.todo = { ...memo.todo, hallazgos, firma, resumenIA, pistolas, practica: memo.acum };
    return { resumen, escribio: false, auto };
  }
  if (!probar) {
    const { FieldValue } = await import('firebase-admin/firestore');
    const batch = db.batch();
    batch.set(db.doc(`cuadra/${turno}`), { ...resumen, ...(memo.acum.length ? { practica: memo.acum } : {}), act: FieldValue.serverTimestamp() });
    batch.set(db.doc(`cuadra/${turno}/detalle/todo`), { hallazgos, pistolas, firma, ...(memo.acum.length ? { practica: memo.acum } : {}), ...(resumenIA ? { resumenIA } : {}), act: FieldValue.serverTimestamp() });
    await batch.commit();
  }
  memo.todo = { hallazgos, firma, resumenIA, pistolas, practica: memo.acum };
  memo.firma = firma;
  return { resumen, escribio: !probar, auto };
}

/// Juicio de Cuadra sobre la foto de un turno cerrado (puro, sin Firestore): { hallazgos, resumen, pistolas, informe }.
/// El informe separa lo corregido solo, lo que sigue pendiente y lo resuelto en el turno.
export function juzgarTurnoCerrado({ buses, cargas, sgdcT = [], bitacora = {}, acciones = {}, previos = {}, key, cerradoMs, sgdcAlDia = false }) {
  const { hallazgos, resumen, pistolas } = revisarCuadra({
    buses: (buses ?? []).map((b) => ({ ...b, id: b.id ?? norma(b.ppu) })), dhemax: cargas, sgdc: sgdcT, bitacora,
    ahora: cerradoMs, turno: key, sgdcAlDia, previos: previos ?? {}, acciones,
  });
  conservarIA(hallazgos, previos ?? {});
  const l = Object.values(hallazgos);
  const corto = (h) => ({ id: h.id, tipo: h.tipo, ppu: h.ppu ?? null, texto: h.texto });
  const informe = {
    corregidasSolas: l.filter((h) => h.estado === 'corregido').map(corto),
    pendientes: l.filter((h) => h.estado === 'abierto' && !h.informativo).map(corto),
    resueltas: l.filter((h) => ['aplicado', 'resuelto'].includes(h.estado)).map((h) => ({ id: h.id, por: h.por ?? 'en el turno' })),
  };
  return { hallazgos, resumen, pistolas, informe };
}

/// Cuadra vuelve a juzgar un turno cerrado (por ejemplo después de consolidar su foto con el SGDC y los cargadores) y
/// devuelve cuántas cosas siguen por revisar (y `informe` + `hallazgos` completos, para las dudas del turno). No escribe nada. 4 lecturas (bitácora 2, acciones 1, cuadra/<turno>/detalle/todo 1).
/// `cargas` = cargas de Dhemax del turno (crudas); `sgdcT` = cargas del SGDC del turno.
export async function pendientesDeTurnoCerrado(db, { key, buses, cargas, sgdcT = [], cerradoMs, sgdcAlDia = false }) {
  const bitacora = await leerBitacora(db, key);
  const acciones = (await db.doc(`cuadra/${key}/detalle/acciones`).get()).data() ?? {};
  const todo = (await db.doc(`cuadra/${key}/detalle/todo`).get()).data() ?? {};
  const { informe, hallazgos } = juzgarTurnoCerrado({ buses, cargas, sgdcT, bitacora, acciones, previos: todo.hallazgos, key, cerradoMs, sgdcAlDia });
  return { pendientes: informe.pendientes.length, informe, hallazgos };
}

/// Informe del turno que acaba de cerrarse: una última pasada sobre su foto (turnos/*), con lo anotado al cierre.
/// Deja `informe` en el detalle y `cerrado: true` en el resumen; después ese turno no se vuelve a revisar.
async function informeDelAnterior(db, { ahora, sgdc, probar, cargasDhemax = cargasDhemaxEntre }) {
  const prev = turnoAnterior(ahora);
  const key = `${prev.dia}_${prev.turno}`;
  if (memo.informes.has(key)) return;
  const resDoc = (await db.doc(`cuadra/${key}`).get()).data();
  if (!resDoc || resDoc.cerrado) {
    memo.informes.add(key);
    return;
  }
  const q = await db.collection('turnos').where('dia', '==', conGuiones(prev.dia)).where('turno', '==', prev.turno).get();
  const cierre = q.docs.map((d) => d.data()).find((x) => x.anulado !== true);
  if (!cierre) return; // todavía no lo cierran
  const cerradoMs = ms(cierre.cerradoEn) ?? ahora.getTime();
  const [desde, hasta] = ventana(prev.turno, prev.dia);
  const cargas = await cargasDhemax(desde, hasta);
  if (!cargas.length) return;
  const sgdcT = (sgdc?.cargas ?? []).filter((c) => enVentana(c, desde.getTime(), hasta.getTime()));
  const datos = ms(sgdc?.datos);
  const sgdcAlDia = datos != null && sgdcT.length > 0 && datos >= hasta.getTime() + 20 * MIN;
  const bitacora = await leerBitacora(db, key);
  const acciones = (await db.doc(`cuadra/${key}/detalle/acciones`).get()).data() ?? {};
  const todo = (await db.doc(`cuadra/${key}/detalle/todo`).get()).data() ?? {};
  const { hallazgos, resumen, pistolas, informe } = juzgarTurnoCerrado({
    buses: cierre.buses, cargas, sgdcT, bitacora, acciones, previos: todo.hallazgos, key, cerradoMs, sgdcAlDia,
  });
  console.log(`Cuadra ${key} (cerrado): ${informe.corregidasSolas.length} corregidas solas, ${informe.pendientes.length} pendientes, ${informe.resueltas.length} resueltas.`);
  if (!probar) {
    const { FieldValue } = await import('firebase-admin/firestore');
    const batch = db.batch();
    batch.set(db.doc(`cuadra/${key}`), { ...resumen, ...(resDoc.practica ? { practica: resDoc.practica } : {}), cerrado: true, act: FieldValue.serverTimestamp() });
    batch.set(db.doc(`cuadra/${key}/detalle/todo`), { hallazgos, pistolas, informe, firma: firmaDe(resumen, hallazgos, pistolas), ...(todo.resumenIA ? { resumenIA: todo.resumenIA } : {}), act: FieldValue.serverTimestamp() });
    await batch.commit();
  }
  memo.informes.add(key);
}

// ------------------------------------------------------------------ informe semanal

const DIA_MS = 86400000;
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const aFecha = (d) => new Date(d).toISOString().slice(0, 10); // d en ms UTC "de calendario"
const fechaDe = (dia) => Date.UTC(Number(dia.slice(0, 4)), Number(dia.slice(4, 6)) - 1, Number(dia.slice(6, 8)));

/// Semana ISO (lunes a domingo, hora de Chile) del día `AAAAMMDD`: { clave: 'AAAA-Www', lunes, domingo, dias: ['AAAA-MM-DD' ×7] }.
export function semanaIso(dia) {
  const f = fechaDe(dia);
  const lunes = f - ((new Date(f).getUTCDay() + 6) % 7) * DIA_MS;
  const jueves = new Date(lunes + 3 * DIA_MS); // la semana ISO es la del año de su jueves
  const anio = jueves.getUTCFullYear();
  const semana = Math.floor((jueves.getTime() - Date.UTC(anio, 0, 1)) / DIA_MS / 7) + 1;
  const dias = [0, 1, 2, 3, 4, 5, 6].map((i) => aFecha(lunes + i * DIA_MS));
  return { clave: `${anio}-W${String(semana).padStart(2, '0')}`, lunes: dias[0], domingo: dias[6], dias };
}

/// La semana ISO anterior a la de `ahora` (hora de Chile).
export const semanaAnteriorA = (ahora) => semanaIso(aFecha(fechaDe(semanaIso(chile(ahora).dia).lunes.replace(/-/g, '')) - DIA_MS).replace(/-/g, ''));

/// ¿Es lunes desde las 08:00 (hora de Chile)? Desde ahí se arma el informe de la semana anterior.
export const esHoraDelInforme = (ahora) => {
  const { dia, hm: h } = chile(ahora);
  return new Date(fechaDe(dia)).getUTCDay() === 1 && h >= 800;
};

const topN = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, n);

/// Informe de la semana a partir de las fotos de turnos (sin anulados) y los detalles de Cuadra ({ turno: detalle/todo }).
/// Todo son números, patentes y pistolas: nada de nombres.
export function armarInformeSemana({ turnos = [], detalles = {} }) {
  const pist = new Map();
  const tipos = new Map();
  const corr = { aplicadas: 0, descartadas: 0, corregidas: 0 };
  for (const d of Object.values(detalles)) {
    for (const x of d?.pistolas ?? []) {
      if (!PISTOLA_OK.test(String(x?.pistola))) continue;
      const a = pist.get(x.pistola) ?? { pistola: x.pistola, cortes: 0, fallas: 0 };
      a.cortes += Number(x.cortes) || 0;
      a.fallas += Number(x.fallas) || 0;
      pist.set(x.pistola, a);
    }
    for (const h of Object.values(d?.hallazgos ?? {})) {
      if (!h || h.informativo) continue;
      if (h.tipo) tipos.set(h.tipo, (tipos.get(h.tipo) ?? 0) + 1);
      if (h.estado === 'aplicado') corr.aplicadas++;
      else if (h.estado === 'descartado') corr.descartadas++;
      else if (h.estado === 'corregido') corr.corregidas++;
    }
  }
  const bajo = new Map();
  for (const t of turnos) {
    if (t?.anulado === true) continue;
    for (const b of t.buses ?? []) {
      if (!b?.coordenada || typeof b.pctFinal !== 'number' || b.pctFinal <= 0) continue;
      const ini = ms(b.cargaInicio);
      const { meta, margen } = metaYMargen(ini != null ? chile(new Date(ini)).hm : t.turno === 'AM' ? 1200 : 2200);
      if (b.pctFinal < meta - margen) {
        const ppu = norma(b.ppu ?? b.id);
        if (ppu) bajo.set(ppu, (bajo.get(ppu) ?? 0) + 1);
      }
    }
  }
  return {
    pistolas: [...pist.values()].filter((x) => x.cortes + x.fallas > 0)
      .sort((a, b) => b.cortes + b.fallas - (a.cortes + a.fallas) || a.pistola.localeCompare(b.pistola)).slice(0, 5),
    errores: topN(tipos, 6).map(([tipo, n]) => ({ tipo, n })),
    bajoMeta: topN(bajo, 5).map(([ppu, n]) => ({ ppu, n })),
    correcciones: corr,
  };
}

const fechaCorta = (f) => `${Number(f.slice(8, 10))} ${MESES[Number(f.slice(5, 7)) - 1]}`;
/// "23–29 nov" (o "30 nov–6 dic" si cruza de mes).
const rangoSemana = (sem) => (sem.lunes.slice(5, 7) === sem.domingo.slice(5, 7)
  ? `${Number(sem.lunes.slice(8, 10))}–${fechaCorta(sem.domingo)}`
  : `${fechaCorta(sem.lunes)}–${fechaCorta(sem.domingo)}`);

/// Nombres humanos de los tipos de hallazgo (los mismos de `nombresTipoCuadra` en lib/data/cuadra.dart, en minúscula).
export const NOMBRES_TIPO = {
  SIN_ANOTAR: 'carga sin anotar',
  SIN_CARGA: 'anotado sin carga',
  CORTE_CONTINUO: 'carga cortada o cambio de pistola',
  PISTOLA: 'pistola mal anotada',
  PCT_INICIAL: '% inicial distinto',
  PCT_FINAL: '% final distinto',
  PCT_META: 'terminó bajo la meta',
  PATENTE: 'patente distinta',
  INICIO_SIN_DATO: 'inicio sin dato del cargador',
  TALLER: 'marcado en taller y ya no figura',
};
export const nombreTipo = (tipo) => NOMBRES_TIPO[tipo] ?? String(tipo).toLowerCase().replace(/_/g, ' ');

const problemas = (x) => x.cortes + x.fallas;

/// Las pistolas con problemas repetidos de la semana: las que suman ≥ 2 cortes + fallas (el informe viene ordenado de
/// más a menos). La "destacada" es la primera solo si ninguna otra empata con ella.
export function pistolasDeLaSemana(informe) {
  const repetidas = (informe.pistolas ?? []).filter((x) => problemas(x) >= UMBRAL_PISTOLA);
  const [p, q] = repetidas;
  return { repetidas, destacada: p && !(q && problemas(q) === problemas(p)) ? p : null };
}

/// Texto fijo (armado por reglas) y línea corta (≤ 60) del informe semanal.
export function textoSemana(informe, sem) {
  const { repetidas, destacada: p } = pistolasDeLaSemana(informe);
  const e = informe.errores[0];
  const b = informe.bajoMeta[0];
  const c = informe.correcciones;
  const s = (n) => (n === 1 ? '' : 's');
  const partes = [`Semana del ${fechaCorta(sem.lunes)} al ${fechaCorta(sem.domingo)}.`];
  if (p) partes.push(`Pistola con más problemas: ${p.pistola} (${p.cortes} corte${s(p.cortes)}, ${p.fallas} falla${s(p.fallas)}).`);
  else if (repetidas.length > 1) {
    const top = repetidas.filter((x) => problemas(x) === problemas(repetidas[0]));
    partes.push(`Pistolas con problemas parejos: ${top.map((x) => x.pistola).join(', ')} (${problemas(top[0])} cada una).`);
  } else partes.push('Ninguna pistola con problemas repetidos.');
  if (e) partes.push(`Hallazgo más repetido: ${nombreTipo(e.tipo)} (${e.n}).`);
  if (b) partes.push(`Bus más veces bajo la meta: ${b.ppu} (${b.n}).`);
  partes.push(`Corregidas por Cuadra ${c.corregidas}, aplicadas ${c.aplicadas}, descartadas ${c.descartadas}.`);
  const cola = p ? `${p.pistola} fue la que más ${p.cortes >= p.fallas ? 'cortó' : 'falló'}` : 'sin pistolas con problemas repetidos';
  return { texto: partes.join(' '), linea: `Semana ${rangoSemana(sem)}: ${cola}`.slice(0, 60) };
}

/// La semana ISO de una clave "AAAA-Www" (null si no es una clave válida).
export function semanaDeClave(clave) {
  const m = /^(\d{4})-W(\d{2})$/.exec(String(clave).trim());
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 53) return null;
  const enero4 = Date.UTC(Number(m[1]), 0, 4); // el 4 de enero siempre cae en la semana 1
  const lunes1 = enero4 - ((new Date(enero4).getUTCDay() + 6) % 7) * DIA_MS;
  const sem = semanaIso(aFecha(lunes1 + (Number(m[2]) - 1) * 7 * DIA_MS).replace(/-/g, ''));
  return sem.clave === `${m[1]}-W${m[2]}` ? sem : null;
}

/// Arma y guarda el informe de la semana `sem` (lee los turnos y detalles de esos 7 días). Devuelve null si no hay turnos.
async function armarYGuardarSemana(db, sem, { probar, config, deps, ahora }) {
  const id = `cuadra/semana_${sem.clave}`;
  const q = await db.collection('turnos').where('dia', '>=', sem.lunes).where('dia', '<=', sem.domingo).get();
  const turnos = q.docs.map((d) => ({ id: d.id, ...d.data() })).filter((t) => t.anulado !== true && ['AM', 'PM'].includes(t.turno));
  if (!turnos.length) return null;
  const detalles = {};
  for (const t of turnos) {
    const k = `${t.dia.replace(/-/g, '')}_${t.turno}`;
    const d = (await db.doc(`cuadra/${k}/detalle/todo`).get()).data();
    if (d) detalles[k] = d;
  }
  const informe = armarInformeSemana({ turnos, detalles });
  const { texto, linea } = textoSemana(informe, sem);
  const { explicarSemana: ia = explicarSemana } = deps;
  // A la IA solo le llegan las pistolas con problemas repetidos: si no, nombra "la que más cortó" con 1 corte.
  const paraIA = { ...informe, pistolas: pistolasDeLaSemana(informe).repetidas };
  const textoIA = probar ? null : await ia({ informe: paraIA, config, db, ahora });
  console.log(`Cuadra ${sem.clave}: informe semanal (${turnos.length} turnos, ${informe.pistolas.length} pistolas con problemas${textoIA ? ', con IA' : ''}).`);
  if (!probar) {
    const { FieldValue } = await import('firebase-admin/firestore');
    const batch = db.batch();
    batch.set(db.doc(id), { tipo: 'semana', semana: sem.clave, desde: sem.lunes, hasta: sem.domingo, turnos: turnos.length, linea, act: FieldValue.serverTimestamp() });
    batch.set(db.doc(`${id}/detalle/todo`), { informe, texto, ...(textoIA ? { textoIA, ia: true } : {}), act: FieldValue.serverTimestamp() });
    await batch.commit();
  }
  return { informe, texto, linea, textoIA, turnos: turnos.length };
}

/// Informe de la semana anterior (los lunes desde las 08:00, una vez; si falla, la próxima pasada reintenta).
/// Lecturas: 1 (¿ya está?) + ~14 turnos + hasta 14 detalles + 1-2 del tope de IA. Escrituras: 2 (+1 de la IA).
/// Devuelve la clave si lo escribió, o null.
export async function informeSemanal(db, { ahora = new Date(), probar = false, config = {}, deps = {} } = {}) {
  if (!esHoraDelInforme(ahora)) return null;
  const sem = semanaAnteriorA(ahora);
  if (memo.semanas.has(sem.clave)) return null;
  if ((await db.doc(`cuadra/semana_${sem.clave}`).get()).exists) {
    memo.semanas.add(sem.clave);
    return null;
  }
  const r = await armarYGuardarSemana(db, sem, { probar, config, deps, ahora });
  if (!r) console.log(`Cuadra: sin turnos en la semana ${sem.clave}; no se arma el informe.`);
  memo.semanas.add(sem.clave);
  return r ? sem.clave : null;
}

/// A mano: vuelve a armar y SOBRESCRIBE el informe de una semana (p. ej. tras cambiar el texto fijo). Sirve cualquier
/// semana pasada. Devuelve { clave, ...informe } o null si esa semana no tiene turnos. `probar` no escribe.
export async function rehacerSemana(db, clave, { ahora = new Date(), probar = false, config = {}, deps = {} } = {}) {
  const sem = semanaDeClave(clave);
  if (!sem) throw new Error(`Semana inválida "${clave}": use AAAA-Www (ej. 2026-W48)`);
  const r = await armarYGuardarSemana(db, sem, { probar, config, deps, ahora });
  return r ? { clave: sem.clave, ...r } : null;
}

/// Cada cuánto mira Cuadra en vivo (10 min; antes 15 y antes 10: con el semáforo en memoria ya no se leen 48 docs).
export const CUADRA_CADA_MS = 10 * MIN; // decisión del jefe (30-11): Cuadra es el supervisor de datos; con el semáforo en memoria casi no cuesta lecturas

/// Para el vigilante: cada ≥ 10 min mira (en Dhemax, no en Firestore) si hay cargas nuevas o que terminaron; solo si
/// cambió corre Cuadra con el último SGDC en memoria. `estado` = objeto que guarda el vigilante entre vueltas.
export async function cuadraSiCambio(db, sgdc, estado, { ahora = new Date(), cadaMs = CUADRA_CADA_MS, leerBuses = null, deps = {} } = {}) {
  const { cargasDhemax = cargasDhemaxEntre, marcar = marcarEnCurso, hay = hayDhemax } = deps;
  if (!hay() || ahora.getTime() - (estado.t ?? 0) < cadaMs) return false;
  estado.t = ahora.getTime();
  // Turnos manuales con uno abierto: la ventana es la del turno iniciado, desde su inicio real hasta ahora (sin tope).
  const manual = await turnoManual(db);
  if (manual.manual && !manual.turno) return false; // turnos manuales sin ninguno iniciado: no se consulta Dhemax
  const turno = manual.manual && manual.turno ? `${manual.dia}_${manual.turno}` : turnoDe(ahora);
  const [dia, t] = turno.split('_');
  let [desde, hasta] = ventana(t, dia);
  if (manual.manual && manual.turno) [desde, hasta] = ventanaManual(manual, ahora);
  const cargas = await cargasDhemax(desde, new Date(Math.min(ahora.getTime(), hasta.getTime())));
  await marcar(cargas, ahora.getTime());
  const firma = `${turno}|${firmaCargas(cargas)}`;
  if (firma === estado.firma) return false;
  await correrCuadra(db, { sgdc, forzar: true, ahora, deps, buses: leerBuses ? await leerBuses() : null });
  estado.firma = firma; // si falló, se reintenta en la próxima vuelta
  return true;
}

// ------------------------------------------------------------------ a mano: rehacer el informe de una semana

async function principal(args) {
  const i = args.indexOf('--semana');
  const clave = i >= 0 ? args[i + 1] : null;
  if (!clave || !args.includes('--rehacer') || !semanaDeClave(clave)) {
    console.error('Uso: node cuadra.mjs --semana AAAA-Www --rehacer [--probar] [--sin-ia]   (ej. --semana 2026-W48)');
    process.exitCode = 1;
    return;
  }
  const probar = args.includes('--probar');
  const { default: admin } = await import('firebase-admin');
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT
      ?? readFileSync(new URL('./serviceAccount.json', import.meta.url), 'utf8'))),
  });
  const db = admin.firestore();
  const config = { ...((await db.doc('config/cuadra').get()).data() ?? {}), ...(args.includes('--sin-ia') ? { ia: false } : {}) };
  const r = await rehacerSemana(db, clave, { probar, config });
  if (!r) return console.log(`Sin turnos en la semana ${clave}: no se escribió nada.`);
  console.log(`${r.linea}\n${r.texto}${r.textoIA ? `\nIA: ${r.textoIA}` : ''}`);
  console.log(probar ? '(prueba: no se escribió nada)' : `Listo: cuadra/semana_${r.clave} sobrescrito.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  principal(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
