'use strict';

const express = require('express');
const crypto = require('crypto');
const { handleWebexEvent, buildErrorResponse } = require('../handlers/callHandler');
const { config } = require('../config/config');
const logger = require('../utils/logger');

const router = express.Router();

// ---------------------------------------------------------------------------
// HMAC signature verification middleware
// ---------------------------------------------------------------------------

/**
 * Verifies the X-Webex-Signature header to ensure the request came from
 * Webex Contact Center.  Skipped in development if no secret is configured.
 */
function verifyWebexSignature(req, res, next) {
  const secret = config.webex.webhookSecret;

  if (!secret) {
    if (config.server.env !== 'development') {
      logger.warn('WEBEX_WEBHOOK_SECRET not set – signature verification skipped');
    }
    return next();
  }

  const signature = req.headers['x-webex-signature'] || req.headers['x-cc-signature'];
  if (!signature) {
    logger.warn('Missing webhook signature header');
    return res.status(401).json({ error: 'Missing signature' });
  }

  // Webex CC signs with HMAC-SHA256 over the raw request body
  const rawBody = req.rawBody || JSON.stringify(req.body);
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    logger.warn('Webhook signature mismatch');
    return res.status(401).json({ error: 'Invalid signature' });
  }

  next();
}

// ---------------------------------------------------------------------------
// POST /webhook/byova  – Main BYoVA event endpoint
// ---------------------------------------------------------------------------

/**
 * Primary webhook endpoint.  Webex Contact Center calls this for every event
 * in a bot conversation: START, CONTINUE, END, and ERROR.
 *
 * Expected payload shape (Webex CC BYoVA standard):
 * {
 *   "type": "start" | "continue" | "end" | "error",
 *   "callId": "<interaction-id>",
 *   "callSessionId": "<session-id>",
 *   "orgId": "<org-id>",
 *   "ani": "<caller-number>",
 *   "dnis": "<dialed-number>",
 *   "transcript": "<asr-text>",       // present on CONTINUE
 *   "confidence": 0.95,               // present on CONTINUE
 *   "dtmfDigits": "1",                // present on CONTINUE for DTMF input
 *   "customVariables": {},
 *   "locale": "en-US"
 * }
 */
router.post('/', verifyWebexSignature, async (req, res) => {
  const event = req.body;
  const callId = event.callId || event.interactionId || event.id || 'unknown';

  if (!event || !event.type && !event.eventType) {
    logger.warn('BYoVA webhook: missing event type', { body: event });
    return res.status(400).json({ error: 'Missing event type' });
  }

  try {
    const response = await handleWebexEvent(event);
    return res.status(200).json(response);
  } catch (err) {
    logger.error('Unhandled error in BYoVA webhook', {
      callId,
      error: err.message,
      stack: err.stack,
    });
    return res.status(200).json(buildErrorResponse('Internal error', callId));
  }
});

// ---------------------------------------------------------------------------
// GET /webhook/byova/ping  – Health / connectivity check
// ---------------------------------------------------------------------------

router.get('/ping', (req, res) => {
  res.json({
    status: 'ok',
    service: 'byova-webex-connector',
    timestamp: new Date().toISOString(),
  });
});

module.exports = router;
