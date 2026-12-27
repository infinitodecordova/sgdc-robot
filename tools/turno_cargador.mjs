// Por turnos dentro del cargador (27-12, tasks/plan-inicio-automatico.md). L y R de un mismo número comparten
// cargador: juntos cargan a poco más de la mitad. Lógica pura que usa inicio_auto.mjs (no lee ni manda nada).
// Al encender se elige (config/inicioAuto.espera): 0 = iniciar todo, o esperar a que la compañera llegue a 90, 95 o 97 %.
// El % de los primeros minutos puede ser falso (96–100 con dato de horas antes): solo se cree un % comprobado.

export const ESPERAS = [0, 90, 95, 97];
export const ESPERA_NOCHE = 95; // sin opción válida: de noche se espera el 95 y de día se inicia todo
export const CARGA_MIN_MS = 5 * 60000; // antes de esto su % no se cree
const DATOS_ALTOS = 3; // datos seguidos sobre el % elegido, con hora de dato distinta
const DATOS_GUARDADOS = 40; // últimos datos de la carga por pistola
const ALTOS_SPAN_MS = 2 * 60000; // que abarquen al menos esto
export const TASA_SOLA = 0.65; // % por minuto de un bus solo en el cargador (medido 26 y 27-12)
export const RELEVO_MIN = 5; // minutos entre que libera y parte el otro
/// Hora de Chile desde la que no se espera (`dia`: días después del día del turno) y % que debe alcanzar el que espera.
const LIMITES = { AM: { dia: 0, hora: 17, min: 30, meta: 95 }, PM: { dia: 1, hora: 6, min: 0, meta: 97 } };
export const PCT_DESCONOCIDO = 40;
export const DATO_PEGADO_MS = 15 * 60000; // compañera cargando sin dato nuevo: aviso
const SUSPENDIDA_MS = 5 * 60000; // Suspended* más que esto libera
const LECTURAS_LIBRE = 2; // lecturas seguidas sin cargar para darla por libre
const INFORME_EN_CURSO_MS = 7 * 60000; // una carga del informe con `fin` más viejo ya no prueba que sea la en curso
const FUERA_MS = 5 * 60000; // Faulted, Unavailable o Reserved seguidos: no está ocupando el cargador
const HUECO_LECTURAS_MS = 3 * 60000; // sin lecturas por más que esto se olvida lo visto
export const HOLGURA_ENCHUFE_MS = 2 * 60000; // carga que partió desde 2 min antes de la hora de enchufe = de esta conexión
const KWH_MINIMO = 0.5; // un registro del informe con menos es un inicio fallido, no una carga

const CHARGING = /^charging$/i;
export const SUSPENDIDA = /^suspendedev(se)?$/i;
const SIN_CARGA = /^(available|finishing|preparing)$/i;
const FUERA = /^(faulted|unavailable|reserved)$/i;
/// Lo que se olvida de una pistola sin conexión o sin lecturas: puede haber cambiado el bus.
const olvido = () => ({ libres: 0, fuera: null, vioSinCarga: false, vista: null, suspendida: null, dato: null, soc: null, datos: [] });

/// El cargador muestra la carga partida. SuspendedEV también puede ser carga real (26-12).
export const cargandoYa = (v) => v?.conectado === true && (CHARGING.test(v.estado ?? '') || SUSPENDIDA.test(v.estado ?? ''));
export const cargasDesde = (cargas, pistola, desde) =>
  Object.values(cargas ?? {}).filter((c) => c.p === pistola && c.ini >= desde - HOLGURA_ENCHUFE_MS);
export const conEnergia = (c) => c.kwh >= KWH_MINIMO;

/// La otra pistola del mismo cargador (B9-L ↔ B9-R). No confundir con la fila (A n + B n).
export const companera = (pistola) => pistola.slice(0, -1) + (pistola.endsWith('L') ? 'R' : 'L');

/// % que se espera de la compañera en este turno; 0 = no se espera. Solo vale un número exacto de la lista.
export function esperaDe(cfg, turno) {
  const v = cfg?.espera;
  return ESPERAS.includes(v) ? v : String(turno).endsWith('_PM') ? ESPERA_NOCHE : 0;
}

const limiteDe = (turno) => LIMITES[turno.endsWith('_PM') ? 'PM' : 'AM'];

/// Hora desde la que no se espera, en ms: 17:30 del día (turno AM) o 06:00 de la mañana siguiente (PM), hora de Chile.
export function limiteMs(turno) {
  const { dia, hora, min } = limiteDe(turno);
  const [y, m, d] = [turno.slice(0, 4), turno.slice(4, 6), turno.slice(6, 8)].map(Number);
  let ms;
  for (const desfase of [3, 4]) { // Chile es UTC-3 (verano) o UTC-4
    ms = Date.UTC(y, m - 1, d + dia, hora + desfase, min);
    const h = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Santiago', hourCycle: 'h23', hour: '2-digit' }).format(ms);
    if (Number(h) === hora) break;
  }
  return ms;
}

/// ¿Esperar a la compañera hace pasar el límite? % desconocido = PCT_DESCONOCIDO.
export function esUrgente({ ahora, turno, espera, pctCompanera, pctPropio }) {
  const falta = (meta, pct) => Math.max(0, meta - (pct ?? PCT_DESCONOCIDO)) / TASA_SOLA;
  const min = falta(espera, pctCompanera) + RELEVO_MIN + falta(limiteDe(turno).meta, pctPropio);
  return ahora + min * 60000 > limiteMs(turno);
}

