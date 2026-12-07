// Serie de posición y odómetro de los buses por turno (04-12). `digicar/flota` es solo en vivo y la bitácora guarda cambios de
// lugar: no hay forma de saber dónde estaba un bus al cargar ni si andaba. La lista "Carga offline" (hoja del supervisor) lo
// necesita, así que el robot de digiCAR guarda una serie compacta por turno en `digicarSerie/<AAAAMMDD_AM|PM>`.
//
// Documento: { buses: { <PPU>: "<texto>" }, act: serverTimestamp }. Texto = puntos separados por ';', cada uno
//   "<min>,<lat>,<lon>,<odo>,<enc>[,<ruta>]"   min = minutos desde epoch en base 36 (5 letras); lat/lon con 5 decimales (vacíos si la
//   posición no es válida); odo = odómetro en km con 1 decimal (vacío si no hay); enc = 1/0/vacío (encendido); ruta (07-12,
//   opcional: los puntos viejos no la traen) = la ruta con que digiCAR etiquetó al bus ('F10','F13','114','104','F09','F12');
//   sin ruta el campo no se escribe.
//   Ejemplo: "ioyb3,-33.56199,-70.55703,12345.6,1,F10".
// Un punto solo si el bus se movió > 25 m, el odómetro avanzó ≥ 0,1 km, cambió el encendido o pasaron 30 min desde el último
// punto (latido); se mira a cada bus como máximo cada 3 min. Tope MAX_PUNTOS (300) por bus: se queda con los últimos.
//
// Tamaño: ~36 caracteres por punto, ~40 con ruta (+4 = ",F10"). Bus quieto un turno de 12,5 h = 26 puntos (~1 KB); bus que anda
// todo el turno, 1 punto cada 3 min = 250 puntos (~10 KB, nunca más de 300 = ~12 KB). Los 48 buses, peor caso 48 × 12 KB = ~580 KB
// (< 1 MiB); lo normal ~110 KB. Un cambio de ruta también cuenta como cambio (agrega a lo más unos pocos puntos por turno).
//
// Costo: 1 lectura por corrida del robot (continuar lo ya guardado a mitad de turno; un turno nuevo dentro de la corrida parte
// vacío, sin leer) y 1 escritura cada 15 min como mucho (~4/h) + 1 al terminar, con `set merge` de los buses que cambiaron
// (el texto completo del bus: no se puede agregar a un string). Si dos corridas se pisan unos minutos (concurrency deja 1 + 1
// en cola) la última escritura gana por bus: se pierden a lo más unos puntos. La app solo lee esto el admin; limpia
// `limpiar_bitacora.mjs` (mantener.yml, > 45 días). Los logs no llevan patentes ni coordenadas.
import { claveTurnoDe } from './patio_cortes.mjs';
import { ubicarGps } from './pistola_gps.mjs';

const MIN = 60000;
export const MAX_PUNTOS = 300;
export const MUESTREO_MS = 3 * MIN;
export const LATIDO_MS = 30 * MIN;
export const GUARDAR_CADA_MS = 15 * MIN;
export const MOVIO_M = 25;
export const ODO_CAMBIO_KM = 0.1;
export const TOLERANCIA_MS = 15 * MIN;

/// Código corto de la ruta ('F10', '114'…) o null; sin comas ni ';' para no romper el texto.
const rutaCorta = (r) => (typeof r === 'string' && /^[A-Za-z0-9]{2,4}$/.test(r) ? r : null);

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/// Texto de un bus → puntos [{ t (ms), lat, lon, odo, enc }]. Tolerante: ignora puntos mal formados.
export function parsearSerie(texto) {
  if (!texto || typeof texto !== 'string') return [];
  const pts = [];
  for (const raw of texto.split(';')) {
    const c = raw.split(',');
    const t = parseInt(c[0], 36);
    if (!Number.isFinite(t)) continue;
    pts.push({
      t: t * MIN, lat: num(c[1]), lon: num(c[2]), odo: num(c[3]),
      enc: c[4] === '1' ? true : c[4] === '0' ? false : null,
      ruta: rutaCorta(c[5]),
    });
  }
  return pts;
}

/// Puntos → texto compacto (ver arriba).
export function serializarSerie(pts) {
  return pts.map((p) => [
    Math.round(p.t / MIN).toString(36),
    p.lat == null ? '' : p.lat.toFixed(5),
    p.lon == null ? '' : p.lon.toFixed(5),
    p.odo == null ? '' : p.odo.toFixed(1),
    p.enc == null ? '' : p.enc ? '1' : '0',
    ...(p.ruta ? [p.ruta] : []),
  ].join(',')).join(';');
}

