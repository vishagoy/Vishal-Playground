'use strict';

const { v4: uuidv4 } = require('uuid');

/**
 * Enumeration of call session states.
 */
const CallState = Object.freeze({
  INITIATED: 'INITIATED',   // Webex CC sent START event
  ACTIVE: 'ACTIVE',         // Bot is actively handling the call
  ENDED: 'ENDED',           // Call ended normally
  TRANSFERRED: 'TRANSFERRED', // Call transferred to live agent
  ERROR: 'ERROR',           // Error state
});

/**
 * Enumeration of transcript speaker roles.
 */
const SpeakerRole = Object.freeze({
  CALLER: 'CALLER',
  BOT: 'BOT',
  AGENT: 'AGENT',
  SYSTEM: 'SYSTEM',
});

/**
 * Represents a single call session managed by the BYoVA connector.
 */
class CallSession {
  /**
   * @param {object} params
   * @param {string} params.callId         - Webex CC call/interaction ID
   * @param {string} params.orgId          - Webex CC organization ID
   * @param {string} params.callSessionId  - Webex CC call session ID (for recording retrieval)
   * @param {string} [params.ani]          - Caller's phone number (ANI)
   * @param {string} [params.dnis]         - Dialed number (DNIS)
   * @param {string} [params.queueId]      - Queue that routed the call
   * @param {object} [params.customVars]   - Custom flow variables from Webex CC
   */
  constructor({ callId, orgId, callSessionId, ani, dnis, queueId, customVars = {} }) {
    this.id = uuidv4();                  // Internal session UUID
    this.callId = callId;
    this.orgId = orgId;
    this.callSessionId = callSessionId;
    this.ani = ani || 'unknown';
    this.dnis = dnis || 'unknown';
    this.queueId = queueId || null;
    this.customVars = customVars;

    this.state = CallState.INITIATED;
    this.startTime = new Date().toISOString();
    this.endTime = null;

    /** @type {TranscriptEntry[]} */
    this.transcript = [];

    /** Recording metadata once available */
    this.recording = null;

    /** Bot conversation context (arbitrary data the bot may store) */
    this.botContext = {};

    /** Turn counter (each request/response pair = 1 turn) */
    this.turnCount = 0;

    /** Last bot action type returned */
    this.lastBotAction = null;

    /** Transfer destination if transferred */
    this.transferDestination = null;

    /** Error details if state is ERROR */
    this.error = null;
  }

  // ---------------------------------------------------------------------------
  // State transitions
  // ---------------------------------------------------------------------------

  activate() {
    this.state = CallState.ACTIVE;
  }

  end() {
    this.state = CallState.ENDED;
    this.endTime = new Date().toISOString();
  }

  transfer(destination) {
    this.state = CallState.TRANSFERRED;
    this.endTime = new Date().toISOString();
    this.transferDestination = destination || null;
  }

  fail(errorMessage) {
    this.state = CallState.ERROR;
    this.endTime = new Date().toISOString();
    this.error = errorMessage;
  }

  isTerminated() {
    return [CallState.ENDED, CallState.TRANSFERRED, CallState.ERROR].includes(this.state);
  }

  // ---------------------------------------------------------------------------
  // Transcript management
  // ---------------------------------------------------------------------------

  /**
   * Appends an entry to the session transcript.
   * @param {string} role - SpeakerRole constant
   * @param {string} text - Spoken or written text
   * @param {number} [confidence] - ASR confidence score 0-1 (optional)
   */
  addTranscriptEntry(role, text, confidence = null) {
    const entry = {
      id: this.transcript.length + 1,
      role,
      text: (text || '').trim(),
      timestamp: new Date().toISOString(),
      confidence,
    };
    this.transcript.push(entry);
    return entry;
  }

