// F09 y F12 (apoyo a Pie Andino, Omega US2): no salen en el planillón y comparten calles con F10, F13, 114 y 104.
// Un bus se da por F09/F12 solo si en 15 min suma >= 3 posiciones y >= 1 km por tramos exclusivos de esa ruta: puntos del
// trazado a más de 60 m de cualquier trazado de F10/F13/114/104 (ida y regreso). Los tramos compartidos nunca cuentan, pero
// (07-12) una posición fuera del tramo no borra la racha mientras siga a <= 150 m del trazado y pasen <= 10 min.
// Los tramos se calculan una vez al cargar los trazados (calcularTramos); por bus y pasada solo se proyecta su posición
// sobre esos pocos tramos. El avance se guarda en memoria (no en Firestore): sin escrituras ni lecturas.

import { RUTAS_APOYO, metros, proyectar } from './rutas_red.mjs';

export const DIST_EXCLUSIVO_M = 60; // un punto es exclusivo si está a más de esto de F10/F13/114/104
export const MIN_SEGUIDO_KM = 1; // recorrido seguido mínimo por tramos exclusivos
export const MAX_EN_TRAMO_M = 30;
export const MIN_POSICIONES = 3; // posiciones distintas dentro del tramo, además del km // el bus va "en" el tramo si su GPS está a menos de esto
const PASO_M = 20; // el trazado se densifica a este paso antes de medir
const GRACIA_MS = 10 * 60000; // fuera de un tramo exclusivo la racha se mantiene hasta esto desde la última posición en tramo...
const GRACIA_DIST_M = 150; // ...si el bus sigue a menos de esto del trazado de esa ruta (07-12: antes un punto compartido la borraba)
const VENTANA_KM_MS = 15 * 60000; // posiciones y km exclusivos se suman dentro de esta ventana (no exige continuidad)
const MAX_EDAD_POS_MS = 5 * 60000; // posición más vieja que esto no se usa

/// Puntos del trazado cada <= PASO_M metros, con km acumulados.
function densificar(t) {
  const out = [];
  let km = 0;
  for (let i = 0; i < t.pts.length; i++) {
    const b = t.pts[i];
    if (i > 0) {
      const a = t.pts[i - 1];
      const d = metros(a, b);
      const n = Math.max(1, Math.ceil(d / PASO_M));
      for (let k = 1; k < n; k++) {
        const u = k / n;
        const p = { lat: a.lat + (b.lat - a.lat) * u, lng: a.lng + (b.lng - a.lng) * u };
        out.push({ ...p, km: km + (d * u) / 1000 });
      }
      km += d / 1000;
    }
    out.push({ lat: b.lat, lng: b.lng, km });
  }
  return out;
}

/// Tramos exclusivos de F09/F12: `rutas` = { F10: { ida: {pts,total}, regreso }, … } (salida de cargarRutas).
/// Devuelve [{ ruta, sentido, pts: [{lat,lng,km}], largoKm }] solo con los de >= 1 km (uno menor nunca alcanza).
export function calcularTramos(rutas) {
  const base = [];
  for (const [r, s] of Object.entries(rutas ?? {})) {
    if (RUTAS_APOYO.includes(r)) continue;
    for (const sentido of ['ida', 'regreso']) if (s?.[sentido]?.pts?.length > 1) base.push(s[sentido]);
  }
  const tramos = [];
  for (const ruta of RUTAS_APOYO) {
    for (const sentido of ['ida', 'regreso']) {
      const t = rutas?.[ruta]?.[sentido];
      if (!t?.pts?.length) continue;
      let corrida = [];
      const cerrar = () => {
        if (corrida.length > 1) {
          const largoKm = corrida[corrida.length - 1].km - corrida[0].km;
          if (largoKm >= MIN_SEGUIDO_KM) {
            const base0 = corrida[0].km;
            tramos.push({ ruta, sentido, pts: corrida.map((p) => ({ ...p, km: p.km - base0 })), largoKm });
          }
        }
        corrida = [];
      };
      for (const p of densificar(t)) {
        const exclusivo = base.every((b) => proyectar(b, p).dist > DIST_EXCLUSIVO_M);
        if (exclusivo) corrida.push(p);
        else cerrar();
      }
      cerrar();
    }
  }
  return tramos;
}

/// Kilómetros exclusivos totales de una ruta y sentido (para el log y las pruebas).
export function largoExclusivoKm(tramos, ruta, sentido) {
  return tramos.filter((t) => t.ruta === ruta && t.sentido === sentido).reduce((a, t) => a + t.largoKm, 0);
}

