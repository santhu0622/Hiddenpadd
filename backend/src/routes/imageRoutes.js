const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const Image = require('../models/Image');
const { imageUploadLimiter, imageReadLimiter } = require('../middleware/rateLimit');
const {
  ALLOWED_FORMATS,
  validateKey,
  sanitizeFilename,
  validateMimeAndExtension,
  detectImageFormatFromBuffer,
  encodeContentDisposition
} = require('../utils/imageValidation');
const {
  getStorageStatus,
  buildObjectKey,
  buildPendingMetaKey,
  buildReadyMetaKey,
  putS3Json,
  getS3Json,
  countS3ImagesForKey,
  listS3ImagesForKey,
  createPresignedUploadUrl,
  verifyUploadedS3Object,
  deleteS3Object,
  createPresignedViewAndDownloadUrls,
  saveBufferToGridFS,
  openGridFSDownloadStream,
  deleteGridFSFile,
  saveToNetlifyBlobs,
  countNetlifyBlobsForKey,
  listNetlifyBlobsForKey,
  getNetlifyBlobMeta,
  getNetlifyBlobBinary
} = require('../services/imageStorage');

const router = express.Router();

function formatSizeMb(bytes) {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

async function serializeImage(img, storageStatus) {
  const baseUrl = `/api/images/${encodeURIComponent(img.key)}/${encodeURIComponent(img.imageId)}/file`;
  let previewUrl = baseUrl;
  let downloadUrl = `${baseUrl}?download=1`;

  if (img.storageDriver === 's3' && storageStatus.driver === 's3' && storageStatus.configured) {
    const urls = await createPresignedViewAndDownloadUrls(img);
    previewUrl = urls.previewUrl;
    downloadUrl = urls.downloadUrl;
  }

  return {
    imageId: img.imageId,
    key: img.key,
    originalFilename: img.originalFilename,
    mimeType: img.mimeType,
    format: img.format,
    sizeBytes: img.sizeBytes,
    storageDriver: img.storageDriver,
    uploadedAt: img.createdAt,
    previewUrl,
    downloadUrl
  };
}

function requireConfiguredStorage(res) {
  const status = getStorageStatus();
  if (!status.configured) {
    res.status(503).json({
      code: status.code || 'STORAGE_NOT_CONFIGURED',
      error: status.reason,
      storageConfigured: false,
      driver: status.driver
    });
    return null;
  }
  return status;
}

// GET /api/images/config — inspect durable storage availability & limits (no secrets exposed)
router.get('/config', imageReadLimiter, (req, res) => {
  const status = getStorageStatus();
  res.json({
    storageConfigured: status.configured,
    storageDriver: status.driver,
    uploadStrategy: status.uploadStrategy,
    code: status.code || null,
    reason: status.reason || null,
    limits: {
      maxFileSizeBytes: status.maxFileSizeBytes,
      maxFilesPerBatch: status.maxFilesPerBatch,
      maxImagesPerKey: status.maxImagesPerKey
    },
    allowedMimeTypes: Object.keys(ALLOWED_FORMATS)
  });
});

// GET /api/images/:key — list all images stored under a shared key
router.get('/:key', imageReadLimiter, async (req, res) => {
  try {
    const keyCheck = validateKey(req.params.key);
    if (!keyCheck.valid) {
      return res.status(400).json({ code: 'INVALID_KEY', error: keyCheck.error });
    }

    const status = requireConfiguredStorage(res);
    if (!status) return;

    let docs;
    if (status.driver === 's3') {
      docs = await listS3ImagesForKey(keyCheck.key);
    } else if (status.driver === 'netlify-blobs') {
      docs = await listNetlifyBlobsForKey(keyCheck.key);
    } else {
      docs = await Image.find({ key: keyCheck.key, status: 'ready' }).sort({ createdAt: -1 }).lean();
    }

    const images = await Promise.all(docs.map((doc) => serializeImage(doc, status)));

    return res.json({
      key: keyCheck.key,
      storageConfigured: true,
      storageDriver: status.driver,
      uploadStrategy: status.uploadStrategy,
      limits: {
        maxFileSizeBytes: status.maxFileSizeBytes,
        maxFilesPerBatch: status.maxFilesPerBatch,
        maxImagesPerKey: status.maxImagesPerKey
      },
      images
    });
  } catch (error) {
    console.error('Error listing images:', error);
    return res.status(500).json({ error: 'Failed to retrieve images for this key.' });
  }
});

// POST /api/images/:key/presign — issue short-lived presigned PUT URL for S3-compatible object storage
router.post('/:key/presign', imageUploadLimiter, async (req, res) => {
  try {
    const keyCheck = validateKey(req.params.key);
    if (!keyCheck.valid) {
      return res.status(400).json({ code: 'INVALID_KEY', error: keyCheck.error });
    }

    const status = requireConfiguredStorage(res);
    if (!status) return;

    if (status.driver !== 's3') {
      return res.status(400).json({
        code: 'UNSUPPORTED_UPLOAD_STRATEGY',
        error: 'Presigned uploads are only used with S3-compatible storage. Use /upload for GridFS.'
      });
    }

    const { filename, mimeType, sizeBytes } = req.body || {};
    const size = Number(sizeBytes);
    if (!Number.isFinite(size) || size <= 0) {
      return res.status(400).json({ code: 'INVALID_SIZE', error: 'File appears to be empty.' });
    }
    if (size > status.maxFileSizeBytes) {
      return res.status(413).json({
        code: 'FILE_TOO_LARGE',
        error: `File exceeds the ${formatSizeMb(status.maxFileSizeBytes)} per-image upload limit.`
      });
    }

    const mimeCheck = validateMimeAndExtension(filename, mimeType);
    if (!mimeCheck.valid) {
      return res.status(400).json({ code: 'INVALID_FILE_TYPE', error: mimeCheck.error });
    }

    const currentCount = await countS3ImagesForKey(keyCheck.key);
    if (currentCount >= status.maxImagesPerKey) {
      return res.status(400).json({
        code: 'KEY_IMAGE_LIMIT_REACHED',
        error: `This key already has the maximum of ${status.maxImagesPerKey} images.`
      });
    }

    const imageId = crypto.randomUUID();
    const ext = ALLOWED_FORMATS[mimeCheck.mimeType].exts[0];
    const safeFilename = sanitizeFilename(filename, ext);
    const objectKey = buildObjectKey(keyCheck.key, imageId, safeFilename);

    await putS3Json(buildPendingMetaKey(keyCheck.key, imageId), {
      imageId,
      key: keyCheck.key,
      originalFilename: safeFilename,
      mimeType: mimeCheck.mimeType,
      format: mimeCheck.format,
      sizeBytes: size,
      storageDriver: 's3',
      objectKey,
      status: 'pending',
      createdAt: new Date().toISOString()
    });

    const presigned = await createPresignedUploadUrl({
      objectKey,
      mimeType: mimeCheck.mimeType,
      sizeBytes: size
    });

    return res.status(201).json({
      imageId,
      uploadUrl: presigned.uploadUrl,
      method: 'PUT',
      headers: {
        'Content-Type': mimeCheck.mimeType
      },
      expiresInSeconds: presigned.expiresInSeconds
    });
  } catch (error) {
    console.error('Error creating presigned upload URL:', error);
    return res.status(500).json({ error: 'Failed to prepare image upload.' });
  }
});

// POST /api/images/:key/confirm — verify uploaded S3 object bytes and mark metadata ready
router.post('/:key/confirm', imageUploadLimiter, async (req, res) => {
  try {
    const keyCheck = validateKey(req.params.key);
    if (!keyCheck.valid) {
      return res.status(400).json({ code: 'INVALID_KEY', error: keyCheck.error });
    }

    const status = requireConfiguredStorage(res);
    if (!status) return;

    if (status.driver !== 's3') {
      return res.status(400).json({
        code: 'UNSUPPORTED_UPLOAD_STRATEGY',
        error: 'Confirm endpoint is only used with S3-compatible storage.'
      });
    }

    const { imageId } = req.body || {};
    if (!imageId || typeof imageId !== 'string') {
      return res.status(400).json({ code: 'INVALID_IMAGE_ID', error: 'Missing imageId.' });
    }

    const readyMetaKey = buildReadyMetaKey(keyCheck.key, imageId);
    const pendingMetaKey = buildPendingMetaKey(keyCheck.key, imageId);

    const existingReady = await getS3Json(readyMetaKey);
    if (existingReady) {
      return res.json({ image: await serializeImage(existingReady, status) });
    }

    const img = await getS3Json(pendingMetaKey);
    if (!img) {
      return res.status(404).json({ code: 'NOT_FOUND', error: 'Pending upload record not found.' });
    }

    try {
      const verified = await verifyUploadedS3Object(img.objectKey, status.maxFileSizeBytes);
      const readyDoc = {
        ...img,
        sizeBytes: verified.sizeBytes,
        mimeType: verified.mimeType,
        format: verified.format,
        status: 'ready',
        createdAt: new Date().toISOString()
      };
      await putS3Json(readyMetaKey, readyDoc);
      await deleteS3Object(pendingMetaKey);
      return res.json({ image: await serializeImage(readyDoc, status) });
    } catch (verifyErr) {
      await deleteS3Object(pendingMetaKey);
      const code = verifyErr.statusCode || 400;
      return res.status(code).json({
        code: code === 413 ? 'FILE_TOO_LARGE' : 'UPLOAD_VERIFICATION_FAILED',
        error: verifyErr.message || 'Uploaded file failed verification.'
      });
    }
  } catch (error) {
    console.error('Error confirming upload:', error);
    return res.status(500).json({ error: 'Failed to confirm uploaded image.' });
  }
});

// POST /api/images/:key/upload — direct multipart upload for MongoDB GridFS durable storage
router.post('/:key/upload', imageUploadLimiter, (req, res) => {
  const keyCheck = validateKey(req.params.key);
  if (!keyCheck.valid) {
    return res.status(400).json({ code: 'INVALID_KEY', error: keyCheck.error });
  }

  const status = requireConfiguredStorage(res);
  if (!status) return;

  if (status.driver !== 'gridfs' && status.driver !== 'netlify-blobs') {
    return res.status(400).json({
      code: 'USE_PRESIGNED_UPLOAD',
      error: 'Direct upload is disabled when S3 object storage is active. Use /presign instead.'
    });
  }

  const uploadMiddleware = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: status.maxFileSizeBytes,
      files: status.maxFilesPerBatch
    }
  }).any();

  uploadMiddleware(req, res, async (mulErr) => {
    if (mulErr) {
      if (mulErr.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          code: 'FILE_TOO_LARGE',
          error: `File exceeds the ${formatSizeMb(status.maxFileSizeBytes)} per-image limit.`
        });
      }
      if (mulErr.code === 'LIMIT_FILE_COUNT') {
        return res.status(400).json({
          code: 'TOO_MANY_FILES',
          error: `Maximum ${status.maxFilesPerBatch} files can be uploaded per batch.`
        });
      }
      return res.status(400).json({
        code: 'UPLOAD_ERROR',
        error: mulErr.message || 'Invalid multipart upload.'
      });
    }

    try {
      const files = Array.isArray(req.files) ? req.files : [];
      if (files.length === 0) {
        return res.status(400).json({ code: 'NO_FILES', error: 'No image files were provided.' });
      }

      const existingCount = status.driver === 'netlify-blobs'
        ? await countNetlifyBlobsForKey(keyCheck.key)
        : await Image.countDocuments({ key: keyCheck.key, status: 'ready' });
      if (existingCount + files.length > status.maxImagesPerKey) {
        return res.status(400).json({
          code: 'KEY_IMAGE_LIMIT_REACHED',
          error: `Key "${keyCheck.key}" can store at most ${status.maxImagesPerKey} images (currently ${existingCount}).`
        });
      }

      const prepared = [];
      for (const file of files) {
        if (!file.buffer || file.buffer.length === 0) {
          return res.status(400).json({
            code: 'EMPTY_FILE',
            error: `File "${file.originalname || 'unknown'}" is empty.`
          });
        }

        const detected = detectImageFormatFromBuffer(file.buffer);
        if (!detected) {
          return res.status(400).json({
            code: 'INVALID_FILE_TYPE',
            error: `File "${file.originalname || 'unknown'}" is not a valid JPEG, PNG, WebP, or GIF image.`
          });
        }

        const reportedMime = String(file.mimetype || '').trim().toLowerCase();
        if (reportedMime && reportedMime !== 'application/octet-stream') {
          const mimeCheck = validateMimeAndExtension(file.originalname, reportedMime);
          if (!mimeCheck.valid) {
            return res.status(400).json({ code: 'INVALID_FILE_TYPE', error: mimeCheck.error });
          }
        }

        const ext = ALLOWED_FORMATS[detected.mimeType].exts[0];
        const safeFilename = sanitizeFilename(file.originalname, ext);
        prepared.push({
          buffer: file.buffer,
          originalFilename: safeFilename,
          mimeType: detected.mimeType,
          format: detected.format,
          sizeBytes: file.buffer.length
        });
      }

      const savedImages = [];
      for (const item of prepared) {
        const imageId = crypto.randomUUID();
        if (status.driver === 'netlify-blobs') {
          const meta = {
            imageId,
            key: keyCheck.key,
            originalFilename: item.originalFilename,
            mimeType: item.mimeType,
            format: item.format,
            sizeBytes: item.sizeBytes,
            storageDriver: 'netlify-blobs',
            status: 'ready',
            createdAt: new Date().toISOString()
          };
          await saveToNetlifyBlobs({
            key: keyCheck.key,
            imageId,
            buffer: item.buffer,
            meta
          });
          savedImages.push(await serializeImage(meta, status));
        } else {
          const { fileId } = await saveBufferToGridFS({
            buffer: item.buffer,
            filename: `${imageId}-${item.originalFilename}`,
            mimeType: item.mimeType,
            metadata: {
              imageId,
              key: keyCheck.key,
              originalFilename: item.originalFilename
            }
          });

          try {
            const doc = await Image.create({
              imageId,
              key: keyCheck.key,
              originalFilename: item.originalFilename,
              mimeType: item.mimeType,
              format: item.format,
              sizeBytes: item.sizeBytes,
              storageDriver: 'gridfs',
              gridfsFileId: fileId,
              status: 'ready'
            });
            savedImages.push(await serializeImage(doc.toObject(), status));
          } catch (dbErr) {
            await deleteGridFSFile(fileId);
            throw dbErr;
          }
        }
      }

      return res.status(201).json({
        key: keyCheck.key,
        count: savedImages.length,
        images: savedImages
      });
    } catch (error) {
      console.error('Error storing uploaded image in GridFS:', error);
      return res.status(500).json({ error: 'Server error while saving image.' });
    }
  });
});

