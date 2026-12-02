const path = require('path');
const fs = require('fs');
const { processImageToBuffer } = require('./imageProcess');

const UPLOAD_URL_PREFIX = '/uploads';

// Cloudinary si les identifiants sont présents. CLOUDINARY_ENABLED=false
// force le disque (dev local) même si des clés sont dans l'environnement.
function isCloudinaryConfigured() {
  const flag = process.env.CLOUDINARY_ENABLED;
  if (flag === 'false' || flag === '0') return false;
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
  );
}

// Volume Railway persistant, sinon /app/data/uploads en conteneur, sinon
// data/uploads du dépôt en dev. Jamais client/assets/images.
function resolveUploadsRoot() {
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
    return path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'uploads');
  }
  if (process.env.RAILWAY_ENVIRONMENT || process.env.NODE_ENV === 'production') {
    return path.resolve('/app/data/uploads');
  }
  return path.resolve(__dirname, '../../data/uploads');
}

function safeFolderName(folder) {
  const cleaned = String(folder || 'misc').replace(/[^a-z0-9_-]/gi, '');
  return cleaned || 'misc';
}

function safeFilename(originalname) {
  const base = path.basename(String(originalname || 'image'), path.extname(String(originalname || '')));
  const cleaned = base.replace(/[^a-z0-9_-]/gi, '').slice(0, 80);
  return `${cleaned || 'image'}.jpg`;
}

function cloudinaryClient() {
  const { v2: cld } = require('cloudinary');
  cld.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });
  return cld;
}

function uploadToCloudinary(buffer, folder) {
  const cld = cloudinaryClient();
  return new Promise((resolve, reject) => {
    const stream = cld.uploader.upload_stream(
      {
        folder: `tout-en-aiguilles/${folder}`,
        resource_type: 'image',
        transformation: [{ quality: 'auto', fetch_format: 'auto' }],
      },
      (err, result) => (err ? reject(err) : resolve(result && result.secure_url))
    );
    stream.end(buffer);
  });
}

function extractCloudinaryPublicId(url) {
  try {
    const parts = new URL(url).pathname.split('/');
    const uploadIdx = parts.indexOf('upload');
    if (uploadIdx === -1) return null;
    const rest = parts.slice(uploadIdx + 1);
    while (rest.length && (rest[0].includes(',') || /^v\d+$/.test(rest[0]))) rest.shift();
    if (!rest.length) return null;
    rest[rest.length - 1] = rest[rest.length - 1].replace(/\.[^.]+$/, '');
    return rest.join('/');
  } catch {
    return null;
  }
}

function writeToDisk(buffer, filename, folder, localDir) {
  const dir = localDir || path.join(resolveUploadsRoot(), folder);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.resolve(dir, filename);
  const root = path.resolve(dir);
  if (target !== root && !target.startsWith(root + path.sep)) {
    const err = new Error('Chemin d\'upload invalide');
    err.status = 400;
    throw err;
  }
  fs.writeFileSync(target, buffer);
  return `${UPLOAD_URL_PREFIX}/${folder}/${filename}`;
}

/**
 * Enregistre un JPEG déjà traité.
 * Cloudinary si configuré, sinon disque persistant.
 * options.localDir force le disque (tests). options.cloudinaryUpload remplace
 * l'appel réseau (tests de repli).
 */
async function uploadImage(buffer, originalname, folder = 'products', options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Fichier image invalide');
    err.status = 400;
    throw err;
  }
  const safeFolder = safeFolderName(folder);
  const filename = safeFilename(originalname);
  const localDir = options && options.localDir;
  const cloudinaryUpload = options && options.cloudinaryUpload;

  if (!localDir && (cloudinaryUpload || isCloudinaryConfigured())) {
    try {
      const upload = cloudinaryUpload || uploadToCloudinary;
      const url = await upload(buffer, safeFolder);
      if (typeof url === 'string' && url) return url;
      throw new Error('réponse Cloudinary vide');
    } catch (e) {
      console.error('[imageUpload] Cloudinary échoué, fallback disque:', e.message);
    }
  }
  return writeToDisk(buffer, filename, safeFolder, localDir || null);
}

