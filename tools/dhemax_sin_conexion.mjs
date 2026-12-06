// "Patio con bus pero Dhemax sin conexión" (06-12, SRPK66 en B7-L): el patio mostró operativo 97 % con el dato de la
// carga anterior mientras el cargador nunca conectó el bus. Lógica pura: dhemax_sync la corre con el vivo y las
// cargas que ya tiene y un `get` de marquesinas/estado cada 5 min.

export const MIN_SIN_CONEXION_MS = 15 * 60000; // el patio lleva así ≥ 15 min sin que Dhemax registre nada
const HOLGURA_FIN_MS = 20 * 60000; // una carga real termina cerca de cuando el patio pasa a operativo
const esAvailable = (x) => /^available$/i.test(x?.estado ?? '');

/// patioBuses: marquesinas/estado.buses { PPU: { pistola, estado, desde (ms) } } · vivo: { pistola: { estado, conectado } } ·
/// cargas: dhemax/hoy.cargas { tr: { p, ini, fin, kwh } }. Devuelve { "B7-L": { desde, bus } }.
/// Hay evidencia de Dhemax si la pistola está enchufada ahora (estado ≠ Available y conectada) o si hay una carga real
/// (kWh > 0) de esa pistola que sigue en curso o terminó a ≤ 20 min antes de que el patio la pusiera así. Los intentos
/// fallidos (0 kWh) no cuentan.
export function sinConexionDe({ patioBuses, vivo, cargas, ahora }) {
  const r = {};
  for (const b of Object.values(patioBuses ?? {})) {
    if (!b?.pistola || !b.ppu || typeof b.desde !== 'number') continue;
    if (!['cargando', 'operativo', 'cargado'].includes(b.estado)) continue;
    if (ahora - b.desde < MIN_SIN_CONEXION_MS) continue;
    const v = vivo?.[b.pistola];
    if (!v) continue; // sin dato del cargador de esa pistola: no se sabe
    if (v.conectado === true && !esAvailable(v)) continue;
    const hayCarga = Object.values(cargas ?? {}).some((c) => c?.p === b.pistola && (c.kwh ?? 0) > 0
      && (c.fin == null || c.fin >= b.desde - HOLGURA_FIN_MS));
    if (hayCarga) continue;
    r[b.pistola] = { desde: b.desde, bus: b.ppu };
  }
  return r;
}

/// Pistolas marcadas que antes no lo estaban (o con otro bus): para avisar una vez.
export const nuevasSinConexion = (antes, ahora) =>
  Object.keys(ahora ?? {}).filter((p) => antes?.[p]?.bus !== ahora[p].bus || antes?.[p]?.desde !== ahora[p].desde);

/// Qué hacer en esta lectura del patio. `previas` = lo marcado hasta ahora (viene de config/dhemax, también entre corridas);
/// `nuevo` = sinConexionDe de ahora; `patioViejo` = el patio no está al día (no se puede juzgar: se resuelve todo y se
/// deja vacío). Cada entrada guarda `dia` (AAAAMMDD de cuando se avisó) para encontrar el aviso al resolver.
/// Devuelve { actual, avisar: [pistola], resolver: [{ pistola, dia }] }.
export function planSinConexion({ previas = {}, nuevo = {}, patioViejo = false, dia }) {
  const resolver = (claves) => claves.map((p) => ({ pistola: p, dia: previas[p]?.dia ?? dia }));
  if (patioViejo) return { actual: {}, avisar: [], resolver: resolver(Object.keys(previas)) };
  const avisar = nuevasSinConexion(previas, nuevo);
  const actual = Object.fromEntries(Object.entries(nuevo).map(([p, x]) =>
    [p, { ...x, dia: avisar.includes(p) ? dia : previas[p]?.dia ?? dia }]));
  return { actual, avisar, resolver: resolver(Object.keys(previas).filter((p) => !nuevo[p])) };
}

/// Firma para decidir si hay que reescribir el control: pistola + bus (no solo la pistola).
export const firmaSinConexion = (m) => Object.entries(m ?? {}).map(([p, x]) => [p, x.bus]);
