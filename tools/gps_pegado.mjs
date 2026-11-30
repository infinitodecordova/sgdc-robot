// "GPS pegado" de digiCAR (30-11): a veces digiCAR deja de actualizar la POSICIÓN de un bus (posTs viejo) pero
// sigue mandando SoC y odómetro. Un bus estacionado de verdad también tiene posición vieja, pero su odómetro no
// sube. Regla: posición vieja (> 10 min) y odómetro con ≥ 0,2 km más que cuando se congeló la posición.
//
// La referencia (`gpsRefOdo`) se guarda en el bus de digicar/flota junto con su `posFecha`: si la posición no
// cambió desde la pasada anterior se sigue usando la misma referencia (también entre corridas); si cambió, la
// referencia pasa a ser el odómetro de ahora. Sin referencia previa se toma la primera lectura y se espera.

export const GPS_VIEJO_MS = 10 * 60 * 1000;
export const KM_MOVIMIENTO = 0.2;
export const AVISO_PEGADO_MS = 60 * 60 * 1000;

/// { pegado, refOdo, km } de un bus. `anterior` = el bus de la pasada anterior (con posFecha y gpsRefOdo) o null.
export function evaluarGpsPegado({ posTs, odometro, anterior, ahoraMs }) {
  if (!posTs || odometro == null) return { pegado: false, refOdo: null, km: 0 };
  const posMs = posTs.getTime();
  const mismaPos = anterior?.posFecha?.toMillis?.() === posMs && anterior?.gpsRefOdo != null;
  const refOdo = mismaPos ? anterior.gpsRefOdo : odometro;
  const km = Math.round((odometro - refOdo) * 10) / 10;
  const pegado = ahoraMs - posMs > GPS_VIEJO_MS && km >= KM_MOVIMIENTO - 1e-9;
  return { pegado, refOdo, km };
}

const durTexto = (ms) => (ms >= 2 * 3600000 ? `${Math.round(ms / 3600000)} h` : `${Math.max(1, Math.round(ms / 60000))} min`);

/// Línea del log público (solo patente, sin nombres de personas).
export const textoAvisoPegado = (ppu, edadMs, km) =>
  `${ppu}: GPS sin actualizar hace ${durTexto(edadMs)} y el bus se mueve (odómetro +${String(km).replace('.', ',')} km): ` +
  'no se da por en el terminal.';

/// true si ya pasó la hora desde el último aviso de ese bus (y lo anota en [mapa]).
export function puedeAvisarPegado(mapa, ppu, ahoraMs) {
  const ult = mapa.get(ppu);
  if (ult != null && ahoraMs - ult < AVISO_PEGADO_MS) return false;
  mapa.set(ppu, ahoraMs);
  return true;
}
