const mongoose = require('mongoose');
const { Readable } = require('stream');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { getStore } = require('@netlify/blobs');
const { getIsMongoConnected } = require('../config/db');
const {
  getLimits,
  detectImageFormatFromBuffer,
  encodeContentDisposition
} = require('../utils/imageValidation');

let cachedS3Client = null;
let cachedS3ConfigKey = null;

function isServerlessRuntime() {
  return Boolean(
    process.env.NETLIFY ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.LAMBDA_TASK_ROOT
  );
}

function getS3Config() {
  return {
    bucket: (process.env.S3_BUCKET || '').trim(),
    endpoint: (process.env.S3_ENDPOINT || '').trim(),
    region: (process.env.S3_REGION || '').trim(),
    accessKeyId: (process.env.S3_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: (process.env.S3_SECRET_ACCESS_KEY || '').trim(),
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true'
  };
}

function getStorageStatus() {
  const limits = getLimits();
  const requestedDriver = (process.env.IMAGE_STORAGE_DRIVER || '').trim().toLowerCase();
  const s3 = getS3Config();
  const anyS3VarSet = Boolean(s3.bucket || s3.accessKeyId || s3.secretAccessKey || s3.endpoint);
  const allS3RequiredSet = Boolean(s3.bucket && s3.accessKeyId && s3.secretAccessKey);

  // 1. S3-compatible object storage works independently WITHOUT MongoDB
  if (requestedDriver === 's3' || (requestedDriver !== 'gridfs' && anyS3VarSet)) {
    if (!allS3RequiredSet) {
      return {
        configured: false,
        driver: 's3',
        uploadStrategy: null,
        code: 'S3_CONFIG_INCOMPLETE',
        reason:
          'S3-compatible object storage is partially configured. Set S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY (plus S3_ENDPOINT for Cloudflare R2/B2/MinIO).',
        ...limits
      };
    }
    return {
      configured: true,
      driver: 's3',
      uploadStrategy: 'presigned',
      reason: null,
      ...limits
    };
  }

  // 2. Netlify Blobs (built into Netlify, zero external accounts, capped at 4.5 MB by Lambda payload limit)
  if (requestedDriver === 'netlify-blobs' || (requestedDriver !== 'gridfs' && Boolean(process.env.NETLIFY))) {
    return {
      configured: true,
      driver: 'netlify-blobs',
      uploadStrategy: 'direct',
      reason: null,
      ...limits,
      maxFileSizeBytes: Math.min(limits.maxFileSizeBytes, Math.floor(4.5 * 1024 * 1024))
    };
  }

  // 3. GridFS fallback (requires MongoDB)
  if (!getIsMongoConnected()) {
    return {
      configured: false,
      driver: null,
      uploadStrategy: null,
      code: 'STORAGE_NOT_CONFIGURED',
      reason:
        'Image storage is not configured. On Netlify this uses Netlify Blobs automatically; locally or on Render, configure MONGODB_URI or S3_BUCKET.',
      ...limits
    };
  }

  if (requestedDriver === 'gridfs' || !isServerlessRuntime()) {
    const maxFileSizeBytes = isServerlessRuntime()
      ? Math.min(limits.maxFileSizeBytes, Math.floor(4.5 * 1024 * 1024))
      : limits.maxFileSizeBytes;

    return {
      configured: true,
      driver: 'gridfs',
      uploadStrategy: 'direct',
      reason: null,
      ...limits,
      maxFileSizeBytes
    };
  }

  return {
    configured: false,
    driver: null,
    uploadStrategy: null,
    code: 'OBJECT_STORAGE_REQUIRED',
    reason:
      'Configure S3-compatible object storage (S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT) to support 10 MB+ durable image sharing.',
    ...limits
  };
}

function getS3Client() {
  const cfg = getS3Config();
  const configKey = JSON.stringify(cfg);
  if (cachedS3Client && cachedS3ConfigKey === configKey) {
    return { client: cachedS3Client, bucket: cfg.bucket };
  }

  const region = cfg.region || (cfg.endpoint ? 'auto' : 'us-east-1');
  const clientConfig = {
    region,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey
    },
    forcePathStyle: cfg.forcePathStyle,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED'
  };
  if (cfg.endpoint) {
    clientConfig.endpoint = cfg.endpoint;
  }

  cachedS3Client = new S3Client(clientConfig);
  cachedS3ConfigKey = configKey;
  return { client: cachedS3Client, bucket: cfg.bucket };
}

function buildObjectKey(key, imageId, safeFilename) {
  return `images/${key}/${imageId}-${safeFilename}`;
}

function buildPendingMetaKey(key, imageId) {
  return `pending/${key}/${imageId}.json`;
}

function buildReadyMetaKey(key, imageId) {
  return `meta/${key}/${imageId}.json`;
}

async function createPresignedUploadUrl({ objectKey, mimeType, sizeBytes }) {
  const { client, bucket } = getS3Client();
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: objectKey,
    ContentType: mimeType,
    ContentLength: sizeBytes
  });
  const uploadUrl = await getSignedUrl(client, command, { expiresIn: 300 });
  return { uploadUrl, expiresInSeconds: 300 };
}

async function streamToBuffer(body) {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (typeof body.transformToByteArray === 'function') {
    const arr = await body.transformToByteArray();
    return Buffer.from(arr);
  }
  const chunks = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function deleteS3Object(objectKey) {
  if (!objectKey) return;
  try {
    const { client, bucket } = getS3Client();
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey }));
  } catch (err) {
    console.warn('Failed to delete S3 object:', objectKey, err.message);
  }
}

async function putS3Json(s3Key, obj) {
  const { client, bucket } = getS3Client();
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: s3Key,
      Body: JSON.stringify(obj),
      ContentType: 'application/json'
    })
  );
}

