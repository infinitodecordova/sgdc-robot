// Inicio automático de cargas (tasks/plan-inicio-automatico.md): inicia la carga de un bus reservado en el patio y
// conectado al cargador (Preparing). Lo corre dhemax_sync.mjs (loop en vivo). Config config/inicioAuto:
//   { modo: 'apagado' | 'simular' | 'activo', pistolas: ['B7-L'], turno: 'AAAAMMDD_AM|PM' }  (sin documento = apagado)
// - simular: solo anota qué carga habría iniciado.
// - activo: solo las `pistolas` de la lista y solo si `turno` es el turno iniciado. NO tiene cliente de órdenes (no importa
//   ninguno): deja el pedido en robot/pedidoDhemax igual que la app, y el robot Dhemax que ya lo escucha aplica topes,
//   revisa el vivo, manda, confirma y (marquesinas) sincroniza en SGDC.
// El primer pedido exige patio `reservado`; los siguientes aceptan `cargando` (SGDC ya sincronizado) mientras el cargador
// siga en Preparing: la confirmación la da solo Dhemax (Charging). Bus enchufado = Preparing (comprobado el 25-12).
// No se inicia si en esta conexión ya hubo una carga (informe Dhemax desde que se enchufó, o pistola vista en
// Charging/Suspended/Finishing sin pasar por Available), ni en activo sin hora de enchufe o sin escuchar las órdenes.
// En activo además: `en` del config tiene que ser posterior al inicio del turno en curso (un turno cerrado y vuelto a
// iniciar obliga a activar de nuevo); una pistola ya enchufada al partir la corrida, sin dato reciente de la anterior
// (privado/inicioAutoPistolas), espera a verse Available; y una detención anotada en privado/dhemaxTopes vale aunque otro
// pedido la haya pisado. Un 'detener' sin atender nunca se pisa.
// Máximo 5 intentos por bus, pistola y turno (aunque se rehaga la reserva), ≥ 60 s entre ellos. Un bus que ya partió en el
// turno no se vuelve a iniciar (salvo CORTE o FALLA_CARGADOR), ni se pisa una orden manual reciente. Si un caso deja de
// insistir sin partir (agotado, carga en la conexión, órdenes apagadas) deja un aviso en `errores`. Si nadie atiende una
// orden en 2 min (escucha caída), no se pide más en la corrida.
// Las 26 pistolas comparten un solo documento de pedidos: un pedido por pasada, primero la que lleva menos intentos y luego
// la que más espera; no se pisa una orden sin confirmar ni (máx. 45 s) una recién confirmada sin sincronizar. El tope de 20
// inicios por hora es compartido con las personas: no pide con 16 o más; un rechazo 'tope' no gasta el intento. Intento, pedido y actividad van en UNA transacción: si no se puede
// guardar no se manda. Si la carga partió, una persona la detuvo o las órdenes la rechazan (tope/apagado), el caso se
// cierra y con esa misma reserva no se vuelve a iniciar.
// Registro: privado/inicioAuto { casos: [{ modo, pistola, ppu, turno, reservadaVista, decidido, intentos, ultimoIntento,
// fin, resultado, minutos, liberada? }] }. El log es público: nunca patentes, nombres ni mensajes de error crudos.
// Pruebas: cd tools && node --test inicio_auto.test.mjs

import { turnoManual, ultimoCierre } from './auto_correccion.mjs';
import { PISTOLAS } from './dhemax_cruce.mjs';
import { sinCargaVieja } from './cuadra.mjs';
import { recorteSeguro } from './log_seguro.mjs';

export const MAX_CASOS = 200;
export const MAX_INTENTOS = 5;
const PATIO_MAX_MS = 6 * 60000; // el robot del patio escribe al cambiar y un control cada 5 min
const VIVO_FRESCO_MS = 90000; // estado en vivo del cargador
const SEGUIDAS_MS = 3 * 60000; // la pasada anterior cuenta como "seguida" hasta esto
const ENTRE_INTENTOS_MS = { simular: 55000, activo: 60000 }; // uno por minuto
const VIVO_TRAS_PEDIDO_MS = 20000; // antes de repetir: el cargador se leyó al menos esto después del último pedido
const PEDIDO_EN_CURSO_MS = 2 * 60000; // pendiente/enviando más nuevo que esto: no se pisa
const CONFIRMAR_MS = 3 * 60000; // orden ok sin `confirmado` (cualquier pistola): la sincronización lo necesita
const SGDC_ESPERA_MS = 45000; // confirmada otra pistola: esperar su `sgdc` como mucho esto
const SGDC_VIGENTE_MS = 5 * 60000; // después de esto marquesinas ya no la sincroniza
const CUPO_ROBOT_HORA = 16; // de las 20 órdenes de iniciar por hora quedan 4 para personas
const PAUSA_TOPE_MS = 5 * 60000;
const PAUSA_APAGADO_MS = 5 * 60000; // órdenes apagadas: no repetir la transacción en cada pasada (ahorra lecturas)
const DETENIDA_MS = 10 * 60000; // detener de una persona: no se inicia esa pistola por este rato
const MODO_CADA_MS = 5 * 60000; // se enciende desde la Grilla de la app (el doc trae además por/porNombre/en: se ignoran)
const TURNO_CACHE_MS = 5 * 60000;
const BUS_CACHE_MS = 3 * 60000;
const TOPE_PASADA_MS = 15000;
const RTDB_TOPE_MS = 10000;
const ORDENES_APAGADAS = 'órdenes a los cargadores apagadas';
const TURNO_CAMBIO = 'el turno cambió';
const HOLGURA_ENCHUFE_MS = 2 * 60000; // carga que partió desde 2 min antes de la hora de enchufe = de esta conexión
const MANUAL_RECIENTE_MS = 3 * 60000; // iniciar de una persona en la misma pistola: no se pisa
const KWH_MINIMO = 0.5; // un registro del informe con menos es un inicio fallido, no una carga
const YA_CARGO = 'ya hubo una carga en esta conexión';
const DETENIDA = 'detenida por una persona';
const ACTIVACION_VIEJA = 'activación anterior a este inicio de turno';
const SIN_HISTORIAL = 'enchufada desde antes de esta corrida: se espera verla libre';
// Lo guardado de las pistolas (privado/inicioAutoPistolas) sirve a la corrida siguiente solo si es así de reciente.
const GUARDADO_VIGENTE_MS = 10 * 60000;
const TOPE = 'tope de órdenes: espera 5 min';
const CUPO = 'cupo de órdenes por hora reservado para personas';
const PATENTE = /^[A-Z0-9]{5,7}$/;
const OCUPADA = new Set(['reservado', 'cargando', 'ocupado']);
const CON_INCIDENCIA = new Set(['CORTE', 'FALLA_CARGADOR']); // permiten una segunda carga en el turno
const PREPARING = /^preparing$/i;
const CHARGING = /^charging$/i;
const SUSPENDIDA = /^suspendedev(se)?$/i;

