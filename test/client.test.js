const { test } = require('node:test');
const assert = require('node:assert');
const Mrf = require('..');
const MockMediajam = require('./support/mock-server');

async function setup(t) {
  const mock = new MockMediajam();
  const port = await mock.listen();
  const mrf = new Mrf();
  const ms = await mrf.connect({ address: '127.0.0.1', port });
  t.after(() => {
    ms.destroy();
    mock.close();
  });
  return { mock, ms };
}

test('connects and exposes server hello', async(t) => {
  const { ms } = await setup(t);
  assert.equal(ms.connected, true);
  assert.equal(ms.maxSessions, 100);
  assert.deepStrictEqual(ms.codecs, ['PCMU', 'PCMA', 'OPUS', 'G722']);
  assert.deepStrictEqual(ms.supportedCodecs, ['PCMU', 'PCMA', 'OPUS', 'G722']);
});

test('createEndpoint forwards a per-call codecs list', async(t) => {
  const { ms, mock } = await setup(t);
  await ms.createEndpoint({ codecs: ['G722', 'PCMU'] });
  const createReq = mock.requests.find((r) => r.cmd === 'endpoint.create');
  assert.deepStrictEqual(createReq.data.codecs, ['G722', 'PCMU']);
});

test('createEndpoint returns fsmrf-shaped endpoint', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({ remoteSdp: 'v=0\r\nc=IN IP4 1.2.3.4\r\nm=audio 5004 RTP/AVP 0\r\n' });
  assert.ok(ep.uuid);
  assert.equal(ep.connected, true);
  assert.equal(ep.local.mediaIp, '127.0.0.1');
  assert.equal(ep.local.mediaPort, 41000);
  assert.equal(ep.remote.mediaIp, '1.2.3.4');
  assert.equal(ep.remote.mediaPort, 5004);
  const createReq = mock.requests.find((r) => r.cmd === 'endpoint.create');
  assert.ok(createReq.data.remoteSdp);
});

test('modify returns the negotiated local SDP string (fsmrf contract)', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({ remoteSdp: 'v=0\r\nc=IN IP4 1.2.3.4\r\nm=audio 5004 RTP/AVP 0\r\n' });

  // A re-INVITE that moves the far end's RTP port (same as a carrier reconnecting
  // a queued agent). The feature-server puts modify()'s return value straight into
  // the 200 OK body, so it MUST be the SDP string — returning the Endpoint object
  // would serialize as "[object Object]" and break media renegotiation.
  const offer = 'v=0\r\nc=IN IP4 1.2.3.4\r\nm=audio 6006 RTP/AVP 0\r\n';
  const answer = await ep.modify(offer);

  assert.equal(typeof answer, 'string', 'modify must resolve to an SDP string, not the endpoint');
  assert.ok(answer.startsWith('v=0'), 'modify must resolve to a valid SDP body');
  assert.equal(answer, ep.local.sdp, 'returned SDP is the endpoint local SDP');
  // endpoint state still tracks the new remote offer
  assert.equal(ep.remote.mediaPort, 6006);
  const modReq = mock.requests.find((r) => r.cmd === 'endpoint.modify');
  assert.equal(modReq.data.remoteSdp, offer);
});

test('media_timeout option maps to mediaTimeoutMs', async(t) => {
  const { ms, mock } = await setup(t);
  await ms.createEndpoint({ media_timeout: '30000' });
  const createReq = mock.requests.find((r) => r.cmd === 'endpoint.create');
  assert.equal(createReq.data.options.mediaTimeoutMs, 30000);
});

test('play resolves on play.done with fsmrf-style result', async(t) => {
  const { ms } = await setup(t);
  const ep = await ms.createEndpoint({});
  const events = [];
  ep.on('playback-start', () => events.push('start'));
  ep.on('playback-stop', () => events.push('stop'));
  const result = await ep.play('silence_stream://1000');
  assert.equal(result.reason, 'completed');
  assert.equal(result.playbackSeconds, 0);
  assert.equal(result.playbackMilliseconds, 100);
  assert.equal(result.playbackLastOffsetPos, 800);
  assert.deepEqual(events, ['start', 'stop']);
});

