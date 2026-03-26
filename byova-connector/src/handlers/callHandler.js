'use strict';

const axios = require('axios');
const { SessionStore, CallState, SpeakerRole } = require('../models/callSession');
const { RecordingService } = require('../services/recordingService');
const { TranscriptService } = require('../services/transcriptService');
const { config } = require('../config/config');
const logger = require('../utils/logger');

// ---------------------------------------------------------------------------
// BYoVA Event Types (Webex CC → Connector)
// ---------------------------------------------------------------------------
const WebexEventType = Object.freeze({
  START: 'start',           // New call routed to virtual agent
  CONTINUE: 'continue',     // Caller provided input (speech or DTMF)
  END: 'end',               // Call ended by Webex CC / caller hung up
  ERROR: 'error',           // Webex CC encountered an error
});

// ---------------------------------------------------------------------------
// BYoVA Action Types (Connector → Webex CC)
// ---------------------------------------------------------------------------
const BotActionType = Object.freeze({
  RESPOND: 'respond',       // Play TTS/audio, optionally collect input next
  INPUT_REQUEST: 'inputRequest', // Request DTMF or speech from caller
  TRANSFER: 'transfer',     // Transfer call to a queue/agent/number
  END: 'end',               // End the bot interaction (return control to flow)
});

// Input collection modes
const InputMode = Object.freeze({
  SPEECH: 'speech',
  DTMF: 'dtmf',
  SPEECH_OR_DTMF: 'speechOrDtmf',
  NONE: 'none',
});

// ---------------------------------------------------------------------------
// Shared session store (singleton)
// ---------------------------------------------------------------------------
const sessionStore = new SessionStore();

// Schedule periodic cleanup (unref so it doesn't block process/test exit)
setInterval(() => {
  sessionStore.cleanup(config.session.retentionMs);
}, 60 * 1000).unref();

// ---------------------------------------------------------------------------
// Main event dispatcher
// ---------------------------------------------------------------------------

/**
 * Processes an inbound BYoVA webhook event from Webex Contact Center.
 *
 * Webex CC calls this endpoint at each turn of the bot conversation:
 *  - START       → create session, get bot greeting
 *  - CONTINUE    → pass caller input to bot, get next bot response
 *  - END / ERROR → finalise session, trigger async recording/transcript fetch
 *
 * @param {object} event - Parsed JSON body from Webex CC
 * @returns {Promise<object>} Response payload sent back to Webex CC
 */
async function handleWebexEvent(event) {
  const eventType = (event.type || event.eventType || '').toLowerCase();
  const callId = event.callId || event.interactionId || event.id;
  const callLog = logger.forCall(callId);

  callLog.info(`BYoVA event received: ${eventType}`);

  switch (eventType) {
    case WebexEventType.START:
      return _handleStart(event, callLog);
    case WebexEventType.CONTINUE:
      return _handleContinue(event, callLog);
    case WebexEventType.END:
      return _handleEnd(event, callLog);
    case WebexEventType.ERROR:
      return _handleError(event, callLog);
    default:
      callLog.warn(`Unknown BYoVA event type: ${eventType}`);
      return buildErrorResponse('Unknown event type', callId);
  }
}

// ---------------------------------------------------------------------------
// START handler
// ---------------------------------------------------------------------------

async function _handleStart(event, callLog) {
  const callId = event.callId || event.interactionId || event.id;

  // Guard: duplicate start event
  if (sessionStore.getByCallId(callId)) {
    callLog.warn('Duplicate START event – session already exists');
    return buildErrorResponse('Duplicate start event', callId);
  }

  // Guard: too many active sessions
  if (sessionStore.size >= config.session.maxActiveSessions) {
    callLog.error('Max active sessions reached – rejecting call');
    return _buildTransferResponse(callId, null, 'Service at capacity, transferring you now.');
  }

  const session = sessionStore.create({
    callId,
    orgId: event.orgId || config.webex.orgId,
    callSessionId: event.callSessionId || event.sessionId || callId,
    ani: event.ani || event.callingNumber,
    dnis: event.dnis || event.calledNumber,
    queueId: event.queueId || null,
    customVars: event.customVariables || event.flowVariables || {},
  });

  callLog.info('Call session created', {
    sessionId: session.id,
    ani: session.ani,
    dnis: session.dnis,
  });

  TranscriptService.recordSystemEvent(session, 'Call started');

  // Forward to bot to get the greeting
  const botPayload = _buildBotStartPayload(session, event);
  const botResponse = await _callBot(session, botPayload, callLog);

  if (!botResponse) {
    // Bot unreachable – greet with default and transfer
    TranscriptService.recordBotResponse(session, config.bot.defaultGreeting);
    session.activate();
    return _buildRespondResponse(
      callId,
      config.bot.defaultGreeting,
      InputMode.SPEECH_OR_DTMF
    );
  }

  session.activate();
  return _processBotResponse(session, botResponse, callLog);
}

// ---------------------------------------------------------------------------
// CONTINUE handler
// ---------------------------------------------------------------------------