/// Metros entre dos puntos (aprox. plana, suficiente para 25 m).
function metros(a, b) {
  const dy = (b.lat - a.lat) * 110540;
  const dx = (b.lon - a.lon) * 111320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

/// Punto más cercano a `ms` dentro de la tolerancia, o null.
export function puntoCercano(pts, ms, tolMs = TOLERANCIA_MS) {
  let mejor = null;
  let d = Infinity;
  for (const p of pts ?? []) {
    const x = Math.abs(p.t - ms);
    if (x <= tolMs && x < d) { mejor = p; d = x; }
  }
  return mejor;
}

/// Ubicación del bus al cargar según su serie: posición más cercana al inicio (±15 min), `odoKm` = odómetro al fin − al inicio
/// (puntos más cercanos de cada uno) y marquesina/fila si cae a ≤ 25 m de un cargador. null si no hay ningún dato.
export function ubicacionDeSerie(pts, ini, fin) {
  const pos = puntoCercano((pts ?? []).filter((p) => p.lat != null && p.lon != null), ini);
  const conOdo = (pts ?? []).filter((p) => p.odo != null);
  const a = puntoCercano(conOdo, ini);
  const b = fin == null ? null : puntoCercano(conOdo, fin);
  const odoKm = a && b && a !== b ? Math.max(0, Math.round((b.odo - a.odo) * 10) / 10) : null;
  if (!pos && odoKm == null) return null;
  const o = {};
  if (pos) {
    o.lat = pos.lat;
    o.lon = pos.lon;
    o.en = pos.t;
    const u = ubicarGps(pos.lat, pos.lon);
    if (u) { o.marquesina = u.marquesina; o.fila = u.fila; }
  }
  if (odoKm != null) o.odoKm = odoKm;
  return o;
}

export class SerieDigicar {
  constructor({ db, FieldValue, log = console.log, maxPuntos = MAX_PUNTOS }) {
    this.maxPuntos = maxPuntos;
    this.db = db;
    this.FieldValue = FieldValue;
    this.log = log;
    this.clave = null;
    this.series = new Map(); // ppu → { pts, ultEval }
    this.sucios = new Set();
    this.ultGuardado = null;
    this.cola = []; // turnos anteriores aún sin guardar: { clave, buses, leido }
    this.leido = false; // ¿se leyó lo ya guardado del turno actual? Sin eso no se escribe (no se pisa lo anterior)
  }

  textoDe(ppu) {
    return serializarSerie(this.series.get(ppu)?.pts ?? []);
  }

  /// 1 lectura: continúa lo guardado del turno actual (corrida que arranca a mitad de turno). Nunca lanza.
  async iniciar(ahoraMs) {
    this.clave = claveTurnoDe(ahoraMs);
    this.ultGuardado = ahoraMs;
    try {
      const d = (await this.db.doc(`digicarSerie/${this.clave}`).get()).data();
      for (const [ppu, txt] of Object.entries(d?.buses ?? {})) this.series.set(ppu, { pts: parsearSerie(txt), ultEval: 0 });
      this.leido = true;
    } catch (e) {
      this.log(`digiCAR serie: no se pudo leer lo guardado del turno (${e.message}); parte vacía y no escribe hasta poder leer.`);
    }
  }

  /// Mira cada bus (buses = { ppu: { lat, lng, odometro, encendido, posInvalida } }) y agrega un punto si corresponde.
  registrar(buses, ahoraMs) {
    try {
      this._registrar(buses, ahoraMs);
    } catch (e) {
      this.log(`digiCAR serie: no se pudo registrar (${e.message}).`);
    }
  }

  _registrar(buses, ahoraMs) {
    const clave = claveTurnoDe(ahoraMs);
    if (this.clave == null) { this.clave = clave; this.ultGuardado = ahoraMs; }
    if (clave !== this.clave) {
      if (this.sucios.size) this.cola.push({ clave: this.clave, buses: this._textos(), leido: this.leido });
      this.clave = clave;
      this.leido = true; // turno nuevo: no hay nada guardado que pisar
      this.series = new Map();
      this.sucios = new Set();
    }
    for (const [ppu, b] of Object.entries(buses ?? {})) {
      let s = this.series.get(ppu);
      if (!s) { s = { pts: [], ultEval: 0 }; this.series.set(ppu, s); }
      if (ahoraMs - s.ultEval < MUESTREO_MS) continue;
      s.ultEval = ahoraMs;
      const lat = num(b.lat);
      const lon = num(b.lng);
      const valida = lat != null && lon != null && b.posInvalida !== true;
      const p = {
        t: ahoraMs, lat: valida ? lat : null, lon: valida ? lon : null,
        odo: num(b.odometro), enc: typeof b.encendido === 'boolean' ? b.encendido : null,
        ruta: rutaCorta(b.ultimaRuta?.ruta),
      };
      const u = s.pts.at(-1);
      let cambio = !u || ahoraMs - u.t >= LATIDO_MS;
      if (!cambio) {
        if (p.lat != null && u.lat != null && metros(u, p) > MOVIO_M) cambio = true;
        else if (p.lat != null && u.lat == null) cambio = true;
        else if (p.odo != null && u.odo != null && Math.abs(p.odo - u.odo) >= ODO_CAMBIO_KM - 1e-9) cambio = true;
        else if (p.enc != null && p.enc !== u.enc) cambio = true;
        else if ((p.ruta ?? null) !== (u.ruta ?? null)) cambio = true;
      }
      if (!cambio) continue;
      s.pts.push(p);
      if (s.pts.length > this.maxPuntos) s.pts.splice(0, s.pts.length - this.maxPuntos);
      this.sucios.add(ppu);
    }
  }

  _textos() {
    const o = {};
    for (const ppu of this.sucios) o[ppu] = this.textoDe(ppu);
    return o;
  }

  /// Lee lo guardado de `clave` y lo une con lo nuevo (lo anterior a mi primer punto + lo mío). Lanza si no puede leer.
  async _fusionar(job) {
    const d = (await this.db.doc(`digicarSerie/${job.clave}`).get()).data();
    for (const [ppu, txt] of Object.entries(job.buses)) {
      const mio = parsearSerie(txt);
      const previo = parsearSerie(d?.buses?.[ppu]).filter((p) => !mio.length || p.t < mio[0].t);
      job.buses[ppu] = serializarSerie([...previo, ...mio].slice(-this.maxPuntos));
    }
    job.leido = true;
  }

  /// Escribe lo pendiente: cada 15 min o con `forzar` (fin de corrida). `set merge` de los buses que cambiaron. Si no se pudo leer
  /// lo guardado del turno, antes de escribir reintenta la lectura (1 por intento) y une; si sigue sin poder, no escribe. Nunca lanza.
  async guardar(ahoraMs, forzar = false) {
    try {
      await this._guardar(ahoraMs, forzar);
    } catch (e) {
      this.log(`digiCAR serie: error al guardar (${e.message}).`);
    }
  }

  async _guardar(ahoraMs, forzar) {
    const trabajos = [...this.cola];
    if (this.sucios.size && (forzar || ahoraMs - (this.ultGuardado ?? 0) >= GUARDAR_CADA_MS)) {
      trabajos.push({ clave: this.clave, buses: this._textos(), actual: true, leido: this.leido });
    }
    if (!trabajos.length) return;
    this.cola = [];
    for (const t of trabajos) {
      try {
        if (!t.leido) await this._fusionar(t);
        await this.db.doc(`digicarSerie/${t.clave}`).set({ buses: t.buses, act: this.FieldValue.serverTimestamp() }, { merge: true });
        if (t.actual) { this.sucios = new Set(); this.ultGuardado = ahoraMs; this.leido = true; }
        this.log(`digiCAR serie: guardó ${Object.keys(t.buses).length} buses del turno.`);
      } catch (e) {
        this.log(`digiCAR serie: no se pudo guardar (${e.message}); reintenta.`);
        if (!t.actual) this.cola.push(t);
      }
    }
  }
}

export const DIAS_GUARDA_SERIE = 45;

/// Borra `digicarSerie/*` de más de `dias` días (el id empieza con AAAAMMDD). Lo llama limpiar_bitacora.mjs (mantener.yml, mensual).
/// Devuelve cuántos documentos borró.
export async function limpiarSeries(db, ahoraMs = Date.now(), dias = DIAS_GUARDA_SERIE) {
  const corte = new Date(ahoraMs - dias * 86400000).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }).replace(/-/g, '');
  const { FieldPath } = await import('firebase-admin/firestore');
  const q = await db.collection('digicarSerie').where(FieldPath.documentId(), '<', corte).select().get();
  for (let i = 0; i < q.docs.length; i += 400) {
    const batch = db.batch();
    for (const d of q.docs.slice(i, i + 400)) batch.delete(d.ref);
    await batch.commit();
  }
  return q.size;
}
