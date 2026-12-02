const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const upload = require('../server/utils/imageUpload');

const ETSY = 'https://i.etsystatic.com/59028429/r/il/9a5b6c/7525600659/il_794xN.7525600659_4b9e.jpg';
const CLOUDINARY = 'https://res.cloudinary.com/demo/image/upload/v1312461204/tout-en-aiguilles/products/sample.jpg';

function withEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  const restore = () => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

describe('image upload', { concurrency: false }, () => {

test('resolveUploadsRoot suit le volume Railway, puis /app, puis data/uploads', () => {
  const volume = '/tmp/tea-volume-example';
  withEnv({
    RAILWAY_VOLUME_MOUNT_PATH: volume,
    RAILWAY_ENVIRONMENT: undefined,
    NODE_ENV: 'test',
  }, () => {
    assert.equal(upload.resolveUploadsRoot(), path.join(volume, 'uploads'));
  });
  withEnv({
    RAILWAY_VOLUME_MOUNT_PATH: undefined,
    RAILWAY_ENVIRONMENT: 'production',
    NODE_ENV: 'test',
  }, () => {
    assert.equal(upload.resolveUploadsRoot(), path.resolve('/app/data/uploads'));
  });
  withEnv({
    RAILWAY_VOLUME_MOUNT_PATH: undefined,
    RAILWAY_ENVIRONMENT: undefined,
    NODE_ENV: 'test',
  }, () => {
    assert.equal(upload.resolveUploadsRoot(), path.resolve(__dirname, '../data/uploads'));
  });
});

test('sans Cloudinary, uploadImage écrit sur le disque et renvoie /uploads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tea-up-'));
  try {
    await withEnv({
      CLOUDINARY_ENABLED: 'false',
      CLOUDINARY_CLOUD_NAME: undefined,
      CLOUDINARY_API_KEY: undefined,
      CLOUDINARY_API_SECRET: undefined,
    }, async () => {
      assert.equal(upload.isCloudinaryConfigured(), false);
      const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]);
      const url = await upload.uploadImage(jpeg, 'product_abc.jpg', 'products', { localDir: dir });
      assert.equal(url, '/uploads/products/product_abc.jpg');
      assert.deepEqual(fs.readFileSync(path.join(dir, 'product_abc.jpg')), jpeg);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('si Cloudinary échoue, le fichier est quand même écrit sur le disque', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tea-up-'));
  const root = path.join(dir, 'root');
  try {
    await withEnv({
      CLOUDINARY_CLOUD_NAME: 'example',
      CLOUDINARY_API_KEY: 'key',
      CLOUDINARY_API_SECRET: 'secret',
      CLOUDINARY_ENABLED: undefined,
      RAILWAY_VOLUME_MOUNT_PATH: root,
      RAILWAY_ENVIRONMENT: undefined,
      NODE_ENV: 'test',
    }, async () => {
      assert.equal(upload.isCloudinaryConfigured(), true);
      const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]);
      const url = await upload.uploadImage(jpeg, 'news_1.jpg', 'news', {
        cloudinaryUpload: async () => { throw new Error('réseau indisponible'); },
      });
      assert.equal(url, '/uploads/news/news_1.jpg');
      assert.ok(fs.existsSync(path.join(root, 'uploads', 'news', 'news_1.jpg')));
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('toPublicUrl laisse intactes les URL externes et préfixe les chemins relatifs', () => {
  const base = 'https://tout-en-aiguilles.com';
  assert.equal(upload.toPublicUrl(ETSY, base), ETSY);
  assert.equal(upload.toPublicUrl(CLOUDINARY, base), CLOUDINARY);
  assert.equal(upload.toPublicUrl('/assets/images/products/etsy_1.jpg', base), `${base}/assets/images/products/etsy_1.jpg`);
  assert.equal(upload.toPublicUrl('/uploads/products/a.jpg', base), `${base}/uploads/products/a.jpg`);
});

test('deleteImage ignore les URL externes et ne sort pas du dossier d\'upload', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tea-del-'));
  const outside = path.join(dir, 'secret.txt');
  fs.writeFileSync(outside, 'nope');
  try {
    await withEnv({
      RAILWAY_VOLUME_MOUNT_PATH: dir,
      RAILWAY_ENVIRONMENT: undefined,
      NODE_ENV: 'test',
      CLOUDINARY_ENABLED: 'false',
    }, async () => {
      const folder = path.join(dir, 'uploads', 'reviews');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'review_ok.jpg'), 'img');
      await upload.deleteImage(ETSY);
      await upload.deleteImage('/uploads/reviews/../../secret.txt');
      await upload.deleteImage('/assets/images/products/etsy_1.jpg');
      await upload.deleteImage('/uploads/reviews/review_ok.jpg');
      assert.equal(fs.readFileSync(outside, 'utf8'), 'nope');
      assert.equal(fs.existsSync(path.join(folder, 'review_ok.jpg')), false);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractCloudinaryPublicId retire version et transformation', () => {
  assert.equal(
    upload.extractCloudinaryPublicId(CLOUDINARY),
    'tout-en-aiguilles/products/sample'
  );
  assert.equal(
    upload.extractCloudinaryPublicId('https://res.cloudinary.com/demo/image/upload/q_auto,f_auto/v9/tout-en-aiguilles/news/a.jpg'),
    'tout-en-aiguilles/news/a'
  );
});

});
