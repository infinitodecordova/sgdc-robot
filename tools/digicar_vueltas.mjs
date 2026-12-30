// Vueltas de los buses (30-11): cada salida del terminal se mide hasta que el bus vuelve, para saber cuánto SoC gasta
// una vuelta de cada ruta y responder "¿alcanza para la vuelta?". Todo en UN documento (digicar/vueltas):
//   { v: [[ppu, ruta, salidaMs, minutos, socSalida, socVuelta, km], …] (últimos 14 días),
//     abiertas: { ppu: [salidaMs, socSalida, odoSalida] } (vueltas en curso, para retomarlas en la corrida siguiente),
//     act }
// Con el GPS pegado no se mide. La ruta es la que digiCAR calculó al volver (`ultimaRuta`); sin ruta no se guarda.

export const HISTORIAL_DIAS = 14;
export const ESCRITURA_MIN_MS = 5 * 60 * 1000; // las vueltas cerradas se escriben agrupadas, como mucho cada 5 min
export const MIN_N = 8; // con menos vueltas en esa ruta y franja no hay estadística
export const MIN_VUELTA_MIN = 20;
export const MAX_VUELTA_MIN = 240;
export const MIN_KM = 5;
export const MAX_KM = 120;
export const MAX_USADO = 80;
export const RUTAS = ['F10', 'F13', 'FTS', '114', '104', '124'];
const MAX_VUELTAS = 4000;

/// true si la vuelta no sirve para medir (duración o km raros, cargó en el camino, datos nulos).
export function descartarVuelta({ ruta, minutos, socSalida, socVuelta, km }) {
  if (!ruta || socSalida == null || socVuelta == null || km == null) return true;
  if (minutos < MIN_VUELTA_MIN || minutos > MAX_VUELTA_MIN) return true;
  if (km < MIN_KM || km > MAX_KM) return true;
  const usado = socSalida - socVuelta;
  return usado <= 0 || usado > MAX_USADO;
}

/// Seguimiento en memoria de las vueltas, con la decisión de cuándo escribir.
export class SeguimientoVueltas {
  constructor({ doc = null, ultimaEscrituraMs = 0, ahoraMs = Date.now() } = {}) {
    this.v = Array.isArray(doc?.v) ? [...doc.v] : [];
    this.abiertas = {};
    for (const [ppu, a] of Object.entries(doc?.abiertas ?? {})) {
      if (Array.isArray(a) && ahoraMs - a[0] <= MAX_VUELTA_MIN * 60000) this.abiertas[ppu] = a;
    }
    this.ultimaEscrituraMs = ultimaEscrituraMs;
    this.pendiente = false;
    this.firmaGuardada = JSON.stringify(doc?.abiertas ?? {}); // abiertas como están en Firestore
  }

  get doc() {
    return { v: this.v, abiertas: this.abiertas };
  }

