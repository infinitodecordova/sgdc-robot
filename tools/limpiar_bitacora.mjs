// Mantenimiento mensual (mantener.yml): borra las bitácoras de Cuadra (privado/bitacora_*) de más de 40 días.
// Uso: node limpiar_bitacora.mjs   (FIREBASE_SERVICE_ACCOUNT o serviceAccount.json)
import { readFileSync } from 'node:fs';
import { limpiarBitacoras, DIAS_GUARDA } from './bitacora.mjs';

const admin = (await import('firebase-admin')).default;
const cred = process.env.FIREBASE_SERVICE_ACCOUNT
  ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
  : JSON.parse(readFileSync('serviceAccount.json', 'utf8'));
admin.initializeApp({ credential: admin.credential.cert(cred) });
try {
  const n = await limpiarBitacoras(admin.firestore());
  console.log(`Bitácoras de más de ${DIAS_GUARDA} días borradas: ${n}.`);
} catch (e) {
  console.error('No se pudo limpiar las bitácoras:', e.message); // no debe romper el latido mensual
}
