// F09 y F12 (apoyo a Pie Andino, Omega US2): no salen en el planillón y comparten calles con F10, F13, 114 y 104.
// Un bus se da por F09/F12 solo si recorre >= 1 km SEGUIDO por tramos exclusivos de esa ruta: puntos del trazado a más de
// 40 m de cualquier trazado de F10/F13/114/104 (ida y regreso). Los tramos compartidos nunca cuentan.
// Los tramos se calculan una vez al cargar los trazados (calcularTramos); por bus y pasada solo se proyecta su posición
// sobre esos pocos tramos. El avance se guarda en memoria (no en Firestore): sin escrituras ni lecturas.

import { RUTAS_APOYO, metros, proyectar } from './rutas_red.mjs';

export const DIST_EXCLUSIVO_M = 60; // un punto es exclusivo si está a más de esto de F10/F13/114/104
export const MIN_SEGUIDO_KM = 1; // recorrido seguido mínimo por tramos exclusivos
export const MAX_EN_TRAMO_M = 30;
export const MIN_POSICIONES = 3; // posiciones distintas dentro del tramo, además del km // el bus va "en" el tramo si su GPS está a menos de esto
const PASO_M = 20; // el trazado se densifica a este paso antes de medir
const MAX_HUECO_MS = 10 * 60000; // pasadas más separadas que esto no se unen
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
export function crearSeguimiento(tramos) {
  const estado = new Map(); // ppu -> { i, kmMin, kmMax, desdeMs, ultimaMs, detectado }
  return {
    registrar(buses, ahoraMs = Date.now()) {
      const detecciones = [];
      if (!tramos.length) return detecciones;
      for (const [ppu, b] of Object.entries(buses ?? {})) {
        if (b?.lat == null || b?.lng == null || b.gpsPegado === true || b.posInvalida === true) continue;
        const posMs = ms(b.posFecha) ?? ahoraMs;
        if (ahoraMs - posMs > MAX_EDAD_POS_MS) continue; // posición vieja: no suma ni reinicia
        const previo = estado.get(ppu);
        // Tramos donde está; si ya iba por uno, se prefiere ese (la ida y el regreso pueden usar la misma calle).
        const cercanos = [];
        tramos.forEach((t, i) => {
          const p = proyectar(t, b);
          if (p.dist <= MAX_EN_TRAMO_M) cercanos.push({ i, dist: p.dist, km: p.km });
        });
        if (!cercanos.length) {
          estado.delete(ppu);
          continue;
        }
        const c = cercanos.find((x) => x.i === previo?.i) ?? cercanos.sort((a, z) => a.dist - z.dist)[0];
        let s = previo;
        if (!s || s.i !== c.i || posMs - s.ultimaMs > MAX_HUECO_MS) {
          s = { i: c.i, kmMin: c.km, kmMax: c.km, n: 0, desdeMs: posMs, ultimaMs: posMs, detectado: false };
          estado.set(ppu, s);
        }
        s.kmMin = Math.min(s.kmMin, c.km);
        s.kmMax = Math.max(s.kmMax, c.km);
        if (posMs > s.ultimaMs || s.n === 0) s.n++; // posición nueva (no la misma repetida)
        s.ultimaMs = Math.max(s.ultimaMs, posMs);
        if (!s.detectado && s.n >= MIN_POSICIONES && s.kmMax - s.kmMin >= MIN_SEGUIDO_KM) {
          s.detectado = true;
          detecciones.push({ ppu, ruta: tramos[s.i].ruta, sentido: tramos[s.i].sentido, desdeMs: s.desdeMs });
        }
      }
      return detecciones;
    },
    actual(ppu) {
      const s = estado.get(ppu);
      return s?.detectado ? { ruta: tramos[s.i].ruta, sentido: tramos[s.i].sentido } : null;
    },
  };
}

