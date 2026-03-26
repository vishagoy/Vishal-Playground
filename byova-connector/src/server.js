'use strict';

const express = require('express');
const morgan = require('morgan');
const { config, validate } = require('./config/config');
const logger = require('./utils/logger');

// Routes
const byovaRouter = require('./routes/byova');
const recordingsRouter = require('./routes/recordings');
const transcriptsRouter = require('./routes/transcripts');
const callsRouter = require('./routes/calls');

// ---------------------------------------------------------------------------
// App setup
// ---------------------------------------------------------------------------

const app = express();

// Capture raw body for HMAC signature verification
app.use((req, res, next) => {
  let rawBody = '';
  req.on('data', (chunk) => { rawBody += chunk; });
  req.on('end', () => { req.rawBody = rawBody; });
  next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// HTTP request logging (skip in test)
if (config.server.env !== 'test') {
  app.use(morgan('combined', {
    stream: { write: (msg) => logger.info(msg.trim()) },
  }));
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// BYoVA webhook – Webex CC sends all bot conversation events here
app.use('/webhook/byova', byovaRouter);

// REST API for retrieving call recordings
app.use('/recordings', recordingsRouter);

// REST API for retrieving call transcripts
app.use('/transcripts', transcriptsRouter);

// REST API for full call session details (recording + transcript combined)
app.use('/calls', callsRouter);

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'byova-webex-connector',
    version: require('../package.json').version,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    env: config.server.env,
  });
});

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    error: 'Not found',
    path: req.path,
    method: req.method,
  });
});

// Global error handler
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  logger.error('Unhandled server error', { error: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error' });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

function start() {
  try {
    validate();
  } catch (err) {
    logger.error(`Configuration error: ${err.message}`);
    process.exit(1);
  }

  const server = app.listen(config.server.port, config.server.host, () => {
    logger.info(`BYoVA Webex Connector listening`, {
      host: config.server.host,
      port: config.server.port,
      env: config.server.env,
    });
    logger.info('Endpoints:', {
      byovaWebhook: `POST /webhook/byova`,
      recordings: `GET  /recordings/:callId`,
      transcripts: `GET  /transcripts/:callId`,
      calls: `GET  /calls/:callId`,
      health: `GET  /health`,
    });
  });

  // Graceful shutdown
  process.on('SIGTERM', () => gracefulShutdown(server, 'SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown(server, 'SIGINT'));

  return server;
}

function gracefulShutdown(server, signal) {
  logger.info(`${signal} received – shutting down gracefully`);
  server.close(() => {
    logger.info('Server closed');
    process.exit(0);
  });

  // Force exit after 10s if graceful close hangs
  setTimeout(() => {
    logger.warn('Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
}

// Start server if run directly (not imported by tests)
if (require.main === module) {
  start();
}

module.exports = { app, start };