export const modoDe = (doc) => (['simular', 'activo'].includes(doc?.modo) ? doc.modo : 'apagado');

/// Pistolas habilitadas para el modo activo. Vacía, ausente o con algo que no sea una de las 26 = ninguna.
export function pistolasDe(cfg) {
  const l = cfg?.pistolas;
  return new Set(Array.isArray(l) && l.every((p) => PISTOLAS.has(p)) ? l : []);
}

const aMs = (v) => (v?.toMillis ? v.toMillis() : v instanceof Date ? v.getTime() : typeof v === 'number' ? v : null);
const enPreparing = (v) => v?.conectado === true && PREPARING.test(v.estado ?? '');

/// Lo que se puede saber sin leer Firestore. Devuelve el motivo del "no" o null.
/// [reintento] = hay un caso real abierto de esa pistola y patente: el patio puede decir `cargando`.
function motivoPatio({ pistola, patio, patioEn, vivo, vivoLeido, previo, ahora, reintento = false }) {
  if (patioEn == null || ahora - patioEn > PATIO_MAX_MS) return 'patio sin datos recientes';
  const p = patio?.[pistola];
  if (p?.estado !== 'reservado' && !(reintento && p?.estado === 'cargando')) return `patio: ${p?.estado ?? 'sin dato'}`;
  if (p.bloqueada) return 'pistola en inspección';
  if (!PATENTE.test(p.ppu ?? '')) return 'reserva sin patente válida';
  if (Object.entries(patio).some(([n, x]) => n !== pistola && x?.ppu === p.ppu && OCUPADA.has(x.estado))) {
    return 'el bus figura en otra pistola';
  }
  if (!vivo || vivoLeido == null || ahora - vivoLeido > VIVO_FRESCO_MS) return 'sin dato en vivo del cargador';
  if (vivo.conectado !== true) return 'cargador sin conexión';
  if (!PREPARING.test(vivo.estado ?? '')) return `Dhemax ${recorteSeguro(vivo.estado ?? 'sin estado', 20)}`;
  if (previo?.ppu !== p.ppu || ahora - previo.visto > SEGUIDAS_MS) return 'falta verlo en 2 pasadas seguidas';
  return null;
}

/// Encendido antes de que se iniciara el turno en curso (o sin hora). Ambas horas son del servidor: sin tolerancia.
const activacionVieja = (cfg, desdeMs) => desdeMs == null || !(aMs(cfg?.en) >= desdeMs);

/// ¿Ya cargó con este enchufe? [cargas] = informe Dhemax ({ tr: { p, ini } }); [desde] = cuándo se enchufó (ms).
const huboCarga = (cargas, pistola, desde) =>
  desde != null && Object.values(cargas ?? {})
    .some((c) => c.p === pistola && c.ini >= desde - HOLGURA_ENCHUFE_MS && c.kwh >= KWH_MINIMO);

/// ¿Se habría iniciado la carga? { iniciar: true } o { no: 'motivo corto' }. [bus] = doc del semáforo (null = no existe);
/// [turno] = { turno: 'AAAAMMDD_AM|PM' | null, cierreMs }.
export function evaluarInicio(d) {
  const no = motivoPatio(d);
  if (no) return { no };
  if (!d.turno?.turno) return { no: 'sin turno iniciado' };
  if (!d.bus) return { no: 'la patente no es de nuestros buses' };
  const b = sinCargaVieja(d.bus, d.turno.cierreMs ?? null); // lo de antes del último cierre no cuenta
  if (!CON_INCIDENCIA.has(b.incidencia)) {
    // Pistola y % inicial en esta pistola no bastan: se anotan antes de que parta.
    if (b.pctFinal != null || b.cargaFin != null) return { no: 'el bus ya tiene una carga en este turno' };
    if (b.coordenada && b.coordenada !== d.pistola) return { no: 'el bus está anotado en otra pistola' };
  }
  return { iniciar: true };
}

const hora = (ms) => new Date(ms).toLocaleTimeString('es-CL', { timeZone: 'America/Santiago', hour: '2-digit', minute: '2-digit' });
const codigo = (e) => recorteSeguro(String(e?.code ?? e?.name ?? 'error'), 30);
const cuenta = (mapa, k) => mapa.set(k, (mapa.get(k) ?? 0) + 1);
const listar = (mapa) => [...mapa].map(([k, n]) => `${k} ${n}`).join(', ') || 'ninguno';

