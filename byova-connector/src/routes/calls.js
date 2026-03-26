'use strict';

const express = require('express');
const { sessionStore } = require('../handlers/callHandler');
const { RecordingService } = require('../services/recordingService');
const { TranscriptService } = require('../services/transcriptService');

const router = express.Router();

// ---------------------------------------------------------------------------
// GET /calls/:callId
// ---------------------------------------------------------------------------

/**
 * Returns the full call session detail including both recording and transcript.
 *
 * This is the primary "output" endpoint for post-call analysis:
 *
 * Response (200):
 * {
 *   "sessionId": "...",
 *   "callId": "...",
 *   "callSessionId": "...",
 *   "state": "ENDED",
 *   "ani": "+15551234567",
 *   "dnis": "+18005551234",
 *   "startTime": "2024-01-01T10:00:00.000Z",
 *   "endTime": "2024-01-01T10:03:00.000Z",
 *   "durationSeconds": 180,
 *   "turnCount": 5,
 *   "recording": { ... },
 *   "transcript": { ... }
 * }
 */
router.get('/:callId', (req, res) => {
  const { callId } = req.params;
  const session = sessionStore.getByCallId(callId);

  if (!session) {
    return res.status(404).json({ error: 'Call session not found', callId });
  }

  const durationSeconds = session.startTime && session.endTime
    ? Math.round((new Date(session.endTime) - new Date(session.startTime)) / 1000)
    : null;

  return res.json({
    sessionId: session.id,
    callId: session.callId,
    callSessionId: session.callSessionId,
    orgId: session.orgId,
    state: session.state,
    ani: session.ani,
    dnis: session.dnis,
    queueId: session.queueId,
    startTime: session.startTime,
    endTime: session.endTime,
    durationSeconds,
    turnCount: session.turnCount,
    transferDestination: session.transferDestination,
    error: session.error,
    recording: RecordingService.buildOutput(session),
    transcript: TranscriptService.buildOutput(session),
  });
});

// ---------------------------------------------------------------------------
// GET /calls
// ---------------------------------------------------------------------------

/**
 * Lists all known call sessions with summary info.
 *
 * Query params:
 *   ?state=ENDED|ACTIVE|INITIATED|TRANSFERRED|ERROR
 *   ?limit=50
 *   ?offset=0
 */
router.get('/', (req, res) => {
  const { state, limit = '50', offset = '0' } = req.query;
  const limitN = Math.min(parseInt(limit, 10) || 50, 200);
  const offsetN = parseInt(offset, 10) || 0;

  let sessions = sessionStore.all();

  if (state) {
    sessions = sessions.filter((s) => s.state === state.toUpperCase());
  }

  // Newest first
  sessions.sort((a, b) => new Date(b.startTime) - new Date(a.startTime));

  const total = sessions.length;
  const page = sessions.slice(offsetN, offsetN + limitN);

  return res.json({
    total,
    limit: limitN,
    offset: offsetN,
    items: page.map((s) => s.toSummary()),
  });
});

module.exports = router;
