const mongoose = require('mongoose');
const { Readable } = require('stream');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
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
  if (!getIsMongoConnected()) {
    return {
      configured: false,
      driver: null,
      uploadStrategy: null,
      code: 'DATABASE_NOT_CONNECTED',
      reason:
        'MongoDB is not connected. Image Search requires durable shared database storage (MONGODB_URI) and will not fall back to local-only storage.',
      ...limits
    };
  }

  const requestedDriver = (process.env.IMAGE_STORAGE_DRIVER || '').trim().toLowerCase();
  const s3 = getS3Config();
  const anyS3VarSet = Boolean(s3.bucket || s3.accessKeyId || s3.secretAccessKey || s3.endpoint);
  const allS3RequiredSet = Boolean(s3.bucket && s3.accessKeyId && s3.secretAccessKey);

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

  if (requestedDriver === 'gridfs' || !isServerlessRuntime()) {
    // Netlify Functions enforce a 6 MB synchronous request/response body cap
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
      'Netlify serverless functions enforce a 6 MB payload limit. Configure S3-compatible object storage (S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT) to support 10 MB+ durable image sharing.',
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
    // Keep presigned PUT URLs compatible with R2/B2/MinIO browser uploads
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

module.exports = {
  getStorageStatus,
  buildObjectKey,
  createPresignedUploadUrl,
  verifyUploadedS3Object,
  deleteS3Object,
  createPresignedViewAndDownloadUrls,
  saveBufferToGridFS,
  openGridFSDownloadStream,
  deleteGridFSFile
};
