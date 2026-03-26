'use strict';

process.env.NODE_ENV = 'test';

const request = require('supertest');
const { app } = require('../src/server');
const { sessionStore } = require('../src/handlers/callHandler');
const { CallState } = require('../src/models/callSession');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeStartEvent(overrides = {}) {
  return {
    type: 'start',
    callId: `call-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    callSessionId: `session-${Date.now()}`,
    orgId: 'test-org',
    ani: '+15551234567',
    dnis: '+18005551234',
    queueId: 'q-001',
    locale: 'en-US',
    ...overrides,
  };
}

function makeContinueEvent(callId, transcript, overrides = {}) {
  return {
    type: 'continue',
    callId,
    callSessionId: `session-${callId}`,
    orgId: 'test-org',
    transcript,
    confidence: 0.92,
    ...overrides,
  };
}

function makeEndEvent(callId) {
  return { type: 'end', callId, orgId: 'test-org' };
}

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

describe('GET /health', () => {
  it('returns 200 with healthy status', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
    expect(res.body.service).toBe('byova-webex-connector');
  });
});

// ---------------------------------------------------------------------------
// BYoVA Webhook – /webhook/byova
// ---------------------------------------------------------------------------

describe('POST /webhook/byova', () => {
  it('handles START event and returns respond action', async () => {
    const event = makeStartEvent();
    const res = await request(app)
      .post('/webhook/byova')
      .send(event)
      .set('Content-Type', 'application/json');

    expect(res.status).toBe(200);
    expect(res.body.callId).toBe(event.callId);
    expect(['respond', 'inputRequest', 'transfer', 'end']).toContain(res.body.action);

    // Session should now exist
    const session = sessionStore.getByCallId(event.callId);
    expect(session).toBeTruthy();
    expect(session.state).toBe(CallState.ACTIVE);
    expect(session.ani).toBe('+15551234567');
  });

  it('handles CONTINUE event with speech input', async () => {
    const startEvent = makeStartEvent();
    await request(app).post('/webhook/byova').send(startEvent);

    const continueEvent = makeContinueEvent(startEvent.callId, 'I need help with my account');
    const res = await request(app)
      .post('/webhook/byova')
      .send(continueEvent)
      .set('Content-Type', 'application/json');

    expect(res.status).toBe(200);
    expect(res.body.callId).toBe(startEvent.callId);

    const session = sessionStore.getByCallId(startEvent.callId);
    expect(session.turnCount).toBe(1);
    // Caller utterance should be in transcript
    const callerEntry = session.transcript.find((e) => e.role === 'CALLER');
    expect(callerEntry).toBeTruthy();
    expect(callerEntry.text).toBe('I need help with my account');
    expect(callerEntry.confidence).toBe(0.92);
  });

  it('handles CONTINUE event with DTMF input', async () => {
    const startEvent = makeStartEvent();
    await request(app).post('/webhook/byova').send(startEvent);

    const continueEvent = makeContinueEvent(startEvent.callId, '', { dtmfDigits: '1' });
    const res = await request(app)
      .post('/webhook/byova')
      .send(continueEvent);

    expect(res.status).toBe(200);
    expect(res.body.callId).toBe(startEvent.callId);
  });

  it('handles END event and marks session as ENDED', async () => {
    const startEvent = makeStartEvent();
    await request(app).post('/webhook/byova').send(startEvent);

    const endEvent = makeEndEvent(startEvent.callId);
    const res = await request(app)
      .post('/webhook/byova')
      .send(endEvent);

    expect(res.status).toBe(200);

    const session = sessionStore.getByCallId(startEvent.callId);
    expect(session.state).toBe(CallState.ENDED);
    expect(session.endTime).toBeTruthy();
  });

  it('handles ERROR event and marks session as ERROR', async () => {
    const startEvent = makeStartEvent();
    await request(app).post('/webhook/byova').send(startEvent);

    const errorEvent = {
      type: 'error',
      callId: startEvent.callId,
      orgId: 'test-org',
      errorMessage: 'ASR engine timeout',
    };
    const res = await request(app)
      .post('/webhook/byova')
      .send(errorEvent);

    expect(res.status).toBe(200);

    const session = sessionStore.getByCallId(startEvent.callId);
    expect(session.state).toBe(CallState.ERROR);
    expect(session.error).toBe('ASR engine timeout');
  });

  it('rejects duplicate START events', async () => {
    const event = makeStartEvent();
    await request(app).post('/webhook/byova').send(event);

    // Send same callId again
    const res = await request(app)
      .post('/webhook/byova')
      .send(event);

    expect(res.status).toBe(200);
    expect(res.body.error).toBeTruthy();
  });

  it('returns 400 for missing event type', async () => {
    const res = await request(app)
      .post('/webhook/byova')
      .send({ callId: 'test', orgId: 'org' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Missing event type');
  });

  it('ping endpoint returns ok', async () => {
    const res = await request(app).get('/webhook/byova/ping');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// Recordings API – /recordings
// ---------------------------------------------------------------------------

describe('GET /recordings/:callId', () => {
  it('returns 404 for unknown callId', async () => {
    const res = await request(app).get('/recordings/unknown-call-xyz');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Call session not found');
  });

  it('returns 202 for active (non-terminated) call', async () => {
    const event = makeStartEvent();
    await request(app).post('/webhook/byova').send(event);

    const res = await request(app).get(`/recordings/${event.callId}`);
    expect(res.status).toBe(202);
    expect(res.body.message).toMatch(/still active/i);
  });

  it('returns 202 for ended call with no recording yet', async () => {
    const startEvent = makeStartEvent();
    await request(app).post('/webhook/byova').send(startEvent);
    await request(app).post('/webhook/byova').send(makeEndEvent(startEvent.callId));

    // Recording won't be available since Webex API isn't mocked.
    // The session is terminated so a fresh retrieval attempt is made;
    // give it a generous timeout for the first polling attempt.
    const res = await request(app).get(`/recordings/${startEvent.callId}`);
    // 202 (processing) or 200 (if somehow available) are both valid
    expect([200, 202]).toContain(res.status);
  }, 15000);
});

describe('GET /recordings', () => {
  it('returns list with total and items', async () => {
    const res = await request(app).get('/recordings');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('total');
    expect(res.body).toHaveProperty('items');
    expect(Array.isArray(res.body.items)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Transcripts API – /transcripts
// ---------------------------------------------------------------------------

describe('GET /transcripts/:callId', () => {
  it('returns 404 for unknown callId', async () => {
    const res = await request(app).get('/transcripts/unknown-call-xyz');
    expect(res.status).toBe(404);
  });

  it('returns transcript JSON for an active call', async () => {
    const event = makeStartEvent();
    await request(app).post('/webhook/byova').send(event);

    const res = await request(app).get(`/transcripts/${event.callId}`);
    expect(res.status).toBe(200);
    expect(res.body.callId).toBe(event.callId);
    expect(Array.isArray(res.body.transcript)).toBe(true);
    expect(res.body.transcript.length).toBeGreaterThan(0);

    // Should have SYSTEM event (call started) and BOT greeting
    const roles = res.body.transcript.map((e) => e.role);
    expect(roles).toContain('SYSTEM');
    expect(roles).toContain('BOT');
  });

  it('returns plain text transcript when format=text', async () => {
    const event = makeStartEvent();
    await request(app).post('/webhook/byova').send(event);

    const res = await request(app)
      .get(`/transcripts/${event.callId}?format=text`)
      .set('Accept', 'text/plain');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(typeof res.text).toBe('string');
    expect(res.text.length).toBeGreaterThan(0);
  });

  it('includes caller utterance after CONTINUE event', async () => {
    const startEvent = makeStartEvent();
    await request(app).post('/webhook/byova').send(startEvent);
    await request(app).post('/webhook/byova').send(
      makeContinueEvent(startEvent.callId, 'Check my balance please')
    );

    const res = await request(app).get(`/transcripts/${startEvent.callId}`);
    expect(res.status).toBe(200);

    const callerEntries = res.body.transcript.filter((e) => e.role === 'CALLER');
    expect(callerEntries.length).toBeGreaterThan(0);
    expect(callerEntries[0].text).toBe('Check my balance please');
  });
});

describe('GET /transcripts/:callId/summary', () => {
  it('returns summary with role breakdown', async () => {
    const event = makeStartEvent();
    await request(app).post('/webhook/byova').send(event);
    await request(app).post('/webhook/byova').send(
      makeContinueEvent(event.callId, 'Hello there')
    );

    const res = await request(app).get(`/transcripts/${event.callId}/summary`);
    expect(res.status).toBe(200);
    expect(res.body.roleBreakdown).toBeDefined();
    expect(res.body.totalTranscriptEntries).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Calls API – /calls
// ---------------------------------------------------------------------------

describe('GET /calls/:callId', () => {
  it('returns full call detail including transcript and recording fields', async () => {
    const event = makeStartEvent();
    await request(app).post('/webhook/byova').send(event);
    await request(app).post('/webhook/byova').send(makeEndEvent(event.callId));

    const res = await request(app).get(`/calls/${event.callId}`);
    expect(res.status).toBe(200);
    expect(res.body.callId).toBe(event.callId);
    expect(res.body.state).toBe(CallState.ENDED);
    expect(res.body.transcript).toBeDefined();
    expect(res.body.transcript.transcript).toBeDefined();
    // recording may be null since Webex API is not mocked
    expect(res.body).toHaveProperty('recording');
  });

  it('returns 404 for unknown callId', async () => {
    const res = await request(app).get('/calls/non-existent-id');
    expect(res.status).toBe(404);
  });
});

describe('GET /calls', () => {
  it('returns paginated call list', async () => {
    const res = await request(app).get('/calls');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('total');
    expect(res.body).toHaveProperty('items');
    expect(Array.isArray(res.body.items)).toBe(true);
  });

  it('filters by state', async () => {
    const res = await request(app).get('/calls?state=ENDED');
    expect(res.status).toBe(200);
    res.body.items.forEach((item) => {
      expect(item.state).toBe('ENDED');
    });
  });
});

// ---------------------------------------------------------------------------
// Session model
// ---------------------------------------------------------------------------

describe('CallSession model', () => {
  const { CallSession, SpeakerRole } = require('../src/models/callSession');

  it('creates a session with correct defaults', () => {
    const s = new CallSession({
      callId: 'c-1',
      orgId: 'o-1',
      callSessionId: 'cs-1',
    });
    expect(s.state).toBe(CallState.INITIATED);
    expect(s.transcript).toHaveLength(0);
    expect(s.recording).toBeNull();
    expect(s.isTerminated()).toBe(false);
  });

  it('transitions through states correctly', () => {
    const s = new CallSession({ callId: 'c-2', orgId: 'o-1', callSessionId: 'cs-2' });
    s.activate();
    expect(s.state).toBe(CallState.ACTIVE);
    s.end();
    expect(s.state).toBe(CallState.ENDED);
    expect(s.isTerminated()).toBe(true);
    expect(s.endTime).toBeTruthy();
  });

  it('adds transcript entries and formats them', () => {
    const s = new CallSession({ callId: 'c-3', orgId: 'o-1', callSessionId: 'cs-3' });
    s.addTranscriptEntry(SpeakerRole.SYSTEM, 'Call started');
    s.addTranscriptEntry(SpeakerRole.BOT, 'Hello!');
    s.addTranscriptEntry(SpeakerRole.CALLER, 'Hi there', 0.95);

    expect(s.transcript).toHaveLength(3);
    expect(s.transcript[2].confidence).toBe(0.95);

    const formatted = s.getFormattedTranscript();
    expect(formatted).toContain('SYSTEM');
    expect(formatted).toContain('BOT');
    expect(formatted).toContain('CALLER');
    expect(formatted).toContain('95%');
  });

  it('attaches recording data', () => {
    const s = new CallSession({ callId: 'c-4', orgId: 'o-1', callSessionId: 'cs-4' });
    s.setRecording({
      recordingId: 'rec-001',
      downloadUrl: 'https://example.com/recording.wav',
      durationSeconds: 120,
      format: 'audio/wav',
    });
    expect(s.recording.recordingId).toBe('rec-001');
    expect(s.recording.durationSeconds).toBe(120);
  });
});