// GET /api/images/:key/:imageId/file — preview inline or download untouched original (?download=1)
router.get('/:key/:imageId/file', imageReadLimiter, async (req, res) => {
  try {
    const keyCheck = validateKey(req.params.key);
    if (!keyCheck.valid) {
      return res.status(400).json({ code: 'INVALID_KEY', error: keyCheck.error });
    }

    const status = requireConfiguredStorage(res);
    if (!status) return;

    const imageId = String(req.params.imageId || '').trim();
    let img;
    if (status.driver === 's3') {
      img = await getS3Json(buildReadyMetaKey(keyCheck.key, imageId));
    } else if (status.driver === 'netlify-blobs') {
      img = await getNetlifyBlobMeta(keyCheck.key, imageId);
    } else {
      img = await Image.findOne({ key: keyCheck.key, imageId, status: 'ready' }).lean();
    }

    if (!img) {
      return res.status(404).json({ code: 'NOT_FOUND', error: 'Image not found for this key.' });
    }

    const isDownload = req.query.download === '1' || req.query.download === 'true';

    if (img.storageDriver === 's3') {
      const urls = await createPresignedViewAndDownloadUrls(img);
      return res.redirect(302, isDownload ? urls.downloadUrl : urls.previewUrl);
    }

    if (img.storageDriver === 'netlify-blobs') {
      const bin = await getNetlifyBlobBinary(img.key, img.imageId);
      if (!bin) {
        return res.status(404).json({ error: 'Stored image binary could not be read.' });
      }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', img.mimeType);
      res.setHeader('Content-Length', String(bin.length));
      res.setHeader(
        'Content-Disposition',
        encodeContentDisposition(isDownload ? 'attachment' : 'inline', img.originalFilename)
      );
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.send(bin);
    }

    if (img.storageDriver === 'gridfs' && img.gridfsFileId) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', img.mimeType);
      res.setHeader('Content-Length', String(img.sizeBytes));
      res.setHeader(
        'Content-Disposition',
        encodeContentDisposition(isDownload ? 'attachment' : 'inline', img.originalFilename)
      );
      res.setHeader('Cache-Control', 'private, max-age=300');

      const stream = openGridFSDownloadStream(img.gridfsFileId);
      stream.on('error', (streamErr) => {
        console.error('GridFS stream error:', streamErr);
        if (!res.headersSent) {
          res.status(404).json({ error: 'Stored image binary could not be read.' });
        } else {
          res.end();
        }
      });
      return stream.pipe(res);
    }

    return res.status(500).json({ error: 'Unsupported image storage reference.' });
  } catch (error) {
    console.error('Error serving image file:', error);
    return res.status(500).json({ error: 'Failed to retrieve image file.' });
  }
});

module.exports = router;
