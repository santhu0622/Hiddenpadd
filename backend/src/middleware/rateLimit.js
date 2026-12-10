/**
 * Lightweight sliding-window IP rate limiter.
 * Prevents upload/download abuse without external dependencies.
 */
function createRateLimiter({ windowMs, maxRequests, message }) {
  const hits = new Map();

  // Periodically prune expired entries to keep memory bounded
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [ip, timestamps] of hits.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        hits.delete(ip);
      } else {
        hits.set(ip, fresh);
      }
    }
  }, Math.max(windowMs, 60000));
  if (cleanupTimer.unref) cleanupTimer.unref();

  return function rateLimitMiddleware(req, res, next) {
    const forwarded = req.headers['x-forwarded-for'];
    const clientIp = (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) ||
      req.ip ||
      req.connection?.remoteAddress ||
      'unknown';

    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = hits.get(clientIp) || [];
    const recent = prev.filter((t) => t > cutoff);

    if (recent.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        code: 'RATE_LIMITED',
        error: message || `Too many requests. Please wait ${retryAfterSec}s and try again.`
      });
    }

    recent.push(now);
    hits.set(clientIp, recent);
    next();
  };
}

const imageUploadLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000, // 10 minutes
  maxRequests: Number(process.env.IMAGE_UPLOAD_RATE_LIMIT) || 40,
  message: 'Upload rate limit exceeded. Please wait a few minutes before uploading more images.'
});

const imageReadLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000, // 10 minutes
  maxRequests: Number(process.env.IMAGE_READ_RATE_LIMIT) || 240,
  message: 'Too many image requests. Please wait a moment and try again.'
});

module.exports = {
  createRateLimiter,
  imageUploadLimiter,
  imageReadLimiter
};
