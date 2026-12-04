// Cortes de acceso del robot del patio a Marquesinas (sin acceso no hay SGDC: la app y Cuadra necesitan saber qué
// turnos hay que consolidar). Módulo puro: decide cuándo abrir/cerrar un corte y arma sus datos; la escritura en
// Firestore (patioCortes/AAAA-MM y privado/patioCorte) la hace marquesinas_sync.mjs.
//
// Un corte se abre cuando lleva CORTE_MIN minutos sin lectura buena (≥ 1 pistola) y se cierra con la primera lectura buena.

export const CORTE_MIN = 10; // minutos sin acceso bueno para abrir un corte
export const HUECO_MAX_MIN = 30; // si la siguiente corrida llega más tarde que esto tras la última falla, el corte se acota
export const APROX_MIN = 15; // si el último acceso bueno es más antiguo que esto frente al primer intento fallido, `desde` es aproximado
const MIN = 60000;

/// { dia: 'AAAAMMDD', hm: HHMM } de un instante, en hora de Chile.
export function partesChile(ms) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { dia: `${p.year}${p.month}${p.day}`, hm: +p.hour * 100 + +p.minute };
}

/// Mes 'AAAA-MM' (hora de Chile) del instante: nombre del documento patioCortes/<mes>.
export function mesDe(ms) {
  const { dia } = partesChile(ms);
  return `${dia.slice(0, 4)}-${dia.slice(4, 6)}`;
}

/// Id del corte: 'AAAAMMDD_HHMM' (hora de Chile de `desde`).
export function idDe(ms) {
  const { dia, hm } = partesChile(ms);
  return `${dia}_${String(hm).padStart(4, '0')}`;
}

/// Clave de turno del instante: diurno 07:30–20:00 = AAAAMMDD_AM; nocturno = AAAAMMDD_PM con la fecha en que empezó.
export function claveTurnoDe(ms) {
  const { dia, hm } = partesChile(ms);
  if (hm >= 730 && hm < 2000) return `${dia}_AM`;
  if (hm >= 2000) return `${dia}_PM`;
  return `${partesChile(ms - 8 * 3600000).dia}_PM`; // de madrugada: el nocturno empezó el día anterior
}

/// Claves de turno que toca el intervalo [desde, hasta], en orden.
export function turnosDeIntervalo(desdeMs, hastaMs) {
  const claves = [];
  const fin = Math.max(desdeMs, hastaMs);
  for (let t = desdeMs; ; t += 15 * MIN) {
    const c = claveTurnoDe(Math.min(t, fin));
    if (!claves.includes(c)) claves.push(c);
    if (t >= fin) break;
  }
  return claves;
}

/// Seguimiento del acceso. Se le avisa de cada lectura con `buena(ahora)` o `mala(ahora, motivo)`; devuelve la acción
/// a escribir: { accion: 'abrir', id, mes, desde, motivo, aprox, turnos } | { accion: 'cerrar', id, mes, desde, hasta,
/// turnos } | null.
///   ultimoBueno: último acceso bueno conocido al arrancar (marquesinas/estado.actualizado), ms o null.
///   inicioVentana: inicio de la ventana de la corrida (el corte no empieza antes).
///   abierto: corte en curso de una corrida anterior ({ mes, id, desde }), o null.
export class SeguimientoCorte {
  constructor({ ultimoBueno = null, inicioVentana = 0, abierto = null } = {}) {
    this.ultimoBueno = ultimoBueno;
    this.inicioVentana = inicioVentana;
    this.abierto = abierto;
    this.ultimaMala = abierto?.ultimaMala ?? null; // última falla observada (en memoria; se guarda si la corrida sale con corte abierto)
    this.ultimaMalaGuardada = this.ultimaMala;
    this.primerFallo = null; // primer intento fallido de esta racha, visto por un robot corriendo
    this.primerMotivo = null;
  }