async function getS3Json(s3Key) {
  try {
    const { client, bucket } = getS3Client();
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: s3Key }));
    const buf = await streamToBuffer(res.Body);
    return JSON.parse(buf.toString('utf8'));
  } catch (err) {
    if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw err;
  }
}

async function countS3ImagesForKey(key) {
  const { client, bucket } = getS3Client();
  const res = await client.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: `meta/${key}/`
    })
  );
  return Array.isArray(res.Contents) ? res.Contents.length : 0;
}

async function listS3ImagesForKey(key) {
  const { client, bucket } = getS3Client();
  const res = await client.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: `meta/${key}/`
    })
  );
  const contents = Array.isArray(res.Contents) ? res.Contents : [];
  if (contents.length === 0) return [];

  const items = await Promise.all(contents.map((entry) => getS3Json(entry.Key)));
  return items
    .filter(Boolean)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

async function verifyUploadedS3Object(objectKey, maxFileSizeBytes) {
  const { client, bucket } = getS3Client();
  const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey }));
  const actualSize = Number(head.ContentLength || 0);

  if (!actualSize || actualSize <= 0) {
    await deleteS3Object(objectKey);
    throw Object.assign(new Error('Uploaded file is empty.'), { statusCode: 400 });
  }
  if (actualSize > maxFileSizeBytes) {
    await deleteS3Object(objectKey);
    throw Object.assign(
      new Error(`Uploaded file exceeds maximum allowed size (${Math.round(maxFileSizeBytes / (1024 * 1024))} MB).`),
      { statusCode: 413 }
    );
  }

  const rangeRes = await client.send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: objectKey,
      Range: 'bytes=0-15'
    })
  );
  const headerBuf = await streamToBuffer(rangeRes.Body);
  const detected = detectImageFormatFromBuffer(headerBuf);
  if (!detected) {
    await deleteS3Object(objectKey);
    throw Object.assign(
      new Error('Uploaded file is not a valid JPEG, PNG, WebP, or GIF image.'),
      { statusCode: 400 }
    );
  }

  return {
    sizeBytes: actualSize,
    mimeType: detected.mimeType,
    format: detected.format
  };
}

async function createPresignedViewAndDownloadUrls(image) {
  const { client, bucket } = getS3Client();

  const viewCmd = new GetObjectCommand({
    Bucket: bucket,
    Key: image.objectKey,
    ResponseContentType: image.mimeType,
    ResponseContentDisposition: encodeContentDisposition('inline', image.originalFilename)
  });

  const downloadCmd = new GetObjectCommand({
    Bucket: bucket,
    Key: image.objectKey,
    ResponseContentType: image.mimeType,
    ResponseContentDisposition: encodeContentDisposition('attachment', image.originalFilename)
  });

  const [previewUrl, downloadUrl] = await Promise.all([
    getSignedUrl(client, viewCmd, { expiresIn: 900 }),
    getSignedUrl(client, downloadCmd, { expiresIn: 900 })
  ]);

  return { previewUrl, downloadUrl };
}

function getGridFSBucket() {
  if (!mongoose.connection || !mongoose.connection.db) {
    throw new Error('MongoDB connection is not ready for GridFS.');
  }
  return new mongoose.mongo.GridFSBucket(mongoose.connection.db, {
    bucketName: 'stickypad_images'
  });
}

function saveBufferToGridFS({ buffer, filename, mimeType, metadata }) {
  return new Promise((resolve, reject) => {
    const bucket = getGridFSBucket();
    const uploadStream = bucket.openUploadStream(filename, {
      contentType: mimeType,
      metadata
    });

    const source = Readable.from(buffer);
    source.on('error', reject);
    uploadStream.on('error', reject);
    uploadStream.on('finish', () => {
      resolve({ fileId: uploadStream.id });
    });

    source.pipe(uploadStream);
  });
}

function openGridFSDownloadStream(fileId) {
  const bucket = getGridFSBucket();
  return bucket.openDownloadStream(fileId);
}

async function deleteGridFSFile(fileId) {
  if (!fileId) return;
  try {
    const bucket = getGridFSBucket();
    await bucket.delete(fileId);
  } catch (err) {
    console.warn('Failed to delete GridFS file:', String(fileId), err.message);
  }
}

function getNetlifyBlobsStore() {
  return getStore('stickypad-images');
}

async function saveToNetlifyBlobs({ key, imageId, buffer, meta }) {
  const store = getNetlifyBlobsStore();
  const binaryKey = `images/${key}/${imageId}`;
  const metaKey = `meta/${key}/${imageId}.json`;
  const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  await store.set(binaryKey, uint8);
  await store.setJSON(metaKey, meta);
}

async function countNetlifyBlobsForKey(key) {
  const store = getNetlifyBlobsStore();
  const { blobs } = await store.list({ prefix: `meta/${key}/` });
  return Array.isArray(blobs) ? blobs.length : 0;
}

async function listNetlifyBlobsForKey(key) {
  const store = getNetlifyBlobsStore();
  const { blobs } = await store.list({ prefix: `meta/${key}/` });
  if (!Array.isArray(blobs) || blobs.length === 0) return [];
  const items = await Promise.all(blobs.map((b) => store.get(b.key, { type: 'json' })));
  return items
    .filter(Boolean)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

async function getNetlifyBlobMeta(key, imageId) {
  const store = getNetlifyBlobsStore();
  return store.get(`meta/${key}/${imageId}.json`, { type: 'json' });
}

async function getNetlifyBlobBinary(key, imageId) {
  const store = getNetlifyBlobsStore();
  const ab = await store.get(`images/${key}/${imageId}`, { type: 'arrayBuffer' });
  if (!ab) return null;
  return Buffer.from(ab);
}

module.exports = {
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
};