/// Memoria de la corrida. Dependencias: leerModo (config/inicioAuto), leerCasos, guardarCasos, leerPatio
/// ({ pistolas, actualizado }), leerBus(ppu), leerTurno ({ turno, cierreMs, desdeMs }), pedirInicio, avisar, ahora, log,
/// leerConexiones / guardarConexiones ({ visto, libres: [pistola], enchufadas: { pistola: { desde, usada } } }).
export class SimuladorInicio {
  constructor({
    leerModo, leerCasos, guardarCasos, leerPatio, leerBus, leerTurno, pedirInicio, avisar, escuchando = true,
    leerConexiones, guardarConexiones,
    ahora = Date.now, log = console.log, topeMs = TOPE_PASADA_MS,
  }) {
    Object.assign(this, { leerModo, leerCasos, guardarCasos, leerPatio, leerBus, leerTurno, pedirInicio, avisar, escuchando, ahora, log, topeMs });
    Object.assign(this, { leerConexiones, guardarConexiones });
    // pistola → { libre: ms } | { desde, conocida }: conocida = se la vio libre antes de enchufarse (o está guardado).
    this.conex = new Map();
    this.visto = null; // hora del último dato en vivo mirado
    this.restaurado = false; // lo guardado se lee 1 vez por corrida, solo en modo activo
    this.firmaConex = null;
    this.modo = 'apagado';
    this.cfg = {};
    this.modoLeido = null;
    this.casos = null; // se leen en la primera pasada encendida (1 lectura por corrida)
    this.sucio = false; // hay algo que guardar ya (caso nuevo o cerrado)
    this.pendiente = false; // solo cambiaron intentos simulados: se guarda al terminar
    this.vistas = new Map(); // pistola → { ppu, visto, desde }
    this.motivos = new Map(); // pistola → último motivo escrito en el log
    this.buses = new Map(); // pistola|ppu → { bus, leido }
    this.turno = null; // { dato, leido }
    this.pausaPedidos = 0; // hasta cuándo no intentar pedir (órdenes apagadas o tope)
    this.motivoPausa = null;
    this.usadas = new Set(); // pistolas vistas cargando o terminando: bloqueadas hasta verlas Available
    this.ocupado = false;
    this.encendido = null; // último modo encendido de la corrida (para el resumen)
    this.resumen = { vistas: new Set(), decididas: 0, partieron: 0, agotadas: 0, reservadas: new Map(), todas: new Map() };
  }

  /// Una pasada del loop. Nunca lanza y no tarda más de [topeMs]; si la anterior sigue colgada, se salta. Vencido el
  /// tope, lo que quedó colgado ya no puede pedir un inicio. [enviar] false = fin de corrida: no se piden inicios.
  /// [cargas] y [enchufadas] ({ pistola: { desde } }) son los que dhemax_sync tiene en esta misma pasada.
  async pasada(vivo, vivoLeido, { enviar = true, cargas = {}, enchufadas = {} } = {}) {
    if (this.ocupado) return;
    this.ocupado = true;
    const paso = { vivo, vivoLeido, enviar, cargas, enchufadas, vencida: false };
    const trabajo = this.#pasada(paso)
      .catch((e) => this.log(`Inicio auto: falló (${codigo(e)})`))
      .finally(() => { this.ocupado = false; });
    let timer;
    await Promise.race([trabajo, new Promise((ok) => {
      timer = setTimeout(() => { paso.vencida = true; ok(); }, this.topeMs);
    })]);
    clearTimeout(timer);
  }

  /// Fin de la corrida: guarda lo pendiente y escribe el resumen. No tarda más de [topeMs].
  async terminar() {
    let timer;
    await Promise.race([
      this.#terminar().catch((e) => this.log(`Inicio auto: falló al terminar (${codigo(e)})`)),
      new Promise((ok) => { timer = setTimeout(ok, this.topeMs); }),
    ]);
    clearTimeout(timer);
  }