async function saveUploadedImage(file, folder, filenameBase, opts = {}) {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    const err = new Error('Image requise');
    err.status = 400;
    throw err;
  }
  const jpeg = await processImageToBuffer(file.buffer, {
    maxWidth: opts.maxWidth ?? 1600,
    maxHeight: opts.maxHeight ?? 1600,
    quality: opts.quality ?? 82,
    fit: 'inside',
    limitInputPixels: opts.limitInputPixels,
  });
  const base = String(filenameBase || 'image').replace(/\.jpe?g$/i, '');
  return uploadImage(jpeg, `${base}.jpg`, folder, opts.uploadOptions);
}

function resolveUnder(root, parts) {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...parts);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) return null;
  return target;
}

// Anciens fichiers écrits dans client/assets/images avant le volume.
// On ne touche pas aux visuels statiques du thème (hero, etsy_*, articles seed).
function legacyUploadPath(url) {
  if (typeof url !== 'string' || !url.startsWith('/assets/images/')) return null;
  const rel = url.replace(/^\/+/, '');
  if (rel.includes('..') || rel.includes('\0')) return null;
  const match = rel.match(/^assets\/images\/(products|news|reviews|newsletter|custom-orders|uploads)\/([^/]+)$/);
  if (!match) return null;
  const folder = match[1];
  const file = match[2];
  const prefixes = {
    products: ['product_', 'variant_'],
    news: ['news_'],
    reviews: ['review_'],
    newsletter: ['nl_'],
    'custom-orders': ['custom_'],
    uploads: [],
  };
  const allowed = prefixes[folder];
  if (allowed.length && !allowed.some(prefix => file.startsWith(prefix))) return null;
  return resolveUnder(path.join(__dirname, '../../client'), rel.split('/'));
}

function uploadDiskPath(url) {
  if (typeof url !== 'string' || !url.startsWith(`${UPLOAD_URL_PREFIX}/`)) return null;
  const rel = url.slice(UPLOAD_URL_PREFIX.length + 1);
  if (!rel || rel.includes('..') || rel.includes('\0')) return null;
  const parts = rel.split('/').filter(Boolean);
  if (parts.length !== 2) return null;
  if (parts.some(part => part === '.' || part === '..')) return null;
  return resolveUnder(resolveUploadsRoot(), parts);
}

async function deleteImage(url) {
  if (!url || typeof url !== 'string') return;
  if (/^https?:\/\//i.test(url)) {
    if (!/cloudinary\.com/i.test(url)) return;
    if (!isCloudinaryConfigured()) return;
    try {
      const publicId = extractCloudinaryPublicId(url);
      if (publicId) await cloudinaryClient().uploader.destroy(publicId);
    } catch (e) {
      console.error('[imageUpload] suppression Cloudinary:', e.message);
    }
    return;
  }
  const diskPath = uploadDiskPath(url) || legacyUploadPath(url);
  if (!diskPath) return;
  try { fs.unlinkSync(diskPath); } catch { /* déjà absent */ }
}

// URL absolue pour les e-mails et les balises OG. Les adresses déjà absolues
// (Cloudinary, i.etsystatic.com, …) ne sont pas préfixées une seconde fois.
function toPublicUrl(stored, base) {
  const value = String(stored || '');
  if (/^https?:\/\//i.test(value)) return value;
  const origin = String(base || process.env.BASE_URL || 'https://tout-en-aiguilles.com').replace(/\/$/, '');
  if (value.startsWith('/')) return origin + value;
  return `${origin}/${value}`;
}

module.exports = {
  uploadImage,
  saveUploadedImage,
  deleteImage,
  isCloudinaryConfigured,
  resolveUploadsRoot,
  toPublicUrl,
  extractCloudinaryPublicId,
};