test('play PlaybackOptions form passes seekOffset', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  await ep.play({ file: '/tmp/foo.wav', seekOffset: 8000 });
  const playReq = mock.requests.find((r) => r.cmd === 'play.start');
  assert.deepEqual(playReq.data.urls, ['/tmp/foo.wav']);
  assert.equal(playReq.data.seekOffset, 8000);
});

test('play url translation', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  await ep.play(['silence_stream://500', 'tone_stream://%(250,0,440);loops=-1', 'https://x.test/a.wav']);
  const playReq = mock.requests.find((r) => r.cmd === 'play.start');
  assert.deepEqual(playReq.data.urls, [
    'silence://?duration=500',
    'tone_stream://%(250,0,440);loops=-1', // tone_stream passes through to mediajam's native TGML parser
    'https://x.test/a.wav'
  ]);
});

test('api uuid_break maps to play.stop', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  await ep.api('uuid_break', ep.uuid);
  assert.ok(mock.requests.find((r) => r.cmd === 'play.stop' && r.ep === ep.uuid));
});

test('execute send_dtmf maps digits and duration', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  await ep.execute('send_dtmf', '1234#@150');
  const req = mock.requests.find((r) => r.cmd === 'dtmf.send');
  assert.equal(req.data.digits, '1234#');
  assert.equal(req.data.durationMs, 150);
});

test('dub actions map to dub.* commands', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  await ep.dub({ action: 'addTrack', track: 'music' });
  await ep.dub({ action: 'playOnTrack', track: 'music', play: 'http://x/a.mp3', loop: true, gain: 5 });
  await ep.dub({ action: 'sayOnTrack', track: 'music', say: 'say:{vendor=google}hello', gain: -3 });
  await ep.dub({ action: 'silenceTrack', track: 'music' });
  await ep.dub({ action: 'removeTrack', track: 'music' });

  const add = mock.requests.find((r) => r.cmd === 'dub.addTrack');
  assert.equal(add.data.track, 'music');
  const play = mock.requests.find((r) => r.cmd === 'dub.playOnTrack');
  assert.equal(play.data.url, 'http://x/a.mp3');
  assert.equal(play.data.loop, true);
  assert.equal(play.data.gainDb, 5);
  const say = mock.requests.find((r) => r.cmd === 'dub.sayOnTrack');
  assert.equal(say.data.say, 'say:{vendor=google}hello');
  assert.equal(say.data.gainDb, -3);
  assert.ok(mock.requests.find((r) => r.cmd === 'dub.silenceTrack'));
  assert.ok(mock.requests.find((r) => r.cmd === 'dub.removeTrack'));
});

test('setGain maps to endpoint.set gainDb', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  await ep.setGain(7);
  const req = mock.requests.filter((r) => r.cmd === 'endpoint.set').pop();
  assert.equal(req.data.gainDb, 7);
});

test('api uuid_dub setGain maps to endpoint.set gainDb', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  // config verb boostAudioSignal/gainAdjustment + dial gain path:
  // ep.api('uuid_dub', [uuid, 'setGain', db])
  await ep.api('uuid_dub', [ep.uuid, 'setGain', -6]);
  const req = mock.requests.filter((r) => r.cmd === 'endpoint.set').pop();
  assert.equal(req.data.gainDb, -6);
});

test('bridge and unbridge', async(t) => {
  const { ms, mock } = await setup(t);
  const a = await ms.createEndpoint({});
  const b = await ms.createEndpoint({});
  await a.bridge(b);
  const req = mock.requests.find((r) => r.cmd === 'bridge.create');
  assert.equal(req.ep, a.uuid);
  assert.equal(req.data.otherEndpointId, b.uuid);
  await a.unbridge();
  assert.ok(mock.requests.find((r) => r.cmd === 'bridge.destroy'));
});

test('self-initiated destroy does NOT emit destroy (fsmrf parity)', async(t) => {
  const { ms } = await setup(t);
  const ep = await ms.createEndpoint({});
  let emitted = false;
  ep.once('destroy', () => emitted = true);
  await ep.destroy();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(emitted, false, 'destroy event must not fire for app-initiated destroy');
  assert.equal(ep.connected, false);
  assert.equal(ms.endpointCount, 0);
});

test('server-initiated destruction emits destroy', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  const destroyed = new Promise((resolve) => ep.once('destroy', resolve));
  mock.pushEvent(ep.uuid, 'endpoint.destroyed', { reason: 'mediaTimeout' });
  const evt = await destroyed;
  assert.equal(evt.reason, 'mediaTimeout');
  assert.equal(ep.connected, false);
});