const ms = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === 'number' ? t : null);

/// Seguimiento por bus. `registrar(buses, ahoraMs)` recibe el estado de digicar_sync por PPU ({ lat, lng, posFecha,
/// gpsPegado, posInvalida }) y devuelve las detecciones nuevas [{ ppu, ruta, sentido, desdeMs }] (una por tramo recorrido).
/// `actual(ppu)` = { ruta, sentido } mientras el bus sigue en un tramo ya confirmado.
/// `rutas` (opcional, salida de cargarRutas) da el trazado completo para la tolerancia; sin él se usan los tramos de la ruta.
export function crearSeguimiento(tramos, rutas = null) {
  const estado = new Map(); // ppu -> { ruta, sentido, muestras: [{t,i,km}], ultimaMs (en tramo), desdeMs, detectado }
  const cercaDelTrazado = (s, b) => {
    const trazados = rutas?.[s.ruta]
      ? [rutas[s.ruta].ida, rutas[s.ruta].regreso].filter((t) => t?.pts?.length > 1)
      : tramos.filter((t) => t.ruta === s.ruta);
    return trazados.some((t) => proyectar(t, b).dist <= GRACIA_DIST_M);
  };
  return {
    registrar(buses, ahoraMs = Date.now()) {
      const detecciones = [];
      if (!tramos.length) return detecciones;
      for (const [ppu, b] of Object.entries(buses ?? {})) {
        if (b?.lat == null || b?.lng == null || b.gpsPegado === true || b.posInvalida === true) continue;
        const posMs = ms(b.posFecha) ?? ahoraMs;
        if (ahoraMs - posMs > MAX_EDAD_POS_MS) continue; // posición vieja: no suma ni reinicia
        const previo = estado.get(ppu);
        // Tramos donde está; si ya iba por una ruta y sentido, se prefiere esa (la ida y el regreso usan la misma calle).
        const cercanos = [];
        tramos.forEach((t, i) => {
          const p = proyectar(t, b);
          if (p.dist <= MAX_EN_TRAMO_M) cercanos.push({ i, dist: p.dist, km: p.km });
        });
        if (!cercanos.length) {
          // Fuera de todo tramo exclusivo: la racha sigue si pasaron <= 10 min y el bus sigue pegado a esa ruta.
          if (previo && (posMs - previo.ultimaMs > GRACIA_MS || !cercaDelTrazado(previo, b))) estado.delete(ppu);
          continue;
        }
        const mismaRuta = (x) => previo && tramos[x.i].ruta === previo.ruta && tramos[x.i].sentido === previo.sentido;
        const c = cercanos.find(mismaRuta) ?? cercanos.sort((a, z) => a.dist - z.dist)[0];
        const { ruta, sentido } = tramos[c.i];
        let s = previo;
        if (!s || s.ruta !== ruta || s.sentido !== sentido || posMs - s.ultimaMs > GRACIA_MS) {
          s = { ruta, sentido, muestras: [], ultimaMs: posMs, desdeMs: posMs, detectado: false };
          estado.set(ppu, s);
        }
        if (!s.muestras.length || posMs > s.muestras[s.muestras.length - 1].t) s.muestras.push({ t: posMs, i: c.i, km: c.km });
        s.muestras = s.muestras.filter((m) => posMs - m.t <= VENTANA_KM_MS);
        s.ultimaMs = Math.max(s.ultimaMs, posMs);
        if (!s.detectado && s.muestras.length >= MIN_POSICIONES && kmExclusivos(s.muestras) >= MIN_SEGUIDO_KM) {
          s.detectado = true;
          s.desdeMs = s.muestras[0].t;
          detecciones.push({ ppu, ruta, sentido, desdeMs: s.desdeMs });
        }
      }
      return detecciones;
    },
    actual(ppu) {
      const s = estado.get(ppu);
      return s?.detectado ? { ruta: s.ruta, sentido: s.sentido } : null;
    },
  };
}

/// Km exclusivos de la ventana: por cada tramo, lo que se movió el bus dentro de él (máx - mín), sumados.
function kmExclusivos(muestras) {
  const por = new Map();
  for (const m of muestras) {
    const r = por.get(m.i) ?? { min: m.km, max: m.km };
    r.min = Math.min(r.min, m.km);
    r.max = Math.max(r.max, m.km);
    por.set(m.i, r);
  }
  let km = 0;
  for (const r of por.values()) km += r.max - r.min;
  return km;
}