  buena(ahora) {
    this.ultimoBueno = ahora;
    this.primerFallo = null;
    this.primerMotivo = null;
    if (!this.abierto) return null;
    const { mes, id, desde, motivo = null } = this.abierto;
    this.abierto = null;
    // El robot no corría en el hueco largo tras la última falla: no se cuenta (`hastaAprox`; `aprox` es solo el inicio).
    const hueco = this.ultimaMala != null && ahora - this.ultimaMala > HUECO_MAX_MIN * MIN;
    const hasta = hueco ? Math.max(desde, this.ultimaMala + HUECO_MAX_MIN * MIN) : ahora;
    return { accion: 'cerrar', mes, id, desde, hasta, motivo, hastaAprox: hueco ? true : undefined, finVentana: false, turnos: turnosDeIntervalo(desde, hasta) };
  }

  mala(ahora, motivo) {
    this.ultimaMala = ahora;
    if (this.primerFallo == null) {
      this.primerFallo = ahora;
      this.primerMotivo = motivo;
    }
    if (this.abierto) return null;
    let desde;
    let aprox = false;
    if (this.ultimoBueno == null || this.primerFallo - this.ultimoBueno > APROX_MIN * MIN) {
      desde = this.primerFallo; // el robot no estaba corriendo antes: no se sabe desde cuándo
      aprox = true;
    } else {
      desde = this.ultimoBueno;
    }
    desde = Math.max(desde, this.inicioVentana);
    if (ahora - desde < CORTE_MIN * MIN) return null;
    const id = idDe(desde);
    const mes = mesDe(desde);
    this.abierto = { mes, id, desde, motivo: this.primerMotivo };
    this.ultimaMalaGuardada = ahora;
    return { accion: 'abrir', mes, id, desde, ultimaMala: ahora, motivo: this.primerMotivo, aprox, finVentana: false, turnos: turnosDeIntervalo(desde, ahora) };
  }

  /// Con el corte abierto y fallas que siguen, guarda `ultimaMala` cada `cadaMin` min (1 escritura; por si la corrida muere:
  /// la siguiente acota el corte con esta hora y no con una vieja). Devuelve la acción 'dejar' o null.
  dejarSiToca(cadaMin = 20) {
    if (!this.abierto || this.ultimaMala == null) return null;
    if (this.ultimaMala - (this.ultimaMalaGuardada ?? 0) < cadaMin * MIN) return null;
    this.ultimaMalaGuardada = this.ultimaMala;
    const { mes, id, desde } = this.abierto;
    return { accion: 'dejar', mes, id, desde, ultimaMala: this.ultimaMala };
  }

  /// La corrida termina. Con corte abierto y fin de ventana: lo cierra al fin de la ventana. Si no, queda abierto
  /// (acción 'dejar': guarda ultimaMala; la siguiente corrida lo cierra con su primera lectura buena).
  terminar(finVentanaMs, porFinDeVentana) {
    if (!this.abierto) return null;
    const { mes, id, desde, motivo = null } = this.abierto;
    if (!porFinDeVentana) {
      // Sale con el corte abierto: deja la última falla vista para acotarlo si la siguiente corrida llega tarde.
      if (this.ultimaMala == null || this.ultimaMala === this.ultimaMalaGuardada) return null;
      this.ultimaMalaGuardada = this.ultimaMala;
      return { accion: 'dejar', mes, id, desde, ultimaMala: this.ultimaMala };
    }
    this.abierto = null;
    const hasta = Math.max(desde, finVentanaMs);
    return { accion: 'cerrar', mes, id, desde, hasta, motivo, finVentana: true, turnos: turnosDeIntervalo(desde, hasta) };
  }
}

