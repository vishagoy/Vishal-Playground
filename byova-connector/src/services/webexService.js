'use strict';

const axios = require('axios');
const { config } = require('../config/config');
const logger = require('../utils/logger');

/**
 * Webex Contact Center API service client.
 *
 * Handles:
 *  - Fetching call recordings via the Webex CC Recordings API
 *  - Fetching call metadata
 *  - Generating temporary download URLs for recordings
 */
class WebexService {
  constructor() {
    this._recordingsClient = axios.create({
      baseURL: config.webex.recordingsApiUrl,
      timeout: 30000,
      headers: {
        Authorization: `Bearer ${config.webex.accessToken}`,
        'Content-Type': 'application/json',
      },
    });

    this._ccApiClient = axios.create({
      baseURL: config.webex.apiBaseUrl,
      timeout: 30000,
      headers: {
        Authorization: `Bearer ${config.webex.accessToken}`,
        'Content-Type': 'application/json',
      },
    });

    this._setupInterceptors(this._recordingsClient, 'RecordingsAPI');
    this._setupInterceptors(this._ccApiClient, 'CC-API');
  }

  _setupInterceptors(client, name) {
    client.interceptors.response.use(
      (res) => res,
      (err) => {
        const status = err.response?.status;
        const msg = err.response?.data?.message || err.message;
        logger.warn(`${name} request failed`, { status, message: msg });
        return Promise.reject(err);
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Recordings
  // ---------------------------------------------------------------------------

  /**
   * Lists recordings associated with a call session ID.
   * Uses the Webex Recordings API (/v1/recordings).
   *
   * @param {string} callSessionId - Webex CC call session ID
   * @returns {Promise<object[]>} Array of recording objects
   */
  async listRecordingsForCall(callSessionId) {
    try {
      const res = await this._recordingsClient.get('/recordings', {
        params: { callSessionId },
      });
      return res.data.items || [];
    } catch (err) {
      if (err.response?.status === 404) return [];
      throw new WebexApiError('Failed to list recordings', err);
    }
  }

  /**
   * Retrieves a specific recording by its recording ID.
   * @param {string} recordingId
   * @returns {Promise<object>} Recording object with downloadUrl
   */
  async getRecording(recordingId) {
    try {
      const res = await this._recordingsClient.get(`/recordings/${recordingId}`);
      return res.data;
    } catch (err) {
      throw new WebexApiError(`Failed to get recording ${recordingId}`, err);
    }
  }

  /**
   * Generates a temporary download URL for a recording.
   * The URL is typically valid for a short period (e.g., 4 hours).
   *
   * @param {string} recordingId
   * @returns {Promise<string>} Temporary download URL
   */
  async getRecordingDownloadUrl(recordingId) {
    const recording = await this.getRecording(recordingId);
    return recording.temporaryDirectDownloadLinks?.audioDownloadLink
      || recording.downloadUrl
      || null;
  }

  // ---------------------------------------------------------------------------
  // Call / Interaction metadata
  // ---------------------------------------------------------------------------

  /**
   * Retrieves call metadata from the Webex CC Capture API.
   * @param {string} callId - Webex CC interaction/call ID
   * @param {string} orgId  - Organization ID
   * @returns {Promise<object>} Call metadata
   */
  async getCallMetadata(callId, orgId) {
    try {
      const res = await this._ccApiClient.get(
        `/organization/${orgId}/interaction/${callId}`
      );
      return res.data;
    } catch (err) {
      if (err.response?.status === 404) return null;
      throw new WebexApiError(`Failed to get call metadata for ${callId}`, err);
    }
  }

  /**
   * Retrieves the CAR (Call Activity Report) for a call session.
   * Contains participant details, duration, recording references, etc.
   *
   * @param {string} callSessionId
   * @param {string} orgId
   * @returns {Promise<object|null>}
   */
  async getCallActivityReport(callSessionId, orgId) {
    try {
      const res = await this._ccApiClient.get(
        `/organization/${orgId}/analyzedTranscripts`,
        { params: { callSessionId } }
      );
      return res.data;
    } catch (err) {
      if (err.response?.status === 404) return null;
      throw new WebexApiError('Failed to get call activity report', err);
    }
  }

  /**
   * Fetches the Webex CC-generated transcript for a call session.
   * This is the ASR-produced transcript from the platform.
   *
   * @param {string} callSessionId
   * @param {string} orgId
   * @returns {Promise<object[]>} Array of transcript segments
   */
  async getWebexTranscript(callSessionId, orgId) {
    try {
      const res = await this._ccApiClient.get(
        `/organization/${orgId}/transcripts`,
        { params: { callSessionId } }
      );
      return res.data.items || [];
    } catch (err) {
      if (err.response?.status === 404) return [];
      throw new WebexApiError('Failed to get Webex transcript', err);
    }
  }

  // ---------------------------------------------------------------------------
  // Token refresh (for production use)
  // ---------------------------------------------------------------------------

  /**
   * Updates the authorization token on all clients.
   * Useful when token rotation is implemented.
   * @param {string} newToken
   */
  updateAccessToken(newToken) {
    const authHeader = `Bearer ${newToken}`;
    this._recordingsClient.defaults.headers.Authorization = authHeader;
    this._ccApiClient.defaults.headers.Authorization = authHeader;
    logger.info('Webex access token updated');
  }
}

class WebexApiError extends Error {
  constructor(message, originalError) {
    super(message);
    this.name = 'WebexApiError';
    this.statusCode = originalError?.response?.status || null;
    this.originalError = originalError;
  }
}

module.exports = { WebexService: new WebexService(), WebexApiError };
