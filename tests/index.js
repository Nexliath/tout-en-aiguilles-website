// `node --test tests/` (Node 22) ne descend pas dans le dossier : le motif
// « tests/ » ne correspond qu'au répertoire, qui est ensuite lancé comme
// module. Cet index charge les fichiers de test, dans l'ordre, sans
// parallélisme, pour que cette commande exécute toute la suite.
const { describe } = require('node:test');

describe('tests', { concurrency: false }, () => {
  require('./image-process.test.js');
  require('./image-upload.test.js');
  require('./spreadsheet.test.js');
  require('./server-robustness.test.js');
});
