// Inicio automático de cargas (tasks/plan-inicio-automatico.md): inicia la carga de un bus reservado en el patio y
// conectado al cargador (Preparing). Lo corre dhemax_sync.mjs (loop en vivo). Config config/inicioAuto:
//   { modo: 'apagado' | 'simular' | 'activo', pistolas: ['B7-L'], turno: 'AAAAMMDD_AM|PM', espera: 0|90|95|97 }
//   (sin documento = apagado; sin `espera` válida = 95 de noche y 0 de día)
// - simular: solo anota qué carga habría iniciado.
// - activo: solo las `pistolas` de la lista y solo si `turno` es el turno iniciado. NO tiene cliente de órdenes (no importa
//   ninguno): guarda el intento y los topes en UNA transacción y recién entonces llama a `mandar` (lo inyecta dhemax_sync:
//   iniciarDelRobot de dhemax_comandos, que revisa el vivo, manda y registra). No usa robot/pedidoDhemax: ese documento
//   queda solo para las personas.
// El primer pedido exige patio `reservado`; los siguientes aceptan `cargando` mientras el cargador siga en Preparing.
// Bus enchufado = Preparing (comprobado el 25-12).
// Insiste cada 30 s en cada pistola (sin esperar confirmación ni a las otras; máx. 6 órdenes en vuelo) hasta 10 veces por
// bus, pistola y turno. Deja de insistir apenas algo indica que partió: Charging o SuspendedEV/EVSE en el vivo, o una
// transacción nueva en el informe. Con menos de 0,5 kWh pausa 3 min y, si sigue sin cargar, cierra y avisa (B1). Cupo propio: 60 órdenes por hora y
// 1 por pistola cada 30 s (privado/dhemaxTopes.robot); no gasta el de las personas. Agotado = 3 min sin partir tras la última.
// Finishing sin haber cargado: cierra, avisa "desconecta y vuelve a conectar" y reintenta si la ve Available y reenchufada.
// Partió: publica { pistola, ppu, turno, desde, en, activa } en privado/inicioAutoSgdc; marquesinas_sync deja el SGDC
// cargando (marquesinas_sincronizar.mjs, Resincronizador). `activa: false` si Dhemax deja de verla cargando.
// La persona va primero: no pide si hay una orden suya en curso o reciente (3 min) en esa pistola, ni si la detuvo, ni si
// hay una orden de la app sin atender hace 2 min (escucha caída).
// No se inicia si en esta conexión ya hubo una carga (informe Dhemax desde que se enchufó, o pistola vista en
// Charging/Suspended/Finishing sin pasar por Available), ni en activo sin hora de enchufe o sin escuchar las órdenes.
// En activo además: `en` del config tiene que ser posterior al inicio del turno en curso (un turno cerrado y vuelto a
// iniciar obliga a activar de nuevo); una pistola ya enchufada al partir la corrida, sin dato reciente de la anterior
// (privado/inicioAutoPistolas), espera a verse Available; y una detención anotada en privado/dhemaxTopes vale aunque otro
// pedido la haya pisado.
// Un bus que ya partió en el turno no se vuelve a iniciar (salvo CORTE o FALLA_CARGADOR). Si un caso deja de insistir sin
// partir (agotado, Finishing, carga en la conexión) deja un aviso en `errores`.
// Registro: privado/inicioAuto { casos: [{ modo, pistola, ppu, turno, reservadaVista, decidido, intentos, ultimoIntento,
// fin, resultado, minutos, liberada?, sgdc? }] }. El log es público: nunca patentes, nombres ni mensajes de error crudos.
// Con `espera` 90, 95 o 97 (27-12, turno_cargador.mjs), en los dos turnos, L y R de un número cargan de a una (comparten
// cargador): la segunda espera ese % comprobado de su compañera o que quede libre; si las dos esperan parte la de mayor %.
// No se espera si con eso se pasa de las 06:00 (PM, meta 97) o de las 17:30 (AM, meta 95). Compañera averiada o fuera de
// servicio 5 min = libre. Dato pegado o sin conexión 15 min: un aviso. % anotado; si falta, SoC de digicar/flota (1
// lectura, solo con una espera o un empate). Con `espera` 0 se inicia todo. Las órdenes manuales no cambian.
// Pruebas: cd tools && node --test inicio_auto.test.mjs

import { turnoManual, ultimoCierre } from './auto_correccion.mjs';
import { PISTOLAS } from './dhemax_cruce.mjs';
import { sinCargaVieja } from './cuadra.mjs';
import { recorteSeguro } from './log_seguro.mjs';
import {
  HistorialCargador, cargandoYa, cargasDesde, companera, conEnergia, esUrgente, esperaDe, prioridad,
  ESPERAS, HOLGURA_ENCHUFE_MS, SUSPENDIDA,
} from './turno_cargador.mjs';

