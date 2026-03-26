'use strict';

require('dotenv').config();

const config = {
  server: {
    port: parseInt(process.env.PORT || '3000', 10),
    host: process.env.HOST || '0.0.0.0',
    env: process.env.NODE_ENV || 'development',
  },

  webex: {
    // Webex CC OAuth token for API calls
    accessToken: process.env.WEBEX_ACCESS_TOKEN || '',
    // Webex CC organization ID
    orgId: process.env.WEBEX_ORG_ID || '',
    // Base URL for Webex CC APIs
    apiBaseUrl: process.env.WEBEX_API_BASE_URL || 'https://api.wxcc-us1.cisco.com',
    // Webex CC Recordings API base URL
    recordingsApiUrl: process.env.WEBEX_RECORDINGS_API_URL || 'https://api.webex.com/v1',
    // Token for Webex CC to authenticate inbound webhook calls
    webhookSecret: process.env.WEBEX_WEBHOOK_SECRET || '',
  },

  bot: {
    // Your virtual agent / bot endpoint URL
    endpointUrl: process.env.BOT_ENDPOINT_URL || '',
    // Authentication token for the bot endpoint
    authToken: process.env.BOT_AUTH_TOKEN || '',
    // Timeout in ms for bot API calls
    timeoutMs: parseInt(process.env.BOT_TIMEOUT_MS || '10000', 10),
    // Default welcome message when bot greeting is unavailable
    defaultGreeting: process.env.BOT_DEFAULT_GREETING || 'Hello, how can I help you today?',
    // Default fallback message on bot error
    defaultFallback: process.env.BOT_DEFAULT_FALLBACK || 'I\'m sorry, I\'m having trouble processing your request.',
    // Default transfer message
    defaultTransferMessage: process.env.BOT_DEFAULT_TRANSFER_MSG || 'Let me connect you with an agent.',
  },

  recording: {
    // How long (ms) to poll for recording availability after call ends
    pollingTimeoutMs: parseInt(process.env.RECORDING_POLL_TIMEOUT_MS || '60000', 10),
    // Interval (ms) between polling attempts
    pollingIntervalMs: parseInt(process.env.RECORDING_POLL_INTERVAL_MS || '5000', 10),
    // Local directory to cache recordings (optional)
    localCacheDir: process.env.RECORDING_CACHE_DIR || './recordings',
  },

  transcript: {
    // Whether to use Webex CC built-in ASR transcript
    useWebexAsr: process.env.USE_WEBEX_ASR !== 'false',
    // Optional external STT service URL (e.g., Google Speech, Azure, AWS Transcribe)
    externalSttUrl: process.env.EXTERNAL_STT_URL || '',
    externalSttApiKey: process.env.EXTERNAL_STT_API_KEY || '',
    // Max transcript entries to retain in memory per session
    maxEntriesPerSession: parseInt(process.env.TRANSCRIPT_MAX_ENTRIES || '500', 10),
  },

  session: {
    // Time (ms) to keep completed call sessions in memory before cleanup
    retentionMs: parseInt(process.env.SESSION_RETENTION_MS || '3600000', 10), // 1 hour
    // Max concurrent active sessions
    maxActiveSessions: parseInt(process.env.MAX_ACTIVE_SESSIONS || '1000', 10),
  },

  logging: {
    level: process.env.LOG_LEVEL || 'info',
    prettyPrint: process.env.LOG_PRETTY === 'true' || process.env.NODE_ENV === 'development',
  },
};

/**
 * Validates that required configuration is present.
 * Throws if critical values are missing in production.
 */
function validate() {
  const required = [];

  if (config.server.env === 'production') {
    if (!config.webex.accessToken) required.push('WEBEX_ACCESS_TOKEN');
    if (!config.webex.orgId) required.push('WEBEX_ORG_ID');
    if (!config.webex.webhookSecret) required.push('WEBEX_WEBHOOK_SECRET');
    if (!config.bot.endpointUrl) required.push('BOT_ENDPOINT_URL');
  }

  if (required.length > 0) {
    throw new Error(`Missing required environment variables: ${required.join(', ')}`);
  }
}

module.exports = { config, validate };
