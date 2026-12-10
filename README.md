# STICKY PAD

A minimal, dark-mode coding & sharing utility for text notes, permanent read-only sticky notes, and untouched original images organized by shared keys.

## Features

- **Search**: Shared read/write text/code pad per key (`normal` namespace).
- **Sticky Search**: Shared pad that can be permanently locked as read-only (`sticky` namespace).
- **Image Search**: Shared image collection per key (`image` namespace):
  - **Upload Images**: Multi-file selection and drag-and-drop with per-file progress, validation, and retry.
  - **View Images**: Preview stored images (including animated GIFs), inspect filename/format/size/upload date, **Download original** byte-for-byte, or **Download All (.zip)** (uncompressed STORE mode).
  - **Zero Quality Loss**: Originals are stored and served untouched (no resizing, recompression, format conversion, or EXIF stripping).

## Shared-Key Access Model

- Keys are normalized (`trim().toLowerCase()`) and validated (`^[a-z0-9][a-z0-9._-]{0,63}$` for Image Search).
- Anyone who enters the same key can view and download all images stored under that key from any device.
- Uploading more images to an existing key appends them using unique `imageId`s, preventing accidental filename overwrites.

## Durable Image Storage Architecture

Image Search **never** uses `localStorage`, `sessionStorage`, or local ephemeral disk as shared storage. If durable storage is not configured, `/api/images/*` returns `503 Service Unavailable` with a clear message.

### Option A: S3-Compatible Object Storage (Recommended for Netlify & Render)
Uses **Cloudflare R2**, **AWS S3**, **Backblaze B2**, or **MinIO** with backend-signed short-lived presigned URLs + MongoDB for metadata:
- Bypasses Netlify Functions' 6 MB payload limit so **10 MB–25 MB** originals upload and download directly without touching serverless memory.
- Credentials stay strictly on the server (`process.env`).
- Server verifies uploaded objects (`HeadObject` + `Range` magic-byte check) before marking them ready.

Required server environment variables:
```env
MONGODB_URI=mongodb+srv://...
IMAGE_STORAGE_DRIVER=s3
S3_BUCKET=your-bucket-name
S3_ACCESS_KEY_ID=your-access-key
S3_SECRET_ACCESS_KEY=your-secret-key
S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com   # Required for R2/B2/MinIO; omit for AWS S3
S3_REGION=auto                                              # Use "auto" for R2, or your AWS region
```

**Bucket CORS Policy** (required for browser presigned `PUT` uploads & `Download All (.zip)`):
```json
[
  {
    "AllowedOrigins": ["https://your-site.netlify.app", "https://your-app.onrender.com", "http://localhost:5000"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["Content-Type", "Content-Length"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

### Option B: MongoDB GridFS (Render / Self-Hosted Node Only)
On non-serverless Node servers (like Render) with `MONGODB_URI` connected and no S3 bucket configured, the backend can store untouched originals directly in MongoDB GridFS (`IMAGE_STORAGE_DRIVER=gridfs`):
- Supports up to **25 MB** per image on Render/Node.
- Not recommended for Netlify Functions for files > 4.5 MB due to Netlify's 6 MB gateway payload limit.

## Upload Limits & Protections

- **Supported Formats**: JPEG, PNG, WebP, GIF (validated by MIME type, extension, and file header magic bytes).
- **Max File Size**: `25 MB` per image (`IMAGE_MAX_FILE_SIZE_MB`, capped at `4.5 MB` if GridFS is forced on Netlify).
- **Max Batch Size**: `20` files per upload batch.
- **Max Images per Key**: `100` (`IMAGE_MAX_PER_KEY`).
- **Rate Limiting**: `40` upload requests / 10 min per IP; `240` read requests / 10 min per IP.

## Running Locally

```bash
npm run build
npm start
```
Then open `http://localhost:5000`.