/// Cuál parte primero de las dos de un cargador (para sort). [x] = { pistola, abierto, pct, desde }.
/// La que ya tiene una orden mandada; si no, mayor %; sin algún %, la enchufada primero; empate, la L.
export function prioridad(a, b) {
  if (!a.abierto !== !b.abierto) return a.abierto ? -1 : 1;
  if (a.pct != null && b.pct != null) {
    if (a.pct !== b.pct) return b.pct - a.pct;
  } else if (a.desde != null && b.desde != null && a.desde !== b.desde) return a.desde - b.desde;
  return a.pistola.endsWith('L') ? -1 : 1;
}

/// Lo que se ha visto de cada pistola en esta corrida. Se alimenta en cada lectura del vivo.
export class HistorialCargador {
  constructor() {
    this.pistolas = new Map(); // pistola → { leido, libres, fuera, vioSinCarga, vista, suspendida, dato, soc, datos: [{ t, soc }] }
  }

  observar(vivo, vivoLeido) {
    for (const [pistola, v] of Object.entries(vivo)) {
      let h = this.pistolas.get(pistola);
      if (!h) this.pistolas.set(pistola, (h = olvido()));
      if (h.leido != null && vivoLeido <= h.leido) continue;
      if (v?.conectado !== true || vivoLeido - h.leido > HUECO_LECTURAS_MS) Object.assign(h, olvido());
      h.leido = vivoLeido;
      if (v?.conectado !== true) continue;
      h.fuera = FUERA.test(v.estado ?? '') ? (h.fuera ?? vivoLeido) : null;
      if (!cargandoYa(v)) {
        Object.assign(h, { vioSinCarga: true, vista: null, suspendida: null, dato: null, datos: [] });
        h.libres = SIN_CARGA.test(v.estado ?? '') ? h.libres + 1 : 0;
        continue;
      }
      h.libres = 0;
      h.vista ??= vivoLeido;
      h.suspendida = SUSPENDIDA.test(v.estado) ? (h.suspendida ?? vivoLeido) : null;
      if (v.dato == null || (h.dato != null && v.dato <= h.dato)) continue;
      h.dato = v.dato;
      h.soc = v.soc;
      h.datos.push({ t: v.dato, soc: v.soc }); // se cuenta al consultar: el % elegido puede cambiar a mitad de turno
      if (h.datos.length > DATOS_GUARDADOS) h.datos.shift();
    }
  }

  libre(pistola) {
    return (this.pistolas.get(pistola)?.libres ?? 0) >= LECTURAS_LIBRE;
  }

  fueraLarga(pistola, ahora) {
    const f = this.pistolas.get(pistola)?.fuera;
    return f != null && ahora - f >= FUERA_MS;
  }

  suspendidaLarga(pistola, ahora) {
    const s = this.pistolas.get(pistola)?.suspendida;
    return s != null && ahora - s > SUSPENDIDA_MS;
  }

  /// Desde cuándo carga (ms), sin adelantarlo nunca: informe de la carga en curso o, si no, desde que se la vio. El
  /// informe vale solo con un `fin` reciente y posterior a esa primera vez (si no, puede ser la carga anterior).
  /// Si en esta corrida se la vio sin cargar, vale lo más tarde. [enchufe] solo descarta cargas del bus anterior.
  inicioCarga(pistola, { cargas, enchufe, ahora }) {
    const h = this.pistolas.get(pistola);
    if (h?.vista == null) return null;
    const informe = cargasDesde(cargas, pistola, enchufe ?? 0)
      .filter((c) => conEnergia(c) && c.fin > h.vista && ahora - c.fin < INFORME_EN_CURSO_MS)
      .reduce((t, c) => Math.max(t, c.ini), 0);
    if (!informe) return h.vista;
    return h.vioSinCarga ? Math.max(h.vista, informe) : informe;
  }

  /// [pct] comprobado: carga de 5 min o más y 3 datos seguidos ≥ pct, posteriores al inicio, que abarquen 2 min.
  comprobado(pistola, d, pct = ESPERA_NOCHE) {
    const inicio = this.inicioCarga(pistola, d);
    if (inicio == null) return false;
    const { datos } = this.pistolas.get(pistola);
    // Solo la racha final: un dato bajo el % reinicia la cuenta.
    const altos = datos.slice(datos.findLastIndex((x) => !(x.soc >= pct)) + 1).map((x) => x.t).filter((t) => t > inicio);
    const ultimo = altos.at(-1);
    return altos.length >= DATOS_ALTOS && ultimo - altos[0] >= ALTOS_SPAN_MS &&
      ultimo - inicio >= CARGA_MIN_MS && d.ahora - ultimo <= DATO_PEGADO_MS;
  }

  /// % de una carga en curso, solo si ya se puede creer (5 min de carga y dato reciente). Si no, null.
  pctConfiable(pistola, d) {
    const inicio = this.inicioCarga(pistola, d);
    const h = this.pistolas.get(pistola);
    if (inicio == null || h.dato == null || h.dato - inicio < CARGA_MIN_MS || d.ahora - h.dato > DATO_PEGADO_MS) return null;
    return h.soc ?? null;
  }

  /// Cargando hace más de 15 min sin un dato nuevo en ese rato (o sin ningún dato).
  datoPegado(pistola, d) {
    const h = this.pistolas.get(pistola);
    const inicio = this.inicioCarga(pistola, d);
    if (inicio == null || h.suspendida != null) return false;
    return d.ahora - Math.max(h.dato ?? 0, inicio) > DATO_PEGADO_MS;
  }
}