  /// `buses` = pasada de ahora, `anterior` = pasada anterior. Devuelve { cerradas, porRuta, escribir, doc }.
  evaluar(buses, anterior, ahoraMs) {
    const porRuta = {};
    let cerradas = 0;
    for (const [ppu, b] of Object.entries(buses ?? {})) {
      const a = anterior?.[ppu];
      const abierta = this.abiertas[ppu];
      if (b.gpsPegado) {
        delete this.abiertas[ppu];
        continue;
      }
      if (abierta && ahoraMs - abierta[0] > MAX_VUELTA_MIN * 60000) {
        delete this.abiertas[ppu];
        continue;
      }
      if (!abierta && a?.enTerminal === true && b.enTerminal === false && !a.gpsPegado) {
        this.abiertas[ppu] = [ahoraMs, a.soc ?? null, a.odometro ?? null];
      } else if (abierta && b.enTerminal === true) {
        const [salida, socSalida, odoSalida] = abierta;
        delete this.abiertas[ppu];
        const vuelta = {
          ppu, ruta: RUTAS.includes(b.ultimaRuta?.ruta) ? b.ultimaRuta.ruta : null, minutos: Math.round((ahoraMs - salida) / 60000), socSalida, socVuelta: b.soc ?? null,
          km: b.odometro != null && odoSalida != null ? Math.round((b.odometro - odoSalida) * 10) / 10 : null,
        };
        if (!descartarVuelta(vuelta)) {
          this.v.push([ppu, vuelta.ruta, salida, vuelta.minutos, socSalida, vuelta.socVuelta, vuelta.km]);
          porRuta[vuelta.ruta] = (porRuta[vuelta.ruta] ?? 0) + 1;
          cerradas++;
          this.pendiente = true;
        }
      }
    }
    const corte = ahoraMs - HISTORIAL_DIAS * 24 * 3600 * 1000;
    const antes = this.v.length;
    this.v = this.v.filter((x) => x[2] >= corte);
    if (this.v.length > MAX_VUELTAS) this.v = this.v.slice(this.v.length - MAX_VUELTAS);
    if (this.v.length !== antes) this.pendiente = true;
    const escribir = this.pendiente && ahoraMs - this.ultimaEscrituraMs >= ESCRITURA_MIN_MS;
    if (escribir) this.marcarEscrito(ahoraMs);
    return { cerradas, porRuta, escribir, doc: this.doc };
  }

  /// Al terminar la corrida: guarda las abiertas (y lo pendiente) si no están ya en Firestore.
  alFinal(ahoraMs) {
    const escribir = this.pendiente || JSON.stringify(this.abiertas) !== this.firmaGuardada;
    if (escribir) this.marcarEscrito(ahoraMs);
    return { escribir, doc: this.doc };
  }

  marcarEscrito(ahoraMs) {
    this.pendiente = false;
    this.ultimaEscrituraMs = ahoraMs;
    this.firmaGuardada = JSON.stringify(this.abiertas);
  }
}

/// 'punta' (06:30–09:30 y 17:30–20:30, hora Chile) o 'valle'.
export function franjaDe(salidaMs) {
  const [h, m] = new Date(salidaMs)
    .toLocaleTimeString('en-GB', { timeZone: 'America/Santiago', hour12: false, hour: '2-digit', minute: '2-digit' })
    .split(':').map(Number);
  const min = h * 60 + m;
  return (min >= 390 && min < 570) || (min >= 1050 && min < 1230) ? 'punta' : 'valle';
}

const mediana = (o) => (o.length % 2 ? o[(o.length - 1) / 2] : (o[o.length / 2 - 1] + o[o.length / 2]) / 2);
// p90 por rango más cercano: el valor en la posición ceil(0,9·n) (1-based) del orden ascendente.
const p90 = (o) => o[Math.ceil(0.9 * o.length) - 1];

/// Estadística del SoC usado en una vuelta (puntos de %): { F10: { punta: {n, mediana, p90}, valle: {…} }, … }.
/// Con menos de 8 vueltas en esa ruta y franja, mediana y p90 son null (sin dato).
export function estadisticaVueltas(v) {
  const g = {};
  for (const [, ruta, salida, , socSalida, socVuelta] of v) {
    ((g[ruta] ??= {})[franjaDe(salida)] ??= []).push(socSalida - socVuelta);
  }
  const r = {};
  for (const [ruta, franjas] of Object.entries(g)) {
    r[ruta] = {};
    for (const [f, usos] of Object.entries(franjas)) {
      const o = [...usos].sort((a, b) => a - b);
      r[ruta][f] = o.length < MIN_N ? { n: o.length, mediana: null, p90: null } : { n: o.length, mediana: mediana(o), p90: p90(o) };
    }
  }
  return r;
}

/// Línea del log público.
export function resumenVueltasLog(porRuta) {
  const total = Object.values(porRuta).reduce((a, b) => a + b, 0);
  return `digiCAR: ${total} vueltas cerradas (${RUTAS.map((r) => `${r} ${porRuta[r] ?? 0}`).join(', ')})`;
}
