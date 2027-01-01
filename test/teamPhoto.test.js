const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const {
  PHOTO_MAX_DIMENSION,
  resizePhotoBuffer,
  preparePhotoDataUrl,
  inspectPhotoBuffer,
  processStoredPhotoDataUrl
} = require('../lib/teamPhoto');
const { decodePhotoDataUrl } = require('../lib/teamProfile');

function noiseBuffer(width, height) {
  const buf = Buffer.alloc(width * height * 3);
  let seed = 12345;
  for (let i = 0; i < buf.length; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    buf[i] = seed >>> 24;
  }
  return buf;
}

async function noisyPng(width, height) {
  return sharp(noiseBuffer(width, height), {
    raw: { width, height, channels: 3 }
  }).png({ compressionLevel: 9 }).toBuffer();
}

function toDataUrl(buffer, mime) {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

test('small image keeps its dimensions after resize', async () => {
  const png = await sharp({
    create: { width: 80, height: 60, channels: 3, background: { r: 20, g: 120, b: 200 } }
  }).png().toBuffer();

  const result = await preparePhotoDataUrl(toDataUrl(png, 'image/png'));
  assert.equal(result.error, undefined);
  assert.ok(result.dataUrl.startsWith('data:image/jpeg;base64,'));

  const decoded = decodePhotoDataUrl(result.dataUrl);
  assert.equal(decoded.mime, 'image/jpeg');
  const meta = await inspectPhotoBuffer(decoded.buffer);
  assert.equal(meta.width, 80);
  assert.equal(meta.height, 60);
});

test('large image is resized to the 512 px limit and is much smaller', async () => {
  const png = await noisyPng(1254, 1254);
  assert.ok(png.length > 2 * 1024 * 1024, 'test source should be large');

  const resized = await resizePhotoBuffer(png);
  const meta = await inspectPhotoBuffer(resized);
  assert.equal(Math.max(meta.width, meta.height), PHOTO_MAX_DIMENSION);
  assert.equal(meta.format, 'jpeg');
  assert.ok(resized.length < png.length / 4, 'resized bytes should be much smaller');
  assert.ok(resized.length < 512 * 1024, 'resized photo should be small');
});

test('preparePhotoDataUrl resizes an upload under the 2 MB limit end to end', async () => {
  const png = await noisyPng(700, 700);
  assert.ok(png.length < 2 * 1024 * 1024, 'test source should fit the incoming limit');

  const result = await preparePhotoDataUrl(toDataUrl(png, 'image/png'));
  assert.equal(result.error, undefined);
  const decoded = decodePhotoDataUrl(result.dataUrl);
  assert.equal(decoded.mime, 'image/jpeg');
  const meta = await inspectPhotoBuffer(decoded.buffer);
  assert.ok(Math.max(meta.width, meta.height) <= PHOTO_MAX_DIMENSION);
  assert.ok(decoded.buffer.length < png.length / 2);
});

test('invalid image is rejected cleanly', async () => {
  const notAnImage = toDataUrl(Buffer.from('this is not an image'), 'image/png');
  const result = await preparePhotoDataUrl(notAnImage);
  assert.equal(result.status, 400);
  assert.equal(result.error, 'Photo is not a valid JPEG, PNG or WebP image.');

  const gif = toDataUrl(Buffer.from('GIF89a fake'), 'image/gif');
  const wrongType = await preparePhotoDataUrl(gif);
  assert.equal(wrongType.status, 400);
  assert.equal(wrongType.error, 'Photo must be a JPEG, PNG or WebP image.');

  const malformed = await preparePhotoDataUrl('not a data url');
  assert.equal(malformed.status, 400);
});

test('reprocess skips already small photos and shrinks large ones', async () => {
  const smallPng = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 10, b: 10 } }
  }).png().toBuffer();
  const smallDataUrl = toDataUrl(smallPng, 'image/png');
  const smallResult = await processStoredPhotoDataUrl(smallDataUrl);
  assert.equal(smallResult.action, 'skipped');
  assert.equal(smallResult.dataUrl, smallDataUrl);

  const largePng = await noisyPng(700, 700);
  const largeResult = await processStoredPhotoDataUrl(toDataUrl(largePng, 'image/png'));
  assert.equal(largeResult.action, 'updated');
  assert.ok(largeResult.afterBytes < largeResult.beforeBytes / 2);

  // Second run on the resized output is idempotent and skips it.
  const again = await processStoredPhotoDataUrl(largeResult.dataUrl);
  assert.equal(again.action, 'skipped');
  assert.equal(again.dataUrl, largeResult.dataUrl);

  assert.equal((await processStoredPhotoDataUrl('data:image/png;base64,' + Buffer.from('bad').toString('base64'))).action, 'invalid');
});
