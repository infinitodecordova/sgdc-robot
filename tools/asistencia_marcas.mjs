// Marcas del reloj de Workera → documento `asistencia/{AAAA-MM}`. Lógica pura (sin red ni Firestore).
// Replica las reglas de `compartido` (SISTEMA_VIGENCIAS/packages/compartido: asistencia.dart y asistencia_doc.dart):
// `leerMarcasWorkera`, `marcasPorPersona`, `unirMarcas`, `separarPorMes`, `mesDeFecha`. Si cambian allá, cambian aquí.
// Diferencia buscada con `unirMarcas` (plan robot Workera): un día del rango en que una persona NO trae marcas nuevas no
// se borra (un export a medias no vacía días). Nunca toca `justificaciones`. Sin RUT en el repo: las fichas solo llegan
// por parámetro (secreto) y no se devuelven ni se loguean.

/// "012.345.678-5" → "12345678" (igual que `fichaDeRut` de compartido).
export function fichaDeRut(rut) {
  const r = String(rut ?? '').trim().toUpperCase();
  const sinDv = r.includes('-') ? r.split('-')[0] : r.replace(/K$/, '');
  return sinDv.replace(/[^0-9]/g, '').replace(/^0+/, '');
}

const RE_FECHA = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;
const dos = (n) => String(n).padStart(2, '0');

/// 'AAAA-MM-DDTHH:MM:SS' desde partes (normaliza como DateTime de Dart: mes 13 pasa al año siguiente, etc.).
function textoFecha([a, mo, d, h, mi, s]) {
  const t = new Date(Date.UTC(a, mo - 1, d, h, mi, s));
  return `${String(t.getUTCFullYear()).padStart(4, '0')}-${dos(t.getUTCMonth() + 1)}-${dos(t.getUTCDate())}`
    + `T${dos(t.getUTCHours())}:${dos(t.getUTCMinutes())}:${dos(t.getUTCSeconds())}`;
}

/// Lee el export "Formato registro asistencia en reloj" (tab: ficha, fecha, reloj, tipo 0 entrada / 1 salida, …).
/// Las líneas que no se entienden (también un título) se cuentan y se saltan. Devuelve {marcas:[{ficha,f,e}], lineasMalas}.
export function leerCsvWorkera(texto) {
  const lineas = String(texto ?? '').split('\n');
  while (lineas.length && lineas[lineas.length - 1].trim() === '') lineas.pop();
  const marcas = [];
  let malas = 0;
  for (const l of lineas) {
    const c = l.replace(/\r/g, '').split('\t');
    const m = c.length >= 4 ? RE_FECHA.exec(c[1].trim()) : null;
    const tipo = c.length >= 4 ? c[3].trim() : '';
    const ficha = c.length ? fichaDeRut(c[0]) : '';
    if (!m || !ficha || (tipo !== '0' && tipo !== '1')) {
      malas++;
      continue;
    }
    marcas.push({ ficha, f: textoFecha([1, 2, 3, 4, 5, 6].map((i) => Number(m[i]))), e: tipo === '0' });
  }
  return { marcas, lineasMalas: malas };
}

const comparar = (a, b) => (a.f < b.f ? -1 : a.f > b.f ? 1 : a.e === b.e ? 0 : a.e ? -1 : 1);

/// Marcas por idPersona (sin fichas), ordenadas. `fichas` = {ficha: idPersona}. Las fichas que no están se descartan
/// sin guardarlas: solo se cuentan marcas (`descartadas`) y fichas distintas (`desconocidas`).
export function marcasPorPersona(lectura, fichas) {
  const marcas = {};
  const desconocidas = new Set();
  let descartadas = 0;
  for (const m of lectura.marcas) {
    const id = Object.hasOwn(fichas ?? {}, m.ficha) ? fichas[m.ficha] : null;
    if (!id) {
      descartadas++;
      desconocidas.add(m.ficha);
    } else {
      (marcas[id] ??= []).push({ f: m.f, e: m.e });
    }
  }
  for (const l of Object.values(marcas)) l.sort(comparar);
  return { marcas, descartadas, desconocidas: desconocidas.size };
}

/// 'AAAA-MM' de una fecha 'AAAA-MM-DD…'.
export const mesDeFecha = (f) => String(f).slice(0, 7);
const diaDe = (f) => String(f).slice(0, 10);

/// Reparte por mes calendario: 'AAAA-MM' → {idPersona: [marcas]} (igual que `separarPorMes`).
export function separarPorMes(marcas) {
  const out = {};
  for (const [id, lista] of Object.entries(marcas)) {
    for (const m of lista) ((out[mesDeFecha(m.f)] ??= {})[id] ??= []).push(m);
  }
  return out;
}

