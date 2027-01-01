// Server-side resize and re-encode for team profile photos.
const sharp = require('sharp');
const { validatePhotoDataUrl, decodePhotoDataUrl } = require('./teamProfile');

const PHOTO_MAX_DIMENSION = 512;
const PHOTO_OUTPUT_MIME = 'image/jpeg';
const PHOTO_OUTPUT_QUALITY = 80;
// Stored photos at or below this size and dimension are left unchanged.
const SMALL_PHOTO_MAX_BYTES = 200 * 1024;

function toDataUrl(buffer, mime = PHOTO_OUTPUT_MIME) {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

// Resizes and re-encodes raw image bytes to a JPEG no larger than 512 px on
// the longest side. Strips metadata. Small images are not enlarged.
async function resizePhotoBuffer(buffer) {
  return sharp(buffer, { failOn: 'error' })
    .rotate()
    .resize({
      width: PHOTO_MAX_DIMENSION,
      height: PHOTO_MAX_DIMENSION,
      fit: 'inside',
      withoutEnlargement: true
    })
    .jpeg({ quality: PHOTO_OUTPUT_QUALITY, mozjpeg: true })
    .toBuffer();
}

// Validates an uploaded photo data URL, then resizes and re-encodes it.
// Returns { dataUrl } or { error, status }.
async function preparePhotoDataUrl(value) {
  const validated = validatePhotoDataUrl(value);
  if (validated.error) return validated;

  const decoded = decodePhotoDataUrl(validated.dataUrl);
  if (!decoded) return { error: 'Photo contains invalid image data.', status: 400 };

  try {
    const resized = await resizePhotoBuffer(decoded.buffer);
    return { dataUrl: toDataUrl(resized) };
  } catch (err) {
    return { error: 'Photo is not a valid JPEG, PNG or WebP image.', status: 400 };
  }
}

// Reads image metadata. Returns null for invalid or unsupported images.
async function inspectPhotoBuffer(buffer) {
  try {
    const meta = await sharp(buffer, { failOn: 'error' }).metadata();
    const width = meta.width || 0;
    const height = meta.height || 0;
    if (!width || !height) return null;
    return { width, height, format: meta.format };
  } catch (err) {
    return null;
  }
}

// True when a stored photo is small enough and within the 512 px limit.
function isPhotoAlreadySmall({ mime, buffer, meta }) {
  if (!meta) return false;
  const longest = Math.max(meta.width, meta.height);
  if (longest > PHOTO_MAX_DIMENSION) return false;
  if (mime === PHOTO_OUTPUT_MIME) return true;
  return buffer.length <= SMALL_PHOTO_MAX_BYTES;
}

// Reprocesses one stored photo data URL. Idempotent: small photos are skipped
// and returned unchanged. Returns { action, dataUrl, beforeBytes, afterBytes }
// or { action: 'invalid' } for unreadable photos.
async function processStoredPhotoDataUrl(value) {
  const decoded = decodePhotoDataUrl(value);
  if (!decoded) return { action: 'invalid' };

  const meta = await inspectPhotoBuffer(decoded.buffer);
  if (!meta) return { action: 'invalid' };

  if (isPhotoAlreadySmall({ ...decoded, meta })) {
    return { action: 'skipped', dataUrl: value, beforeBytes: decoded.buffer.length, afterBytes: decoded.buffer.length };
  }

  try {
    const resized = await resizePhotoBuffer(decoded.buffer);
    return {
      action: 'updated',
      dataUrl: toDataUrl(resized),
      beforeBytes: decoded.buffer.length,
      afterBytes: resized.length
    };
  } catch (err) {
    return { action: 'invalid' };
  }
}

module.exports = {
  PHOTO_MAX_DIMENSION,
  PHOTO_OUTPUT_MIME,
  PHOTO_OUTPUT_QUALITY,
  SMALL_PHOTO_MAX_BYTES,
  resizePhotoBuffer,
  preparePhotoDataUrl,
  inspectPhotoBuffer,
  isPhotoAlreadySmall,
  processStoredPhotoDataUrl
};