test('dtmf events surface in fsmrf shape', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  const dtmf = new Promise((resolve) => ep.once('dtmf', resolve));
  mock.pushEvent(ep.uuid, 'dtmf', { digit: '5', durationMs: 120, source: 'rfc2833' });
  const evt = await dtmf;
  assert.deepEqual(evt, { dtmf: '5', duration: 120, source: 'rfc2833' });
});

test('custom event listeners receive normalized events with fsmrf contract', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  const got = new Promise((resolve) => ep.addCustomEventListener('stt.transcription',
    (payload, evtObj) => resolve({payload, evtObj})));
  mock.pushEvent(ep.uuid, 'stt.transcription',
    { vendor: 'deepgram', bugname: 'default', json: '{"text":"hi"}' });
  const {payload, evtObj} = await got;
  assert.equal(payload.text, 'hi', 'json payload is parsed');
  assert.equal(evtObj.getHeader('media-bugname'), 'default');
});

test('fork.play_audio delivers parsed file payload', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  const got = new Promise((resolve) => ep.addCustomEventListener('fork.play_audio',
    (payload, evtObj) => resolve({payload, evtObj})));
  mock.pushEvent(ep.uuid, 'fork.play_audio',
    { bugname: 'b1', json: '{"file":"/tmp/x.tmp.r16","audioContentType":"raw"}' });
  const {payload, evtObj} = await got;
  assert.equal(payload.file, '/tmp/x.tmp.r16');
  assert.equal(evtObj.getHeader('media-bugname'), 'b1');
});

test('stats update mediaserver gauges', async(t) => {
  const { ms, mock } = await setup(t);
  const updated = new Promise((resolve) => {
    const iv = setInterval(() => {
      if (ms.currentSessions === 42) {
        clearInterval(iv);
        resolve();
      }
    }, 5);
  });
  mock.pushStats({ sessions: 42, maxSessions: 100, cpuIdle: 88 });
  await updated;
  assert.equal(ms.cpuIdle, 88);
});

test('connection loss destroys endpoints and reconnects', async() => {
  const mock = new MockMediajam();
  const port = await mock.listen();
  const mrf = new Mrf();
  const ms = await mrf.connect({ address: '127.0.0.1', port });
  const ep = await ms.createEndpoint({});
  const destroyed = new Promise((resolve) => ep.once('destroy', resolve));
  const disconnected = new Promise((resolve) => ms.once('disconnect', resolve));
  const ready = new Promise((resolve) => ms.conn.once('esl::ready', resolve));
  mock.close();
  for (const socket of mock.sockets) socket.destroy();
  const evt = await destroyed;
  await disconnected;
  assert.equal(evt.reason, 'connectionLost');
  // esl::end must NOT fire on transient loss (it is fatal to the
  // feature-server); the wrapper redials and re-emits esl::ready
  ms.conn.once('esl::end', () => assert.fail('esl::end fired on transient loss'));
  await mock.listen(port);
  await ready;
  assert.equal(ms.connected, true);
  ms.destroy();
  mock.close();
});

test('setLogLevel changes and queries server log level', async(t) => {
  const { ms } = await setup(t);
  assert.equal(await ms.setLogLevel('debug'), 'debug');
  assert.equal(await ms.setLogLevel(), 'debug');
});

test('startTranscription forwards channel vars as options', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  await ep.set({DEEPGRAM_API_KEY: 'k123', DEEPGRAM_SPEECH_MODEL: 'nova-2', UNRELATED: ''});
  await ep.startTranscription({vendor: 'deepgram', locale: 'en-US', interim: true});
  const req = mock.requests.find((r) => r.cmd === 'stt.start');
  assert.equal(req.data.vendor, 'deepgram');
  assert.equal(req.data.language, 'en-US');
  assert.equal(req.data.interim, true);
  assert.equal(req.data.bugname, 'deepgram_transcribe');
  assert.equal(req.data.options.DEEPGRAM_API_KEY, 'k123');
  assert.equal(req.data.options.DEEPGRAM_SPEECH_MODEL, 'nova-2');
  assert.ok(!('UNRELATED' in req.data.options), 'empty vars are cleared');
});