// ------------------------------------------------------------ Escritura compartida (robot del patio y sonda)
// Dos escritores abren/cierran cortes en patioCortes/AAAA-MM, cada uno con su documento privado (el corte en curso que
// hereda la siguiente corrida): el robot del patio ('robot', privado/patioCorte) y la sonda del vigilante ('sonda',
// privado/patioSonda). `set` con merge sobre `cortes.<id>`: dos escritores no se pisan el mapa. Cada corte guarda `fuente`.
// Costo: 1 lectura del privado al arrancar; 2 escrituras al abrir y 2 al cerrar. Nunca lanzan.
/// Fin (ms) de la ventana de lectura que acaba de terminar, para un instante fuera de ella: 07:45 (07:45–08:15) o 18:15
/// (18:15–21:45) de ese día en Chile. Dentro de la ventana devuelve null.
export function finVentanaAnterior(ms) {
  const { hm } = partesChile(ms);
  const min = Math.floor(hm / 100) * 60 + (hm % 100);
  let fin;
  if (hm >= 745 && hm < 815) fin = 7 * 60 + 45;
  else if (hm >= 1815 && hm < 2145) fin = 18 * 60 + 15;
  else return null;
  return ms - (ms % 60000) - (min - fin) * 60000;
}

export const PRIVADO_POR_FUENTE = { robot: 'privado/patioCorte', sonda: 'privado/patioSonda' };

const aMsFs = (v) => (v?.toMillis ? v.toMillis() : v instanceof Date ? v.getTime() : typeof v === 'number' ? v : null);

/// Corte en curso heredado de una corrida anterior: { mes, id, desde, ultimaMala } o null.
export async function leerCorteAbierto(db, fuente = 'robot') {
  const doc = (await db.doc(PRIVADO_POR_FUENTE[fuente]).get()).data() ?? {};
  const ab = doc.abierto ?? null;
  const desde = aMsFs(ab?.desde);
  return ab?.id && ab?.mes && desde ? { mes: ab.mes, id: ab.id, desde, ultimaMala: aMsFs(doc.ultimaMala) } : null;
}

/// Escribe la acción de `SeguimientoCorte` ('abrir' | 'cerrar' | 'dejar'). `etiqueta` encabeza el log (sin URL ni datos).
export async function aplicarCorteCompartido({ db, FS, fuente = 'robot', etiqueta = 'Marquesinas' }, a) {
  if (!a) return;
  const privado = PRIVADO_POR_FUENTE[fuente];
  try {
    const ts = (ms) => FS.Timestamp.fromMillis(ms);
    // La sonda nunca pisa un corte del robot del mismo minuto: su id lleva sufijo _s (sin repetirlo al cerrar uno heredado).
    const id = fuente === 'sonda' && !a.id.endsWith('_s') ? `${a.id}_s` : a.id;
    if (a.accion === 'dejar') {
      await db.doc(privado).set({ abierto: { mes: a.mes, id, desde: ts(a.desde) }, ultimaMala: ts(a.ultimaMala) });
      return;
    }
    const dato = a.accion === 'abrir'
      ? { desde: ts(a.desde), hasta: null, motivo: a.motivo, aprox: a.aprox, finVentana: false, turnos: a.turnos, fuente }
      : { desde: ts(a.desde), hasta: ts(a.hasta), finVentana: a.finVentana, turnos: a.turnos, fuente, ...(a.hastaAprox ? { hastaAprox: true } : {}) };
    await db.doc(`patioCortes/${a.mes}`).set(
      { cortes: { [id]: dato }, actualizado: FS.FieldValue.serverTimestamp() }, { merge: true });
    await db.doc(privado).set(
      a.accion === 'abrir'
        ? { abierto: { mes: a.mes, id, desde: ts(a.desde) }, ultimaMala: ts(a.ultimaMala) }
        : { abierto: null });
    console.log(a.accion === 'abrir'
      ? `${etiqueta}: corte del patio abierto (${a.motivo}).`
      : `${etiqueta}: corte del patio cerrado (${Math.round((a.hasta - a.desde) / 60000)} min${a.motivo ? `, ${a.motivo}` : ''}).`);
  } catch (e) {
    console.warn(`${etiqueta}: no se pudo registrar el corte del patio:`, e.message);
  }
}
