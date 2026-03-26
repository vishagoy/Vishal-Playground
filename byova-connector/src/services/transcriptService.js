'use strict';

const axios = require('axios');
const { WebexService } = require('./webexService');
const { SpeakerRole } = require('../models/callSession');
const { config } = require('../config/config');
const logger = require('../utils/logger');

/**
 * TranscriptService
 *
 * Responsible for:
 *  1. Collecting in-call turn-by-turn transcripts (caller utterances via ASR,
 *     bot responses, system messages) into the session transcript array.
 *  2. Optionally enriching with the Webex CC platform-generated ASR transcript
 *     after the call ends.
 *  3. Building the structured transcript output for API consumers.
 */
class TranscriptService {
  /**
   * Records a caller utterance (from ASR / DTMF input) into the session.
   *
   * @param {import('../models/callSession').CallSession} session
   * @param {string} text          - Recognized speech or DTMF string
   * @param {number} [confidence]  - ASR confidence 0.0–1.0
   */
  recordCallerUtterance(session, text, confidence = null) {
    if (!text) return;
    const entry = session.addTranscriptEntry(SpeakerRole.CALLER, text, confidence);
    logger.forCall(session.callId).debug('Caller utterance recorded', { text, confidence });
    return entry;
  }

  /**
   * Records a bot response into the session transcript.
   *
   * @param {import('../models/callSession').CallSession} session
   * @param {string} text - Bot's TTS text or spoken text
   */
  recordBotResponse(session, text) {
    if (!text) return;
    const entry = session.addTranscriptEntry(SpeakerRole.BOT, text);
    logger.forCall(session.callId).debug('Bot response recorded', { text });
    return entry;
  }

  /**
   * Records a system-level message (e.g., "Call started", "Transferred").
   *
   * @param {import('../models/callSession').CallSession} session
   * @param {string} text
   */
  recordSystemEvent(session, text) {
    if (!text) return;
    return session.addTranscriptEntry(SpeakerRole.SYSTEM, text);
  }

  /**
   * After call ends, attempts to enrich the session transcript with the
   * Webex CC platform-generated ASR transcript.
   *
   * Webex CC's transcript provides per-word timestamps and higher-accuracy
   * text compared to real-time turn-by-turn data.
   *
   * @param {import('../models/callSession').CallSession} session
   * @returns {Promise<boolean>} true if enrichment succeeded
   */
  async enrichWithWebexTranscript(session) {
    if (!config.transcript.useWebexAsr) return false;

    const callLog = logger.forCall(session.callId);
    callLog.info('Fetching Webex CC platform transcript for enrichment');

    try {
      const segments = await WebexService.getWebexTranscript(
        session.callSessionId,
        session.orgId
      );

      if (!segments || segments.length === 0) {
        callLog.info('No Webex CC transcript segments found');
        return false;
      }

      // Append a separator to distinguish enrichment from real-time entries
      session.addTranscriptEntry(SpeakerRole.SYSTEM, '--- Webex CC ASR Transcript ---');

      for (const seg of segments) {
        const role = _mapWebexSpeakerRole(seg.speakerType || seg.role);
        const text = seg.text || seg.transcript || '';
        const confidence = seg.confidence || null;
        if (text) session.addTranscriptEntry(role, text, confidence);
      }

      callLog.info(`Transcript enriched with ${segments.length} Webex CC segments`);
      return true;
    } catch (err) {
      callLog.warn('Failed to enrich with Webex CC transcript', { error: err.message });
      return false;
    }
  }

  /**
   * Optionally sends audio (as a URL or base64) to an external STT service
   * and returns the transcript text.
   *
   * @param {string} audioUrl - URL of the recording to transcribe
   * @returns {Promise<string|null>}
   */
  async transcribeWithExternalStt(audioUrl) {
    if (!config.transcript.externalSttUrl || !audioUrl) return null;

    logger.info('Sending audio to external STT service', { audioUrl });

    try {
      const res = await axios.post(
        config.transcript.externalSttUrl,
        { audioUrl },
        {
          headers: {
            Authorization: `Bearer ${config.transcript.externalSttApiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 60000,
        }
      );
      return res.data?.transcript || res.data?.text || null;
    } catch (err) {
      logger.warn('External STT transcription failed', { error: err.message });
      return null;
    }
  }

  /**
   * Builds the transcript output object returned to API consumers.
   *
   * @param {import('../models/callSession').CallSession} session
   * @returns {TranscriptOutput}
   */
  buildOutput(session) {
    return {
      callId: session.callId,
      callSessionId: session.callSessionId,
      ani: session.ani,
      dnis: session.dnis,
      startTime: session.startTime,
      endTime: session.endTime,
      turnCount: session.turnCount,
      transcript: session.transcript,
      formattedTranscript: session.getFormattedTranscript(),
    };
  }
}

/**
 * Maps Webex CC speaker type strings to internal SpeakerRole constants.
 * @param {string} speakerType
 * @returns {string}
 */
function _mapWebexSpeakerRole(speakerType) {
  const mapping = {
    customer: SpeakerRole.CALLER,
    caller: SpeakerRole.CALLER,
    agent: SpeakerRole.AGENT,
    bot: SpeakerRole.BOT,
    ivr: SpeakerRole.BOT,
    system: SpeakerRole.SYSTEM,
  };
  return mapping[(speakerType || '').toLowerCase()] || SpeakerRole.SYSTEM;
}

/**
 * @typedef {object} TranscriptOutput
 * @property {string} callId
 * @property {string} callSessionId
 * @property {string} ani
 * @property {string} dnis
 * @property {string} startTime
 * @property {string|null} endTime
 * @property {number} turnCount
 * @property {object[]} transcript
 * @property {string} formattedTranscript
 */

module.exports = { TranscriptService: new TranscriptService() };
