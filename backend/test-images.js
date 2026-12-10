const assert = require('assert');
const {
  validateKey,
  sanitizeFilename,
  validateMimeAndExtension,
  detectImageFormatFromBuffer,
  encodeContentDisposition
} = require('./src/utils/imageValidation');

console.log('Running imageValidation unit tests...');

// Key validation
assert.strictEqual(validateKey('').valid, false);
assert.strictEqual(validateKey('   ').valid, false);
assert.strictEqual(validateKey('..').valid, false);
assert.strictEqual(validateKey('a/b').valid, false);
assert.strictEqual(validateKey('My_Key-1.test').valid, true);
assert.strictEqual(validateKey('My_Key-1.test').key, 'my_key-1.test');

// Filename sanitization
assert.strictEqual(sanitizeFilename('../../evil.png'), 'evil.png');
assert.strictEqual(sanitizeFilename('my photo (1).jpg'), 'my photo (1).jpg');

// MIME & extension
assert.strictEqual(validateMimeAndExtension('pic.JPG', 'image/jpeg').valid, true);
assert.strictEqual(validateMimeAndExtension('pic.png', 'image/jpeg').valid, false);
assert.strictEqual(validateMimeAndExtension('evil.svg', 'image/svg+xml').valid, false);

// Magic bytes
const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const gifBuf = Buffer.from('GIF89a000000', 'ascii');
const webpBuf = Buffer.from('RIFF0000WEBP', 'ascii');
const htmlBuf = Buffer.from('<html><script>', 'ascii');

assert.deepStrictEqual(detectImageFormatFromBuffer(jpegBuf), { mimeType: 'image/jpeg', format: 'JPEG' });
assert.deepStrictEqual(detectImageFormatFromBuffer(pngBuf), { mimeType: 'image/png', format: 'PNG' });
assert.deepStrictEqual(detectImageFormatFromBuffer(gifBuf), { mimeType: 'image/gif', format: 'GIF' });
assert.deepStrictEqual(detectImageFormatFromBuffer(webpBuf), { mimeType: 'image/webp', format: 'WEBP' });
assert.strictEqual(detectImageFormatFromBuffer(htmlBuf), null);

// Content-Disposition
const cd = encodeContentDisposition('attachment', 'hello "world".png');
assert(cd.startsWith('attachment; filename='));
assert(cd.includes("filename*=UTF-8''"));

console.log('ALL imageValidation unit tests PASSED!');