async function _handleContinue(event, callLog) {
  const callId = event.callId || event.interactionId || event.id;
  const session = sessionStore.getByCallId(callId);

  if (!session) {
    callLog.error('No session found for CONTINUE event');
    return buildErrorResponse('Session not found', callId);
  }

  // Record caller input in transcript
  const callerInput = event.transcript || event.recognizedText || event.dtmfDigits || '';
  const confidence = event.confidence || event.asrConfidence || null;

  if (callerInput) {
    TranscriptService.recordCallerUtterance(session, callerInput, confidence);
  }

  session.turnCount++;

  // Forward caller input to bot
  const botPayload = _buildBotContinuePayload(session, event, callerInput);
  const botResponse = await _callBot(session, botPayload, callLog);

  if (!botResponse) {
    TranscriptService.recordBotResponse(session, config.bot.defaultFallback);
    return _buildRespondResponse(callId, config.bot.defaultFallback, InputMode.SPEECH_OR_DTMF);
  }

  return _processBotResponse(session, botResponse, callLog);
}

// ---------------------------------------------------------------------------
// END handler
// ---------------------------------------------------------------------------

async function _handleEnd(event, callLog) {
  const callId = event.callId || event.interactionId || event.id;
  const session = sessionStore.getByCallId(callId);

  if (session && !session.isTerminated()) {
    TranscriptService.recordSystemEvent(session, 'Call ended');
    session.end();
    callLog.info('Session marked as ended', { duration: _getDurationSeconds(session) });

    // Trigger async recording + transcript enrichment (non-blocking)
    _postCallProcessing(session, callLog);
  }

  // Webex CC does not expect a response body for END events
  return { status: 'ok' };
}

// ---------------------------------------------------------------------------
// ERROR handler
// ---------------------------------------------------------------------------

async function _handleError(event, callLog) {
  const callId = event.callId || event.interactionId || event.id;
  const session = sessionStore.getByCallId(callId);
  const errMsg = event.errorMessage || event.message || 'Unknown error';

  callLog.error('Webex CC reported error', { errorMessage: errMsg });

  if (session && !session.isTerminated()) {
    TranscriptService.recordSystemEvent(session, `Error: ${errMsg}`);
    session.fail(errMsg);
    _postCallProcessing(session, callLog);
  }

  return { status: 'error_acknowledged' };
}

// ---------------------------------------------------------------------------
// Post-call processing (async, non-blocking)
// ---------------------------------------------------------------------------

/**
 * After a call ends, asynchronously:
 *  1. Fetch the call recording from Webex CC
 *  2. Enrich the transcript with Webex CC's ASR output
 */
async function _postCallProcessing(session, callLog) {
  callLog.info('Starting post-call processing');

  // Run recording fetch and transcript enrichment in parallel
  const [recordingResult] = await Promise.allSettled([
    RecordingService.fetchRecordingForSession(session),
    TranscriptService.enrichWithWebexTranscript(session),
  ]);

  if (recordingResult.status === 'fulfilled') {
    callLog.info('Post-call processing complete', {
      recordingAvailable: recordingResult.value?.available,
    });
  } else {
    callLog.warn('Post-call processing had errors', {
      recordingError: recordingResult.reason?.message,
    });
  }
}

// ---------------------------------------------------------------------------
// Bot integration
// ---------------------------------------------------------------------------

/**
 * Calls the configured virtual agent / bot endpoint.
 * Returns the parsed bot response or null on failure.
 */
async function _callBot(session, payload, callLog) {
  if (!config.bot.endpointUrl) {
    callLog.debug('No bot endpoint configured – using mock response');
    return _mockBotResponse(payload);
  }

  try {
    const res = await axios.post(config.bot.endpointUrl, payload, {
      headers: {
        Authorization: `Bearer ${config.bot.authToken}`,
        'Content-Type': 'application/json',
      },
      timeout: config.bot.timeoutMs,
    });
    return res.data;
  } catch (err) {
    callLog.error('Bot endpoint call failed', {
      error: err.message,
      status: err.response?.status,
    });
    return null;
  }
}

/**
 * Mock bot response for development / testing when no bot endpoint is configured.
 * Simulates a simple greeting and farewell flow.
 */
function _mockBotResponse(payload) {
  const { eventType, turnCount } = payload;

  if (eventType === 'start') {
    return {
      action: BotActionType.RESPOND,
      responseText: 'Welcome to our service. How can I help you today?',
      inputMode: InputMode.SPEECH_OR_DTMF,
      noInputTimeout: 5,
      context: {},
    };
  }

  if (turnCount >= 3) {
    return {
      action: BotActionType.END,
      responseText: 'Thank you for calling. Goodbye!',
    };
  }

  return {
    action: BotActionType.RESPOND,
    responseText: `I heard you. Could you please repeat that or press 1 for more options?`,
    inputMode: InputMode.SPEECH_OR_DTMF,
    noInputTimeout: 5,
    context: payload.context || {},
  };
}

