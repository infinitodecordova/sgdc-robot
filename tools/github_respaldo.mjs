// Respaldo cruzado de los robots: preguntar a GitHub si un workflow está corriendo y lanzarlo si no.
// Lo usan el vigilante SGDC (sgdc_sync.mjs) y Dhemax (dhemax_sync.mjs). No toca Firestore.
// Necesita GH_TOKEN y GITHUB_REPOSITORY; sin ellos no hace nada.
import { recorteSeguro } from './log_seguro.mjs';


export function hayCredenciales() {
  return Boolean(process.env.GH_TOKEN && process.env.GITHUB_REPOSITORY);
}

export async function github(ruta, opciones = {}) {
  const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${ruta}`, {
    ...opciones,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opciones.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!r.ok) throw new Error(`GitHub respondió ${r.status} en ${ruta}`);
  return r.status === 204 ? null : r.json();
}

/// Una corrida "activa" creada hace más de esto es fantasma (GitHub la dejó colgada): no cuenta.
export const CORRIDA_FANTASMA_H = 6;

/// ¿Alguna de las corridas está andando o en cola? (cualquier estado distinto de completed, creada hace < 6 h)
export function hayCorridaActiva(corridas, ahora = Date.now()) {
  return (corridas ?? []).some((c) => {
    if (c.status === 'completed') return false;
    const creada = c.created_at ? Date.parse(c.created_at) : NaN;
    return !(Number.isFinite(creada) && ahora - creada > CORRIDA_FANTASMA_H * 3600000);
  });
}

/// ¿Hay una corrida de este workflow andando o en cola?
export async function corridaActiva(wf) {
  const { workflow_runs: corridas = [] } = await github(`/actions/workflows/${wf}/runs?per_page=30`);
  return hayCorridaActiva(corridas);
}

// ------------------------------------------------------------ Corridas colgadas (16-12)
// GitHub puede dejar "in_progress" una corrida cuyo runner se perdió ("lost communication") mucho más allá de su
// `timeout-minutes`. Se detecta por el paso en curso: lleva más que su timeout + margen.

/// `timeout-minutes` de los pasos largos de cada workflow (copiados de .github/workflows/*.yml; mantenerlos iguales).
export const TIMEOUT_PASO_MIN = {
  'marquesinas.yml': { 'Leer el patio cada 30 s (~55 min)': 60, 'Encadenar la siguiente corrida si sigue el turno': 270 },
  'digicar.yml': { 'digiCAR en vivo (cada 60 s, ~55 min)': 60, 'Encadenar la siguiente corrida (24/7)': 270 },
  'planillon.yml': { 'Leer el planillón cada 3 min (~55 min)': 60, 'Encadenar la siguiente corrida': 270 },
  'sinoptico.yml': { 'Leer el Sinóptico cada 3 min (~55 min)': 60, 'Encadenar la siguiente corrida': 270 },
  'dhemax.yml': { 'Leer Dhemax cada 60 s (~55 min)': 60, 'Encadenar la siguiente corrida': 270 },
  'sgdc.yml': {
    'Vigilar los Power BI (~55 min)': 60,
    'Traer SGDC y buses en taller (una pasada, pedida a mano)': 60,
    'Encadenar la siguiente corrida': 270,
  },
};
/// `timeout-minutes` del job (todos 330).
export const TIMEOUT_JOB_MIN = 330;
export const MARGEN_COLGADA_MIN = 10;

/// Decisión pura: ¿la corrida está colgada? Solo `in_progress` (en cola nunca). `jobs` = `jobs[]` de
/// GET /actions/runs/{id}/jobs. Devuelve { paso, min } o null. Orden de reglas: paso en curso con su timeout (+10 min);
/// si el paso no está en la tabla, el del job (+10); sin pasos en curso, el job entero; si no se puede medir, null
/// (queda la regla de 6 h de `hayCorridaActiva`).
export function corridaColgada(corrida, jobs, ahora = Date.now(), wf = null) {
  if (corrida?.status !== 'in_progress') return null;
  const archivo = wf ?? String(corrida.path ?? '').split('/').pop();
  const tabla = TIMEOUT_PASO_MIN[archivo] ?? {};
  for (const job of jobs ?? []) {
    if (job?.status !== 'in_progress') continue;
    const jobIni = job.started_at ? Date.parse(job.started_at) : NaN;
    const pasos = (job.steps ?? []).filter((x) => x?.status === 'in_progress' && x.started_at);
    for (const paso of pasos) {
      const ini = Date.parse(paso.started_at);
      if (!Number.isFinite(ini)) continue;
      const limite = (tabla[paso.name] ?? TIMEOUT_JOB_MIN) + MARGEN_COLGADA_MIN;
      const min = Math.floor((ahora - ini) / 60000);
      if (min > limite) return { paso: paso.name, min };
    }
    if (!pasos.length && Number.isFinite(jobIni)) {
      const min = Math.floor((ahora - jobIni) / 60000);
      if (min > TIMEOUT_JOB_MIN + MARGEN_COLGADA_MIN) return { paso: '(job)', min };
    }
  }
  return null;
}

/// Corridas activas del workflow, cancelando las colgadas (cancel; si ya se había intentado, force-cancel).
/// `estado.cancelados` ({ id: true }) recuerda las que ya se cancelaron. Devuelve { quedan, colgadas: [{ id, paso, min, forzada }] }
/// donde `quedan` = corridas activas que NO están colgadas. Llamada extra solo por corrida in_progress (1 `jobs`).
export async function limpiarColgadas(wf, estado = {}, ahora = Date.now()) {
  const { workflow_runs: corridas = [] } = await github(`/actions/workflows/${wf}/runs?per_page=30`);
  const activas = corridas.filter((c) => hayCorridaActiva([c], ahora));
  const quedan = [];
  const colgadas = [];
  estado.cancelados ??= {};
  for (const c of activas) {
    let col = null;
    if (c.status === 'in_progress') {
      try {
        const { jobs = [] } = await github(`/actions/runs/${c.id}/jobs?per_page=10`);
        col = corridaColgada(c, jobs, ahora, wf);
      } catch (e) {
        console.warn(`Respaldo de ${wf}: no se pudieron leer los pasos (${recorteSeguro(e.message)})`);
      }
    }
    if (!col) { quedan.push(c); continue; }
    const forzada = Boolean(estado.cancelados[c.id]);
    try {
      await github(`/actions/runs/${c.id}/${forzada ? 'force-cancel' : 'cancel'}`, { method: 'POST' });
      estado.cancelados[c.id] = true;
    } catch (e) {
      console.warn(`Respaldo de ${wf}: no se pudo cancelar la corrida colgada (${recorteSeguro(e.message)})`);
    }
    colgadas.push({ id: c.id, ...col, forzada });
  }
  return { quedan, colgadas };
}

/// Lanza un workflow en main, con inputs opcionales.
export async function lanzarWorkflow(wf, inputs = null) {
  await github(`/actions/workflows/${wf}/dispatches`, {
    method: 'POST',
    body: JSON.stringify(inputs ? { ref: 'main', inputs } : { ref: 'main' }),
  });
}

/// Decisión pura: ¿lanzar ahora? Sin corridas activas y pasada la espera desde el último lanzamiento
/// (GitHub tarda en mostrar la corrida recién lanzada).
export function debeLanzar({ corridas, ultimoLanzamiento = null, ahora = Date.now(), esperaMin = 10 }) {
  if (hayCorridaActiva(corridas, ahora)) return false;
  if (ultimoLanzamiento != null && ahora - ultimoLanzamiento < esperaMin * 60000) return false;
  return true;
}

/// Respaldo de un workflow: si no corre y no lo lancé hace poco, lo lanza. Nunca lanza excepciones.
/// Devuelve true si lo lanzó. `estado` guarda el último lanzamiento ({ ultimo }) y la última revisión ({ reviso }).
export async function respaldarWorkflow(wf, inputs, estado, { cadaMin = 5, ahora = Date.now() } = {}) {
  if (!hayCredenciales()) return false;
  if (estado.reviso != null && ahora - estado.reviso < cadaMin * 60000) return false;
  estado.reviso = ahora;
  try {
    const { quedan, colgadas } = await limpiarColgadas(wf, estado, ahora);
    for (const x of colgadas) {
      console.log(`Respaldo: cancelé ${wf} colgada (paso '${x.paso}' lleva ${x.min} min${x.forzada ? ', forzada' : ''})`);
    }
    if (!debeLanzar({ corridas: quedan, ultimoLanzamiento: estado.ultimo ?? null, ahora })) return false;
    await lanzarWorkflow(wf, inputs);
    estado.ultimo = ahora;
    return true;
  } catch (e) {
    console.warn(`Respaldo de ${wf}: no se pudo revisar (${recorteSeguro(e.message)})`);
    return false;
  }
}
