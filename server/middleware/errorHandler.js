// Dernier middleware Express (4 arguments). Centralise les erreurs passées à
// next(err) : CORS, Multer, body-parser, et toute exception inattendue.
// La stack n'est jamais renvoyée au client.

function clientMessage(err) {
  const raw = err && err.message ? String(err.message).split('\n')[0] : 'Requête invalide';
  return raw.slice(0, 300);
}

function isProd() {
  return process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
}

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  const message = err && err.message ? String(err.message) : '';

  if (message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Not allowed by CORS' });
  }

  if (message === 'Seules les images sont autorisées') {
    return res.status(400).json({ error: message });
  }

  if (err && (err.type === 'entity.too.large' || err.code === 'LIMIT_FILE_SIZE')) {
    return res.status(413).json({ error: 'Fichier ou corps de requête trop volumineux' });
  }

  if (err && (err.name === 'MulterError' || (typeof err.code === 'string' && err.code.startsWith('LIMIT_')))) {
    return res.status(400).json({ error: 'Fichier refusé' });
  }

  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'JSON invalide' });
  }

  const status = Number(err && (err.status || err.statusCode)) || 0;
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: clientMessage(err) });
  }

  console.error('[error]', message || 'erreur sans message');
  return res.status(500).json({
    error: isProd()
      ? 'Erreur serveur — réessayez ou contactez le support si le problème persiste.'
      : clientMessage(err),
  });
}

module.exports = { errorHandler };
