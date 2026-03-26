'use strict';

const { WebexService } = require('./webexService');
const { config } = require('../config/config');
const logger = require('../utils/logger');

/**
 * RecordingService
 *
 * Responsible for:
 *  1. Polling Webex CC until a recording becomes available after a call ends.
 *  2. Attaching recording metadata to the call session.
 *  3. Providing the recording download URL to callers.
 *
 * Webex CC recordings are created asynchronously after a call ends, so polling
 * is required.  The default timeout is configurable via RECORDING_POLL_TIMEOUT_MS.
 */
class RecordingService {
  /**
   * Attempts to retrieve a recording for the given call session.
   * Polls until the recording is available or the timeout is reached.
   *
   * @param {import('../models/callSession').CallSession} session
   * @returns {Promise<RecordingResult>}
   */
  async fetchRecordingForSession(session) {
    const callLog = logger.forCall(session.callId);
    callLog.info('Starting recording retrieval', { callSessionId: session.callSessionId });

    const recording = await this._pollForRecording(session.callSessionId, callLog);

    if (!recording) {
      callLog.warn('Recording not available within polling timeout');
      return { available: false, recording: null };
    }

    // Fetch temporary download URL
    let downloadUrl = recording.downloadUrl || recording.temporaryDirectDownloadLinks?.audioDownloadLink;
    if (!downloadUrl && recording.id) {
      try {
        downloadUrl = await WebexService.getRecordingDownloadUrl(recording.id);
      } catch (err) {
        callLog.warn('Failed to get temporary download URL', { error: err.message });
      }
    }

    const recordingData = {
      recordingId: recording.id || recording.recordingId,
      downloadUrl,
      durationSeconds: recording.durationSeconds || null,
      format: recording.format || 'audio/wav',
      topic: recording.topic || null,
      createTime: recording.createTime || null,
    };

    session.setRecording(recordingData);
    callLog.info('Recording attached to session', { recordingId: recordingData.recordingId });

    return { available: true, recording: recordingData };
  }

  /**
   * Directly retrieves a recording by its ID.
   * @param {string} recordingId
   * @returns {Promise<object>}
   */
  async getRecordingById(recordingId) {
    return WebexService.getRecording(recordingId);
  }

  /**
   * Polls the Webex CC API until a recording is found or the timeout expires.
   * @private
   */
  async _pollForRecording(callSessionId, callLog) {
    const timeout = config.recording.pollingTimeoutMs;
    const interval = config.recording.pollingIntervalMs;
    const deadline = Date.now() + timeout;
    let attempt = 0;

    while (Date.now() < deadline) {
      attempt++;
      callLog.debug(`Recording poll attempt ${attempt}`, { callSessionId });

      try {
        const recordings = await WebexService.listRecordingsForCall(callSessionId);
        if (recordings.length > 0) {
          callLog.info(`Recording found after ${attempt} attempt(s)`);
          // Return the most recent recording
          return recordings.sort((a, b) =>
            new Date(b.createTime || 0) - new Date(a.createTime || 0)
          )[0];
        }
      } catch (err) {
        callLog.warn('Error during recording poll', { error: err.message, attempt });
      }

      await sleep(interval);
    }

    return null;
  }

  /**
   * Builds the recording output object returned to API consumers.
   * @param {import('../models/callSession').CallSession} session
   * @returns {RecordingOutput|null}
   */
  buildOutput(session) {
    if (!session.recording) return null;

    return {
      callId: session.callId,
      callSessionId: session.callSessionId,
      ani: session.ani,
      dnis: session.dnis,
      startTime: session.startTime,
      endTime: session.endTime,
      recording: {
        recordingId: session.recording.recordingId,
        downloadUrl: session.recording.downloadUrl,
        durationSeconds: session.recording.durationSeconds,
        format: session.recording.format,
        retrievedAt: session.recording.retrievedAt,
      },
    };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @typedef {object} RecordingResult
 * @property {boolean} available
 * @property {object|null} recording
 */

/**
 * @typedef {object} RecordingOutput
 * @property {string} callId
 * @property {string} callSessionId
 * @property {string} ani
 * @property {string} dnis
 * @property {string} startTime
 * @property {string} endTime
 * @property {object} recording
 */

module.exports = { RecordingService: new RecordingService() };
