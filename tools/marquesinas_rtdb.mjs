// Patio en vivo en Realtime Database (/patio): copia de lo que marquesinas_sync escribe en Firestore.
// Lógica pura (paraRtdb, diferenciasRtdb) + un escritor que nunca lanza. El robot escribe con la cuenta de servicio.
// Pruebas: cd tools && node --test marquesinas_rtdb.test.mjs

const CLAVE_INVALIDA = /[.#$\[\]\/]/;

/// Tiempo (Date, Timestamp de Firestore o número) a milisegundos; otra cosa = null.
function aMs(t) {
  if (typeof t === 'number') return Number.isFinite(t) ? t : null;
  if (t instanceof Date) return t.getTime();
  if (t && typeof t.toMillis === 'function') return t.toMillis();
  return null;
}

/// Limpia un valor para RTDB: tiempos a ms, sin undefined (en objetos se omite; en listas pasa a null),
/// sin NaN/Infinity. Las claves con . # $ [ ] / se saltan (cuenta en [info.saltadas]).
function limpiar(v, info) {
  if (v === undefined || v === null) return null;
  if (v instanceof Date || (typeof v === 'object' && typeof v.toMillis === 'function')) return aMs(v);
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (Array.isArray(v)) return v.map((x) => limpiar(x, info));
  if (typeof v === 'object') {
    const r = {};
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) continue;
      if (!k || CLAVE_INVALIDA.test(k)) {
        info.saltadas++;
        continue;
      }
      r[k] = limpiar(x, info);
    }
    return r;
  }
  return v;
}

/// { pistolas, buses } listos para RTDB. [info] (opcional) recibe { saltadas } = claves descartadas.
export function paraRtdb(pistolas, buses, info = { saltadas: 0 }) {
  info.saltadas ??= 0;
  return { pistolas: limpiar(pistolas ?? {}, info), buses: limpiar(buses ?? {}, info) };
}

/// JSON con las claves ordenadas: comparación profunda estable.
function estable(v) {
  if (Array.isArray(v)) return `[${v.map(estable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${estable(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/// Objeto plano para update() de /patio: `pistolas/<id>` y `buses/<ppu>` solo de los hijos que cambiaron;
/// null en los que desaparecieron. Granularidad: hijo completo.
export function diferenciasRtdb(anterior, nuevo) {
  const r = {};
  for (const rama of ['pistolas', 'buses']) {
    const a = anterior?.[rama] ?? {};
    const n = nuevo?.[rama] ?? {};
    for (const [k, v] of Object.entries(n)) {
      if (!(k in a) || estable(a[k]) !== estable(v)) r[`${rama}/${k}`] = v;
    }
    for (const k of Object.keys(a)) if (!(k in n)) r[`${rama}/${k}`] = null;
  }
  return r;
}

export class EscritorPatioRtdb {
  constructor({ db, ServerValue, log = console, timeoutMs = 15000 }) {
    this.timeoutMs = timeoutMs;
    this.db = db;
    this.ServerValue = ServerValue;
    this.log = log;
    this.ultima = null; // última foto escrita con éxito
    this.escrituras = 0;
    this.fallos = 0;
    this.bytes = 0;
  }

  /// Escribe la foto del patio. Devuelve { ok, bytes }. Nunca lanza.
  async escribir(pistolas, buses) {
    try {
      const info = { saltadas: 0 };
      const foto = paraRtdb(pistolas, buses, info);
      if (info.saltadas) this.log.warn(`RTDB: ${info.saltadas} clave(s) inválida(s) saltada(s)`);
      const ref = this.db.ref('patio');
      const actualizado = this.ServerValue.TIMESTAMP;
      const completo = !this.ultima;
      const payload = completo ? { ...foto, actualizado } : { ...diferenciasRtdb(this.ultima, foto), actualizado };
      // Sin red el SDK no falla: espera. Por eso se corta a los timeoutMs.
      let timer;
      const limite = new Promise((_, rechazar) => {
        timer = setTimeout(() => rechazar(new Error(`sin respuesta en ${Math.round(this.timeoutMs / 1000)} s`)), this.timeoutMs);
      });
      try {
        await Promise.race([completo ? ref.set(payload) : ref.update(payload), limite]);
      } finally {
        clearTimeout(timer);
      }
      this.ultima = foto;
      const bytes = JSON.stringify(payload).length;
      this.escrituras++;
      this.bytes += bytes;
      return { ok: true, bytes };
    } catch (e) {
      this.ultima = null; // la próxima vez, set completo
      this.fallos++;
      const motivo = String(e?.code ?? e?.message ?? e).slice(0, 80);
      this.log.warn(String(e?.message).startsWith('sin respuesta') ? `RTDB: ${motivo}` : `RTDB: escritura falló (${motivo})`);
      return { ok: false, bytes: 0 };
    }
  }
}