  async #terminar() {
    if (!this.encendido) return;
    if (this.sucio || this.pendiente) await this.#guardar(true);
    await this.#guardarConex(true); // deja `visto` al día para la corrida siguiente
    const r = this.resumen;
    this.log(`Inicio auto (${this.encendido}): reservadas y conectadas ${r.vistas.size} · ` +
      `${this.encendido === 'activo' ? 'pidió iniciar' : 'habría iniciado'} ${r.decididas} · ` +
      `partieron ${r.partieron} · agotadas ${r.agotadas} · Dhemax en reservadas: ${listar(r.reservadas)} · ` +
      `Dhemax en todas: ${listar(r.todas)}`);
  }

  async #pasada(paso) {
    const { vivo, vivoLeido } = paso;
    const ahora = this.ahora();
    this.#observar(vivo, vivoLeido, ahora); // en cualquier modo: no lee nada
    await this.#verModo(ahora);
    if (this.modo === 'apagado') {
      this.vistas.clear();
      return;
    }
    if (vivoLeido == null || ahora - vivoLeido > VIVO_FRESCO_MS) return;
    this.casos ??= await this.leerCasos(); // si falla, no se decide sin historial
    if (this.modo === 'activo' && !this.restaurado) await this.#restaurar(ahora);
    for (const v of Object.values(vivo)) cuenta(this.resumen.todas, recorteSeguro(v?.estado ?? 'sin estado', 20));
    this.#seguirAbiertos(vivo, ahora);
    if (Object.keys(vivo).some((n) => this.#mira(n) && enPreparing(vivo[n]))) await this.#decidir(paso);
    else this.vistas.clear();
    await this.#guardar();
    await this.#guardarConex();
  }

  /// Sigue cada pistola: cuáles se vieron cargando o terminando y desde cuándo está la conexión de las enchufadas.
  /// Un cargador sin conexión no cambia nada.
  #observar(vivo, vivoLeido, ahora) {
    if (vivoLeido == null || ahora - vivoLeido > VIVO_FRESCO_MS) return;
    this.visto = vivoLeido;
    for (const [pistola, v] of Object.entries(vivo)) {
      if (v?.conectado !== true) continue;
      const estado = v.estado ?? '';
      const previo = this.conex.get(pistola);
      if (/^available$/i.test(estado)) {
        this.usadas.delete(pistola);
        this.conex.set(pistola, { libre: vivoLeido });
        continue;
      }
      if (CHARGING.test(estado) || SUSPENDIDA.test(estado) || /^finishing$/i.test(estado)) this.usadas.add(pistola);
      if (!previo) this.conex.set(pistola, { desde: null, conocida: false });
      else if (previo.libre != null) this.conex.set(pistola, { desde: previo.libre, conocida: true });
    }
  }

  /// Lo que dejó la corrida anterior, para las pistolas que esta todavía no ha visto libres. Si falla, no se decide.
  async #restaurar(ahora) {
    const g = await this.leerConexiones();
    this.restaurado = true;
    if (!g?.visto || ahora - g.visto > GUARDADO_VIGENTE_MS) return;
    const sinDato = (p) => !this.conex.has(p) || this.conex.get(p).conocida === false;
    for (const p of g.libres ?? []) {
      if (sinDato(p)) this.conex.set(p, this.conex.has(p) ? { desde: g.visto, conocida: true } : { libre: g.visto });
    }
    for (const [p, e] of Object.entries(g.enchufadas ?? {})) {
      if (!sinDato(p)) continue;
      this.conex.set(p, { desde: e.desde ?? null, conocida: e.desde != null });
      if (e.usada) this.usadas.add(p);
    }
  }

  /// Se guarda solo en modo activo y cuando cambia (o al terminar la corrida).
  async #guardarConex(forzar = false) {
    if (this.modo !== 'activo' || !this.restaurado || this.visto == null) return;
    const libres = [];
    const enchufadas = {};
    for (const p of [...this.conex.keys()].sort()) {
      const x = this.conex.get(p);
      const usada = this.usadas.has(p);
      if (x.libre != null) libres.push(p);
      else if (x.conocida || usada) enchufadas[p] = { desde: x.conocida ? x.desde : null, usada };
    }
    const firma = JSON.stringify([libres, enchufadas]);
    if (!forzar && firma === this.firmaConex) return;
    try {
      await this.guardarConexiones({ visto: this.visto, libres, enchufadas });
      this.firmaConex = firma;
    } catch (e) {
      this.log(`Inicio auto: no se pudo guardar las pistolas (${codigo(e)})`);
    }
  }

  /// En modo activo solo existen las pistolas de la lista.
  #mira(pistola) {
    return this.modo !== 'activo' || pistolasDe(this.cfg).has(pistola);
  }

  async #verModo(ahora) {
    if (this.modoLeido != null && ahora - this.modoLeido < MODO_CADA_MS) return;
    this.modoLeido = ahora;
    const cfg = (await this.leerModo()) ?? {}; // si falla queda lo anterior (al partir: apagado)
    const antes = `${this.modo} ${[...pistolasDe(this.cfg)]}`;
    this.cfg = cfg;
    this.modo = modoDe(cfg);
    if (this.modo !== 'apagado') this.encendido = this.modo;
    if (`${this.modo} ${[...pistolasDe(cfg)]}` === antes) return;
    this.vistas.clear();
    this.motivos.clear();
    const lista = this.modo === 'activo' ? ` · pistolas: ${[...pistolasDe(cfg)].join(', ') || 'ninguna'}` : '';
    this.log(`Inicio auto: modo ${this.modo}${lista}`);
  }

  /// Los casos del modo actual (los simulados y los reales no se mezclan).
  #delModo() {
    return this.casos.filter((c) => (c.modo ?? 'simular') === this.modo);
  }

  /// Casos abiertos según el cargador (no necesita leer nada).
  #seguirAbiertos(vivo, ahora) {
    for (const c of this.#delModo().filter((x) => !x.fin)) {
      const v = vivo[c.pistola];
      if (v?.conectado !== true) continue; // sin dato: se espera
      const estado = v.estado ?? '';
      if (CHARGING.test(estado)) this.#cerrar(c, 'partió', ahora);
      else if (PREPARING.test(estado) || SUSPENDIDA.test(estado)) continue;
      else this.#cerrar(c, /^available$/i.test(estado) ? 'desenchufado' : `pasó a ${recorteSeguro(estado || 'sin estado', 20)}`, ahora);
    }
  }

  async #decidir(paso) {
    const { vivo, vivoLeido } = paso;
    let leido;
    try {
      leido = await this.leerPatio(); // sin respaldo en Firestore
    } catch (e) {
      this.vistas.clear();
      this.#motivo('patio', `no se pudo leer (${codigo(e)})`);
      return;
    }
    const patio = leido?.pistolas ?? {};
    const patioEn = leido?.actualizado ?? null;
    const ahora = this.ahora();
    if (patioEn == null || ahora - patioEn > PATIO_MAX_MS) {
      this.vistas.clear();
      this.#motivo('patio', 'sin datos recientes');
      return;
    }
    this.motivos.delete('patio');
    // Reservas que ya no están: se cierra su caso y se puede volver a abrir si la reserva se hace de nuevo.
    for (const c of this.casos) {
      if (c.liberada || patio[c.pistola]?.ppu === c.ppu) continue;
      if (!c.fin) this.#cerrar(c, 'cambió la reserva', ahora);
      c.liberada = true;
    }
    const nombres = new Set([
      ...Object.keys(patio).filter((n) => patio[n]?.estado === 'reservado'),
      ...Object.keys(vivo).filter((n) => enPreparing(vivo[n])),
    ].filter((n) => this.#mira(n)));
    for (const n of this.motivos.keys()) if (!nombres.has(n)) this.motivos.delete(n);
    const vistas = new Map();
    const listas = []; // modo activo: las que podrían pedir en esta pasada
    for (const pistola of [...nombres].sort()) {
      if (!this.casos) break; // hay que releer el registro
      const p = patio[pistola];
      const v = vivo[pistola];
      const previo = this.vistas.get(pistola) ?? null;
      const reservada = p?.estado === 'reservado';
      const reintento = this.modo === 'activo' && this.#delModo()
        .some((c) => !c.fin && c.intentos >= 1 && c.pistola === pistola && c.ppu === p?.ppu);
      if (reservada) cuenta(this.resumen.reservadas, recorteSeguro(v?.estado ?? 'sin estado', 20));
      if ((reservada || (reintento && p?.estado === 'cargando')) && p.ppu && enPreparing(v)) {
        this.resumen.vistas.add(`${pistola}|${p.ppu}`);
        vistas.set(pistola, { ppu: p.ppu, visto: ahora, desde: previo?.ppu === p.ppu ? previo.desde : ahora });
      }
      const datos = { pistola, patio, patioEn, vivo: v, vivoLeido, previo, ahora, reintento };
      const antes = listas.length;
      const no = motivoPatio(datos) ?? (await this.#candidata(datos, vistas.get(pistola), paso, listas));
      if (no) this.#motivo(pistola, no);
      else if (listas.length === antes) this.motivos.delete(pistola);
    }
    this.vistas = vistas;
    if (listas.length && this.casos) await this.#pedirUno(listas, paso, ahora);
  }

  /// Candidata que pasó lo del patio y el cargador: turno, intentos y bus. Devuelve el motivo del "no" o null.
  async #candidata(datos, vista, paso, listas) {
    const { pistola, patio, vivoLeido, ahora } = datos;
    const ppu = patio[pistola].ppu;
    const activo = this.modo === 'activo';
    if (!this.turno || ahora - this.turno.leido >= TURNO_CACHE_MS) this.turno = { dato: await this.leerTurno(), leido: ahora };
    const turno = this.turno.dato;
    const delModo = this.#delModo();
    const deEsta = delModo.filter((c) => c.pistola === pistola && c.ppu === ppu);
    let abierto = deEsta.find((c) => !c.fin);
    if (abierto && abierto.turno !== turno?.turno) {
      this.#cerrar(abierto, 'terminó el turno', ahora);
      abierto = null;
    }
    if (!turno?.turno) return 'sin turno iniciado';
    if (activo && this.cfg.turno !== turno.turno) return 'activación de otro turno';
    if (activo && activacionVieja(this.cfg, turno.desdeMs)) return ACTIVACION_VIEJA;
    if (!abierto && patio[pistola].estado !== 'reservado') return `patio: ${patio[pistola].estado}`; // caso nuevo: solo reservado
    const desde = paso.enchufadas?.[pistola]?.desde ?? null;
    const conex = this.conex.get(pistola);
    const piso = Math.min(desde ?? Infinity, conex?.desde ?? Infinity); // desde cuándo buscar cargas de esta conexión
    if (this.usadas.has(pistola) || huboCarga(paso.cargas, pistola, Number.isFinite(piso) ? piso : null)) {
      if (abierto && activo) await this.#dejar(abierto, YA_CARGO, ahora);
      return YA_CARGO;
    }
    if (activo && desde == null) return 'sin hora de enchufe';
    if (activo && !conex?.conocida) return SIN_HISTORIAL;
    // Intentos de casos reales anteriores de este bus en esta pistola y turno que no partieron.
    const previos = !activo ? 0 : deEsta
      .filter((c) => c.fin && c !== abierto && c.turno === turno.turno && c.resultado !== 'partió')
      .reduce((t, c) => t + c.intentos, 0);
    if (!abierto && previos >= MAX_INTENTOS) return `ya se hicieron ${MAX_INTENTOS} intentos en este turno`;
    // Caso cerrado con esta misma reserva: no se reabre (p. ej. una persona detuvo la carga).
    if (!abierto && deEsta.some((c) => c.fin && !c.liberada && c.turno === turno.turno)) return 'ya hubo un caso con esta reserva';
    if (abierto) {
      if (ahora - abierto.ultimoIntento < ENTRE_INTENTOS_MS[this.modo]) return null;
      if (activo && vivoLeido < abierto.ultimoIntento + VIVO_TRAS_PEDIDO_MS) return null;
      if (previos + abierto.intentos >= MAX_INTENTOS) {
        this.#cerrar(abierto, 'agotado', ahora);
        if (activo) await this.#avisar(pistola, turno.turno);
        return null;
      }
    }

    const clave = `${pistola}|${ppu}`;
    const leer = async () => {
      const e = { bus: await this.leerBus(ppu), leido: ahora };
      this.buses.set(clave, e);
      return e;
    };
    let e = this.buses.get(clave);
    if (!e || ahora - e.leido >= BUS_CACHE_MS) e = await leer();
    const r = evaluarInicio({ ...datos, bus: e.bus, turno });
    if (r.no) return r.no;
    if (activo && !CON_INCIDENCIA.has(this.buses.get(clave).bus?.incidencia) &&
      delModo.some((c) => c.resultado === 'partió' && c.ppu === ppu && c.turno === turno.turno)) {
      return 'el bus ya partió una carga en este turno';
    }

    const nuevo = abierto ? { ...abierto, intentos: abierto.intentos + 1, ultimoIntento: ahora } : {
      modo: this.modo, pistola, ppu, turno: turno.turno, reservadaVista: vista.desde, decidido: ahora, intentos: 1,
      ultimoIntento: ahora, fin: null, resultado: null, minutos: null,
    };
    if (activo) {
      // Antes de pedir un inicio de verdad, el bus sin caché (solo el de la elegida). null = sigue en orden.
      const releer = async () => (e.leido === ahora ? null : evaluarInicio({ ...datos, bus: (await leer()).bus, turno }).no ?? null);
      listas.push({ abierto, nuevo, releer, intentos: previos + (abierto?.intentos ?? 0), espera: abierto?.ultimoIntento ?? vista.desde });
      return null;
    }
    this.casos = (abierto ? this.casos.map((c) => (c === abierto ? nuevo : c)) : [...this.casos, nuevo]).slice(-MAX_CASOS);
    if (abierto) {
      this.pendiente = true;
      this.log(`Inicio auto (simular): ${pistola} repetiría (intento ${nuevo.intentos}/${MAX_INTENTOS})`);
    } else {
      this.sucio = true;
      this.resumen.decididas++;
      this.log(`Inicio auto (simular): ${pistola} habría iniciado a las ${hora(ahora)} (intento 1/${MAX_INTENTOS})`);
    }
    return null;
  }

  /// Modo activo: un solo pedido por pasada, primero la que lleva menos intentos y luego la que más espera. Si la
  /// primera no se puede pedir por algo suyo, se prueba la siguiente.
  async #pedirUno(listas, paso, ahora) {
    listas.sort((a, b) => a.intentos - b.intentos || a.espera - b.espera);
    const primera = listas[0].nuevo.pistola;
    if (!paso.enviar) return this.#motivo(primera, 'fin de la corrida: se pide en la siguiente');
    if (!this.escuchando) return this.#motivo(primera, this.sinAtender ?? 'el robot no escucha las órdenes (falló al partir)');
    if (ahora < this.pausaPedidos) return this.#motivo(primera, this.motivoPausa);
    for (const x of listas) {
      if (!this.casos || (await this.#pedir(x, paso, ahora))) return;
    }
  }

  /// El intento se guarda junto con el pedido; lo que no quedó guardado no se manda. true = no probar con otra.
  async #pedir({ abierto, nuevo, releer }, paso, ahora) {
    const { pistola } = nuevo;
    if (abierto?.fin) return false;
    const cambio = await releer();
    if (cambio) {
      this.#motivo(pistola, cambio);
      return false;
    }
    const lista = (abierto ? this.casos.map((c) => (c === abierto ? nuevo : c)) : [...this.casos, nuevo]).slice(-MAX_CASOS);
    const vencida = () => paso.vencida || this.ahora() - paso.vivoLeido > VIVO_FRESCO_MS;
    if (vencida()) return true;
    let r;
    try {
      r = await this.pedirInicio({ caso: nuevo, anterior: abierto ?? null, casos: lista, vencida });
    } catch (e) {
      this.casos = null; // no se sabe si quedó guardado: se relee antes de volver a decidir
      this.#motivo(pistola, `no se pudo pedir (${codigo(e)})`);
      return true;
    }
    if (r.ok) {
      this.casos = lista;
      this.sucio = false;
      this.pendiente = false;
      this.motivos.delete(pistola);
      if (!abierto) this.resumen.decididas++;
      this.log(`Inicio auto (activo): ${pistola} pidió iniciar a las ${hora(ahora)} (intento ${nuevo.intentos}/${MAX_INTENTOS})`);
      return true;
    }
    this.#motivo(r.tope?.pistola ?? pistola, r.no);
    if (r.recargar) this.casos = null;
    if (r.tope) this.#devolver(r.tope);
    if (r.cerrar && abierto) {
      if (r.cerrar === DETENIDA) this.#cerrar(abierto, r.cerrar, ahora);
      else await this.#dejar(abierto, r.cerrar, ahora);
      return false;
    }
    if (r.sinEscucha) {
      this.escuchando = false; // la escucha de órdenes murió: no se gastan más intentos en esta corrida
      this.sinAtender = r.no;
    }
    if (r.no === TURNO_CAMBIO || r.no === ACTIVACION_VIEJA) this.turno = null;
    const pausa = r.no === ORDENES_APAGADAS ? PAUSA_APAGADO_MS : r.no === TOPE || r.no === CUPO ? PAUSA_TOPE_MS : 0;
    if (pausa) [this.pausaPedidos, this.motivoPausa] = [ahora + pausa, r.no];
    return r.general !== false;
  }

  /// La orden fue rechazada por 'tope': ese intento no se gasta.
  #devolver({ pistola, fecha }) {
    const c = this.#delModo().find((x) => !x.fin && x.pistola === pistola);
    if (!c) return;
    c.intentos--;
    c.devuelto = fecha;
    this.sucio = true;
  }

  /// Un caso real que deja de insistir sin haber partido: se cierra y se avisa.
  async #dejar(c, motivo, ahora) {
    this.#cerrar(c, motivo, ahora);
    await this.#avisar(c.pistola, c.turno, motivo);
  }

  async #avisar(pistola, turno, motivo = null) {
    try {
      await this.avisar({ pistola, turno, motivo });
    } catch (e) {
      this.log(`Inicio auto: no se pudo dejar el aviso (${codigo(e)})`);
    }
  }

  #cerrar(c, resultado, ahora) {
    c.fin = ahora;
    c.resultado = resultado;
    c.minutos = Math.round((ahora - c.decidido) / 60000);
    this.sucio = true;
    if (resultado === 'partió') this.resumen.partieron++;
    if (resultado === 'agotado') this.resumen.agotadas++;
    this.log(`Inicio auto (${c.modo ?? 'simular'}): ${c.pistola} ${resultado} (${c.minutos} min después de decidir, ${c.intentos} intentos)`);
  }

  /// El motivo de un "no" se escribe solo cuando cambia.
  #motivo(pistola, texto) {
    if (this.motivos.get(pistola) === texto) return;
    this.motivos.set(pistola, texto);
    this.log(`Inicio auto: ${pistola} no: ${texto}`);
  }

  async #guardar(forzar = false) {
    if (!this.casos || !(this.sucio || forzar)) return;
    this.casos = this.casos.slice(-MAX_CASOS);
    try {
      await this.guardarCasos(this.casos);
      this.sucio = false;
      this.pendiente = false;
    } catch (e) {
      this.log(`Inicio auto: no se pudo guardar (${codigo(e)})`); // se reintenta en la pasada siguiente
    }
  }
}

