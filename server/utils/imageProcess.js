const sharp = require('sharp');
const fs = require('fs');
const path = require('path');

// Plafond anti-bombe de décompression. Largement au-dessus d'une photo de
// téléphone (souvent 12 à 50 Mpx) et très en dessous du défaut sharp
// (~268 Mpx), qui laisse encore passer des fichiers énormes.
const MAX_INPUT_PIXELS = 80_000_000;

// Formats réellement décodables et sans vecteur SVG/HTML. Le Content-Type
// annoncé par le client n'est pas une preuve : on sniff les octets, puis
// sharp doit réussir à décoder l'image.
const ALLOWED_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'tiff', 'avif', 'heif']);

function imageError(message) {
  const err = new Error(message);
  err.status = 400;
  err.expose = true;
  return err;
}

function sniffImageFormat(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return 'jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return 'png';
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  const gif = buffer.slice(0, 6).toString('ascii');
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'gif';
  if ((buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2A && buffer[3] === 0x00)
    || (buffer[0] === 0x4D && buffer[1] === 0x4D && buffer[2] === 0x00 && buffer[3] === 0x2A)) {
    return 'tiff';
  }
  if (buffer.slice(4, 8).toString('ascii') === 'ftyp') {
    const brand = buffer.slice(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (brand.startsWith('hei') || brand === 'mif1' || brand === 'msf1') return 'heif';
  }
  return null;
}

function sharpOptions(limitInputPixels) {
  return {
    limitInputPixels,
    failOn: 'error',
    animated: false,
    pages: 1,
  };
}

async function openUploadImage(buffer, opts = {}) {
  const limitInputPixels = opts.limitInputPixels ?? MAX_INPUT_PIXELS;
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) throw imageError('Fichier image invalide');
  const sniffed = sniffImageFormat(buffer);
  if (!sniffed || !ALLOWED_FORMATS.has(sniffed)) throw imageError('Format d\'image non supporté');

  let meta;
  try {
    meta = await sharp(buffer, sharpOptions(limitInputPixels)).metadata();
  } catch (e) {
    const msg = String(e && e.message || '');
    if (/pixel limit|exceeds pixel|Input image exceeds/i.test(msg)) throw imageError('Image trop grande');
    console.error('[sharp]', msg);
    throw imageError('Fichier image invalide');
  }
  if (!meta.format || !ALLOWED_FORMATS.has(meta.format)) throw imageError('Format d\'image non supporté');
  return sharp(buffer, sharpOptions(limitInputPixels));
}

// Redimensionne et compresse une image uploadée (buffer multer) puis l'écrit
// en JPEG. Le dossier de destination doit être un volume persistant — jamais
// client/assets/images, qui est éphémère sur Railway.
async function processAndSaveImage(buffer, destDir, filenameBase, opts = {}) {
  const { maxWidth = 1600, maxHeight = 1600, quality = 82 } = opts;
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  const finalName = `${filenameBase}.jpg`;
  const jpeg = await processImageToBuffer(buffer, { ...opts, maxWidth, maxHeight, quality, fit: 'inside' });
  fs.writeFileSync(path.join(destDir, finalName), jpeg);
  return finalName;
}

// JPEG en mémoire. fit 'cover' pour l'avatar, 'inside' pour les photos
// produit / article / avis (sans agrandir une petite image).
async function processImageToBuffer(buffer, opts = {}) {
  const { maxWidth = 512, maxHeight = 512, quality = 85, fit = 'cover' } = opts;
  const img = await openUploadImage(buffer, opts);
  const resize = { width: maxWidth, height: maxHeight, fit };
  if (fit !== 'cover') resize.withoutEnlargement = true;
  return img.rotate().resize(resize).jpeg({ quality, mozjpeg: true }).toBuffer();
}

module.exports = {
  processAndSaveImage,
  processImageToBuffer,
  sniffImageFormat,
  MAX_INPUT_PIXELS,
  ALLOWED_FORMATS,
};
