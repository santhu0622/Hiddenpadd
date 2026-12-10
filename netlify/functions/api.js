const serverless = require('serverless-http');
const express = require('express');
const cors = require('cors');
const { connectDB, getIsMongoConnected } = require('../../backend/src/config/db');
const documentRoutes = require('../../backend/src/routes/documentRoutes');
const imageRoutes = require('../../backend/src/routes/imageRoutes');
const { getStorageStatus } = require('../../backend/src/services/imageStorage');

const app = express();

app.use(cors());
app.use(express.json());

// Ensure MongoDB is connected before handling requests
app.use(async (req, res, next) => {
  try {
    await connectDB();
  } catch (err) {
    console.error('Database connection error in function middleware:', err);
  }
  next();
});

// API Routes
app.use('/api/docs', documentRoutes);
app.use('/.netlify/functions/api/docs', documentRoutes);
app.use('/api/images', imageRoutes);
app.use('/.netlify/functions/api/images', imageRoutes);

// Health check endpoint
app.get(['/api/health', '/.netlify/functions/api/health'], (req, res) => {
  const imageStorage = getStorageStatus();
  res.json({
    status: 'ok',
    service: 'STICKY PAD API',
    database: getIsMongoConnected() ? 'mongodb_atlas' : 'temporary_memory',
    mongoConnected: getIsMongoConnected(),
    imageStorage: {
      configured: imageStorage.configured,
      driver: imageStorage.driver
    }
  });
});

module.exports.handler = serverless(app);