export const MAX_CASOS = 200;
export const MAX_INTENTOS = 10;
const PATIO_MAX_MS = 6 * 60000; // el robot del patio escribe al cambiar y un control cada 5 min
const VIVO_FRESCO_MS = 90000; // estado en vivo del cargador
const SEGUIDAS_MS = 3 * 60000; // la pasada anterior cuenta como "seguida" hasta esto
const ENTRE_INTENTOS_MS = { simular: 55000, activo: 30000 }; // lo mínimo por pistola
const VIVO_TRAS_PEDIDO_MS = 20000; // antes de repetir: el cargador se leyó al menos esto después del último pedido
const PEDIDO_EN_CURSO_MS = 2 * 60000; // orden de la app pendiente/enviando: en curso hasta esto
const GRACIA_MS = 3 * 60000; // tras la última orden todavía puede partir
const PARTIDA_MS = 10 * 60000; // lo que dura el aviso de "partió" para la sincronización en SGDC
export const MAX_EN_VUELO = 6; // órdenes mandadas y sin respuesta a la vez
export const CUPO_ROBOT_HORA = 60; // cupo propio del robot (las 20/h de las personas son aparte)
const PAUSA_CUPO_MS = 60000;
const PATIO_REINTENTO_MS = 5.5 * 60000; // con el patio más viejo que esto no se repiten órdenes
const PAUSA_DHEMAX_MS = 3 * 60000; // 429, 5xx o acceso rechazado en una orden del robot
const HOLGURA_ORDEN_MS = 30000; // una transacción desde poco antes de la primera orden es de ella
const INICIO_SIN_ENERGIA = 'hubo un inicio sin energía (pudo detenerse en el cargador)';
const PAUSA_APAGADO_MS = 5 * 60000; // órdenes apagadas: no repetir la transacción en cada pasada (ahorra lecturas)
const ESPERA_ENVIOS_MS = 35000; // al terminar la corrida: la orden tiene 30 s de espera
const DETENIDA_MS = 10 * 60000; // detener de una persona: no se inicia esa pistola por este rato
const MODO_CADA_MS = 5 * 60000; // se enciende desde la Grilla de la app (el doc trae además por/porNombre/en: se ignoran)
const TURNO_CACHE_MS = 5 * 60000;
const BUS_CACHE_MS = 3 * 60000;
const BUS_ESPERA_CACHE_MS = 15 * 60000; // bus de una pistola en espera, o leído solo por su %
const TOPE_PASADA_MS = 15000;
const RTDB_TOPE_MS = 10000;
const SOC_CACHE_MS = 10 * 60000; // digicar/flota leído para el SoC
const SOC_VIGENTE_MS = 12 * 60 * 60000; // uno con fecha más vieja no dice cuánto tiene ahora
const PCT_DUDOSO = 96; // un % inicial anotado desde aquí puede ser el falso de los primeros segundos
const SIN_CONEXION_MS = 15 * 60000; // compañera sin conexión con la otra esperando: aviso
const AVISO_REINTENTO_MS = 5 * 60000; // aviso de una sola vez que no se pudo escribir
const ORDENES_APAGADAS = 'órdenes a los cargadores apagadas';
const TURNO_CAMBIO = 'el turno cambió';
const MANUAL_RECIENTE_MS = 3 * 60000; // iniciar de una persona en la misma pistola: no se pisa
const YA_CARGO = 'ya hubo una carga en esta conexión';
const DETENIDA = 'detenida por una persona';
const ACTIVACION_VIEJA = 'activación anterior a este inicio de turno';
const SIN_HISTORIAL = 'enchufada desde antes de esta corrida: se espera verla libre';
// Lo guardado de las pistolas (privado/inicioAutoPistolas) sirve a la corrida siguiente solo si es así de reciente.
const GUARDADO_VIGENTE_MS = 10 * 60000;
const CUPO = 'cupo del robot por hora agotado';
const CAMBIO_RESERVA = 'cambió la reserva';
const SIN_CARGAR = 'terminó sin cargar';
const FALTA_VER = 'falta verlo en 2 pasadas seguidas';
const PATENTE = /^[A-Z0-9]{5,7}$/;
const OCUPADA = new Set(['reservado', 'cargando', 'ocupado']);
const CON_INCIDENCIA = new Set(['CORTE', 'FALLA_CARGADOR']); // permiten una segunda carga en el turno
const PREPARING = /^preparing$/i;
const CHARGING = /^charging$/i;

export const modoDe = (doc) => (['simular', 'activo'].includes(doc?.modo) ? doc.modo : 'apagado');

/// Pistolas habilitadas para el modo activo. Vacía, ausente o con algo que no sea una de las 26 = ninguna.
export function pistolasDe(cfg) {
  const l = cfg?.pistolas;
  return new Set(Array.isArray(l) && l.every((p) => PISTOLAS.has(p)) ? l : []);
}

/// La opción para el log. Sin turno en el config y sin valor válido, depende del turno en curso.
function textoEspera(cfg) {
  if (!ESPERAS.includes(cfg?.espera) && !cfg?.turno) return 'espera 95 % de noche, inicia todo de día';
  const e = esperaDe(cfg, cfg.turno);
  return e ? `espera ${e} %` : 'inicia todo';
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
  if (previo?.ppu !== p.ppu || ahora - previo.visto > SEGUIDAS_MS) return FALTA_VER;
  return null;
}

/// Encendido antes de que se iniciara el turno en curso (o sin hora). Ambas horas son del servidor: sin tolerancia.
const activacionVieja = (cfg, desdeMs) => desdeMs == null || !(aMs(cfg?.en) >= desdeMs);

