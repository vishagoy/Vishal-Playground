'use strict';

const express = require('express');
const { sessionStore } = require('../handlers/callHandler');
const { TranscriptService } = require('../services/transcriptService');
const logger = require('../utils/logger');

const router = express.Router();

// ---------------------------------------------------------------------------
// GET /transcripts/:callId
// ---------------------------------------------------------------------------

/**
 * Returns the full transcript for a specific call.
 *
 * Query params:
 *   ?format=json      – default: returns transcript as a JSON array
 *   ?format=text      – returns transcript as a plain text string
 *   ?enrich=true      – trigger Webex CC ASR enrichment (async, won't block)
 *
 * Response (200, format=json):
 * {
 *   "callId": "...",
 *   "callSessionId": "...",
 *   "ani": "...",
 *   "dnis": "...",
 *   "startTime": "...",
 *   "endTime": "...",
 *   "turnCount": 5,
 *   "transcript": [
 *     { "id": 1, "role": "SYSTEM", "text": "Call started", "timestamp": "..." },
 *     { "id": 2, "role": "BOT",    "text": "Welcome! How can I help?", "timestamp": "..." },
 *     { "id": 3, "role": "CALLER", "text": "I need help with my bill", "timestamp": "...", "confidence": 0.94 },
 *     ...
 *   ],
 *   "formattedTranscript": "..."
 * }
 */
router.get('/:callId', async (req, res) => {
  const { callId } = req.params;
  const { format = 'json', enrich } = req.query;
  const callLog = logger.forCall(callId);

  const session = sessionStore.getByCallId(callId);

  if (!session) {
    return res.status(404).json({ error: 'Call session not found', callId });
  }

  // Trigger async enrichment if requested (non-blocking)
  if (enrich === 'true' && session.isTerminated()) {
    callLog.info('On-demand transcript enrichment triggered');
    TranscriptService.enrichWithWebexTranscript(session).catch((err) =>
      callLog.warn('Async enrichment error', { error: err.message })
    );
  }

  if (format === 'text') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.send(session.getFormattedTranscript());
  }

  return res.json(TranscriptService.buildOutput(session));
});

// ---------------------------------------------------------------------------
// GET /transcripts/:callId/summary
// ---------------------------------------------------------------------------

/**
 * Returns a concise summary of the transcript (roles, turn count, duration).
 */
router.get('/:callId/summary', (req, res) => {
  const { callId } = req.params;
  const session = sessionStore.getByCallId(callId);

  if (!session) {
    return res.status(404).json({ error: 'Call session not found', callId });
  }

  const roleStats = session.transcript.reduce((acc, entry) => {
    acc[entry.role] = (acc[entry.role] || 0) + 1;
    return acc;
  }, {});

  const durationSeconds = session.startTime && session.endTime
    ? Math.round((new Date(session.endTime) - new Date(session.startTime)) / 1000)
    : null;

  const avgCallerConfidence = _avgConfidence(
    session.transcript.filter((e) => e.role === 'CALLER' && e.confidence !== null)
  );

  return res.json({
    callId: session.callId,
    callSessionId: session.callSessionId,
    state: session.state,
    startTime: session.startTime,
    endTime: session.endTime,
    durationSeconds,
    turnCount: session.turnCount,
    totalTranscriptEntries: session.transcript.length,
    roleBreakdown: roleStats,
    avgCallerAsrConfidence: avgCallerConfidence,
  });
});

// ---------------------------------------------------------------------------
// GET /transcripts
// ---------------------------------------------------------------------------

/**
 * Lists all sessions with transcripts, with optional filtering.
 *
 * Query params:
 *   ?state=ended|active|transferred
 *   ?limit=50
 *   ?offset=0
 */
router.get('/', (req, res) => {
  const { state, limit = '50', offset = '0' } = req.query;
  const limitN = Math.min(parseInt(limit, 10) || 50, 200);
  const offsetN = parseInt(offset, 10) || 0;

  let sessions = sessionStore.all();

  if (state) {
    sessions = sessions.filter((s) => s.state.toLowerCase() === state.toLowerCase());
  }

  const total = sessions.length;
  const page = sessions.slice(offsetN, offsetN + limitN);

  return res.json({
    total,
    limit: limitN,
    offset: offsetN,
    items: page.map((s) => TranscriptService.buildOutput(s)),
  });
});

// ---------------------------------------------------------------------------
// POST /transcripts/:callId/enrich
// ---------------------------------------------------------------------------

/**
 * Manually triggers Webex CC ASR transcript enrichment for a completed call.
 * Returns the enriched transcript.
 */
router.post('/:callId/enrich', async (req, res) => {
  const { callId } = req.params;
  const callLog = logger.forCall(callId);
  const session = sessionStore.getByCallId(callId);

  if (!session) {
    return res.status(404).json({ error: 'Call session not found', callId });
  }

  if (!session.isTerminated()) {
    return res.status(409).json({
      error: 'Call is still active – enrichment is only available after the call ends',
      callId,
      state: session.state,
    });
  }

  callLog.info('Manual transcript enrichment triggered');
  const enriched = await TranscriptService.enrichWithWebexTranscript(session);

  return res.json({
    callId,
    enriched,
    message: enriched ? 'Transcript enriched with Webex CC ASR data' : 'No additional ASR data available',
    transcript: TranscriptService.buildOutput(session),
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function _avgConfidence(entries) {
  if (!entries.length) return null;
  const sum = entries.reduce((acc, e) => acc + e.confidence, 0);
  return Math.round((sum / entries.length) * 100) / 100;
}

module.exports = router;
