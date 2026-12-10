const mongoose = require('mongoose');

const imageSchema = new mongoose.Schema(
  {
    imageId: {
      type: String,
      required: true,
      unique: true,
      index: true
    },
    key: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true
    },
    originalFilename: {
      type: String,
      required: true
    },
    mimeType: {
      type: String,
      required: true,
      enum: ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
    },
    format: {
      type: String,
      required: true,
      enum: ['JPEG', 'PNG', 'WEBP', 'GIF']
    },
    sizeBytes: {
      type: Number,
      required: true,
      min: 1
    },
    storageDriver: {
      type: String,
      required: true,
      enum: ['s3', 'gridfs']
    },
    objectKey: {
      type: String,
      default: null
    },
    gridfsFileId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null
    },
    status: {
      type: String,
      enum: ['pending', 'ready'],
      default: 'ready',
      index: true
    }
  },
  {
    timestamps: true
  }
);

imageSchema.index({ key: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model('Image', imageSchema);