// ---------------------------------------------------------------------------
// Response builders
// ---------------------------------------------------------------------------

/**
 * Interprets the bot's response and builds the appropriate Webex CC payload.
 */
function _processBotResponse(session, botResponse, callLog) {
  const action = botResponse.action || BotActionType.RESPOND;
  const responseText = botResponse.responseText || botResponse.text || '';

  // Update bot context for next turn
  if (botResponse.context) {
    session.botContext = { ...session.botContext, ...botResponse.context };
  }

  session.lastBotAction = action;

  // Record bot utterance in transcript
  if (responseText) {
    TranscriptService.recordBotResponse(session, responseText);
  }

  switch (action) {
    case BotActionType.TRANSFER: {
      const destination = botResponse.transferDestination || botResponse.queueId || null;
      const transferMsg = botResponse.responseText || config.bot.defaultTransferMessage;
      TranscriptService.recordSystemEvent(session, `Transferring to: ${destination || 'agent'}`);
      session.transfer(destination);
      _postCallProcessing(session, callLog);
      return _buildTransferResponse(session.callId, destination, transferMsg);
    }

    case BotActionType.END: {
      TranscriptService.recordSystemEvent(session, 'Bot interaction ended');
      session.end();
      _postCallProcessing(session, callLog);
      return _buildEndBotResponse(session.callId, responseText);
    }

    case BotActionType.INPUT_REQUEST: {
      return _buildInputRequestResponse(
        session.callId,
        responseText,
        botResponse.inputMode || InputMode.SPEECH_OR_DTMF,
        botResponse.noInputTimeout || 5,
        botResponse.maxDigits
      );
    }

    case BotActionType.RESPOND:
    default: {
      const inputMode = botResponse.collectInput
        ? (botResponse.inputMode || InputMode.SPEECH_OR_DTMF)
        : InputMode.NONE;
      return _buildRespondResponse(session.callId, responseText, inputMode, botResponse.audioUrl);
    }
  }
}

/**
 * Builds a RESPOND response: plays TTS/audio and optionally waits for input.
 */
function _buildRespondResponse(callId, responseText, inputMode = InputMode.NONE, audioUrl = null) {
  return {
    callId,
    action: BotActionType.RESPOND,
    responseText,
    audioUrl: audioUrl || null,
    collectInput: inputMode !== InputMode.NONE,
    inputMode: inputMode !== InputMode.NONE ? inputMode : undefined,
  };
}

/**
 * Builds an INPUT_REQUEST response: plays a prompt then waits for caller input.
 */
function _buildInputRequestResponse(callId, promptText, inputMode, noInputTimeout, maxDigits) {
  return {
    callId,
    action: BotActionType.INPUT_REQUEST,
    responseText: promptText,
    inputMode,
    noInputTimeout: noInputTimeout || 5,
    maxDigits: maxDigits || null,
  };
}

/**
 * Builds a TRANSFER response: plays a message then transfers to a queue/agent.
 */
function _buildTransferResponse(callId, destination, message) {
  return {
    callId,
    action: BotActionType.TRANSFER,
    responseText: message || config.bot.defaultTransferMessage,
    transferDestination: destination,
  };
}

/**
 * Builds an END response: plays farewell message and signals Webex CC to end bot mode.
 */
function _buildEndBotResponse(callId, farewellText) {
  return {
    callId,
    action: BotActionType.END,
    responseText: farewellText || 'Thank you for calling. Goodbye.',
  };
}

/**
 * Builds a generic error response.
 */
function buildErrorResponse(message, callId) {
  return {
    callId,
    action: BotActionType.END,
    responseText: config.bot.defaultFallback,
    error: message,
  };
}

// ---------------------------------------------------------------------------
// Bot payload builders
// ---------------------------------------------------------------------------

function _buildBotStartPayload(session, event) {
  return {
    eventType: 'start',
    callId: session.callId,
    callSessionId: session.callSessionId,
    ani: session.ani,
    dnis: session.dnis,
    queueId: session.queueId,
    customVariables: session.customVars,
    turnCount: 0,
    context: session.botContext,
    locale: event.locale || 'en-US',
    channelType: event.channelType || 'telephony',
  };
}

function _buildBotContinuePayload(session, event, callerInput) {
  return {
    eventType: 'continue',
    callId: session.callId,
    callSessionId: session.callSessionId,
    ani: session.ani,
    dnis: session.dnis,
    callerInput,
    inputType: event.dtmfDigits ? 'dtmf' : 'speech',
    confidence: event.confidence || null,
    turnCount: session.turnCount,
    context: session.botContext,
    locale: event.locale || 'en-US',
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function _getDurationSeconds(session) {
  if (!session.startTime || !session.endTime) return null;
  return Math.round((new Date(session.endTime) - new Date(session.startTime)) / 1000);
}

module.exports = {
  handleWebexEvent,
  buildErrorResponse,
  sessionStore,
  WebexEventType,
  BotActionType,
  InputMode,
};
