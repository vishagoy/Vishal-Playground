'use strict';

const express = require('express');
const { sessionStore } = require('../handlers/callHandler');
const { RecordingService } = require('../services/recordingService');
const { WebexService } = require('../services/webexService');
const logger = require('../utils/logger');

const router = express.Router();

// ---------------------------------------------------------------------------
// GET /recordings/:callId
// ---------------------------------------------------------------------------

/**
 * Returns the recording output for a specific call.
 *
 * The recording is retrieved from in-memory session state (populated after
 * the call ends by post-call processing).  If the recording hasn't been
 * retrieved yet, a 202 Accepted is returned so the client can retry.
 *
 * Query params:
 *   ?refresh=true  – force a fresh retrieval attempt from Webex CC
 *
 * Response (200):
 * {
 *   "callId": "...",
 *   "callSessionId": "...",
 *   "ani": "...",
 *   "dnis": "...",
 *   "startTime": "...",
 *   "endTime": "...",
 *   "recording": {
 *     "recordingId": "...",
 *     "downloadUrl": "https://...",
 *     "durationSeconds": 120,
 *     "format": "audio/wav",
 *     "retrievedAt": "..."
 *   }
 * }
 */
router.get('/:callId', async (req, res) => {
  const { callId } = req.params;
  const forceRefresh = req.query.refresh === 'true';
  const callLog = logger.forCall(callId);

  const session = sessionStore.getByCallId(callId);

  if (!session) {
    return res.status(404).json({ error: 'Call session not found', callId });
  }

  // If recording already available and no refresh requested
  if (session.recording && !forceRefresh) {
    return res.status(200).json(RecordingService.buildOutput(session));
  }

  // If call hasn't ended yet, recording is not yet available
  if (!session.isTerminated()) {
    return res.status(202).json({
      message: 'Call is still active – recording not yet available',
      callId,
      state: session.state,
    });
  }

  // Kick off a non-blocking background retrieval attempt
  callLog.info('On-demand recording retrieval triggered (background)');
  RecordingService.fetchRecordingForSession(session).catch((err) =>
    callLog.warn('Background recording retrieval error', { error: err.message })
  );

  return res.status(202).json({
    message: 'Recording is being processed by Webex CC – please retry shortly',
    callId,
    callSessionId: session.callSessionId,
  });
});

// ---------------------------------------------------------------------------
// GET /recordings/:callId/download
// ---------------------------------------------------------------------------

/**
 * Redirects the client to the recording's temporary download URL.
 * Useful for direct audio file download.
 */
router.get('/:callId/download', async (req, res) => {
  const { callId } = req.params;
  const session = sessionStore.getByCallId(callId);

  if (!session) {
    return res.status(404).json({ error: 'Call session not found', callId });
  }

  if (!session.recording?.downloadUrl) {
    return res.status(404).json({
      error: 'Recording download URL not available',
      callId,
      hint: 'Ensure the call has ended and try GET /recordings/:callId first',
    });
  }

  // Redirect to Webex CC's temporary signed URL
  return res.redirect(302, session.recording.downloadUrl);
});

// ---------------------------------------------------------------------------
// GET /recordings
// ---------------------------------------------------------------------------

/**
 * Lists all call sessions that have recordings available.
 *
 * Query params:
 *   ?state=ended|transferred|error  – filter by session state
 *   ?limit=50                        – max results (default 50)
 *   ?offset=0                        – pagination offset
 */
router.get('/', (req, res) => {
  const { state, limit = '50', offset = '0' } = req.query;
  const limitN = Math.min(parseInt(limit, 10) || 50, 200);
  const offsetN = parseInt(offset, 10) || 0;

  let sessions = sessionStore.all().filter((s) => s.recording !== null);

  if (state) {
    sessions = sessions.filter((s) => s.state.toLowerCase() === state.toLowerCase());
  }

  const total = sessions.length;
  const page = sessions.slice(offsetN, offsetN + limitN);

  return res.json({
    total,
    limit: limitN,
    offset: offsetN,
    items: page.map((s) => RecordingService.buildOutput(s)),
  });
});

// ---------------------------------------------------------------------------
// GET /recordings/by-session/:callSessionId
// ---------------------------------------------------------------------------

/**
 * Retrieves a recording by Webex CC callSessionId (rather than internal callId).
 */
router.get('/by-session/:callSessionId', async (req, res) => {
  const { callSessionId } = req.params;
  const session = sessionStore.getByCallSessionId(callSessionId);

  if (!session) {
    // Not in our store – try Webex CC directly
    try {
      const recordings = await WebexService.listRecordingsForCall(callSessionId);
      if (recordings.length === 0) {
        return res.status(404).json({ error: 'No recordings found', callSessionId });
      }
      return res.json({ callSessionId, recordings });
    } catch (err) {
      return res.status(500).json({ error: 'Failed to query Webex CC', details: err.message });
    }
  }

  if (!session.recording) {
    return res.status(202).json({
      message: 'Recording not yet available',
      callId: session.callId,
      state: session.state,
    });
  }

  return res.json(RecordingService.buildOutput(session));
});

module.exports = router;