const marcaServidor = async () => (await import('firebase-admin/firestore')).FieldValue.serverTimestamp();

/// Deja el pedido de inicio en robot/pedidoDhemax (misma forma que la app, lib/data/orden_cargador.dart) en UNA
/// transacción que relee todo lo que permite mandar y guarda el intento y la actividad. Devuelve { ok: true } o
/// { no, cerrar?, recargar? }.
export function pedirInicioFirestore(db, { marca = null, ahora = Date.now } = {}) {
  const confirmadas = new Map(); // fecha del pedido → cuándo se vio `confirmado: true` sin `sgdc`
  return async ({ caso, anterior, casos, vencida }) => {
    const fecha = marca ? marca() : await marcaServidor();
    const { pistola, ppu, turno } = caso;
    const refPedido = db.doc('robot/pedidoDhemax');
    const refCasos = db.doc('privado/inicioAuto');
    if (vencida()) return { no: 'pasada vencida' };
    return db.runTransaction(async (tx) => {
      const leer = async (ref) => (await tx.get(ref)).data();
      const [cfg, ordenes, pedido, guardado, topes, app] = await Promise.all([
        leer(db.doc('config/inicioAuto')), leer(db.doc('config/dhemaxComandos')), leer(refPedido), leer(refCasos),
        leer(db.doc('privado/dhemaxTopes')),
        turnoManual({ doc: (ruta) => ({ get: () => tx.get(db.doc(ruta)) }) }),
      ]);
      if (modoDe(cfg) !== 'activo' || !pistolasDe(cfg).has(pistola)) return { no: 'inicio automático apagado para la pistola' };
      if (cfg.turno !== turno) return { no: 'activación de otro turno' };
      if (!app.manual || `${app.dia}_${app.turno}` !== turno) return { no: TURNO_CAMBIO };
      if (activacionVieja(cfg, app.desdeMs)) return { no: ACTIVACION_VIEJA };
      if (ordenes?.activo !== true) return { no: ORDENES_APAGADAS };

      const t = ahora();
      const pedidoEn = aMs(pedido?.fecha) ?? 0;
      if (pedido?.por === 'robot' && pedido.estado === 'pendiente' && t - pedidoEn >= PEDIDO_EN_CURSO_MS) {
        return { no: 'nadie atendió la orden anterior: no se pide más en esta corrida', sinEscucha: true };
      }
      if (pedido?.pistola === pistola && pedido.accion === 'iniciar' && pedido.por !== 'robot' && t - pedidoEn < MANUAL_RECIENTE_MS) {
        return { no: 'orden manual reciente', general: false };
      }
      if (['pendiente', 'enviando'].includes(pedido?.estado) && t - pedidoEn < PEDIDO_EN_CURSO_MS) return { no: 'hay una orden en curso' };
      if (['pendiente', 'enviando'].includes(pedido?.estado) && pedido.accion === 'detener') return { no: 'hay un detener sin atender' };
      // Rechazo por tope de una orden nuestra, antes de que otro pedido la pise.
      const rechazada = pedido?.por === 'robot' && pedido.estado === 'rechazado' && pedido.respuesta === 'tope' && casos.some((c) => {
        if (c.modo !== 'activo' || c.fin || c.pistola !== pedido.pistola || c.devuelto === pedidoEn) return false;
        const ultimo = c.pistola === pistola ? anterior?.ultimoIntento : c.ultimoIntento; // el de esta pistola ya viene contado
        return Math.abs((ultimo ?? 0) - pedidoEn) < 60000;
      });
      if (rechazada) return { no: TOPE, tope: { pistola: pedido.pistola, fecha: pedidoEn } };
      const enviada = aMs(pedido?.en) ?? pedidoEn;
      if (pedido?.estado === 'ok' && pedido.confirmado === undefined && t - enviada < CONFIRMAR_MS) {
        return { no: 'esperando confirmar una orden' };
      }
      if (pedido?.estado === 'ok' && pedido.accion === 'iniciar' && pedido.confirmado === true && pedido.sgdc === undefined &&
        pedido.ppuFuente !== 'sin' && pedido.pistola !== pistola && t - enviada < SGDC_VIGENTE_MS) {
        if (!confirmadas.has(pedidoEn)) confirmadas.set(pedidoEn, t);
        if (t - confirmadas.get(pedidoEn) < SGDC_ESPERA_MS) return { no: 'esperando la sincronización de otra orden' };
      }
      if ((topes?.recientes ?? []).filter((x) => t - x < 3600000).length >= CUPO_ROBOT_HORA) return { no: CUPO };
      // Una detención de esta pistola vale aunque otro pedido ya la haya pisado: dhemax_comandos la anota en los topes.
      const desde = anterior ? anterior.decidido - 60000 : t - DETENIDA_MS;
      const detenida = Math.max(
        pedido?.pistola === pistola && pedido.accion === 'detener' ? pedidoEn : 0,
        topes?.detener?.porPistola?.[pistola] ?? 0, topes?.detenidas?.[pistola] ?? 0);
      if (detenida >= desde) return { no: 'una persona la detuvo hace poco', cerrar: DETENIDA, general: false };
      if (pedido?.pistola === pistola) {
        if (anterior && pedido.por === 'robot' && pedido.ppu === ppu && pedido.estado === 'rechazado' &&
          pedido.respuesta === 'apagado' && pedidoEn >= desde) {
          return { no: 'orden rechazada', cerrar: `orden rechazada (${pedido.respuesta})`, general: false };
        }
      }
      // Si el registro ya tiene ese intento, la memoria está atrasada: no se cuenta dos veces.
      const ya = (guardado?.casos ?? []).some((c) => c.modo === 'activo' && !c.fin && c.pistola === pistola && c.ppu === ppu &&
        c.turno === turno && c.intentos >= caso.intentos);
      if (ya) return { no: 'el registro tiene más intentos', recargar: true };
      if (vencida()) return { no: 'pasada vencida' };

      tx.set(refCasos, { casos, actualizado: fecha });
      tx.set(refPedido, {
        accion: 'iniciar', pistola, ppu, ppuFuente: 'sgdc', fecha, por: 'robot', porNombre: 'Inicio automático', estado: 'pendiente',
      });
      tx.set(db.collection('actividad').doc(), {
        fecha, uid: 'robot', nombre: 'Inicio automático', tipo: 'Cargador',
        detalle: `Pidió iniciar carga · ${pistola} · intento ${caso.intentos}/${MAX_INTENTOS}`, ppu,
      });
      return { ok: true };
    });
  };
}

