// Pure helpers for team public profiles and uploaded profile photos.
const { splitDataUrl } = require('./clientPortal');

const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const PUBLIC_TEAM_WHERE = { isActive: true, showOnSite: true, role: { not: 'CLIENT' } };
const SELF_REMOVAL_ERROR = 'You cannot remove your own account.';

function optionalText(value, maxLength) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return null;
  return text.slice(0, maxLength);
}

// Validates an uploaded photo data URL. Returns { dataUrl } or
// { error, status } (status 413 when the decoded photo is over 2 MB).
function validatePhotoDataUrl(value) {
  if (typeof value !== 'string') {
    return { error: 'photoDataUrl must be a base64 image data URL.', status: 400 };
  }

  const parts = splitDataUrl(value.trim());
  if (!parts) {
    return { error: 'photoDataUrl must be a base64 image data URL.', status: 400 };
  }

  if (!PHOTO_MIME_TYPES.includes(parts.mime)) {
    return { error: 'Photo must be a JPEG, PNG or WebP image.', status: 400 };
  }

  const payload = parts.payload.replace(/\s+/g, '');
  if (!payload || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 === 1) {
    return { error: 'photoDataUrl contains invalid base64 data.', status: 400 };
  }

  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  const byteLength = Math.floor((payload.length * 3) / 4) - padding;
  if (byteLength <= 0) {
    return { error: 'photoDataUrl contains invalid base64 data.', status: 400 };
  }
  if (byteLength > MAX_PHOTO_BYTES) {
    return { error: 'Photo is too large. Maximum size is 2 MB.', status: 413 };
  }

  return { dataUrl: `data:${parts.mime};base64,${payload}` };
}

// Decodes a stored photo data URL to raw image bytes. Returns null for
// anything that is not a valid JPEG, PNG or WebP data URL.
function decodePhotoDataUrl(value) {
  const parts = splitDataUrl(typeof value === 'string' ? value.trim() : value);
  if (!parts) return null;
  if (!PHOTO_MIME_TYPES.includes(parts.mime)) return null;

  const payload = parts.payload.replace(/\s+/g, '');
  if (!payload || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 === 1) return null;

  const buffer = Buffer.from(payload, 'base64');
  if (!buffer.length) return null;
  return { mime: parts.mime, buffer };
}

// Builds Prisma-ready profile fields for provision (partial=false) and
// update (partial=true). Returns { data } or { error, status }.
function buildTeamProfileData(body = {}, { partial = false } = {}) {
  const data = {};

  const siteTitle = optionalText(body.siteTitle, 200);
  if (siteTitle !== undefined) data.siteTitle = siteTitle;

  const bio = optionalText(body.bio, 4000);
  if (bio !== undefined) data.bio = bio;

  const profileImage = optionalText(body.profileImage, 1000);
  if (profileImage !== undefined) data.profileImage = profileImage;

  if (body.showOnSite !== undefined) {
    if (typeof body.showOnSite !== 'boolean') {
      return { error: 'showOnSite must be true or false.', status: 400 };
    }
    data.showOnSite = body.showOnSite;
  } else if (!partial) {
    data.showOnSite = false;
  }

  if (body.removePhoto === true) data.photoData = null;

  if (body.photoDataUrl !== undefined && body.photoDataUrl !== null && body.photoDataUrl !== '') {
    const photo = validatePhotoDataUrl(body.photoDataUrl);
    if (photo.error) return photo;
    data.photoData = photo.dataUrl;
  }

  return { data };
}

function selfRemovalError(actorId, targetId) {
  if (actorId && targetId && String(actorId) === String(targetId)) return SELF_REMOVAL_ERROR;
  return null;
}

function photoUrlFor(user, hasPhoto) {
  return hasPhoto ? `/api/public/team/${user.id}/photo` : (user.profileImage || null);
}

// Shapes one user for GET /api/team (never includes raw photoData bytes).
function toTeamMember(user, hasPhoto) {
  return {
    ...user,
    hasPhoto: Boolean(hasPhoto),
    photoUrl: photoUrlFor(user, hasPhoto)
  };
}

// Shapes one user for GET /api/public/team.
function toPublicTeamMember(user, hasPhoto) {
  return {
    id: user.id,
    fullName: user.fullName,
    role: user.role,
    siteTitle: user.siteTitle ?? null,
    bio: user.bio ?? null,
    profileImage: user.profileImage ?? null,
    photoUrl: photoUrlFor(user, hasPhoto)
  };
}

module.exports = {
  MAX_PHOTO_BYTES,
  PHOTO_MIME_TYPES,
  PUBLIC_TEAM_WHERE,
  SELF_REMOVAL_ERROR,
  validatePhotoDataUrl,
  decodePhotoDataUrl,
  buildTeamProfileData,
  selfRemovalError,
  toTeamMember,
  toPublicTeamMember
};