/// ¿Ya cargó con este enchufe? [cargas] = informe Dhemax ({ tr: { p, ini } }); [desde] = cuándo se enchufó (ms).
const huboCarga = (cargas, pistola, desde) => desde != null && cargasDesde(cargas, pistola, desde).some(conEnergia);
/// Transacción de nuestra orden que ya terminó sin energía. El informe no trae motivo de término: no se distingue un
/// inicio fallido de una detención en el cargador, así que se deja de insistir.
const terminadaSinEnergia = (x, caso, ahora) =>
  x.ini >= caso.decidido - HOLGURA_ORDEN_MS && !conEnergia(x) && ahora - (x.fin ?? x.ini) >= GRACIA_MS;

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
/// leerConexiones / guardarConexiones ({ visto, libres: [pistola], enchufadas: { pistola: { desde, usada } } }),
/// leerDigicar ({ ppu: { soc, fecha } }).
export class SimuladorInicio {
  constructor({
    leerModo, leerCasos, guardarCasos, leerPatio, leerBus, leerTurno, pedirInicio, avisar, escuchando = true,
    leerConexiones, guardarConexiones, mandar, avisarPartida, leerDigicar, resolverAviso,
    ahora = Date.now, log = console.log, topeMs = TOPE_PASADA_MS,
  }) {
    Object.assign(this, { leerModo, leerCasos, guardarCasos, leerPatio, leerBus, leerTurno, pedirInicio, avisar, escuchando, ahora, log, topeMs });
    Object.assign(this, { leerConexiones, guardarConexiones, mandar, avisarPartida, leerDigicar, resolverAviso });
    this.historial = new HistorialCargador(); // % y estados vistos en esta corrida (para la compañera)
    this.socs = null; // { buses: digicar/flota.buses, leido }: 1 lectura sirve para todos
    this.avisados = new Map(); // tipo|pistola|turno → { hecho, intento }: avisos de una sola vez
    this.sinConexion = new Map(); // pistola → { desde, visto }: compañera sin conexión con la otra esperando
    this.enVuelo = new Map(); // pistola → orden mandada y sin respuesta
    this.prisa = false; // hay algo por confirmar o insistiendo: dhemax_sync lee el vivo más seguido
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

  /// Fin de la corrida: espera las órdenes en vuelo, guarda lo pendiente y escribe el resumen.
  async terminar() {
    let timer;
    if (this.enVuelo.size) {
      await Promise.race([
        Promise.allSettled([...this.enVuelo.values()]),
        new Promise((ok) => { timer = setTimeout(ok, ESPERA_ENVIOS_MS); }),
      ]);
      clearTimeout(timer);
    }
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
    this.prisa = false;
    if (this.modo === 'apagado') {
      this.vistas.clear();
      // Apagado a mitad de corrida: igual se avisa al patio que una carga publicada dejó de estar.
      if (this.casos && vivoLeido != null && ahora - vivoLeido <= VIVO_FRESCO_MS) {
        await this.#publicarPartidas(vivo, ahora, false);
        await this.#guardar();
      }
      return;
    }
    if (vivoLeido == null || ahora - vivoLeido > VIVO_FRESCO_MS) return;
    this.casos ??= await this.leerCasos(); // si falla, no se decide sin historial
    if (this.modo === 'activo' && !this.restaurado) await this.#restaurar(ahora);
    for (const v of Object.values(vivo)) cuenta(this.resumen.todas, recorteSeguro(v?.estado ?? 'sin estado', 20));
    const { sinCargar, aparecidas } = this.#seguirAbiertos(paso, ahora);
    if (this.modo === 'activo') {
      await this.#resolverAparecidas(aparecidas, ahora);
      for (const [c, motivo] of sinCargar) {
        await this.#avisar(c.pistola, c.turno, `${motivo}: desconecta, espera un minuto y vuelve a conectar`);
      }
      await this.#publicarPartidas(vivo, ahora);
    }
    const faltaVer = new Set();
    paso.faltaVer = faltaVer;
    if (Object.keys(vivo).some((n) => this.#mira(n) && enPreparing(vivo[n]))) await this.#decidir(paso);
    else this.vistas.clear();
    await this.#guardar();
    await this.#guardarConex();
    this.prisa = this.modo === 'activo' && this.escuchando && (faltaVer.size > 0 || this.enVuelo.size > 0 ||
      this.#delModo().some((c) => !c.fin && ahora - c.ultimoIntento < GRACIA_MS));
  }

  /// Sigue cada pistola: cuáles se vieron cargando o terminando y desde cuándo está la conexión de las enchufadas.
  /// Un cargador sin conexión no cambia nada.
  #observar(vivo, vivoLeido, ahora) {
    if (vivoLeido == null || ahora - vivoLeido > VIVO_FRESCO_MS) return;
    this.visto = vivoLeido;
    this.historial.observar(vivo, vivoLeido);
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
    const antes = `${this.modo} ${[...pistolasDe(this.cfg)]} ${textoEspera(this.cfg)}`;
    this.cfg = cfg;
    this.modo = modoDe(cfg);
    if (this.modo !== 'apagado') this.encendido = this.modo;
    if (`${this.modo} ${[...pistolasDe(cfg)]} ${textoEspera(cfg)}` === antes) return;
    this.vistas.clear();
    this.motivos.clear();
    const lista = this.modo === 'activo' ? ` · pistolas: ${[...pistolasDe(cfg)].join(', ') || 'ninguna'}` : '';
    const opcion = this.modo === 'apagado' ? '' : ` · ${textoEspera(cfg)}`;
    this.log(`Inicio auto: modo ${this.modo}${opcion}${lista}`);
  }

  /// Los casos del modo actual (los simulados y los reales no se mezclan).
  #delModo() {
    return this.casos.filter((c) => (c.modo ?? 'simular') === this.modo);
  }

  /// Casos abiertos según el cargador y el informe (no lee nada). Devuelve { sinCargar: [[caso, motivo]],
  /// aparecidas: [caso agotado cuya carga apareció después] }.
  #seguirAbiertos({ vivo, cargas }, ahora) {
    const sinCargar = [];
    const aparecidas = [];
    const casos = this.#delModo();
    for (const c of casos) {
      const v = vivo[c.pistola];
      if (c.fin) {
        // La reserva cambió justo antes de que el cargador mostrara la carga de nuestra orden.
        if (c.resultado === CAMBIO_RESERVA && ahora - c.ultimoIntento < GRACIA_MS && cargandoYa(v) &&
          !casos.some((x) => !x.fin && x.pistola === c.pistola)) {
          c.perdida = true; // el patio espera verla libre dos veces antes de reservar
          this.#cerrar(c, 'partió', ahora);
        }
        if (this.#aparecio(c, v, cargas, casos)) aparecidas.push(c);
        continue;
      }
      const estado = v?.estado ?? '';
      const nuevas = cargasDesde(cargas, c.pistola, c.decidido);
      if (cargandoYa(v) || nuevas.some(conEnergia)) this.#cerrar(c, 'partió', ahora);
      else if (v?.conectado !== true) continue; // sin dato: se espera
      else if (PREPARING.test(estado) || /^finishing$/i.test(estado)) {
        const sinEnergia = nuevas.some((x) => terminadaSinEnergia(x, c, ahora));
        if (PREPARING.test(estado) && !sinEnergia) continue; // todavía no
        this.#cerrar(c, SIN_CARGAR, ahora);
        sinCargar.push([c, sinEnergia ? INICIO_SIN_ENERGIA : SIN_CARGAR]);
      } else this.#cerrar(c, /^available$/i.test(estado) ? 'desenchufado' : `pasó a ${recorteSeguro(estado || 'sin estado', 20)}`, ahora);
    }
    return { sinCargar, aparecidas };
  }

  /// ¿Un caso agotado resultó estar cargando? (el vivo de Dhemax puede ir atrasado, 29-12). Solo si es la misma
  /// conexión: si se la vio Available después de decidir, puede ser otro bus.
  #aparecio(c, v, cargas, casos) {
    if (this.modo !== 'activo' || c.resultado !== 'agotado' || c.aparecio) return false;
    const conex = this.conex.get(c.pistola);
    if (!conex?.conocida || !(conex.desde <= c.decidido)) return false;
    const turno = this.turno?.dato?.turno; // el último leído: aquí no se lee
    if (turno && turno !== c.turno) return false;
    if (casos.some((x) => x !== c && x.pistola === c.pistola && (!x.fin || x.decidido > c.decidido))) return false;
    return cargandoYa(v) || cargasDesde(cargas, c.pistola, c.decidido).some(conEnergia);
  }

  /// Cierra el aviso de "intentos y la carga no partió". No cambia el resultado del caso; si la escritura falla,
  /// no se marca y se reintenta en la pasada siguiente.
  async #resolverAparecidas(casos, ahora) {
    if (!this.resolverAviso) return;
    for (const c of casos) {
      try {
        await this.resolverAviso({ pistola: c.pistola, turno: c.turno });
      } catch (e) {
        this.log(`Inicio auto: no se pudo resolver el aviso (${codigo(e)})`);
        continue;
      }
      c.aparecio = ahora;
      this.sucio = true;
      this.log(`Inicio auto (activo): ${c.pistola} apareció cargando después de agotar los intentos; aviso resuelto`);
    }
  }