/// Aviso en ERRORES cuando deja de insistir: agotado u otro [motivo] (uno por pistola y turno; mismo formato que anotarError). Sin patente.
export function avisarFirestore(db, { marca = null } = {}) {
  return async ({ pistola, turno, motivo = null }) => {
    const { FieldValue } = await import('firebase-admin/firestore');
    await db.collection('errores').doc(`inicio_auto_${pistola}_${turno}`).set({
      origen: 'robot Dhemax', donde: 'GitHub Actions · sgdc-robot',
      mensaje: `${pistola}: ${motivo ?? `${MAX_INTENTOS} intentos y la carga no partió`}. Revisa el cargador`,
      stack: '', plataforma: 'GitHub', ultima: marca ? marca() : FieldValue.serverTimestamp(), ultimoUsuario: 'robot',
      usuarios: FieldValue.arrayUnion('robot'), veces: FieldValue.increment(1), resuelto: false,
    }, { merge: true });
  };
}

/// Las lecturas y escrituras reales. RTDB se abre recién al leer el patio (con el modo apagado, nunca).
export function dependenciasFirestore(db) {
  const ref = () => db.doc('privado/inicioAuto');
  return {
    pedirInicio: pedirInicioFirestore(db),
    avisar: avisarFirestore(db),
    leerModo: async () => (await db.doc('config/inicioAuto').get()).data(),
    leerCasos: async () => (await ref().get()).data()?.casos ?? [],
    guardarCasos: async (casos) => {
      const { FieldValue } = await import('firebase-admin/firestore');
      await ref().set({ casos, actualizado: FieldValue.serverTimestamp() });
    },
    // Solo las pistolas y la hora de /patio (no los buses).
    leerPatio: async () => {
      const admin = (await import('firebase-admin')).default;
      const rtdb = admin.database();
      let timer;
      const limite = new Promise((_, no) => {
        timer = setTimeout(() => no(Object.assign(new Error('RTDB sin respuesta'), { code: 'rtdb-tiempo' })), RTDB_TOPE_MS);
      });
      try {
        const [p, a] = await Promise.race([
          Promise.all([rtdb.ref('patio/pistolas').get(), rtdb.ref('patio/actualizado').get()]),
          limite,
        ]);
        return { pistolas: p.val() ?? {}, actualizado: a.val() };
      } finally {
        clearTimeout(timer);
      }
    },
    leerBus: async (ppu) => (await db.doc(`semaforoch/${ppu}`).get()).data() ?? null,
    leerConexiones: async () => (await db.doc('privado/inicioAutoPistolas').get()).data() ?? null,
    guardarConexiones: async (c) => { await db.doc('privado/inicioAutoPistolas').set(c); },
    // Turno iniciado a mano y el último cierre o limpieza (lo anotado antes no cuenta).
    leerTurno: async () => {
      const m = await turnoManual(db);
      const turno = m.manual && m.turno ? `${m.dia}_${m.turno}` : null;
      const cierre = turno ? await ultimoCierre(db) : null;
      return { turno, cierreMs: cierre?.getTime() ?? null, desdeMs: m.desdeMs ?? null };
    },
  };
}
