const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_PHOTO_BYTES,
  PHOTO_MIME_TYPES,
  PUBLIC_TEAM_WHERE,
  validatePhotoDataUrl,
  decodePhotoDataUrl,
  buildTeamProfileData,
  selfRemovalError,
  toTeamMember,
  toPublicTeamMember
} = require('../lib/teamProfile');

const pngDataUrl = 'data:image/png;base64,' + Buffer.from('fake png bytes').toString('base64');

test('public team query shows only active, opted-in non-client users', () => {
  assert.deepEqual(PUBLIC_TEAM_WHERE, {
    isActive: true,
    showOnSite: true,
    role: { not: 'CLIENT' }
  });
});

test('accepts JPEG, PNG and WebP photo data URLs', () => {
  assert.deepEqual(PHOTO_MIME_TYPES, ['image/jpeg', 'image/png', 'image/webp']);
  for (const mime of PHOTO_MIME_TYPES) {
    const dataUrl = `data:${mime};base64,` + Buffer.from('image bytes').toString('base64');
    const result = validatePhotoDataUrl(dataUrl);
    assert.equal(result.error, undefined);
    assert.equal(result.dataUrl, dataUrl);
  }
});

test('rejects wrong photo type, bad format and invalid base64 with 400', () => {
  const gif = 'data:image/gif;base64,' + Buffer.from('gif bytes').toString('base64');
  const wrongType = validatePhotoDataUrl(gif);
  assert.equal(wrongType.status, 400);
  assert.equal(wrongType.error, 'Photo must be a JPEG, PNG or WebP image.');

  assert.equal(validatePhotoDataUrl('https://example.com/a.png').error, 'photoDataUrl must be a base64 image data URL.');
  assert.equal(validatePhotoDataUrl('data:image/png,raw').error, 'photoDataUrl must be a base64 image data URL.');
  assert.equal(validatePhotoDataUrl('data:image/png;base64,***').error, 'photoDataUrl contains invalid base64 data.');
  assert.equal(validatePhotoDataUrl(123).status, 400);
});

test('allows a photo at 2 MB and rejects anything larger with 413', () => {
  const atLimit = 'data:image/jpeg;base64,' + Buffer.alloc(MAX_PHOTO_BYTES, 1).toString('base64');
  assert.equal(validatePhotoDataUrl(atLimit).error, undefined);

  const tooLarge = 'data:image/jpeg;base64,' + Buffer.alloc(MAX_PHOTO_BYTES + 1, 1).toString('base64');
  const result = validatePhotoDataUrl(tooLarge);
  assert.equal(result.status, 413);
  assert.equal(result.error, 'Photo is too large. Maximum size is 2 MB.');
});

test('decodePhotoDataUrl returns raw image bytes and never non-image data', () => {
  const decoded = decodePhotoDataUrl(pngDataUrl);
  assert.equal(decoded.mime, 'image/png');
  assert.equal(decoded.buffer.toString('utf8'), 'fake png bytes');

  assert.equal(decodePhotoDataUrl('data:text/html;base64,' + Buffer.from('<script>').toString('base64')), null);
  assert.equal(decodePhotoDataUrl('https://example.com/a.png'), null);
  assert.equal(decodePhotoDataUrl(null), null);
  assert.equal(decodePhotoDataUrl('data:image/png;base64,'), null);
});

test('buildTeamProfileData accepts public profile fields and defaults showOnSite off on provision', () => {
  const provision = buildTeamProfileData({
    siteTitle: ' Founder & Technical Director ',
    bio: ' Bio text ',
    profileImage: ' https://example.com/me.png ',
    photoDataUrl: pngDataUrl
  });
  assert.equal(provision.error, undefined);
  assert.equal(provision.data.siteTitle, 'Founder & Technical Director');
  assert.equal(provision.data.bio, 'Bio text');
  assert.equal(provision.data.profileImage, 'https://example.com/me.png');
  assert.equal(provision.data.showOnSite, false);
  assert.equal(provision.data.photoData, pngDataUrl);

  const shown = buildTeamProfileData({ showOnSite: true });
  assert.equal(shown.data.showOnSite, true);

  assert.equal(buildTeamProfileData({ showOnSite: 'yes' }).error, 'showOnSite must be true or false.');
});

test('buildTeamProfileData handles photo removal and partial updates', () => {
  const update = buildTeamProfileData({ removePhoto: true, bio: 'New bio' }, { partial: true });
  assert.equal(update.error, undefined);
  assert.deepEqual(update.data, { photoData: null, bio: 'New bio' });

  const photoWins = buildTeamProfileData({ removePhoto: true, photoDataUrl: pngDataUrl }, { partial: true });
  assert.equal(photoWins.data.photoData, pngDataUrl);

  const untouched = buildTeamProfileData({}, { partial: true });
  assert.deepEqual(untouched.data, {});
});

test('self protection blocks own removal but allows other executives', () => {
  const actor = 'sayibu-id';
  assert.equal(selfRemovalError(actor, actor), 'You cannot remove your own account.');
  assert.equal(selfRemovalError(actor, 'duplicate-exec-id'), null);
  assert.equal(selfRemovalError(actor, 'other-user-id'), null);
});

test('shapes public and admin team members with photoUrl fallback', () => {
  const user = {
    id: 'u1',
    fullName: 'SAYIBU ALABANI',
    role: 'EXECUTIVE_TECHNICAL_DIRECTOR',
    siteTitle: 'Founder & Technical Director',
    bio: 'Bio',
    profileImage: 'https://example.com/fallback.png',
    showOnSite: true
  };

  assert.deepEqual(toPublicTeamMember(user, false), {
    id: 'u1',
    fullName: 'SAYIBU ALABANI',
    role: 'EXECUTIVE_TECHNICAL_DIRECTOR',
    siteTitle: 'Founder & Technical Director',
    bio: 'Bio',
    profileImage: 'https://example.com/fallback.png',
    photoUrl: 'https://example.com/fallback.png'
  });

  const withPhoto = toPublicTeamMember(user, true);
  assert.equal(withPhoto.photoUrl, '/api/public/team/u1/photo');

  const admin = toTeamMember(user, true);
  assert.equal(admin.hasPhoto, true);
  assert.equal(admin.photoUrl, '/api/public/team/u1/photo');
  assert.equal(admin.showOnSite, true);
  assert.equal('photoData' in admin, false);

  const noFallback = toPublicTeamMember({ ...user, profileImage: null }, false);
  assert.equal(noFallback.photoUrl, null);
});
