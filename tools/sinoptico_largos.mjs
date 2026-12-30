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

/// Lugar donde TERMINA cada variante de ruta (último punto de GetRuta: el terminal CH o el lugar fijo a ≤ 500 m; null = ninguno).
/// 'T1004 00I' termina en Terminal San Carlos, no en CH.
export const FIN_RUTA = {
  "T1004 00I": "Terminal San Carlos",
  "T1004 00R": "Cabezal Providencia / Suecia",
  "T1004 01I": "Terminal San Carlos",
  "T1004 07I": "Terminal San Carlos",
  "T1014 00I": "Terminal San Carlos",
  "T1014 00R": "Cabezal Campo de Deportes / Suárez Mujica",
  "T1014 07I": "Terminal San Carlos",
  "T1040 00I": "Terminal CH",
  "T1040 00R": "Cabezal Juanita",
  "T1040 06I": "Terminal CH",
  "T1040 06R": "Cabezal Juanita",
  "T1040 07R": "Cabezal Juanita",
  "T1043 00I": "Terminal CH",
  "T1043 00R": "Cabezal Juanita",
  "T1043 05I": "Terminal CH",
  "T1043 05R": "Cabezal Juanita",
  "T1043 06I": "Terminal CH",
  "T1043 06R": "Cabezal Juanita",
  "T1043 07I": "Terminal CH",
  "T1043 07R": "Cabezal Juanita",
  "T1043 10I": "Terminal CH",
  "T1043 10R": "Cabezal Juanita",
  "T1043 C0 00I": "Terminal CH",
  "T1092 00I": null,
  "T1092 00R": "Cabezal Juanita",
  "T1092 05I": null,
  "T1092 05R": "Cabezal Juanita",
  "T1092 06I": null,
  "T1092 06R": "Cabezal Juanita",
  "T1092 07R": "Cabezal Juanita",
  "T1096 00I": "Metro Elisa Correa",
  "T1096 00R": "Pie Andino",
  "T1096 06R": "Pie Andino",
  "T1096 07I": "Metro Elisa Correa",
  "T1096 07R": "Pie Andino",
  "T1096 08I": "Metro Elisa Correa",
  "T1096 08R": "Pie Andino",
  "T1096 09I": "Metro Elisa Correa",
  "T1096 10R": "Pie Andino",
  "T1096 11R": "Pie Andino",
};

/// Lugar donde EMPIEZA cada variante de ruta (primer punto).
export const INICIO_RUTA = {
  "T1004 00I": "Cabezal Providencia / Suecia",
  "T1004 00R": "Terminal San Carlos",
  "T1004 01I": "Cabezal Providencia / Suecia",
  "T1004 07I": "Cabezal Providencia / Suecia",
  "T1014 00I": "Cabezal Campo de Deportes / Suárez Mujica",
  "T1014 00R": "Terminal San Carlos",
  "T1014 07I": "Cabezal Campo de Deportes / Suárez Mujica",
  "T1040 00I": "Cabezal Juanita",
  "T1040 00R": "Terminal CH",
  "T1040 06I": "Cabezal Juanita",
  "T1040 06R": "Terminal CH",
  "T1040 07R": "Terminal CH",
  "T1043 00I": "Cabezal Juanita",
  "T1043 00R": "Terminal CH",
  "T1043 05I": "Cabezal Juanita",
  "T1043 05R": "Terminal CH",
  "T1043 06I": "Cabezal Juanita",
  "T1043 06R": "Terminal CH",
  "T1043 07I": "Cabezal Juanita",
  "T1043 07R": "Terminal CH",
  "T1043 10I": "Cabezal Juanita",
  "T1043 10R": "Terminal CH",
  "T1043 C0 00I": "Terminal CH",
  "T1092 00I": "Cabezal Juanita",
  "T1092 00R": null,
  "T1092 05I": "Cabezal Juanita",
  "T1092 05R": null,
  "T1092 06I": "Cabezal Juanita",
  "T1092 06R": null,
  "T1092 07R": null,
  "T1096 00I": "Pie Andino",
  "T1096 00R": "Metro Elisa Correa",
  "T1096 06R": "Metro Elisa Correa",
  "T1096 07I": "Pie Andino",
  "T1096 07R": "Metro Elisa Correa",
  "T1096 08I": "Pie Andino",
  "T1096 08R": "Metro Elisa Correa",
  "T1096 09I": "Pie Andino",
  "T1096 10R": "Metro Elisa Correa",
  "T1096 11R": "Metro Elisa Correa",
};

/// Respaldo por servicio + sentido de extremos que no son un lugar fijo (EXTREMOS_RESPALDO de sinoptico_local.mjs).
export const FIN_RESPALDO = {
  "T1094 I": "Cabezal Juanita",
  "T1094 R": "Metro Macul",
};

export const INICIO_RESPALDO = {
  "T1094 I": "Metro Macul",
  "T1094 R": "Cabezal Juanita",
};

/// Lugar de una variante de ruta en [tabla] ('T1043 05I'): el de su variante y, si no está, el de otra variante del mismo servicio y
/// sentido (la primera con lugar conocido; [codigo] puede venir sin variante: 'T1014 R') o el de [porServicio]. Null si no se sabe.
const lugarDeRuta = (tabla, porServicio, codigo) => {
  const cod = normalizarCodigoRuta(codigo);
  const base = cod.replace(/ \d{2}([IR])$/, ' $1');
  if (cod in tabla) return tabla[cod] ?? porServicio[base] ?? null;
  for (const [k, v] of Object.entries(tabla)) if (v && k.replace(/ \d{2}([IR])$/, ' $1') === base) return v;
  return porServicio[base] ?? null;
};

/// Dónde termina la ruta de [codigo] ('T1043 05I'). Null si no se sabe.
export const finDeRuta = (codigo) => lugarDeRuta(FIN_RUTA, FIN_RESPALDO, codigo);

/// Dónde EMPIEZA la ruta de [codigo] ('T1004 00R' → 'Terminal San Carlos'; 'T1040 00R' → 'Terminal CH'). Null si no se sabe.
export const inicioDeRuta = (codigo) => lugarDeRuta(INICIO_RUTA, INICIO_RESPALDO, codigo);