/// Une las marcas nuevas (de UN mes, por idPersona) con el documento del mes. `desde`/`hasta` = 'AAAA-MM-DD' inclusive.
/// Por persona, los días del rango que traen marcas nuevas reemplazan a las anteriores de ese día; los días del rango sin
/// marcas nuevas y todo lo de fuera del rango se conservan. Ordena y quita duplicados exactos. No modifica `docMes` y no toca
/// `justificaciones`. Devuelve {doc, cambio, personas} (`cambio` = algo distinto de lo que había; `personas` = cuántas).
export function aplicarRango(docMes, nuevas, desde, hasta) {
  const previo = docMes ?? {};
  const marcasPrevias = previo.marcas ?? {};
  const marcas = {};
  let personas = 0;
  for (const id of new Set([...Object.keys(marcasPrevias), ...Object.keys(nuevas ?? {})])) {
    const antes = Array.isArray(marcasPrevias[id]) ? marcasPrevias[id] : [];
    const nuevasId = nuevas?.[id] ?? [];
    const diasNuevos = new Set(nuevasId.filter((m) => diaDe(m.f) >= desde && diaDe(m.f) <= hasta).map((m) => diaDe(m.f)));
    const lista = [
      ...antes.filter((m) => !diasNuevos.has(diaDe(m.f))).map((m) => ({ f: m.f, e: m.e })),
      ...nuevasId.map((m) => ({ f: m.f, e: m.e })),
    ].sort(comparar);
    const unicas = lista.filter((m, i) => i === 0 || comparar(lista[i - 1], m) !== 0);
    if (unicas.length) marcas[id] = unicas;
    if (JSON.stringify(unicas) !== JSON.stringify(antes.map((m) => ({ f: m.f, e: m.e })))) personas++;
  }
  const doc = { ...previo, marcas };
  if (!('justificaciones' in previo)) delete doc.justificaciones;
  return { doc, cambio: personas > 0, personas };
}

/// Todo el trabajo puro: marcas por persona → para cada mes afectado `aplicarRango` sobre su documento.
/// `docs` = {'AAAA-MM': doc|null}. Devuelve {'AAAA-MM': {doc, cambio, personas}} (el doc nuevo lleva `mes`).
export function aplicarRangoPorMes(docs, nuevas, desde, hasta) {
  const out = {};
  for (const [mes, delMes] of Object.entries(separarPorMes(nuevas))) {
    const r = aplicarRango(docs?.[mes] ?? { mes }, delMes, desde, hasta);
    r.doc.mes = mes;
    out[mes] = r;
  }
  return out;
}

/// ¿Sirve como id de documento (`asistencia/{mes}/personas/{id}`)? Los ids reales son slugs (letras, números y guiones, ver
/// `idPersona` de compartido); esto rechaza vacío, '.', '..' y cualquier '/' que rompería la ruta de la transacción.
export const idCopiaValido = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id);

const texto = (v) => (typeof v === 'string' ? v : '');

/// Copia por persona de un documento de mes: `asistencia/{mes}/personas/{id}` = {mes, id, actualizado, marcas, justificaciones}
/// con solo lo de `id` (las justificaciones cuya clave empieza con 'id|': 'juan' no toma 'juan-perez|…'). Espejo de
/// `copiaDePersona` de compartido (asistencia_doc.dart); se prueban con el mismo fixture. No modifica `docMes`.
/// Normaliza como Dart (`MarcaGuardada.fromMap`, `Justificacion.fromMap`): marca sin `f` texto se salta, `e` = `e === true`,
/// justificación sin `en` texto se salta, campos de texto ausentes = ''. Nunca deja `undefined` (el admin SDK lo rechaza).
export function copiaDePersona(docMes, id) {
  const d = docMes ?? {};
  const marcas = [];
  if (Object.hasOwn(d.marcas ?? {}, id) && Array.isArray(d.marcas[id])) {
    for (const x of d.marcas[id]) if (typeof x?.f === 'string') marcas.push({ f: x.f, e: x.e === true });
  }
  const justificaciones = {};
  for (const [k, v] of Object.entries(d.justificaciones ?? {})) {
    if (k.startsWith(`${id}|`) && typeof v?.en === 'string') {
      justificaciones[k] = { texto: texto(v.texto), porNombre: texto(v.porNombre), en: v.en };
    }
  }
  return { mes: d.mes ?? '', id, actualizado: d.actualizado ?? null, marcas, justificaciones };
}