  /// Cargas partidas hace poco: se publican para que el robot del patio deje el SGDC cargando (y si dejan de cargar).
  async #publicarPartidas(vivo, ahora, encendido = true) {
    for (const c of this.casos.filter((x) => x.modo === 'activo')) {
      if (c.resultado !== 'partió' || ahora - c.fin >= PARTIDA_MS) continue;
      const v = vivo[c.pistola];
      if (v?.conectado !== true) continue;
      const activa = cargandoYa(v);
      if (activa === (c.sgdc === true) || (activa && !encendido)) continue;
      try {
        const perdida = !!(c.perdida || c.liberada);
        await this.avisarPartida({ pistola: c.pistola, ppu: c.ppu, turno: c.turno, desde: c.decidido, en: c.fin, activa, perdida });
        c.sgdc = activa;
        this.sucio = true;
      } catch (e) {
        this.log(`Inicio auto: no se pudo publicar la carga partida (${codigo(e)})`); // se reintenta en la pasada siguiente
      }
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
      if (!c.fin) this.#cerrar(c, CAMBIO_RESERVA, ahora);
      c.liberada = true;
    }
    const nombres = new Set([
      ...Object.keys(patio).filter((n) => patio[n]?.estado === 'reservado'),
      ...Object.keys(vivo).filter((n) => enPreparing(vivo[n])),
    ].filter((n) => this.#mira(n)));
    for (const n of this.motivos.keys()) if (!nombres.has(n)) this.motivos.delete(n);
    const vistas = new Map();
    const listas = []; // las que podrían pedir (o anotar) en esta pasada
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
      if (no === FALTA_VER) paso.faltaVer.add(pistola);
      if (no) this.#motivo(pistola, no);
      else if (listas.length === antes) this.motivos.delete(pistola);
    }
    this.vistas = vistas;
    if (!listas.length || !this.casos) return;
    const turnadas = await this.#porCargador(listas, paso, patio, ahora);
    if (this.modo !== 'activo') for (const x of turnadas) this.#anotarSimulado(x, ahora);
    else if (turnadas.length) await this.#pedirListas(turnadas, paso, ahora);
  }