test('api uuid_deepgramflux_configure maps to an stt.configure patch', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  const msg = JSON.stringify({
    type: 'Configure',
    keyterms: ['Blue Cross', 'Optum'],
    language_hints: [],
    thresholds: {eot_threshold: 0.8, eot_timeout_ms: 3000}
  });
  const res = await ep.api('uuid_deepgramflux_configure', `${ep.uuid} my_bug ${msg}`);
  assert.equal(res.body, '+OK');
  const req = mock.requests.find((r) => r.cmd === 'stt.configure');
  assert.equal(req.ep, ep.uuid);
  assert.deepEqual(req.data, {
    bugname: 'my_bug',
    options: {
      DEEPGRAMFLUX_SPEECH_KEYTERMS: 'Blue Cross,Optum',
      DEEPGRAMFLUX_SPEECH_LANGUAGE_HINTS: '',
      DEEPGRAMFLUX_SPEECH_EOT_THRESHOLD: '0.8',
      DEEPGRAMFLUX_SPEECH_EOT_TIMEOUT_MS: '3000'
    }
  });
});

test('api uuid_<vendor>_finalize maps to stt.finalize', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  const res = await ep.api('uuid_deepgram_finalize', `${ep.uuid} my_bug`);
  assert.equal(res.body, '+OK');
  const req = mock.requests.find((r) => r.cmd === 'stt.finalize');
  assert.equal(req.ep, ep.uuid);
  assert.deepEqual(req.data, {bugname: 'my_bug'});
  const other = await ep.api('uuid_soniox_finalize', `${ep.uuid} other_bug`);
  assert.equal(other.body, '+OK');
  assert.deepEqual(mock.requests.filter((r) => r.cmd === 'stt.finalize').pop().data, {bugname: 'other_bug'});
  const bad = await ep.api('uuid_deepgram_finalize', ep.uuid);
  assert.match(bad.body, /^-ERR/);
});

test('api uuid_deepgramflux_configure reports what it cannot do', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  const empty = await ep.api('uuid_deepgramflux_configure', `${ep.uuid} b {"type":"Configure"}`);
  assert.match(empty.body, /^-ERR/);
  const bad = await ep.api('uuid_deepgramflux_configure', `${ep.uuid} b not-json`);
  assert.match(bad.body, /^-ERR/);
  assert.ok(!mock.requests.find((r) => r.cmd === 'stt.configure'));
});

test('api uuid_<vendor>_turn_taking configure maps to tt.configure and returns its result', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  const update = {agentMessage: 'What is the best number to reach you, {name}?', language: 'en-US'};
  const res = await ep.api('uuid_jambonz_turn_taking', `${ep.uuid} configure ${JSON.stringify(update)}`);
  assert.equal(res.body, '+OK {"hold":true,"p":0.93}');
  const req = mock.requests.find((r) => r.cmd === 'tt.configure');
  assert.equal(req.ep, ep.uuid);
  assert.deepEqual(req.data, update);
});

test('api uuid_<vendor>_turn_taking configure reports what it cannot do', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  const none = await ep.api('uuid_jambonz_turn_taking', `${ep.uuid} configure`);
  assert.match(none.body, /^-ERR/);
  const bad = await ep.api('uuid_jambonz_turn_taking', `${ep.uuid} configure {not json`);
  assert.match(bad.body, /^-ERR/);
  assert.ok(!mock.requests.find((r) => r.cmd === 'tt.configure'));
  const unsupported = await ep.api('uuid_krisp_turn_taking', `${ep.uuid} configure {"vendorCannot":true}`);
  assert.match(unsupported.body, /^-ERR/);
});

test('stt events deliver fsmrf header aliases', async(t) => {
  const { ms, mock } = await setup(t);
  const ep = await ms.createEndpoint({});
  const got = new Promise((resolve) => ep.addCustomEventListener('stt.transcription',
    (payload, evtObj) => resolve({payload, evtObj})));
  mock.pushEvent(ep.uuid, 'stt.transcription', {
    vendor: 'deepgram', bugname: 'deepgram_transcribe', finished: 'true',
    json: '{"is_final":true}'
  });
  const {payload, evtObj} = await got;
  assert.equal(payload.is_final, true);
  assert.equal(evtObj.getHeader('transcription-vendor'), 'deepgram');
  assert.equal(evtObj.getHeader('transcription-session-finished'), 'true');
});
