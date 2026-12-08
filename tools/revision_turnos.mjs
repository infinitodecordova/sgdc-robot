// Revisión de los turnos cerrados contra el SGDC (corre con el robot del SGDC, después del cierre
// automático y la corrección).
//
// Cuando el Power BI del SGDC ya cubre el final de un turno cerrado (por una persona o por el robot),
// compara la foto del turno con las cargas del SGDC de esa ventana y avisa al admin en ERRORES si:
//   1. Un bus quedó anotado como cargado (pistola o % que sube) y el SGDC no tiene ninguna carga suya.
//   2. Un bus quedó "BUS NO INGRESADO A CARGA" (NI) pero con pistola o % que sube.
//   3. El SGDC tiene una carga de un bus que en el turno no quedó anotada (sin pistola ni % final, o marcado
//      sin carga NI / motivo y sin pistola).
//   4. El SGDC tiene una carga de un bus que no está en la foto del turno ni en otros terminales.
//   5. El SGDC tiene un bus cargando en dos pistolas a la vez (patente mal digitada en el cargador). Si en
//      esa pistola hay un bus anotado sin carga a su nombre, se dice que la carga es probablemente suya.
//   6. Un bus anotado con pistola en la que el SGDC no lo tiene, o con un % final que difiere en más de
//      2 puntos del de su última carga finalizada en el SGDC (p. ej. el 100 % falso del patio).
//      No se revisa el % de las cargas cortadas por una caída del SGDC (ver `cortesSgdc`).
// Los buses que la app marcó `sinPatio` (carga anotada con el patio sin datos en vivo) no se acusan por
// faltar en el SGDC ni por el % final: esas cargas no quedan en el sistema. Se listan aparte, como dato.
// Con los cargadores (Dhemax, dhemax_cruce.mjs) como árbitro, si hay DHEMAX_USUARIO/DHEMAX_CLAVE:
//   - Una carga que el SGDC no tiene pero el cargador sí (misma pistola, % inicial parecido o patente del
//     SGDC) queda confirmada: solo se avisa si el % final anotado no calza con el del cargador.
//   - Si el SGDC y el bombero no coinciden, manda el cargador (el SGDC se corta o parte tarde).
//   - 7. El cargador hizo una carga que nadie anotó y que el SGDC tampoco tiene.
//   - Si el SGDC no cubre el turno después de ESPERA_SGDC_H, se revisa solo con los cargadores.
//   - El cruce se guarda en dhemaxTurnos/<id del turno> (lo usa la app en "Cargas sin SGDC").
//   Si Dhemax no responde, se revisa como antes, solo con el SGDC.
// Cada turno se revisa una sola vez (candado en privado/revision_<id del turno>).
// Consolidación (01-12): lo que calza sin duda (SGDC y cargador de acuerdo: pistola o % final, `correccionDe`) se
// aplica a la foto del turno (`consolidarFoto`, una transacción; interruptor `config/autoSgdc.consolidar`, tope
// MAX_CONSOLIDAR por turno). Lo dudoso solo se avisa. Después Cuadra (`pendientesDeTurnoCerrado`) juzga la foto ya
// consolidada y el resultado queda en turnos/<id>.verificacion (lo muestra el historial, con "Comprobado por Cuadra").
// Lecturas: ~3 turnos + ~6 candados por pasada y, una vez por turno, sus cargas del SGDC (~40–80); más, si hay algo
// que consolidar, config/autoSgdc 1 + turno 1, y para Cuadra 4. Escrituras extra: turno 1 + actividad (1 por bus).
// Dudas del turno (dudas_turno.mjs): la revisión guarda en verificacion.dudas[] una duda por bus y campo (revisión + Cuadra, sin
// lecturas ni escrituras extra: va en el mismo update). Después, `refrescarDudas` (al final de cada pasada, con los turnos que
// ya están en memoria y las cargas del SGDC de la pasada) rejuzga con Cuadra hasta 2 turnos revisados hace < 48 h con dudas de
// Cuadra pendientes, a lo más 1 vez por hora cada uno: 4 lecturas (Cuadra) + dhemax/hoy (caché) por turno rejuzgado, y solo si
// cambió algo 1 lectura + 1 escritura (transacción). Peor caso ≈ 10 lecturas por pasada (1–2 pasadas/h) y ≤ 2 escrituras/h.

import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { cambiosTaller, chile, estadoTaller, inicioRealMs, reasignarReservas } from './auto_correccion.mjs';
import { ventana } from './cierre_automatico.mjs';
import { correccionDe } from './propuestas.mjs';
import { pendientesDeTurnoCerrado } from './cuadra.mjs';
import { contadorDesfasado, cuadraConDudas, igual, anotadoDe, cargaDeCargador, cargaDeSgdc, dudaRevision, dudasDeCuadra, mezclarDudas, resolverLasQueYaCuadran } from './dudas_turno.mjs';
import { anotarAperturas, calzaFinal, cargasDhemaxEntre, emparejar, finalDudoso, hayDhemax, paraFirestore, PISTOLAS, textoCarga } from './dhemax_cruce.mjs';

// Sin hora de cierre (no pasa con turnos cerrados): el SGDC tiene que llegar 20 min después del fin de la ventana.
const MARGEN_FIN_MIN = 20;
// Solo turnos cerrados en las últimas 36 h (después de eso ya no se espera más al SGDC).
const VENTANA_H = 36;
// Si el SGDC no cubre el turno después de estas horas, se revisa solo con los cargadores (Dhemax).
const ESPERA_SGDC_H = 4;
// El cruce con los cargadores se guarda (dhemaxTurnos) cuando el turno terminó hace al menos esto.
const ESPERA_DHEMAX_MIN = 30;
const DHEMAX_REINTENTO_H = 4; // si Dhemax falla o viene vacío para un turno, no se vuelve a pedir antes de esto
const SUBE = 2; // puntos: % final que supera al inicial en más que esto = se anotó como cargado
const TOLERANCIA = 2; // puntos: diferencia aceptada entre el % final anotado y el del SGDC
const CORTA_PCT = 2; // carga del SGDC sin anotar que sube esto o menos: no cuenta como problema

// Consolidación de la foto: tope de correcciones por turno (si hay más, algo raro pasa y no se toca nada).
export const MAX_CONSOLIDAR = 10;
export const NOMBRE_CONSOLIDADO = 'Consolidado con SGDC/Dhemax';