  /**
   * Returns the full transcript as a formatted string.
   * @returns {string}
   */
  getFormattedTranscript() {
    if (!this.transcript.length) return '(no transcript available)';
    return this.transcript
      .map((e) => {
        const conf = e.confidence !== null ? ` [${Math.round(e.confidence * 100)}%]` : '';
        return `[${e.timestamp}] ${e.role}${conf}: ${e.text}`;
      })
      .join('\n');
  }

  // ---------------------------------------------------------------------------
  // Recording management
  // ---------------------------------------------------------------------------

  /**
   * Attaches recording metadata to the session.
   * @param {object} recordingData
   * @param {string} recordingData.recordingId
   * @param {string} recordingData.downloadUrl
   * @param {number} [recordingData.durationSeconds]
   * @param {string} [recordingData.format]
   */
  setRecording(recordingData) {
    this.recording = {
      recordingId: recordingData.recordingId,
      downloadUrl: recordingData.downloadUrl,
      durationSeconds: recordingData.durationSeconds || null,
      format: recordingData.format || 'audio/wav',
      retrievedAt: new Date().toISOString(),
    };
  }

  // ---------------------------------------------------------------------------
  // Serialization
  // ---------------------------------------------------------------------------

  /**
   * Returns a plain object representation suitable for API responses.
   */
  toJSON() {
    return {
      sessionId: this.id,
      callId: this.callId,
      callSessionId: this.callSessionId,
      orgId: this.orgId,
      ani: this.ani,
      dnis: this.dnis,
      queueId: this.queueId,
      state: this.state,
      startTime: this.startTime,
      endTime: this.endTime,
      turnCount: this.turnCount,
      transcript: this.transcript,
      recording: this.recording,
      transferDestination: this.transferDestination,
      error: this.error,
    };
  }

  /**
   * Returns a summary object (without full transcript).
   */
  toSummary() {
    return {
      sessionId: this.id,
      callId: this.callId,
      callSessionId: this.callSessionId,
      state: this.state,
      ani: this.ani,
      dnis: this.dnis,
      startTime: this.startTime,
      endTime: this.endTime,
      turnCount: this.turnCount,
      transcriptLines: this.transcript.length,
      hasRecording: !!this.recording,
    };
  }
}

// ---------------------------------------------------------------------------
// In-memory session store
// ---------------------------------------------------------------------------

/**
 * Simple in-memory store for active and recently completed call sessions.
 * In production, replace with Redis or a database-backed store.
 */
class SessionStore {
  constructor() {
    /** @type {Map<string, CallSession>} keyed by callId */
    this._sessions = new Map();
  }

  /**
   * Creates and stores a new session.
   * @param {object} params - See CallSession constructor
   * @returns {CallSession}
   */
  create(params) {
    const session = new CallSession(params);
    this._sessions.set(session.callId, session);
    return session;
  }

  /**
   * Retrieves a session by callId.
   * @param {string} callId
   * @returns {CallSession|null}
   */
  getByCallId(callId) {
    return this._sessions.get(callId) || null;
  }

  /**
   * Retrieves a session by the Webex CC callSessionId.
   * @param {string} callSessionId
   * @returns {CallSession|null}
   */
  getByCallSessionId(callSessionId) {
    for (const session of this._sessions.values()) {
      if (session.callSessionId === callSessionId) return session;
    }
    return null;
  }

  /**
   * Removes sessions that have been terminated and exceeded the retention period.
   * @param {number} retentionMs
   */
  cleanup(retentionMs) {
    const cutoff = Date.now() - retentionMs;
    for (const [callId, session] of this._sessions.entries()) {
      if (session.isTerminated() && session.endTime) {
        if (new Date(session.endTime).getTime() < cutoff) {
          this._sessions.delete(callId);
        }
      }
    }
  }

  /**
   * Returns all sessions as an array.
   * @returns {CallSession[]}
   */
  all() {
    return Array.from(this._sessions.values());
  }

  get size() {
    return this._sessions.size;
  }
}

module.exports = { CallSession, SessionStore, CallState, SpeakerRole };
