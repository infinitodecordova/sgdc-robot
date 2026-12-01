// Turno especial (decisión del usuario, 01-12): una carga que empieza entre el cierre del diurno y las 20:00 no es de
// ningún turno. Los robots no la asignan (ver `esTurnoEspecial` en auto_correccion.mjs); aquí se avisa al admin, una vez
// por carga, en `errores/especial_<AAAAMMDD>` para que la asigne a mano desde los botones del aviso en Errores.
// Sin lecturas nuevas por pasada: usa las cargas que el vigilante ya tiene en memoria (SGDC y Dhemax). Solo lee el
// documento del aviso una vez por día y por proceso (para no repetir lo ya avisado tras un reinicio).
import { chile, crearEsEspecial, turnoManual } from './auto_correccion.mjs';

const MISMA_CARGA_MIN = 20; // misma pistola y partida con menos de esto de diferencia = la misma carga (SGDC vs Dhemax)
const aMs = (t) => (t == null ? null : t instanceof Date ? t.getTime() : t?.toMillis ? t.toMillis() : typeof t === 'number' ? t : null);

const hm = (ms) => {
  const h = chile(new Date(ms)).hm;
  return `${String(Math.floor(h / 100)).padStart(2, '0')}:${String(h % 100).padStart(2, '0')}`;
};

/// Una carga (de SGDC o de Dhemax) como la guarda el aviso: { pistola, inicio (ms), kwh, ppu }.
export const normalizarCarga = (c) => ({
  pistola: c.pistola ?? c.p ?? null,
  inicio: aMs(c.inicio ?? c.reserva ?? c.ini),
  kwh: c.kwh ?? null,
  ppu: c.ppu ?? null,
  socIni: c.socInicio ?? c.socIni ?? null,
  socFin: c.socFin ?? null,
});

/// Separa una lista de cargas: { normales (las mismas, sin tocar), especiales (normalizadas) } según [esEspecial]
/// (de `crearEsEspecial`).
export async function partirEspeciales(cargas, esEspecial) {
  const normales = [];
  const especiales = [];
  for (const c of cargas ?? []) {
    const n = normalizarCarga(c);
    if (n.inicio != null && (await esEspecial(n.inicio))) especiales.push(n);
    else normales.push(c);
  }
  return { normales, especiales };
}

/// Solo las especiales de una lista de cargas, ya normalizadas.
export async function especialesDe(cargas, esEspecial) {
  return (await partirEspeciales(cargas, esEspecial)).especiales;
}

/// Para el vigilante: avisa las cargas especiales de [cargas] (SGDC o Dhemax, ya en memoria). Solo mira si hay alguna
/// carga de la tarde (15:00–20:00); [manual] = resultado de turnoManual si el que llama ya lo tiene.
export async function avisarTurnoEspecial(db, cargas, { manual = null } = {}) {
  const tarde = (cargas ?? []).some((c) => {
    const ms = normalizarCarga(c).inicio;
    if (ms == null) return false;
    const { hm } = chile(new Date(ms));
    return hm >= 1500 && hm < 2000;
  });
  if (!tarde) return 0;
  const esEspecial = crearEsEspecial(db, manual ?? await turnoManual(db));
  return avisarEspeciales(db, await especialesDe(cargas, esEspecial));
}

/// "A3-L a las 18:45 · 12,4 kWh · SRAA01"
export function textoEspecial(c) {
  return [`${c.pistola} a las ${hm(c.inicio)}`, c.kwh == null ? null : `${String(c.kwh).replace('.', ',')} kWh`, c.ppu || null]
    .filter(Boolean).join(' · ');
}

const mismaCarga = (a, b) => a.pistola === b.pistola && Math.abs(a.inicio - b.inicio) < MISMA_CARGA_MIN * 60000;

/// Avisa al admin las cargas especiales nuevas. [memo] = Map día → { lista } que guarda el vigilante entre pasadas.
/// Una escritura por pasada (con todas las nuevas), ninguna si no hay carga nueva. Devuelve cuántas cargas nuevas avisó.
export async function avisarEspeciales(db, especiales, { memo = MEMO, fv = null } = {}) {
  const nuevasPorDia = new Map();
  for (const c of especiales ?? []) {
    const dia = chile(new Date(c.inicio)).dia;
    let st = memo.get(dia);
    if (!st) {
      const ya = (await db.collection('errores').doc(`especial_${dia}`).get()).data()?.especiales ?? [];
      st = { lista: ya.map((x) => ({ ...x, inicio: aMs(x.inicio), kwh: x.kwh ?? null, ppu: x.ppu ?? null, socIni: x.socIni ?? null, socFin: x.socFin ?? null })) };
      memo.set(dia, st);
    }
    const conocida = st.lista.find((x) => mismaCarga(x, c));
    if (conocida) {
      // La vio primero Dhemax (sin patente) y ahora el SGDC trae la ppu: se completa el mismo elemento (una escritura
      // extra, solo en ese caso). Kwh y % se completan en memoria sin escribir.
      const nuevaPpu = !conocida.ppu && !!c.ppu;
      conocida.ppu ||= c.ppu ?? null;
      conocida.kwh ??= c.kwh;
      conocida.socIni ??= c.socIni;
      conocida.socFin ??= c.socFin;
      if (nuevaPpu) nuevasPorDia.set(dia, nuevasPorDia.get(dia) ?? 0);
      continue;
    }
    st.lista.push({ ...c });
    nuevasPorDia.set(dia, (nuevasPorDia.get(dia) ?? 0) + 1);
  }
  if (!nuevasPorDia.size) return 0;
  const { FieldValue } = fv ? { FieldValue: fv } : await import('firebase-admin/firestore');
  let total = 0;
  for (const [dia, n] of nuevasPorDia) {
    const ref = db.collection('errores').doc(`especial_${dia}`);
    const lista = memo.get(dia).lista.sort((a, b) => a.inicio - b.inicio);
    // Lo que el admin ya asignó desde la app (aplicada) no se pierde: se relee justo antes de escribir.
    const enDoc = (await ref.get()).data()?.especiales ?? [];
    for (const x of lista) x.aplicada = enDoc.find((y) => y.aplicada && mismaCarga({ pistola: y.pistola, inicio: aMs(y.inicio) }, x))?.aplicada ?? x.aplicada;
    const mensaje = `Carga en turno especial (después del cierre del diurno y antes de las 20:00; no es de ningún turno): ` +
      `${lista.map(textoEspecial).join(' · ')}. Asígnala a un turno con los botones de este aviso (Errores).`;
    await ref.set({
      origen: 'turno especial',
      donde: 'GitHub Actions · sgdc-robot',
      mensaje,
      stack: '',
      plataforma: 'GitHub',
      ultima: FieldValue.serverTimestamp(),
      ultimoUsuario: 'robot',
      usuarios: FieldValue.arrayUnion('robot'),
      veces: FieldValue.increment(n),
      resuelto: lista.every((x) => x.aplicada),
      dia,
      especiales: lista.map((x) => ({
        pistola: x.pistola, inicio: x.inicio, kwh: x.kwh ?? null, ppu: x.ppu ?? null, socIni: x.socIni ?? null, socFin: x.socFin ?? null,
        ...(x.aplicada ? { aplicada: x.aplicada } : {}),
      })),
    }, { merge: true });
    console.log('Aviso al admin:', mensaje);
    total += n;
  }
  return total;
}

const MEMO = new Map();