const norma = (p) => String(p ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const aFecha = (x) => x?.toDate?.() ?? x ?? null;
const nombre = (t) => (t === 'PM' ? 'nocturno' : 'diurno');
const hm = (d) => {
  const h = chile(d).hm;
  return `${String(Math.floor(h / 100)).padStart(2, '0')}:${String(h % 100).padStart(2, '0')}`;
};
const pct = (a, b) => `${a ?? '—'}→${b ?? '—'}`;
// Fin de una carga: el del SGDC, o inicio + minutos, o (en proceso, sin datos) inicio + 3 h.
// Caída del SGDC: si deja de recibir datos, todas las cargas en curso quedan "Finalizada" a la misma
// hora con el % que tenían (20-11 01:56–01:59: 14 cargas entre 59 y 96 %). Se reconoce porque
// CORTE_MIN o más cargas terminan bajo 100 % dentro de CORTE_VENTANA_MIN minutos.
const CORTE_MIN = 5;
const CORTE_VENTANA_MIN = 5;
const finDe = (c) => aFecha(c.fin) ??
  new Date(c.inicio.getTime() + (c.minutos ? c.minutos * 60000 : 3 * 3600 * 1000));

/// Cargas cortadas por una caída del SGDC (Set) y la hora de cada corte (lista de Date).
export function cortesSgdc(cargas) {
  const bajo = cargas
    .filter((c) => c.estado === 'Finalizada' && c.fin && c.socFin != null && c.socFin < 100)
    .sort((a, b) => aFecha(a.fin) - aFecha(b.fin));
  const cortadas = new Set();
  const horas = [];
  for (let i = 0; i < bajo.length; i++) {
    const t0 = aFecha(bajo[i].fin).getTime();
    let j = i;
    while (j + 1 < bajo.length && aFecha(bajo[j + 1].fin).getTime() - t0 <= CORTE_VENTANA_MIN * 60000) j++;
    if (j - i + 1 >= CORTE_MIN) {
      for (let k = i; k <= j; k++) cortadas.add(bajo[k]);
      horas.push(aFecha(bajo[j].fin));
      i = j;
    }
  }
  return { cortadas, horas };
}

/// ¿El aviso del cierre habla de que el taller no estaba al día? Campo `tallerAtrasado` (lo pone el cierre) o, en
/// avisos viejos, las frases exactas del cierre automático.
export const avisoHablaTaller = (aviso) => aviso?.tallerAtrasado === true ||
  /El taller tampoco estaba al día|el taller \(datos del/.test(aviso?.mensaje ?? '');

/// ¿Se puede cerrar solo el aviso del cierre automático? Solo si se revisó con el SGDC, no hay problemas y el aviso
/// sigue abierto. Si habla del taller (esta revisión no lo comprueba), solo con el reporte del taller al día
/// después del cierre y sin PT por corregir en la foto (`tallerAlDia`).
export function debeResolverCierre(aviso, { soloCargadores, problemas, tallerAlDia }) {
  if (soloCargadores || problemas !== 0 || !aviso || aviso.resuelto !== false) return false;
  return !avisoHablaTaller(aviso) || tallerAlDia === true;
}

/// Patentes de la foto cuya condición PT cambiaría con el reporte de taller (misma lógica que `cambiosTaller`).
export function busesTallerPorRevisar(buses, enTaller) {
  const norma = (p) => String(p ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return (buses ?? []).filter((b) => Object.keys(cambiosTaller(b, enTaller.has(norma(b.ppu ?? b.id)), { otGana: false })).length)
    .map((b) => norma(b.ppu ?? b.id));
}

/// Lee `taller/flota` (1 lectura) para un aviso de cierre: { alDia (reporte válido y posterior al cierre),
/// porRevisar (patentes de la foto que cambiarían) }. Si la lectura falla: no al día (nunca corta la revisión).
export async function leerTallerDelAviso(db, buses, cerradoEn, ahora = new Date()) {
  try {
    const t = (await db.doc('taller/flota').get()).data();
    const est = estadoTaller(t, ahora);
    const datos = t?.datos?.toDate?.() ?? null;
    const alDia = est.ok && datos != null && cerradoEn != null && datos.getTime() >= cerradoEn.getTime();
    return { alDia, porRevisar: alDia ? busesTallerPorRevisar(buses, est.enTaller) : [] };
  } catch {
    return { alDia: false, porRevisar: [] };
  }
}

/// Cierra `errores/<avisoId>` si el SGDC confirmó el turno. 1 lectura (+ la del taller si el aviso lo menciona y se
/// pasa `leerTaller`). Si el taller está al día pero la foto tiene PT por corregir, no resuelve y anota una vez
/// "taller por revisar: …" (1 escritura). Devuelve true si lo resolvió.
export async function resolverAvisoCierre(db, avisoId, confirmadas = 0, { soloCargadores = false, problemas = 0, tallerAlDia, leerTaller = null } = {}) {
  const ref = db.collection('errores').doc(avisoId);
  const aviso = (await ref.get()).data();
  const habla = avisoHablaTaller(aviso);
  if (habla && tallerAlDia === undefined && leerTaller && aviso?.resuelto === false && !soloCargadores && problemas === 0) {
    const r = await leerTaller();
    tallerAlDia = r.alDia && !r.porRevisar.length;
    if (r.alDia && r.porRevisar.length && !/taller por revisar:/.test(aviso.mensaje ?? '')) {
      await ref.update({ mensaje: `${aviso.mensaje}\n\ntaller por revisar: ${r.porRevisar.join(', ')}.` });
    }
  }
  if (!debeResolverCierre(aviso, { soloCargadores, problemas, tallerAlDia })) return false;
  await ref.update({
    resuelto: true, resueltoPor: 'Revisión de turno (SGDC)', resueltoEn: FieldValue.serverTimestamp(),
    mensaje: `${aviso.mensaje}\n\nConfirmado después con el SGDC: todo cuadra` +
      `${confirmadas > 0 ? ` (${confirmadas} cargas confirmadas con el cargador)` : ''}` +
      `${habla ? `${confirmadas > 0 ? ' y' : ','} taller al día después del cierre` : ''}.`,
  });
  console.log(`Aviso del cierre automático ${avisoId}: resuelto (el SGDC confirmó el turno).`);
  return true;
}

/// Problemas de un turno (lista de textos). Exportada para probarla sin Firestore.
/// [sugerencias]: se le agregan las patentes mal digitadas que la app puede corregir con un toque
/// ({ pistola, de, a, inicio, kwh, soh, socInicio, socFin }).
/**
 * @param dh cruce con los cargadores (emparejar() de dhemax_cruce.mjs) o null si Dhemax no está disponible.
 * @param info se llena con { correcciones: [...] } (pistola o % final que se puede corregir sin duda, ver
 *   `correccionDe`; las aplica el admin desde el Historial; el problema se cuenta igual), { confirmadas: [ppu] } (cargas que el SGDC no tenía y el cargador sí, bien anotadas) y
 *   { erroresSgdc: [texto] } (patente mal digitada en el cargador: lo anotado está bien, no cuenta como problema).
 */
export function problemasTurno(t, cargas, sugerencias = [], sinPatio = [], dh = null, info = {}) {
  info.confirmadas ??= [];
  info.correcciones ??= [];
  info.erroresSgdc ??= [];
  info.cortas ??= [];
  info.dudas ??= []; // una duda estructurada por problema (ver dudas_turno.mjs)
  const porBus = new Map();
  for (const c of cargas) {
    const p = norma(c.ppu);
    if (!porBus.has(p)) porBus.set(p, []);
    porBus.get(p).push(c);
  }
  // Errores de reserva anotados: la carga del SGDC a nombre de otra patente es del bus que la anotó.
  reasignarReservas(t.buses ?? [], porBus);
  for (const l of porBus.values()) l.sort((x, y) => (x.inicio ?? x.reserva ?? 0) - (y.inicio ?? y.reserva ?? 0));

  // Un bus no puede cargar en dos pistolas a la vez: si el SGDC lo tiene así, una de esas cargas es de
  // otro bus (patente mal digitada en el cargador).
  const dobles = []; // { ppu, c (la carga), otra (la que se le cruza) }
  for (const [ppu, l] of porBus) {
    for (let i = 0; i < l.length; i++) {
      for (let j = i + 1; j < l.length; j++) {
        const a = l[i];
        const b = l[j];
        if (!a.inicio || !b.inicio || a.pistola === b.pistola) continue;
        // Carga cortada (quedó "En proceso", sus datos no son confiables) y seguida en otra pistola: no es doble.
        if (a.estado !== 'Finalizada') continue;
        if (b.inicio < finDe(a)) {
          dobles.push({ ppu, c: a, otra: b }, { ppu, c: b, otra: a });
        }
      }
    }
  }
  const { cortadas } = cortesSgdc(cargas);
  const explicadas = new Set(); // cargas dobles que calzan con un bus anotado sin carga

  const out = [];
  // Un problema = su línea del aviso + su duda estructurada (con los datos que ya se tienen a mano).
  const aviso = (texto, duda) => {
    out.push(texto);
    info.dudas.push(dudaRevision({ texto: duda.corto ?? texto, ...duda }));
  };
  const enFoto = new Set();
  for (const b of t.buses ?? []) {
    const ppu = norma(b.ppu ?? b.id);
    enFoto.add(ppu);
    const l = porBus.get(ppu) ?? [];
    const conPistola = PISTOLAS.has(b.coordenada);
    const sube = b.pctInicial != null && b.pctFinal != null && b.pctFinal > b.pctInicial + SUBE;
    const anotadoCargado = conPistola || sube;
    const como = `${conPistola ? `${b.coordenada}, ` : ''}${pct(b.pctInicial, b.pctFinal)}`;
    // Lo que dice el cargador (Dhemax) de este bus: la carga real si calza sin dudas.
    const m = dh?.porBus.get(b.id ?? ppu) ?? null;
    const real = m && (m.estado === 'confirmada' || m.estado === 'probable') ? m.carga : null;
    const difiere = (v, w) => v != null && w != null && Math.abs(v - w) > TOLERANCIA;
    // Corrección propuesta (SGDC y cargador de acuerdo, sin duda): extra al problema, no lo reemplaza.
    const cor = t.anulado === true ? null : correccionDe(b, m, l, { autoCorrige: false });
    if (cor?.tipo === 'PISTOLA') {
      info.correcciones.push({ tipo: 'pistola', ppu, anotado: cor.anotada, real: cor.pistola, evidencia: cor.texto, clave: cor.clave });
    } else if (cor?.tipo === 'PCT_FINAL') {
      info.correcciones.push({ tipo: 'pctFinal', ppu, anotado: cor.anotado, real: cor.pct, evidencia: cor.texto, clave: cor.clave });
    }
    // Cambio de pistola anotado a una pistola distinta de la que muestra el cargador.
    if (real?.continuaEn && b.incidencia === 'CAMBIO' && b.pistolaNueva && real.continuaEn !== b.pistolaNueva) {
      aviso(`${ppu}: anotado con cambio a ${b.pistolaNueva} y el cargador lo tiene siguiendo en ${real.continuaEn} ` +
        `(${textoCarga(real, hm)}).`, {
        ppu, campo: 'otro', corto: `Anotó cambio a ${b.pistolaNueva}; el cargador sigue en ${real.continuaEn}`,
        anotado: anotadoDe(b), cargador: cargaDeCargador(real),
      });
    }
    if (anotadoCargado && !l.length) {
      // ¿Hay una carga doble en su misma pistola? Esa es probablemente la suya.
      const d = conPistola && dobles.find((x) => x.c.pistola === b.coordenada && !explicadas.has(x.c));
      if (d) {
        explicadas.add(d.c);
        explicadas.add(d.otra);
        sugerencias.push({
          pistola: d.c.pistola, de: d.ppu, a: ppu, inicio: d.c.inicio.toISOString(),
          kwh: d.c.kwh ?? null, soh: d.c.soh ?? null, socInicio: d.c.socInicio ?? null, socFin: d.c.socFin ?? null,
        });
        info.erroresSgdc.push(`${ppu}: anotado como cargado (${como}) sin carga a su nombre. En el SGDC la carga de ` +
          `${d.c.pistola} (${hm(d.c.inicio)}, ${pct(d.c.socInicio, d.c.socFin)}) está a nombre de ${d.ppu}, ` +
          `que a esa hora también cargaba en ${d.otra.pistola}: probablemente es de ${ppu} y la patente se ` +
          'digitó mal en el cargador. Lo anotado está bien; el error es del SGDC.');
        continue;
      }
      if (real) {
        // El SGDC no la tiene pero el cargador sí: solo importa que el % final calce.
        if (!finalDudoso(real) && !calzaFinal(b.pctFinal, real.sf, TOLERANCIA)) {
          aviso(`${ppu}: anotado con ${b.pctFinal} % final y el cargador dice ${real.sf} % ` +
            `(${textoCarga(real, hm)}; el SGDC no tiene la carga).`, {
            ppu, campo: 'pctFinal', corto: `Anotó ${b.pctFinal} % final; el cargador dice ${real.sf} %`,
            anotado: anotadoDe(b), cargador: cargaDeCargador(real),
            propone: { campo: 'pctFinal', valor: real.sf, fuente: 'cargador' },
          });
        } else {
          info.confirmadas.push(ppu);
        }
      } else if (m?.estado === 'ambigua') {
        aviso(`${ppu}: anotado como cargado (${como}); el SGDC no tiene la carga y en el cargador ` +
          `${b.coordenada} hay ${m.opciones.length} que podrían ser suyas: ${m.opciones.map((x) => textoCarga(x, hm)).join(' · ')}.`, {
          ppu, campo: 'carga', corto: `Anotó carga en ${b.coordenada}; el cargador tiene ${m.opciones.length} posibles`,
          anotado: anotadoDe(b),
        });
      } else if (m?.otraPistola) {
        aviso(`${ppu}: anotado como cargado (${como}), pero el cargador ${b.coordenada} no tiene una carga que ` +
          `calce y en ${m.otraPistola.pistola} hay una sin anotar con el mismo % inicial ` +
          `(${textoCarga(m.otraPistola, hm)}): ¿se anotó mal la pistola?`, {
          ppu, campo: 'pistola', corto: `Anotó ${b.coordenada}; en ${m.otraPistola.pistola} hay una carga parecida sin anotar`,
          anotado: anotadoDe(b), cargador: cargaDeCargador(m.otraPistola),
        });
      } else if (dh && conPistola) {
        aviso(`${ppu}: anotado como cargado (${como}) y ni el SGDC ni el cargador (Dhemax) tienen una carga ` +
          `que calce en ${b.coordenada}.`, {
          ppu, campo: 'carga', corto: `Anotó carga en ${b.coordenada}; ni el SGDC ni el cargador la tienen`, anotado: anotadoDe(b),
        });
      } else if (b.sinPatio === true) {
        sinPatio.push(`${ppu} (${como})`);
      } else {
        aviso(`${ppu}: anotado como cargado (${como}) y el SGDC no tiene ninguna carga suya en el turno.`, {
          ppu, campo: 'carga', corto: 'Anotó carga; el SGDC no tiene ninguna suya', anotado: anotadoDe(b),
        });
      }
    }
    if ((b.jornada === 'NI' || b.motivo) && anotadoCargado) {
      aviso(`${ppu}: marcado sin carga (${b.motivo ?? "NI"}) pero tiene ${como}.`, {
        ppu, campo: 'carga', corto: `Marcado sin carga (${b.motivo ?? 'NI'}) pero tiene ${como}`, anotado: anotadoDe(b),
      });
    }
    // Anotado con carga y el SGDC también la tiene: ¿cuadran la pistola y el % final?
    // Cambio de pistola anotado: el SGDC tiene que tener también la parte en la pistola nueva.
    if (l.length && conPistola && b.incidencia === 'CAMBIO' && PISTOLAS.has(b.pistolaNueva) &&
        !l.some((c) => c.pistola === b.pistolaNueva)) {
      aviso(`${ppu}: anotado con cambio de pistola ${b.coordenada} → ${b.pistolaNueva} y el SGDC lo tiene en ` +
        `${[...new Set(l.map((c) => c.pistola ?? '—'))].join(', ')}.`, {
        ppu, campo: 'pistola', corto: `Anotó cambio ${b.coordenada} → ${b.pistolaNueva}; el SGDC no tiene la pistola nueva`,
        anotado: anotadoDe(b), sgdc: cargaDeSgdc(l[l.length - 1]),
      });
    }
    if (l.length && conPistola && !l.some((c) => c.pistola === b.coordenada)) {
      const pistolasSgdc = [...new Set(l.map((c) => c.pistola ?? '—'))];
      // Propuesta solo si el SGDC tiene una sola pistola y el cargador (si lo hay) no dice otra.
      const unica = pistolasSgdc.length === 1 && PISTOLAS.has(pistolasSgdc[0]) && (!real || real.pistola === pistolasSgdc[0]);
      aviso(`${ppu}: anotado en ${b.coordenada} y el SGDC lo tiene cargando en ${pistolasSgdc.join(', ')}.`, {
        ppu, campo: 'pistola', corto: `Anotó ${b.coordenada}; el SGDC lo tiene en ${pistolasSgdc.join(', ')}`,
        anotado: anotadoDe(b), sgdc: cargaDeSgdc(l[l.length - 1]), cargador: cargaDeCargador(real),
        propone: unica ? { campo: 'pistola', valor: pistolasSgdc[0], fuente: real ? 'cargador' : 'sgdc' } : null,
      });
    }
    const ultima = l[l.length - 1];
    if (l.length && real) {
      // Si el bombero coincide con el SGDC (finalizada, no cortada), está bien. Si no, manda el cargador: el
      // SGDC puede haberse cortado o haber partido tarde.
      const sgdcSirve = ultima?.estado === 'Finalizada' && ultima.socFin != null && !cortadas.has(ultima);
      const conSgdc = sgdcSirve && !difiere(b.pctFinal, ultima.socFin);
      if (!conSgdc && !finalDudoso(real) && !calzaFinal(b.pctFinal, real.sf, TOLERANCIA)) {
        aviso(`${ppu}: anotado con ${b.pctFinal} % final y el cargador dice ${real.sf} % (${textoCarga(real, hm)}` +
          `${ultima?.socFin != null && ultima.socFin !== real.sf ? `; el SGDC dice ${ultima.socFin} %` : ''}).`, {
          ppu, campo: 'pctFinal', corto: `Anotó ${b.pctFinal} % final; el cargador dice ${real.sf} %`,
          anotado: anotadoDe(b), sgdc: cargaDeSgdc(ultima), cargador: cargaDeCargador(real),
          propone: { campo: 'pctFinal', valor: real.sf, fuente: 'cargador' },
        });
      }
    } else if (ultima?.estado === 'Finalizada' && ultima.socFin != null && !cortadas.has(ultima) && b.pctFinal != null &&
        Math.abs(b.pctFinal - ultima.socFin) > TOLERANCIA) {
      if (b.sinPatio === true) {
        sinPatio.push(`${ppu} (anotado ${b.pctFinal} % final, el SGDC alcanzó a registrar ${ultima.socFin} %)`);
      } else {
        aviso(`${ppu}: anotado con ${b.pctFinal} % final y el SGDC dice ${ultima.socFin} % ` +
          `(${ultima.pistola ?? '—'}, terminó ${hm(finDe(ultima))}).`, {
          ppu, campo: 'pctFinal', corto: `Anotó ${b.pctFinal} % final; el SGDC dice ${ultima.socFin} %`,
          anotado: anotadoDe(b), sgdc: cargaDeSgdc(ultima),
          propone: { campo: 'pctFinal', valor: ultima.socFin, fuente: 'sgdc' },
        });
      }
    }
    // El SGDC tiene carga y la foto no tiene pistola: sin % final, o marcado sin carga (NI / motivo, SRSC67 20-11: 132 kWh
    // y en la foto "NI"). Si además sube el %, ya lo avisó el punto 2 (marcado sin carga pero con %).
    const sinCargaEnFoto = b.jornada === 'NI' || !!b.motivo;
    if (l.length && !conPistola && !sube && (b.pctFinal == null || sinCargaEnFoto)) {
      const u = l[l.length - 1];
      const f = aFecha(u.inicio ?? u.reserva);
      // Pasada corta (sube 2 puntos o menos, SRSC39 21-11: 76→78, 9,7 kWh): no cambia nada para operaciones.
      const subeSgdc = l[0].socInicio != null && u.socFin != null ? u.socFin - l[0].socInicio : null;
      if (subeSgdc != null && subeSgdc <= CORTA_PCT) {
        info.cortas.push(`${ppu} (${u.pistola ?? '—'}, ${pct(l[0].socInicio, u.socFin)}${f ? `, ${hm(f)}` : ''})`);
        continue;
      }
      aviso(`${ppu}: el SGDC tiene carga (${u.pistola ?? '—'}, ${pct(l[0].socInicio, u.socFin)}` +
        `${f ? `, ${hm(f)}` : ''}) y en el turno no quedó anotada` +
        `${sinCargaEnFoto ? ` (en la foto figura sin carga: ${b.motivo ?? 'NI'}, sin pistola)` : ''}.`, {
        ppu, campo: 'carga', corto: `El SGDC tiene carga (${u.pistola ?? '—'}, ${pct(l[0].socInicio, u.socFin)}) y no quedó anotada`,
        anotado: anotadoDe(b), sgdc: cargaDeSgdc({ ...u, socInicio: l[0].socInicio }),
      });
    }
  }
  // Cargas del cargador que no son de ningún bus anotado y que el SGDC tampoco tiene.
  for (const s of dh?.sinAnotar ?? []) {
    const prop = s.dueno?.fuente === 'patio' ? ` Según el patio sería de ${s.dueno.ppu}.` : '';
    aviso(`Cargador ${s.pistola}: cargó ${textoCarga(s, hm)} y no quedó anotado ningún bus ` +
      `(el SGDC tampoco tiene la carga).${prop}`, {
      ppu: s.dueno?.fuente === 'patio' ? s.dueno.ppu : null, pistola: s.pistola, campo: 'carga',
      corto: `Cargador ${s.pistola} cargó ${pct(s.si, s.sf)} % y nadie lo anotó`, cargador: cargaDeCargador(s),
    });
  }
  // Cargas dobles que ningún bus anotado explica: igual se avisan (una es de otro bus).
  const avisadas = new Set();
  for (const { ppu, c, otra } of dobles) {
    if (explicadas.has(c) || explicadas.has(otra) || avisadas.has(c)) continue;
    avisadas.add(c);
    avisadas.add(otra);
    aviso(`${ppu}: el SGDC lo tiene cargando en dos pistolas a la vez (${c.pistola} ${hm(c.inicio)} y ` +
      `${otra.pistola} ${hm(otra.inicio)}). Una de esas cargas es de otro bus (patente mal digitada).`, {
      ppu, campo: 'otro', corto: `El SGDC lo tiene en ${c.pistola} y ${otra.pistola} a la vez (patente mal digitada)`,
      sgdc: cargaDeSgdc(c),
    });
  }

  const externos = new Set((t.externos ?? []).map((e) => norma(e.ppu ?? e.id)));
  for (const [ppu, l] of porBus) {
    if (enFoto.has(ppu) || externos.has(ppu)) continue;
    const u = l[l.length - 1];
    const f = aFecha(u.inicio ?? u.reserva);
    aviso(`${ppu}: cargó en el terminal según el SGDC (${u.pistola ?? '—'}${f ? `, ${hm(f)}` : ''}) ` +
      'y no está en el turno ni en otros terminales.', {
      ppu, campo: 'otro', corto: `Cargó según el SGDC (${u.pistola ?? '—'}) y no está en el turno`, sgdc: cargaDeSgdc(u),
    });
  }
  return out;
}

/// Aplica a una copia de la foto las correcciones que siguen valiendo (pura). Cambia solo el campo malo, solo si lo
/// anotado sigue siendo lo que vio la revisión, y deja en el bus `consolidado: { campo, antes, despues, fuente, en }`.
/// El % final solo se consolida si la carga terminó a más tardar al cierre (`cerradoMs`): una carga que terminó después
/// pertenece al turno siguiente y su % queda como sugerencia para el admin. El fin va en la clave (`PCT_FINAL|%|finMs`).
/// Devuelve { buses, aplicadas: [corrección] }.
export function aplicarConsolidacion(busesFoto, correcciones, en, { cerradoMs = null } = {}) {
  const buses = (busesFoto ?? []).map((b) => ({ ...b }));
  const aplicadas = [];
  for (const c of correcciones ?? []) {
    const b = buses.find((x) => norma(x.ppu ?? x.id) === norma(c.ppu));
    if (!b) continue;
    if (c.tipo === 'pistola') {
      if (!PISTOLAS.has(c.real) || !PISTOLAS.has(c.anotado) || b.coordenada !== c.anotado) continue;
      b.consolidado = { campo: 'coordenada', antes: b.coordenada, despues: c.real, fuente: 'sgdc+dhemax', en };
      b.coordenada = c.real;
    } else if (c.tipo === 'pctFinal') {
      if (!Number.isFinite(c.real) || c.real < 0 || c.real > 100) continue;
      if (!Number.isFinite(b.pctFinal) || !Number.isFinite(c.anotado) || Math.abs(b.pctFinal - c.anotado) > 0.5) continue;
      const fin = Number(String(c.clave ?? '').split('|')[2]);
      if (!Number.isFinite(fin) || !Number.isFinite(cerradoMs) || fin > cerradoMs) continue;
      b.consolidado = { campo: 'pctFinal', antes: b.pctFinal, despues: c.real, fuente: 'sgdc+dhemax', en };
      b.pctFinal = c.real;
    } else continue;
    aplicadas.push(c);
  }
  return { buses, aplicadas };
}

/// Consolida la foto de un turno cerrado con las correcciones seguras. Una transacción: relee el turno, comprueba que es
/// el mismo (`dia`/`turno`) y sigue cerrado, que lo anotado sigue igual, cambia solo ese campo y deja una entrada en
/// `actividad` por bus. No toca `editadoPor*` (queda el último editor humano): el rastro va en `consolidado` (bus),
/// `verificacion` y `actividad`. En la misma transacción deja un `verificacion` provisional (`provisional(aplicadas)`), para que
/// la foto nunca quede consolidada sin marca si la corrida muere antes del resultado final.
/// Interruptor `config/autoSgdc.consolidar` (encendido salvo que sea false). Sobre MAX_CONSOLIDAR correcciones, no hace nada.
/// Devuelve { aplicadas: [corrección], buses?, motivo? } (motivo: 'apagado' | 'tope').
export async function consolidarFoto(db, turnoId, correcciones, { ahora = new Date(), titulo = '', dia, turno, provisional = null } = {}) {
  if (!correcciones?.length) return { aplicadas: [] };
  if (correcciones.length > MAX_CONSOLIDAR) return { aplicadas: [], motivo: 'tope' };
  const cfg = (await db.doc('config/autoSgdc').get()).data() ?? {};
  if (cfg.consolidar === false) return { aplicadas: [], motivo: 'apagado' };
  const ref = db.collection('turnos').doc(turnoId);
  const en = Timestamp.fromDate(ahora);
  return db.runTransaction(async (tx) => {
    const datos = (await tx.get(ref)).data();
    if (!datos || datos.anulado === true || !datos.cerradoEn) return { aplicadas: [] };
    if ((dia != null && datos.dia !== dia) || (turno != null && datos.turno !== turno)) return { aplicadas: [] };
    const cerradoMs = aFecha(datos.cerradoEn)?.getTime?.() ?? null;
    const { buses, aplicadas } = aplicarConsolidacion(datos.buses, correcciones, en, { cerradoMs });
    if (!aplicadas.length) return { aplicadas: [] };
    tx.update(ref, { buses, ...(provisional ? { verificacion: provisional(aplicadas) } : {}) });
    for (const c of aplicadas) {
      tx.set(db.collection('actividad').doc(), {
        fecha: FieldValue.serverTimestamp(), uid: 'robot', nombre: NOMBRE_CONSOLIDADO, tipo: 'Editó turno',
        detalle: `Turno ${titulo}: ${c.ppu} ${c.tipo === 'pctFinal' ? '% final' : 'pistola'} ${c.anotado} → ${c.real} ` +
          '(consolidado con SGDC y cargador)',
        ppu: c.ppu,
      });
    }
    return { aplicadas, buses };
  });
}

/// Resultado de Cuadra sobre el turno cerrado: ok = nada por revisar; pendientes = lo que no cuadra de la revisión
/// (después de consolidar) más lo que Cuadra deja abierto. Va en `verificacion.cuadra`.
export const cuadraDe = ({ problemas, pendientesCuadra, en }) => {
  const pendientes = problemas + pendientesCuadra;
  return { ok: pendientes === 0, pendientes, en };
};

/**
 * Decide si un turno cerrado ya se puede revisar. El turno termina cuando se cerró (`cerradoEn`; sus cargas son
 * las que empezaron antes) y basta la primera publicación del SGDC posterior al cierre, siempre que ninguna
 * carga del turno siga "En proceso" (se cerró con un bus cargando): en ese caso espera la siguiente
 * publicación y, pasadas ESPERA_SGDC_H, se revisa igual. Sin `cerradoEn` se usa `hasta` + MARGEN_FIN_MIN.
 * @param cargasTurno cargas del SGDC del turno conocidas (Date en inicio)
 */
export function estadoRevision({ cerradoEn, hasta, datosSgdc, cargasTurno = [], ahora, hayDhemax: dh = false }) {
  const cierre = aFecha(cerradoEn);
  const finEfectivo = cierre ?? hasta;
  const datosOk = !!datosSgdc && datosSgdc.getTime() >= finEfectivo.getTime() + (cierre ? 1 : MARGEN_FIN_MIN * 60000);
  const enProceso = cargasTurno.filter((c) => /proceso/i.test(String(c.estado ?? ''))).length;
  const terminoHace = ahora - finEfectivo;
  const pasoEspera = terminoHace > ESPERA_SGDC_H * 3600000;
  const sgdcCubre = datosOk && (!cierre || enProceso === 0 || pasoEspera);
  const soloCargadores = !sgdcCubre && pasoEspera && dh;
  let espera = null;
  if (!sgdcCubre) {
    espera = datosOk ? `espera: ${enProceso} cargas del SGDC siguen en proceso`
      : `espera al SGDC posterior al cierre (${hm(finEfectivo)}; datos ${datosSgdc ? hm(datosSgdc) : '—'})`;
  }
  return { finEfectivo, terminoHace, sgdcCubre, soloCargadores, enProceso, espera };
}

/// Desde cuándo cuentan las cargas de un turno cerrado (Date): lo más tarde entre el cierre del turno anterior (una carga
/// pertenece al turno que la cerró) y el inicio real del turno (el menor entre cuando lo iniciaron a mano, guardado en
/// `iniciadoDesde` por el cierre automático, y el inicio de su ventana). [turnos] = los docs de la pasada (data()), para
/// hallar el cierre anterior sin leer más. Sin cierre anterior conocido ni `iniciadoDesde` queda la ventana por hora.
export function desdeDeRevision(t, dia, turnos = []) {
  const iniciado = aFecha(t.iniciadoDesde)?.getTime?.() ?? null;
  let desde = inicioRealMs(`${dia}_${t.turno}`, iniciado);
  const cierre = aFecha(t.cerradoEn)?.getTime?.() ?? null;
  for (const o of turnos) {
    if (o === t || o.anulado === true) continue;
    const c = aFecha(o.cerradoEn)?.getTime?.() ?? null;
    if (c != null && cierre != null && c < cierre && c > desde) desde = c;
  }
  return new Date(desde);
}

/**
 * @param db Firestore
 * @param cargas cargas del SGDC de esta pasada (inicio/reserva/fin como Date)
 * @param datosSgdc Date de los datos del Power BI del SGDC
 * @param probar true = solo muestra, no escribe
 */
export async function revisarTurnos(db, cargas, datosSgdc, { probar = false, desdeH = VENTANA_H } = {}) {
  const ahora = new Date();
  const s = await db.collection('turnos')
    .where('cerradoEn', '>=', Timestamp.fromDate(new Date(ahora.getTime() - desdeH * 3600 * 1000))).get();
  for (const d of s.docs) {
    const t = d.data();
    if (t.anulado === true || !t.dia || !['AM', 'PM'].includes(t.turno)) continue;
    const dia = t.dia.replace(/-/g, '');
    const [, hasta] = ventana(t.turno, dia);
    const desde = desdeDeRevision(t, dia, s.docs.map((x) => x.data()));
    const titulo = `${nombre(t.turno)} del ${+dia.slice(6, 8)}/${+dia.slice(4, 6)}`;
    const candado = db.collection('privado').doc(`revision_${d.id}`);
    const refDh = db.collection('dhemaxTurnos').doc(d.id);
    const revisado = !probar && (await candado.get()).exists;
    const conDh = !probar && (await refDh.get()).exists;
    if (revisado && conDh) continue;

    // Fin del turno = su cierre. "En proceso" se mira con las cargas de esta pasada (sin leer Firestore).
    const enVentana = (c, fin) => {
      const f = c.inicio ?? c.reserva;
      return f && f >= desde && f < fin && /camilo/i.test(String(c.terminal ?? 'Camilo Henriquez'));
    };
    const finPrevio = aFecha(t.cerradoEn) ?? hasta;
    // Si el SGDC no llega (caído o atrasado), pasadas ESPERA_SGDC_H se revisa solo con los cargadores.
    const { finEfectivo, terminoHace, sgdcCubre, soloCargadores, espera } = estadoRevision({
      cerradoEn: t.cerradoEn, hasta, datosSgdc, ahora, hayDhemax: hayDhemax(),
      cargasTurno: (cargas ?? []).filter((c) => enVentana(c, finPrevio)),
    });
    const revisar = !revisado && (sgdcCubre || soloCargadores);
    const guardarDh = !conDh && terminoHace > ESPERA_DHEMAX_MIN * 60000 && hayDhemax();
    if (!revisar && !guardarDh) {
      if (!revisado) console.log(`Revisión de turnos: el ${titulo} ${espera ?? 'espera'}.`);
      continue;
    }

    // Cargas del SGDC de la ventana: las guardadas por el robot + las de esta pasada.
    const todas = new Map();
    const g = await db.collection('sgdc')
      .where('inicio', '>=', Timestamp.fromDate(desde)).where('inicio', '<', Timestamp.fromDate(finEfectivo)).get();
    for (const x of g.docs) {
      const c = x.data();
      todas.set(x.id, { ...c, inicio: aFecha(c.inicio), reserva: aFecha(c.reserva), fin: aFecha(c.fin) });
    }
    for (const c of cargas ?? []) todas.set(String(c.id).replace(/\//g, '_'), c);
    const delTurno = [...todas.values()].filter((c) => {
      return enVentana(c, finEfectivo);
    });

    // Cruce con los cargadores (Dhemax). Si falla, se revisa como antes, solo con el SGDC.
    // Si Dhemax falló o vino vacío para este turno, no se vuelve a pedir antes de DHEMAX_REINTENTO_H
    // (privado/dhemax_intento_<turno>; solo se lee y escribe cuando de verdad se iba a pedir).
    let dh = null;
    let deDhemax = [];
    if (hayDhemax()) {
      const refIntento = db.collection('privado').doc(`dhemax_intento_${d.id}`);
      const ultimo = probar ? null : aFecha((await refIntento.get()).data()?.fecha)?.getTime() ?? null;
      if (ultimo != null && ahora.getTime() - ultimo < DHEMAX_REINTENTO_H * 3600000) {
        console.log(`Revisión de turnos: ${titulo} · Dhemax falló hace poco; no se pide de nuevo antes de ${DHEMAX_REINTENTO_H} h.`);
      } else {
        let fallo = false;
        try {
          deDhemax = await anotarAperturas(db, await cargasDhemaxEntre(desde, finEfectivo));
          // Ninguna carga en todo un turno es una respuesta vacía de Dhemax, no un turno sin cargas.
          if (deDhemax.length) dh = emparejar(t.buses ?? [], deDhemax, delTurno.filter((c) => c.pistola && c.inicio));
          else fallo = true;
          console.log(`Revisión de turnos: ${titulo} · ${deDhemax.length} cargas en los cargadores (Dhemax)` +
            `${deDhemax.length ? '' : ': sin datos del cargador, se usa solo el SGDC'}.`);
        } catch (e) {
          fallo = true;
          console.log(`Revisión de turnos: Dhemax no respondió para el ${titulo} (${e.message}); se usa solo el SGDC.`);
        }
        if (fallo && !probar) await refIntento.set({ fecha: FieldValue.serverTimestamp(), turnoId: d.id }).catch(() => {});
      }
    }
    if (guardarDh && dh && !probar) {
      await refDh.set({
        turnoId: d.id, dia: t.dia, turno: t.turno, calculado: FieldValue.serverTimestamp(), ...paraFirestore(dh),
      });
    }
    if (!revisar || (soloCargadores && !dh)) continue;

    let sugerencias = [];
    let sinPatio = [];
    let info = {};
    let problemas = problemasTurno(t, delTurno, sugerencias, sinPatio, dh, info);
    for (const h of cortesSgdc(delTurno).horas) {
      console.log(`Revisión de turnos: el SGDC se cortó ~${hm(h)} en el ${titulo}; ` +
        `${dh ? 'esas cargas se comparan con el cargador.' : 'no se revisa el % final de esas cargas.'}`);
    }
    console.log(`Revisión de turnos: ${titulo} (${t.cerradoPor === 'robot' ? 'cerró el automático' : 'cerrado'}) · ` +
      `${delTurno.length} cargas SGDC${soloCargadores ? ' (SGDC sin datos del turno: solo cargadores)' : ''} · ` +
      `${info.confirmadas.length} confirmadas con el cargador · ` +
      `${problemas.length ? `${problemas.length} a revisar` : 'todo cuadra'}.`);
    for (const p of problemas) console.log('   ', p);
    for (const p of info.erroresSgdc) console.log('    (error del SGDC, no cuenta)', p);
    for (const p of dh?.continuadas ?? []) console.log('    (carga continuada en otra pistola)', p);
    if (info.cortas.length) console.log(`    cargas cortas del SGDC sin anotar (no cuentan): ${info.cortas.join(' · ')}`);
    if (sinPatio.length) console.log(`    anotadas sin patio en vivo (no se acusan): ${sinPatio.join(' · ')}`);
    for (const x of info.correcciones) console.log(`    corrección propuesta: ${x.ppu} ${x.tipo} ${x.anotado} → ${x.real}`);
    for (const x of sugerencias) console.log(`    sugerencia: carga de ${x.pistola} ${x.de} → ${x.a} (${x.kwh ?? '—'} kWh)`);
    if (probar) {
      if (info.correcciones.length) console.log(`    (prueba) se consolidarían ${info.correcciones.length} correcciones en la foto.`);
      continue;
    }

    // El candado primero: si otra corrida ya lo revisó, no se repite el aviso.
    try {
      await candado.create({
        fecha: FieldValue.serverTimestamp(), turno: d.id, problemas: problemas.length, sinPatio: sinPatio.length,
        conDhemax: !!dh, confirmadas: info.confirmadas.length,
      });
    } catch (e) {
      if (e.code === 6 || /already exists/i.test(e.message)) continue;
      throw e;
    }
    // Consolidación: lo que calza sin duda se aplica a la foto y se vuelve a revisar sobre la foto corregida.
    let tFoto = t;
    let aplicadas = [];
    const enAplicada = Timestamp.fromDate(ahora);
    const marcadas = (l) => l.map((c) => ({ ...c, aplicada: true, aplicadaPor: NOMBRE_CONSOLIDADO, aplicadaEn: enAplicada }));
    if (!soloCargadores && dh && info.correcciones.length) {
      try {
        // Verificación provisional en la misma transacción: si la corrida muere después, la foto igual queda marcada.
        const provisional = (l) => ({
          sgdc: true, cargadores: true, problemas: Math.max(0, problemas.length - l.length),
          confirmadas: info.confirmadas.length, consolidadas: l.length,
          correcciones: [...marcadas(l), ...info.correcciones.filter((c) => !l.includes(c))],
          cuadra: null, revisado: FieldValue.serverTimestamp(),
        });
        const r = await consolidarFoto(db, d.id, info.correcciones, { ahora, titulo, dia: t.dia, turno: t.turno, provisional });
        aplicadas = r.aplicadas;
        if (r.motivo === 'tope') console.log(`Revisión de turnos: ${titulo} · ${info.correcciones.length} correcciones (más de ${MAX_CONSOLIDAR}): no se consolida nada, queda para el admin.`);
        if (r.motivo === 'apagado') console.log(`Revisión de turnos: ${titulo} · consolidación apagada (config/autoSgdc.consolidar): solo se avisa.`);
        if (aplicadas.length) {
          console.log(`Revisión de turnos: ${titulo} · consolidadas en la foto: ${aplicadas.map((c) => `${c.ppu} ${c.anotado}→${c.real}`).join(' · ')}.`);
          tFoto = { ...t, buses: r.buses };
          sugerencias = [];
          sinPatio = [];
          info = {};
          dh = emparejar(tFoto.buses ?? [], deDhemax, delTurno.filter((c) => c.pistola && c.inicio));
          problemas = problemasTurno(tFoto, delTurno, sugerencias, sinPatio, dh, info);
          console.log(`Revisión de turnos: ${titulo} · después de consolidar: ${problemas.length ? `${problemas.length} a revisar` : 'todo cuadra'}.`);
        }
      } catch (e) {
        console.log(`Revisión de turnos: no se pudo consolidar el ${titulo} (${e.message}); queda solo el aviso.`);
      }
    }
    // Cuadra juzga la foto ya consolidada (necesita los cargadores).
    let cuadra = null;
    let dudasCuadra = [];
    if (deDhemax.length) {
      try {
        const { pendientes, informe, hallazgos } = await pendientesDeTurnoCerrado(db, {
          key: `${dia}_${t.turno}`, buses: tFoto.buses, cargas: deDhemax, sgdcT: delTurno,
          cerradoMs: aFecha(t.cerradoEn)?.getTime() ?? hasta.getTime(), sgdcAlDia: !soloCargadores,
        });
        dudasCuadra = dudasDeCuadra(informe, hallazgos, tFoto.buses);
        cuadra = cuadraDe({ problemas: problemas.length, pendientesCuadra: pendientes, en: FieldValue.serverTimestamp() });
        console.log(`Revisión de turnos: ${titulo} · Cuadra: ${cuadra.ok ? 'comprobado' : `${cuadra.pendientes} por revisar`}.`);
      } catch (e) {
        console.log(`Revisión de turnos: Cuadra no pudo juzgar el ${titulo} (${e.message}).`);
      }
    }
    // Resultado en el mismo turno: el historial de la app muestra ✓✓ / ✓ / ⚠ N sin leer nada más.
    await db.collection('turnos').doc(d.id).update({
      verificacion: {
        sgdc: !soloCargadores, cargadores: !!dh, problemas: problemas.length,
        confirmadas: info.confirmadas.length, consolidadas: aplicadas.length,
        correcciones: [
          ...marcadas(aplicadas),
          ...info.correcciones,
        ],
        ...(cuadra ? { cuadra } : {}),
        // Dudas del turno (revisión + Cuadra, una por bus y campo): las resuelve el admin/supervisor desde la app.
        dudas: mezclarDudas([], [...info.dudas, ...dudasCuadra]),
        revisado: FieldValue.serverTimestamp(),
      },
    });
    ultimoRefresco.set(d.id, ahora.getTime());
    if (!soloCargadores && !problemas.length) {
      const cerrado = aFecha(t.cerradoEn);
      await resolverAvisoCierre(db, `cierre_${dia}_${t.turno}`, info.confirmadas.length, {
        leerTaller: () => leerTallerDelAviso(db, t.buses, cerrado, ahora),
      });
    }
    if (!problemas.length && !info.erroresSgdc.length) continue;
    if (!problemas.length) {
      // Solo errores del SGDC: lo anotado está bien; se deja como aviso informativo.
      await db.collection('errores').doc(`revision_${dia}_${t.turno}`).set({
        origen: 'revisión de turno',
        donde: 'GitHub Actions · sgdc-robot',
        mensaje: `Turno ${titulo} (cerró ${t.cerradoPorNombre ?? '—'}): lo anotado cuadra, pero el SGDC tiene ` +
          `${info.erroresSgdc.length === 1 ? 'una carga' : `${info.erroresSgdc.length} cargas`} a nombre de otro bus ` +
          '(patente mal digitada en el cargador). No hay que corregir nada en el semáforo.\n' +
          info.erroresSgdc.map((p) => `• ${p}`).join('\n'),
        stack: '',
        plataforma: 'GitHub',
        ultima: FieldValue.serverTimestamp(),
        ultimoUsuario: 'robot',
        usuarios: FieldValue.arrayUnion('robot'),
        veces: FieldValue.increment(1),
        resuelto: false,
        turnoId: d.id,
        sugerencias,
      }, { merge: true });
      console.log(`Aviso al admin: turno ${titulo}, solo errores del SGDC (no cuentan).`);
      continue;
    }
    const contra = dh ? 'el SGDC ni con los cargadores' : 'el SGDC';
    await db.collection('errores').doc(`revision_${dia}_${t.turno}`).set({
      origen: 'revisión de turno',
      donde: 'GitHub Actions · sgdc-robot',
      mensaje: `Turno ${titulo} (cerró ${t.cerradoPorNombre ?? '—'}): ${problemas.length} ` +
        `${problemas.length === 1 ? 'cosa no cuadra' : 'cosas no cuadran'} con ${contra}. ` +
        (soloCargadores ? 'El SGDC no tiene datos de este turno: se revisó solo con los cargadores (Dhemax). ' : '') +
        'Revísalo en HISTORIAL DE TURNOS y pregunta a quien lo anotó.\n' +
        problemas.map((p) => `• ${p}`).join('\n') +
        info.correcciones.map((x) => `\n→ Se puede corregir desde el Historial: ${x.ppu} ${x.anotado}${x.tipo === 'pctFinal' ? ' %' : ''} → ${x.real}${x.tipo === 'pctFinal' ? ' %' : ''}`).join('') +
        (info.erroresSgdc.length
          ? `\n\nError del SGDC (lo anotado está bien, no cuenta): ${info.erroresSgdc.map((p) => `\n• ${p}`).join('')}`
          : '') +
        (aplicadas.length ? `\n\nConsolidado en la foto con el SGDC y el cargador: ${aplicadas.length}.` : '') +
        (info.confirmadas.length
          ? `\n\n${info.confirmadas.length} ${info.confirmadas.length === 1 ? 'carga que el SGDC no tiene quedó confirmada' : 'cargas que el SGDC no tiene quedaron confirmadas'} con el cargador.`
          : '') +
        (sinPatio.length
          ? `\n\nAnotadas con el patio sin datos en vivo (el SGDC no las tiene completas; se deja lo anotado, ` +
            `no se acusan): ${sinPatio.join(' · ')}.`
          : ''),
      stack: '',
      plataforma: 'GitHub',
      ultima: FieldValue.serverTimestamp(),
      ultimoUsuario: 'robot',
      usuarios: FieldValue.arrayUnion('robot'),
      veces: FieldValue.increment(1),
      resuelto: false,
      // Para el botón "Asignar esta carga a …" de la app (corrige la foto del turno).
      turnoId: d.id,
      sugerencias,
    }, { merge: true });
    console.log(`Aviso al admin: turno ${titulo}, ${problemas.length} a revisar.`);
  }
  if (!probar) {
    try {
      await corregirContadoresDudas(db, s.docs.map((x) => ({ id: x.id, t: x.data() })));
    } catch (e) {
      console.log(`Revisión de turnos: no se pudieron corregir los contadores de dudas (${e.message}).`);
    }
    try {
      await refrescarDudas(db, s.docs.map((x) => ({ id: x.id, t: x.data() })), cargas, datosSgdc, { ahora });
    } catch (e) {
      console.log(`Revisión de turnos: no se pudieron refrescar las dudas (${e.message}).`);
    }
  }
}

// --- Refresco de las dudas con Cuadra (después de la revisión; el turno ya está en memoria) ---
const REFRESCO_H = 48; // solo turnos revisados hace menos de esto
const REFRESCO_MIN = 60; // un mismo turno se rejuzga a lo más cada tanto (memoria de la corrida)
export const MAX_REFRESCOS = 2; // turnos por pasada
const ultimoRefresco = new Map();
/// Solo para pruebas.
export const olvidarRefrescos = () => ultimoRefresco.clear();

/// ¿Este turno cerrado necesita que Cuadra lo vuelva a juzgar? Revisado hace poco, con `dudas` (los turnos viejos sin
/// `dudas` no se tocan: su `cuadra.pendientes` mezcla la revisión y no se puede separar) y con algo pendiente de Cuadra.
export function necesitaRefresco(t, ahora = new Date(), ultimo = null) {
  const v = t?.verificacion;
  if (!v?.revisado || !Array.isArray(v.dudas) || t.anulado === true) return false;
  const cierre = aFecha(t.cerradoEn)?.getTime?.() ?? null;
  if (cierre == null || ahora.getTime() - cierre > REFRESCO_H * 3600000) return false;
  if (ultimo != null && ahora.getTime() - ultimo < REFRESCO_MIN * 60000) return false;
  const juzgado = aFecha(v.cuadra?.en)?.getTime?.() ?? null;
  if (juzgado != null && ahora.getTime() - juzgado < REFRESCO_MIN * 60000) return false;
  return v.dudas.some((d) => d.estado === 'pendiente' && d.fuente === 'cuadra');
}

/// Si un turno con `dudas` tiene `cuadra.pendientes/ok` que no calzan con ellas (alguien resolvió dudas y el contador quedó
/// viejo), corrige solo ese contador (sin rejuzgar con Cuadra). Usa los turnos que la pasada ya leyó: 0 lecturas extra; por
/// turno que no calza, 1 lectura + 1 escritura en transacción (solo si sigue sin calzar). Devuelve cuántos corrigió.
/// @param docs [{ id, t }] turnos de la pasada
export async function corregirContadoresDudas(db, docs, { marca = () => FieldValue.serverTimestamp() } = {}) {
  let n = 0;
  for (const { id, t } of docs) {
    if (!t || t.anulado === true || !contadorDesfasado(t.verificacion)) continue;
    const ref = db.collection('turnos').doc(id);
    const escribio = await db.runTransaction(async (tx) => {
      const vivo = (await tx.get(ref)).data();
      if (!vivo || vivo.anulado === true || !contadorDesfasado(vivo.verificacion)) return false;
      tx.update(ref, { 'verificacion.cuadra': cuadraConDudas(vivo.verificacion.cuadra, vivo.verificacion.dudas, marca()) });
      return true;
    });
    if (escribio) {
      n++;
      console.log(`Revisión de turnos: contador de dudas de ${id} corregido.`);
    }
  }
  return n;
}

/// Calcula el cambio de `verificacion` (puro): mezcla las dudas guardadas con el juicio nuevo de Cuadra y cuenta las
/// pendientes. Devuelve null si no cambia nada. `{ dudas, pendientes }` si hay que escribir.
export function cambioDeDudas(verificacion, buses, dudasCuadra, en = null) {
  const viejas = verificacion?.dudas ?? [];
  const mezcladas = resolverLasQueYaCuadran(mezclarDudas(viejas, dudasCuadra, { cuadraVigente: true, en }), buses, en);
  const pendientes = mezcladas.filter((d) => d.estado === 'pendiente').length;
  if (mezcladas === viejas && verificacion?.cuadra?.pendientes === pendientes) return null;
  return { dudas: mezcladas, pendientes };
}

/**
 * Cuadra vuelve a juzgar (máx. MAX_REFRESCOS turnos por pasada) los turnos cerrados con dudas de Cuadra pendientes, y
 * actualiza `verificacion.dudas` y `verificacion.cuadra` solo si cambió algo (transacción: no pisa lo que una persona
 * resolvió mientras tanto). Usa lo que ya está en memoria: los turnos de la revisión y las cargas del SGDC de la pasada.
 * Costo por turno rejuzgado: 4 lecturas (Cuadra) + `dhemax/hoy` (caché 2 min) + Dhemax por HTTP; si escribe, 1 lectura +
 * 1 escritura más. Sin cargas del SGDC del turno o sin Dhemax no hace nada.
 * @param docs [{ id, t }] turnos de la pasada
 */
export async function refrescarDudas(db, docs, cargas, datosSgdc, { ahora = new Date(), max = MAX_REFRESCOS } = {}) {
  if (!hayDhemax()) return 0;
  let n = 0;
  const todos = docs.map((x) => x.t);
  for (const { id, t } of docs) {
    if (n >= max) break;
    if (!necesitaRefresco(t, ahora, ultimoRefresco.get(id) ?? null)) continue;
    const dia = t.dia.replace(/-/g, '');
    const cerradoMs = aFecha(t.cerradoEn).getTime();
    const desde = desdeDeRevision(t, dia, todos);
    const enV = (c) => {
      const f = c.inicio ?? c.reserva;
      return f && f >= desde && f.getTime() < cerradoMs && /camilo/i.test(String(c.terminal ?? 'Camilo Henriquez'));
    };
    const sgdcT = (cargas ?? []).filter(enV);
    if (!sgdcT.length) continue; // sin cargas del SGDC de ese turno en esta pasada no se puede juzgar
    ultimoRefresco.set(id, ahora.getTime());
    n++;
    const sgdcAlDia = !!datosSgdc && datosSgdc.getTime() >= cerradoMs + 20 * 60000;
    const deDhemax = await anotarAperturas(db, await cargasDhemaxEntre(desde, new Date(cerradoMs)));
    if (!deDhemax.length) continue;
    const { informe, hallazgos } = await pendientesDeTurnoCerrado(db, {
      key: `${dia}_${t.turno}`, buses: t.buses, cargas: deDhemax, sgdcT, cerradoMs, sgdcAlDia,
    });
    const dudasCuadra = dudasDeCuadra(informe, hallazgos, t.buses);
    if (!cambioDeDudas(t.verificacion, t.buses, dudasCuadra)) continue;
    const ref = db.collection('turnos').doc(id);
    const escribio = await db.runTransaction(async (tx) => {
      const vivo = (await tx.get(ref)).data();
      // Si alguien tocó las dudas (o el turno) desde que se leyó, se deja para la próxima pasada.
      if (!vivo || vivo.anulado === true || !igual(vivo.verificacion?.dudas, t.verificacion.dudas)) return false;
      const c = cambioDeDudas(vivo.verificacion, vivo.buses, dudasCuadra, Timestamp.fromDate(ahora));
      if (!c) return false;
      tx.update(ref, {
        'verificacion.dudas': c.dudas,
        'verificacion.cuadra': { ok: c.pendientes === 0, pendientes: c.pendientes, en: FieldValue.serverTimestamp() },
      });
      return true;
    });
    if (escribio) console.log(`Revisión de turnos: dudas de ${id} actualizadas con Cuadra.`);
  }
  return n;
}

// Prueba local (solo lee, no escribe nada):
//   node tools/revision_turnos.mjs --probar [--horas 96] [tools/serviceAccount.json]
if (process.argv[1]?.endsWith('revision_turnos.mjs')) {
  const args = process.argv.slice(2);
  if (!args.includes('--probar')) {
    console.log('Solo se corre a mano con --probar (en el robot va dentro de sgdc_sync.mjs).');
    process.exit(1);
  }
  const i = args.indexOf('--horas');
  const horas = i >= 0 ? Number(args[i + 1]) : VENTANA_H;
  const llave = args.find((a) => a.endsWith('.json')) ?? new URL('./serviceAccount.json', import.meta.url).pathname;
  const { readFileSync } = await import('node:fs');
  const { default: admin } = await import('firebase-admin');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(readFileSync(llave, 'utf8'))) });
  await revisarTurnos(admin.firestore(), [], new Date(), { probar: true, desdeH: horas });
}
