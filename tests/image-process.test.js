const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { processImageToBuffer, processAndSaveImage } = require('../server/utils/imageProcess');

async function pngBuffer(width = 8, height = 8) {
  return sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 100, b: 80 } },
  }).png().toBuffer();
}

test('sharp accepte un PNG réel et produit un JPEG', async () => {
  const out = await processImageToBuffer(await pngBuffer(), {
    maxWidth: 4, maxHeight: 4, quality: 80, fit: 'inside',
  });
  assert.ok(Buffer.isBuffer(out));
  assert.equal(out[0], 0xFF);
  assert.equal(out[1], 0xD8);
  const meta = await sharp(out).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.ok(meta.width <= 4 && meta.height <= 4);
});

test('un fichier qui n\'est pas une image est rejeté avant sharp', async () => {
  await assert.rejects(
    () => processImageToBuffer(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')),
    (err) => err.status === 400 && /non supporté/.test(err.message)
  );
  await assert.rejects(
    () => processImageToBuffer(Buffer.from('ceci nest pas une image!!')),
    (err) => err.status === 400
  );
});

test('limitInputPixels rejette une image au-dessus du plafond', async () => {
  const png = await pngBuffer(8, 8);
  await assert.rejects(
    () => processImageToBuffer(png, { limitInputPixels: 1, fit: 'inside' }),
    (err) => err.status === 400 && /trop grande|invalide/.test(err.message)
  );
});

test('processAndSaveImage écrit le JPEG dans le dossier demandé', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tea-img-'));
  try {
    const name = await processAndSaveImage(await pngBuffer(), dir, 'photo_test', { maxWidth: 6, maxHeight: 6 });
    assert.equal(name, 'photo_test.jpg');
    const written = fs.readFileSync(path.join(dir, name));
    assert.equal(written[0], 0xFF);
    assert.equal(written[1], 0xD8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
