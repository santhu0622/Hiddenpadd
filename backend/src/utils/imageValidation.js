const path = require('path');

const KEY_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const ALLOWED_FORMATS = {
  'image/jpeg': { format: 'JPEG', exts: ['.jpg', '.jpeg'] },
  'image/png': { format: 'PNG', exts: ['.png'] },
  'image/webp': { format: 'WEBP', exts: ['.webp'] },
  'image/gif': { format: 'GIF', exts: ['.gif'] }
};

function getLimits() {
  const maxMb = Number(process.env.IMAGE_MAX_FILE_SIZE_MB);
  const maxFileSizeBytes = (Number.isFinite(maxMb) && maxMb > 0 ? maxMb : 25) * 1024 * 1024;
  const maxPerKeyEnv = Number(process.env.IMAGE_MAX_PER_KEY);
  const maxImagesPerKey = Number.isFinite(maxPerKeyEnv) && maxPerKeyEnv > 0 ? maxPerKeyEnv : 100;
  return {
    maxFileSizeBytes,
    maxImagesPerKey,
    maxFilesPerBatch: 20
  };
}

function normalizeKey(rawKey) {
  return String(rawKey || '').trim().toLowerCase();
}

function validateKey(rawKey) {
  const norm = normalizeKey(rawKey);
  if (!norm) {
    return { valid: false, error: 'Please enter a key.' };
  }
  if (norm === '.' || norm === '..' || norm.includes('..')) {
    return { valid: false, error: 'Invalid key. Consecutive dots ("..") are not allowed.' };
  }
  if (!KEY_REGEX.test(norm)) {
    return {
      valid: false,
      error: 'Invalid key. Use 1–64 characters: letters, numbers, hyphens (-), underscores (_), or dots (.).'
    };
  }
  return { valid: true, key: norm };
}

function sanitizeFilename(rawName, fallbackExt = '') {
  const base = path.basename(String(rawName || '').trim());
  // Remove control characters, quotes, and filesystem-unsafe characters while preserving readable names
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\/\\:*?"<>|]/g, '_')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `image${fallbackExt}`;
  }

  if (cleaned.length > 180) {
    const ext = path.extname(cleaned);
    const stem = cleaned.slice(0, 180 - ext.length);
    return `${stem}${ext}`;
  }

  return cleaned;
}

function validateMimeAndExtension(filename, mimeType) {
  const normMime = String(mimeType || '').trim().toLowerCase();
  const spec = ALLOWED_FORMATS[normMime];
  if (!spec) {
    return {
      valid: false,
      error: 'Unsupported file format. Only JPEG, PNG, WebP, and GIF images are allowed.'
    };
  }

  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext && !spec.exts.includes(ext)) {
    return {
      valid: false,
      error: `File extension "${ext}" does not match MIME type "${normMime}".`
    };
  }

  return { valid: true, mimeType: normMime, format: spec.format };
}

/**
 * Inspects file header magic bytes to verify actual image format without altering file data.
 * @param {Buffer|Uint8Array} buf
 * @returns {{ mimeType: string, format: string } | null}
 */
function detectImageFormatFromBuffer(buf) {
  if (!buf || buf.length < 12) return null;

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', format: 'JPEG' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: 'image/png', format: 'PNG' };
  }

  // GIF: GIF87a or GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return { mimeType: 'image/gif', format: 'GIF' };
  }

  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { mimeType: 'image/webp', format: 'WEBP' };
  }

  return null;
}

function encodeContentDisposition(disposition, filename) {
  const safe = sanitizeFilename(filename);
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

module.exports = {
  ALLOWED_FORMATS,
  getLimits,
  normalizeKey,
  validateKey,
  sanitizeFilename,
  validateMimeAndExtension,
  detectImageFormatFromBuffer,
  encodeContentDisposition
};