  /// Con la opción de espera: L y R comparten cargador y cargan de a una. Deja las que pueden partir ya; `urgente` = no respeta
  /// la espera (límite del turno); `detras` = sale solo si su compañera, que va primero, no pudo.
  async #porCargador(listas, paso, patio, ahora) {
    const { turno, cierreMs = null } = this.turno.dato;
    const elegida = esperaDe(this.cfg, turno);
    for (const x of listas) x.opcion = elegida; // la transacción comprueba que sigue siendo esa
    if (!elegida) return listas;
    const pct = (pistola) => this.#pct(patio[pistola]?.ppu, cierreMs, ahora);
    const propio = (pistola) => this.#pct(patio[pistola]?.ppu, cierreMs, ahora, true);
    const esperas = new Map(); // pistola → motivo
    for (const x of listas) {
      const e = this.#esperaCompanera(x, elegida, paso, ahora);
      if (e) esperas.set(x.pistola, e);
    }
    for (const x of listas) {
      const otra = listas.find((y) => y.pistola === companera(x.pistola));
      if (!otra || esperas.has(x.pistola) || esperas.has(otra.pistola) || x.detras || otra.detras) continue;
      const datos = async (y) => ({
        pistola: y.pistola, abierto: y.abierto, pct: await propio(y.pistola),
        desde: paso.enchufadas?.[y.pistola]?.desde ?? this.conex.get(y.pistola)?.desde ?? null,
      });
      const [primera, segunda] = prioridad(await datos(x), await datos(otra)) < 0 ? [x, otra] : [otra, x];
      segunda.detras = primera.pistola;
    }
    const pasan = [];
    for (const x of listas) {
      const espera = esperas.get(x.pistola) ?? (x.detras ? { texto: `espera: parte primero ${x.detras}` } : null);
      if (!espera) {
        pasan.push(x);
        continue;
      }
      const q = companera(x.pistola);
      const datos = this.#datosCarga(q, paso, ahora);
      const pctCompanera = cargandoYa(paso.vivo[q]) ? this.historial.pctConfiable(q, datos) ?? (await pct(q)) : await pct(q);
      x.urgente = !espera.fija && esUrgente({ ahora, turno, espera: elegida, pctCompanera, pctPropio: await propio(x.pistola) });
      if (x.urgente) pasan.push({ ...x, detras: null });
      else {
        if (espera.pegado) {
          await this.#avisarUnaVez('pegado', q, turno,
            `el % del cargador no cambia hace más de 15 min y ${x.pistola} sigue esperando`, ahora);
        }
        if (espera.fija && this.#sinConexionLarga(q, ahora)) {
          await this.#avisarUnaVez('sinconexion', q, turno,
            `sin conexión hace más de 15 min y ${x.pistola} sigue esperando`, ahora);
        }
        // Detrás de la otra: se intenta solo si aquella no puede (lo decide #pedirListas).
        if (!esperas.has(x.pistola) && this.modo === 'activo') pasan.push(x);
        else this.#motivo(x.pistola, espera.texto);
      }
    }
    return pasan;
  }

  #datosCarga(pistola, paso, ahora) {
    return { cargas: paso.cargas, enchufe: paso.enchufadas?.[pistola]?.desde ?? this.conex.get(pistola)?.desde ?? null, ahora };
  }

  /// Por qué esta pistola no puede partir por su compañera: { texto, fija?, pegado? } o null. `fija` = ni el límite la salta.
  #esperaCompanera(x, elegida, paso, ahora) {
    const q = companera(x.pistola);
    const v = paso.vivo[q];
    if (v?.conectado !== true) return { texto: `espera: ${q} sin conexión`, fija: true };
    this.sinConexion.delete(q);
    const suyo = this.#delModo().find((c) => !c.fin && c.pistola === q);
    if (this.enVuelo.has(q)) return { texto: `espera: orden a ${q} sin respuesta` };
    // Orden reciente o transacción recién registrada: puede estar por partir.
    if (suyo && (ahora - suyo.ultimoIntento < GRACIA_MS ||
      cargasDesde(paso.cargas, q, suyo.decidido).some((c) => ahora - c.ini < GRACIA_MS))) {
      return { texto: `espera: ${q} recién pedida` };
    }
    if (cargandoYa(v)) {
      const datos = this.#datosCarga(q, paso, ahora);
      if (this.historial.suspendidaLarga(q, ahora) || this.historial.comprobado(q, datos, elegida)) return null;
      return { texto: `espera: ${q} cargando`, pegado: this.historial.datoPegado(q, datos) };
    }
    if (this.historial.fueraLarga(q, ahora)) return null; // averiada o fuera de servicio
    if (paso.faltaVer.has(q)) return { texto: `espera: falta ver la reserva de ${q}` };
    if (!this.historial.libre(q)) return { texto: `espera: falta ver libre ${q}` };
    return null;
  }

  /// % de un bus: el inicial anotado en este turno o, si no, el SoC con fecha de digiCAR. null = no se sabe.
  /// [propio] (prioridad y límite del que espera): un anotado de 96 o más no se cree.
  async #pct(ppu, cierreMs, ahora, propio = false) {
    if (!PATENTE.test(ppu ?? '')) return null;
    let e = [...this.buses].filter(([k]) => k.endsWith(`|${ppu}`)).map(([, x]) => x).sort((a, b) => b.leido - a.leido)[0];
    if (!e || ahora - e.leido >= BUS_ESPERA_CACHE_MS) {
      let bus = null;
      try {
        bus = await this.leerBus(ppu);
      } catch (err) {
        this.log(`Inicio auto: no se pudo leer un bus para su % (${codigo(err)})`); // queda desconocido un rato
      }
      e = { bus, leido: ahora };
      this.buses.set(`|${ppu}`, e);
    }
    const anotado = e.bus ? sinCargaVieja(e.bus, cierreMs).pctInicial : null;
    if (anotado != null && !(propio && anotado >= PCT_DUDOSO)) return anotado;
    if ((!this.socs || ahora - this.socs.leido >= SOC_CACHE_MS) && this.leerDigicar) {
      let buses = {};
      try {
        buses = (await this.leerDigicar()) ?? {};
      } catch (err) {
        this.log(`Inicio auto: no se pudo leer digiCAR (${codigo(err)})`);
      }
      this.socs = { buses, leido: ahora };
    }
    const b = this.socs?.buses[ppu];
    const fecha = aMs(b?.fecha);
    return fecha != null && ahora - fecha <= SOC_VIGENTE_MS ? b.soc ?? null : null;
  }

  /// ¿Lleva más de 15 min sin conexión mientras la otra espera? Si se dejó de mirar, la cuenta parte de nuevo.
  #sinConexionLarga(pistola, ahora) {
    let x = this.sinConexion.get(pistola);
    if (!x || ahora - x.visto > SEGUIDAS_MS) this.sinConexion.set(pistola, (x = { desde: ahora }));
    x.visto = ahora;
    return ahora - x.desde > SIN_CONEXION_MS;
  }

  /// Un aviso por tipo, pistola y turno. Si no se pudo escribir se reintenta más tarde.
  async #avisarUnaVez(tipo, pistola, turno, motivo, ahora) {
    const clave = `${tipo}|${pistola}|${turno}`;
    const previo = this.avisados.get(clave);
    if (this.modo !== 'activo' || previo?.hecho || (previo && ahora - previo.intento < AVISO_REINTENTO_MS)) return;
    this.avisados.set(clave, { hecho: await this.#avisar(pistola, turno, motivo, tipo), intento: ahora });
  }

  #anotarSimulado({ abierto, nuevo }, ahora) {
    const { pistola } = nuevo;
    this.motivos.delete(pistola);
    this.casos = (abierto ? this.casos.map((c) => (c === abierto ? nuevo : c)) : [...this.casos, nuevo]).slice(-MAX_CASOS);
    if (abierto) {
      this.pendiente = true;
      this.log(`Inicio auto (simular): ${pistola} repetiría (intento ${nuevo.intentos}/${MAX_INTENTOS})`);
    } else {
      this.sucio = true;
      this.resumen.decididas++;
      this.log(`Inicio auto (simular): ${pistola} habría iniciado a las ${hora(ahora)} (intento 1/${MAX_INTENTOS})`);
    }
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
    // Terminó sin cargar y después se la vio libre: la reconexión se puede intentar de nuevo.
    const reconectada = (c) => c.resultado === SIN_CARGAR && conex?.conocida && conex.desde > c.fin;
    if (!abierto && deEsta.some((c) => c.fin && !c.liberada && c.turno === turno.turno && !reconectada(c))) {
      return 'ya hubo un caso con esta reserva';
    }
    if (this.enVuelo.has(pistola)) return null; // todavía no responde la orden anterior
    if (abierto) {
      const hace = ahora - abierto.ultimoIntento;
      if (previos + abierto.intentos >= MAX_INTENTOS) {
        if (activo && hace < GRACIA_MS) return null;
        if (!activo && hace < ENTRE_INTENTOS_MS.simular) return null;
        this.#cerrar(abierto, 'agotado', ahora);
        if (activo) await this.#avisar(pistola, turno.turno);
        return null;
      }
      if (activo && ahora - datos.patioEn > PATIO_REINTENTO_MS) return 'patio atrasado: no se repite';
      if (hace < ENTRE_INTENTOS_MS[this.modo]) return null;
      if (activo && vivoLeido < abierto.ultimoIntento + VIVO_TRAS_PEDIDO_MS) return null;
      // Transacción casi sin energía recién registrada: puede estar partiendo.
      if (activo && cargasDesde(paso.cargas, pistola, abierto.decidido).some((c) => ahora - c.ini < GRACIA_MS)) return null;
    }

    const clave = `${pistola}|${ppu}`;
    const leer = async () => {
      const e = { bus: await this.leerBus(ppu), leido: ahora };
      this.buses.set(clave, e);
      return e;
    };
    let e = this.buses.get(clave);
    // Esperando a la compañera se relee menos (puede ser toda la noche); antes de pedir se relee igual.
    const vigencia = this.motivos.get(pistola)?.startsWith('espera') ? BUS_ESPERA_CACHE_MS : BUS_CACHE_MS;
    if (!e || ahora - e.leido >= vigencia) e = await leer();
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
    // Antes de pedir un inicio de verdad, el bus sin caché (solo el de la elegida). null = sigue en orden.
    const releer = async () => (e.leido === ahora ? null : evaluarInicio({ ...datos, bus: (await leer()).bus, turno }).no ?? null);
    listas.push({
      pistola, abierto, nuevo, releer, intentos: previos + (abierto?.intentos ?? 0), espera: abierto?.ultimoIntento ?? vista.desde,
    });
    return null;
  }

  /// Modo activo: todas las listas de la pasada, primero las que llevan menos intentos (para el cupo) y luego las que más
  /// esperan; las que van detrás de su compañera o saltan la espera, al final. Cada orden queda guardada antes de salir.
  async #pedirListas(listas, paso, ahora) {
    const orden = (x) => (x.detras ? 2 : x.urgente ? 1 : 0);
    listas.sort((a, b) => orden(a) - orden(b) || a.intentos - b.intentos || a.espera - b.espera);
    const pedidas = new Set();
    const primera = listas[0].nuevo.pistola;
    if (!paso.enviar) return this.#motivo(primera, 'fin de la corrida: se pide en la siguiente');
    if (!this.escuchando || !this.mandar) return this.#motivo(primera, 'el robot no escucha las órdenes (falló al partir)');
    if (ahora < this.pausaPedidos) return this.#motivo(primera, this.motivoPausa);
    for (const x of listas) {
      if (!this.casos || this.enVuelo.size >= MAX_EN_VUELO || this.ahora() < this.pausaPedidos) return;
      if (x.detras && pedidas.has(x.detras)) {
        this.#motivo(x.pistola, `espera: parte primero ${x.detras}`);
        continue;
      }
      if (await this.#pedir(x, paso, ahora)) return;
      if (this.casos?.includes(x.nuevo)) pedidas.add(x.pistola); // quedó guardada y salió la orden
    }
  }

  /// El intento se guarda junto con los topes; lo que no quedó guardado no se manda. true = no probar con las demás.
  async #pedir({ abierto, nuevo, releer, urgente = false, opcion }, paso, ahora) {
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
      r = await this.pedirInicio({ caso: nuevo, anterior: abierto ?? null, casos: lista, vencida, urgente, espera: opcion });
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
      this.#mandar(pistola);
      return false;
    }
    this.#motivo(pistola, r.no);
    if (r.recargar) this.casos = null;
    if (r.releerModo) this.modoLeido = null; // cambiaron la opción: se relee en la pasada siguiente
    if (r.cerrar && abierto) {
      this.#cerrar(abierto, r.cerrar, ahora);
      return false;
    }
    if (r.no === TURNO_CAMBIO || r.no === ACTIVACION_VIEJA) this.turno = null;
    const pausa = r.no === ORDENES_APAGADAS ? PAUSA_APAGADO_MS : r.no === CUPO ? PAUSA_CUPO_MS : 0;
    if (pausa) [this.pausaPedidos, this.motivoPausa] = [ahora + pausa, r.no];
    return r.general !== false;
  }

  /// La orden sale sin frenar la pasada ni a las otras pistolas; mientras no responda no se repite en esa.
  #mandar(pistola) {
    const envio = (async () => this.mandar(pistola))()
      .then((r) => {
        if (!r?.pausa) return;
        this.pausaPedidos = this.ahora() + PAUSA_DHEMAX_MS;
        this.motivoPausa = 'pausa de 3 min: Dhemax respondió con error a una orden';
        this.log(`Inicio auto: ${this.motivoPausa}`);
      })
      .catch((e) => this.log(`Inicio auto: ${pistola} no se pudo mandar (${codigo(e)})`))
      .finally(() => this.enVuelo.delete(pistola));
    this.enVuelo.set(pistola, envio);
  }

  /// Un caso real que deja de insistir sin haber partido: se cierra y se avisa.
  async #dejar(c, motivo, ahora) {
    this.#cerrar(c, motivo, ahora);
    await this.#avisar(c.pistola, c.turno, motivo);
  }

  /// true = quedó escrito.
  async #avisar(pistola, turno, motivo = null, unaVez = null) {
    try {
      await this.avisar({ pistola, turno, motivo, unaVez });
      return true;
    } catch (e) {
      this.log(`Inicio auto: no se pudo dejar el aviso (${codigo(e)})`);
      return false;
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

/// UNA transacción que relee todo lo que permite mandar y guarda el intento, el tope del robot y la actividad. Solo con
/// { ok: true } se puede mandar la orden; si no, { no, cerrar?, recargar?, general? }.
export function pedirInicioFirestore(db, { marca = null, ahora = Date.now } = {}) {
  return async ({ caso, anterior, casos, vencida, urgente = false, espera }) => {
    const fecha = marca ? marca() : await marcaServidor();
    const { pistola, ppu, turno } = caso;
    const refPedido = db.doc('robot/pedidoDhemax');
    const refCasos = db.doc('privado/inicioAuto');
    const refTopes = db.doc('privado/dhemaxTopes');
    if (vencida()) return { no: 'pasada vencida' };
    return db.runTransaction(async (tx) => {
      const leer = async (ref) => (await tx.get(ref)).data();
      const [cfg, ordenes, pedido, guardado, topes, app] = await Promise.all([
        leer(db.doc('config/inicioAuto')), leer(db.doc('config/dhemaxComandos')), leer(refPedido), leer(refCasos),
        leer(refTopes),
        turnoManual({ doc: (ruta) => ({ get: () => tx.get(db.doc(ruta)) }) }),
      ]);
      if (modoDe(cfg) !== 'activo' || !pistolasDe(cfg).has(pistola)) return { no: 'inicio automático apagado para la pistola' };
      if (cfg.turno !== turno) return { no: 'activación de otro turno' };
      if (!app.manual || `${app.dia}_${app.turno}` !== turno) return { no: TURNO_CAMBIO };
      if (activacionVieja(cfg, app.desdeMs)) return { no: ACTIVACION_VIEJA };
      if (ordenes?.activo !== true) return { no: ORDENES_APAGADAS };
      // Manda la del documento: si no es con la que se decidió, se vuelve a decidir.
      const elegida = esperaDe(cfg, turno);
      if (espera != null && espera !== elegida) return { no: 'cambió la opción de espera', releerModo: true };

      const t = ahora();
      const pedidoEn = aMs(pedido?.fecha) ?? 0;
      if (pedido?.estado === 'pendiente' && t - pedidoEn >= PEDIDO_EN_CURSO_MS) return { no: 'hay una orden de la app sin atender' };
      // La persona va primero en su pistola.
      const suya = pedido?.por !== 'robot' && pedido?.pistola === pistola ? pedido : null;
      if (['pendiente', 'enviando'].includes(suya?.estado) && (suya.accion === 'detener' || t - pedidoEn < PEDIDO_EN_CURSO_MS)) {
        return { no: 'hay una orden de una persona en curso', general: false };
      }
      // Una detención de esta pistola vale aunque otro pedido ya la haya pisado: dhemax_comandos la anota en los topes.
      const desde = anterior ? anterior.decidido - 60000 : t - DETENIDA_MS;
      const detenida = Math.max(
        pedido?.pistola === pistola && pedido.accion === 'detener' ? pedidoEn : 0,
        topes?.detener?.porPistola?.[pistola] ?? 0, topes?.detenidas?.[pistola] ?? 0);
      if (detenida >= desde) return { no: 'una persona la detuvo hace poco', cerrar: DETENIDA, general: false };
      const manual = Math.max(suya?.accion === 'iniciar' ? pedidoEn : 0, topes?.porPistola?.[pistola] ?? 0);
      if (t - manual < MANUAL_RECIENTE_MS) return { no: 'orden manual reciente', general: false };
      const robot = topes?.robot ?? {};
      const recientes = (robot.recientes ?? []).filter((x) => t - x < 3600000);
      if (recientes.length >= CUPO_ROBOT_HORA) return { no: CUPO };
      if (t - (robot.porPistola?.[pistola] ?? 0) < ENTRE_INTENTOS_MS.activo) return { no: 'recién pedida', general: false };
      // Con espera: la compañera del cargador tampoco puede estar partiendo (vale también tras reiniciar la corrida).
      if (elegida && !urgente) {
        const q = companera(pistola);
        const deQ = pedido?.por !== 'robot' && pedido?.pistola === q && pedido.accion === 'iniciar' ? pedidoEn : 0;
        if (t - Math.max(deQ, topes?.porPistola?.[q] ?? 0) < MANUAL_RECIENTE_MS) {
          return { no: 'orden manual reciente en la compañera', general: false };
        }
        if (t - (robot.porPistola?.[q] ?? 0) < GRACIA_MS) return { no: 'la compañera se pidió hace poco', general: false };
        const desconocido = (guardado?.casos ?? []).some((c) => c.modo === 'activo' && !c.fin && c.pistola === q &&
          c.turno === turno && !casos.some((m) => m.pistola === q && m.decidido === c.decidido));
        if (desconocido) return { no: 'el registro tiene un caso abierto en la compañera', recargar: true, general: false };
      }
      // Si el registro ya tiene ese intento, la memoria está atrasada: no se cuenta dos veces.
      const ya = (guardado?.casos ?? []).some((c) => c.modo === 'activo' && !c.fin && c.pistola === pistola && c.ppu === ppu &&
        c.turno === turno && c.intentos >= caso.intentos);
      if (ya) return { no: 'el registro tiene más intentos', recargar: true };
      if (vencida()) return { no: 'pasada vencida' };

      tx.set(refCasos, { casos, actualizado: fecha });
      tx.set(refTopes, {
        ...topes, robot: { porPistola: { ...(robot.porPistola ?? {}), [pistola]: t }, recientes: [...recientes, t] },
      });
      // Una línea por caso (no por intento).
      if (!anterior) {
        tx.set(db.collection('actividad').doc(), {
          fecha, uid: 'robot', nombre: 'Inicio automático', tipo: 'Cargador', detalle: `Pidió iniciar carga · ${pistola}`, ppu,
        });
      }
      return { ok: true };
    });
  };
}

/// Aviso en ERRORES cuando deja de insistir: agotado u otro [motivo] (uno por pistola y turno; mismo formato que anotarError). Sin patente.
/// [unaVez] ('pegado' | 'sinconexion', de la compañera): id propio y se escribe una sola vez (create), aunque ya esté resuelto.
export function avisarFirestore(db, { marca = null } = {}) {
  return async ({ pistola, turno, motivo = null, unaVez = null }) => {
    const { FieldValue } = await import('firebase-admin/firestore');
    const ref = db.collection('errores').doc(`inicio_auto_${unaVez ? `${unaVez}_` : ''}${pistola}_${turno}`);
    const datos = {
      origen: 'robot Dhemax', donde: 'GitHub Actions · sgdc-robot',
      mensaje: `${pistola}: ${motivo ?? `${MAX_INTENTOS} intentos y la carga no partió`}. Revisa el cargador`,
      stack: '', plataforma: 'GitHub', ultima: marca ? marca() : FieldValue.serverTimestamp(), ultimoUsuario: 'robot',
      usuarios: FieldValue.arrayUnion('robot'), veces: FieldValue.increment(1), resuelto: false,
    };
    if (!unaVez) return ref.set(datos, { merge: true });
    try {
      await ref.create(datos);
    } catch (e) {
      if (e.code !== 6) throw e; // 6 = ya existe
    }
  };
}

/// Marca resuelto el aviso de intentos agotados: 1 escritura, sin leer. Si el aviso no existe, no hay nada que hacer.
export function resolverAvisoFirestore(db, { marca = null } = {}) {
  return async ({ pistola, turno }) => {
    const en = marca ? marca() : await marcaServidor();
    try {
      await db.collection('errores').doc(`inicio_auto_${pistola}_${turno}`)
        .update({ resuelto: true, resueltoPor: 'Robot inicio automático', resueltoEn: en });
    } catch (e) {
      if (e.code !== 5) throw e; // 5 = no existe
    }
  };
}

/// Las lecturas y escrituras reales. RTDB se abre recién al leer el patio (con el modo apagado, nunca).
export function dependenciasFirestore(db) {
  const ref = () => db.doc('privado/inicioAuto');
  return {
    pedirInicio: pedirInicioFirestore(db),
    avisar: avisarFirestore(db),
    resolverAviso: resolverAvisoFirestore(db),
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
    // Un documento chico que escucha marquesinas_sync (una entrada por pistola).
    avisarPartida: async ({ pistola, ...datos }) => {
      await db.doc('privado/inicioAutoSgdc').set({ pistolas: { [pistola]: datos } }, { merge: true });
    },
    leerBus: async (ppu) => (await db.doc(`semaforoch/${ppu}`).get()).data() ?? null,
    leerDigicar: async () => (await db.doc('digicar/flota').get()).data()?.buses ?? {},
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
