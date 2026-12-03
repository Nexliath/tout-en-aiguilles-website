const { version } = require('../../package.json');

// Vrai aller-retour SQLite. 200 seulement si SELECT 1 répond, 503 sinon.
// Ne renvoie aucune donnée métier.
function databaseHealth(db) {
  try {
    const row = db.prepare('SELECT 1 AS ok').get();
    if (!row || Number(row.ok) !== 1) {
      return { httpStatus: 503, body: { status: 'error', version } };
    }
    return { httpStatus: 200, body: { status: 'ok', version } };
  } catch (e) {
    console.error('[health] SQLite:', e.message);
    return { httpStatus: 503, body: { status: 'error', version } };
  }
}

module.exports = { databaseHealth };
