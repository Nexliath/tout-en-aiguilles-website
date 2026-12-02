'use strict';

// Secrets de démarrage. En production (NODE_ENV=production, ou plateforme
// Railway qui ne pose pas NODE_ENV toute seule) aucune valeur de repli
// codée en dur n'est acceptée : un secret absent ou vide interrompt le
// processus. Les messages ne contiennent jamais la valeur du secret.

const DEV_JWT_SECRET = 'toutenaiguilles_secret_dev_key_2024';
const DEV_ADMIN_PATH = 'atelier';

function isProduction() {
  return process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
}

function readEnv(name) {
  const raw = process.env[name];
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

function missingProductionSecrets() {
  if (!isProduction()) return [];
  const missing = [];
  if (!readEnv('JWT_SECRET')) missing.push('JWT_SECRET');
  if (!readEnv('ADMIN_PATH')) missing.push('ADMIN_PATH');
  return missing;
}

function assertProductionSecrets() {
  const missing = missingProductionSecrets();
  if (!missing.length) return;
  const err = new Error(
    `SÉCURITÉ : variable(s) d'environnement manquante(s) ou vide(s) en production : ${missing.join(', ')}. Démarrage refusé.`
  );
  err.code = 'MISSING_PRODUCTION_SECRET';
  throw err;
}

function requireEnv(name, devFallback) {
  const value = readEnv(name);
  if (isProduction()) {
    if (!value) {
      const err = new Error(
        `SÉCURITÉ : la variable d'environnement ${name} est manquante ou vide. Démarrage refusé en production.`
      );
      err.code = 'MISSING_PRODUCTION_SECRET';
      throw err;
    }
    return value;
  }
  return value || devFallback;
}

function getJwtSecret() {
  return requireEnv('JWT_SECRET', DEV_JWT_SECRET);
}

function getAdminPath() {
  return requireEnv('ADMIN_PATH', DEV_ADMIN_PATH);
}

module.exports = {
  isProduction,
  assertProductionSecrets,
  getJwtSecret,
  getAdminPath,
};
