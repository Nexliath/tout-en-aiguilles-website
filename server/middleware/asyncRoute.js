// Wrapper pour les routes async (Express 4 ne capture pas nativement les
// rejets de promesse). L'erreur est transmise au middleware global, qui
// choisit le statut (400 image, 403 CORS, 500…) sans renvoyer de stack.
function asyncRoute(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
module.exports = { asyncRoute };
