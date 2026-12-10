// GENERADO por `node tools/sinoptico_puntos.mjs --modulo` (no editar a mano). Largos (km) de cada variante de ruta vigente de
// nuestros servicios en el Sinóptico de SONDA: suma de distancias entre los puntos de GetRuta. Solo datos públicos de rutas.
// El Sinóptico asigna la variante por día (ferias): el codigoRutaConsola del bus ('T1043 05I') dice cuál es.
// Para actualizar cuando SONDA cambie rutas: ver el encabezado de sinoptico_puntos.mjs.

export const LARGOS_RUTA_FECHA = '2026-12-10';

export const LARGOS_RUTA = {
  "T1004 00I": 22.17,
  "T1004 00R": 20.78,
  "T1004 01I": 22.44,
  "T1004 07I": 22.56,
  "T1014 00I": 19.51,
  "T1014 00R": 19.7,
  "T1014 07I": 19.48,
  "T1040 00I": 15.14,
  "T1040 00R": 14.49,
  "T1040 06I": 14.91,
  "T1040 06R": 14.62,
  "T1040 07R": 14.51,
  "T1043 00I": 18.24,
  "T1043 00R": 18.09,
  "T1043 05I": 16.32,
  "T1043 05R": 16.12,
  "T1043 06I": 17.61,
  "T1043 06R": 16.93,
  "T1043 07I": 18.93,
  "T1043 07R": 19.15,
  "T1043 10I": 19.24,
  "T1043 10R": 19.05,
  "T1043 C0 00I": 8.04,
  "T1092 00I": 10.4,
  "T1092 00R": 11.76,
  "T1092 05I": 10.15,
  "T1092 05R": 11.5,
  "T1092 06I": 10.41,
  "T1092 06R": 11.77,
  "T1092 07R": 11.45,
  "T1096 00I": 10.48,
  "T1096 00R": 10.01,
  "T1096 06R": 10.07,
  "T1096 07I": 10.53,
  "T1096 07R": 10.06,
  "T1096 08I": 11.58,
  "T1096 08R": 11.07,
  "T1096 09I": 10.52,
  "T1096 10R": 10.73,
  "T1096 11R": 9.68,
};

/// Código de ruta normalizado: mayúsculas, espacios simples, 'T1043C0 00I' → 'T1043 C0 00I'.
export const normalizarCodigoRuta = (codigo) => String(codigo ?? '').trim().toUpperCase().replace(/^(T\d+)\s*(C\d+)\b/, '$1 $2').replace(/\s+/g, ' ');

/// Largo (km) de la variante de ruta (p. ej. 'T1043 05I'), o null si no está en la tabla.
export const largoDeRuta = (codigo) => LARGOS_RUTA[normalizarCodigoRuta(codigo)] ?? null;
