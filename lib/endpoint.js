const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const { parseSdp, translatePlayUrl, tokenizeQuoted } = require('./utils');

// mediajam normalized wire events -> legacy ESL event names the
// feature-server registers via addCustomEventListener
const EVENT_NAME_ALIASES = {
  'amd.beep': 'avmd::beep', // mod_avmd voicemail-beep detection
  // dialogflow (ES/CX/CES): mediajam emits dialogflow.<variant>.<suffix>;
  // the feature-server task (lib/tasks/dialogflow/index.js) registers raw
  // FreeSWITCH custom-event names per variant via addCustomEventListener.
  'dialogflow.es.intent': 'dialogflow::intent',
  'dialogflow.es.transcription': 'dialogflow::transcription',
  'dialogflow.es.end_of_utterance': 'dialogflow::end_of_utterance',
  'dialogflow.es.audio_provided': 'dialogflow::audio_provided',
  'dialogflow.es.error': 'dialogflow::error',
  'dialogflow.cx.intent': 'dialogflow_cx::intent',
  'dialogflow.cx.transcription': 'dialogflow_cx::transcription',
  'dialogflow.cx.end_of_utterance': 'dialogflow_cx::end_of_utterance',
  'dialogflow.cx.audio_provided': 'dialogflow_cx::audio_provided',
  'dialogflow.cx.tool_calls': 'dialogflow_cx::tool_calls',
  'dialogflow.cx.error': 'dialogflow_cx::error',
  'dialogflow.ces.session_output': 'dialogflow_ces::session_output',
  'dialogflow.ces.recognition_result': 'dialogflow_ces::recognition_result',
  'dialogflow.ces.interruption_signal': 'dialogflow_ces::interruption_signal',
  'dialogflow.ces.end_session': 'dialogflow_ces::end_session',
  'dialogflow.ces.go_away': 'dialogflow_ces::go_away',
  'dialogflow.ces.tool_calls': 'dialogflow_ces::tool_calls',
  'dialogflow.ces.audio_provided': 'dialogflow_ces::audio_provided',
  'dialogflow.ces.playback_started': 'dialogflow_ces::playback_started',
  'dialogflow.ces.playback_stopped': 'dialogflow_ces::playback_stopped',
  'dialogflow.ces.error': 'dialogflow_ces::error',
  // only emitted for input sent with dialogflow_ces_input
  'dialogflow.ces.input_sent': 'dialogflow_ces::input_sent',
  'dialogflow.ces.input_dropped': 'dialogflow_ces::input_dropped',
};
// FS event-header names -> parsed-body field names, for aliased events whose
// consumers read FS-style headers via getHeader (e.g. amd-utils onBeep).
const HEADER_ALIASES = {
  'Frequency': 'frequency',
  'Frequency-variance': 'frequencyVariance',
  'Amplitude': 'amplitude',
  'Amplitude-variance': 'amplitudeVariance',
};
// mediajam room.* events -> the hyphenated FreeSWITCH conference::maintenance
// Action strings the feature-server conference verb camelizes into handlers
// (_onAddMember, _onDelMember, _onStartTalking, _onStopTalking).
const ROOM_ACTIONS = {
  'room.memberAdd': 'add-member',
  'room.memberDel': 'del-member',
  'room.startTalking': 'start-talking',
  'room.stopTalking': 'stop-talking',
  'room.tagChanged': 'tag',
};

// A room-born conf-bot's fork.* events (bugname conf_bot:<room>:<member>) are
// reshaped into these conference::maintenance Action strings the conference
// verb routes to its nested listen task (conference-listen.js _onCustomEvent).
const CONF_BOT_ACTIONS = {
  'fork.connect': 'conf-bot-connect',
  'fork.connect_failed': 'conf-bot-connect-failed',
  'fork.disconnect': 'conf-bot-disconnect',
  'fork.error': 'conf-bot-error',
  'fork.transcription': 'conf-bot-transcription',
  'fork.json': 'conf-bot-json',
};

/**
 * Endpoint exposes the drachtio-fsmrf Endpoint API surface (the subset the
 * jambonz feature-server uses) over the mediajam control protocol.
 *
 * Events: 'destroy', 'dtmf' ({dtmf, duration, source}), 'playback-start',
 * 'playback-stop', plus custom events registered via addCustomEventListener.
 */
class Endpoint extends EventEmitter {
  constructor(mediaserver, endpointId, localSdp, remoteSdp) {
    super();
    this.ms = mediaserver;
    this.mediaserver = mediaserver;
    this.uuid = endpointId;
    this.connected = true;
    this.muted = false;
    this.inbandDtmfEnabled = false;

    this.local = parseSdp(localSdp);
    this.remote = remoteSdp ? parseSdp(remoteSdp) : { sdp: null, mediaIp: null, mediaPort: null };

    this._customEventListeners = new Map();
    this._pendingPlays = new Map();
    this._channelVars = {};
    // shared VAD sessions, keyed by param signature -> {bugname, count}.
    // Multiple consumers on one endpoint (agent turn-taking + stt-latency
    // calculator + gather) that want identical VAD params share a single
    // silero session instead of each spawning their own — they all receive
    // the same normalized 'vad.detect' events. See start/stopVadDetection.
    this._vadRefs = new Map();

    // Per-endpoint emitter for conference events. fsmrf's conference verb (and
    // task.js) listen on `ep.conn` for the literal 'esl::event::CUSTOM::*';
    // because mediajam member ids are per-room and would collide across rooms
    // on a single shared connection, each endpoint gets its OWN emitter so a
    // del-member only ends the call it belongs to. (ms.conn stays the shared
    // connection-level emitter for esl::ready/esl::end.)
    this._conn = new EventEmitter();
    this._conn.setMaxListeners(0);
    this._roomName = null;
    this._roomMemberId = null;
    this._roomUuid = null;
  }

  get conn() {
    return this._conn;
  }

  _request(cmd, data) {
    return this.ms._connection.request(cmd, this.uuid, data);
  }

  /** Play one or more files/urls; resolves when playback completes.
   * Accepts fsmrf's PlaybackOptions object form ({file, seekOffset}),
   * where seekOffset is in samples at the endpoint sample rate. */
  async play(file) {
    let seekOffset;
    if (!Array.isArray(file) && typeof file === 'object') {
      seekOffset = file.seekOffset;
      file = file.file;
    }
    const files = Array.isArray(file) ? file : [file];
    const urls = files.map(translatePlayUrl);
    /* the client supplies the playId so _pendingPlays is populated BEFORE
     * anything hits the wire — the server's play.start event can arrive in
     * the same tcp chunk as the command response, which processes ahead of
     * the awaiter's microtask; a lookup keyed on the response's playId
     * misses that window (seen live: playback-start without file). */
    const playId = randomUUID();
    const data = { urls, playId };
    if (seekOffset > 0) data.seekOffset = parseInt(seekOffset, 10);
    const result = new Promise((resolve, reject) => {
      // file (the caller's original, untranslated path) rides on the
      // playback-start/stop events: FS parity — the say/play tasks match
      // events to plays by evt.file when there is no tts playback id
      this._pendingPlays.set(playId, { resolve, reject, file: files[0] });
    });
    try {
      await this._request('play.start', data);
    } catch (err) {
      this._pendingPlays.delete(playId);
      throw err;
    }
    return result;
  }

  /** fsmrf api() passthrough: translate the FS api commands in use. */
  async api(command, args) {
    if (command === 'conference' || (typeof command === 'string' && command.startsWith('conference '))) {
      return this._conferenceApi(command, args);
    }
    const arr = Array.isArray(args) ? args : (args ? String(args).split(' ') : []);
    /* uuid_jambonz_licensing: outbound session-token (token-1) minting. FS's
     * mod_jambonz_token exposed 'generate-session-token <uuid> <callId>'; route
     * it to the mediajam licensing.generate-token control command and stash
     * token-1 so a later ep.set('jambonz_session_token_2', …) can be validated
     * against it. Returns FS's '+OK <token>' shape so the feature-server's
     * existing parser is unchanged; on an unlicensed binary the control command
     * errors and we return '-ERR' (the +OK check then simply skips the header). */
    if (command === 'uuid_jambonz_licensing') {
      if (arr[0] === 'generate-session-token') {
        /* nolicense mediajam build (hello licensing:false): no token to mint —
         * skip the control round-trip entirely. '+OK' with no token leaves the
         * feature-server's parser adding no header, exactly as the unlicensed
         * path did before. */
        if (this.ms.licensingEnabled === false) {
          this._sessionToken1 = '';
          return { body: '+OK' };
        }
        const callId = arr[2];
        try {
          const res = await this._request('licensing.generate-token', { callId });
          this._sessionToken1 = res?.token || '';
          this._validatedToken2 = '';
          return { body: this._sessionToken1 ? `+OK ${this._sessionToken1}` : '-ERR not licensed' };
        } catch (err) {
          return { body: `-ERR ${err.message}` };
        }
      }
      return { body: '-ERR unsupported licensing command' };
    }
    /* uuid_<vendor>_noise_isolation / uuid_<vendor>_turn_taking: the
     * noise-isolation and turn-taking task interfaces (space-delimited:
     * '<uuid> start <direction> [level] [model]' / '<uuid> start
     * [threshold] [model]' / '<uuid> configure <json>'). */
    const ni = /^uuid_([a-z0-9]+)_noise_isolation$/.exec(command);
    if (ni) {
      try {
        if (arr[1] === 'start') {
          await this._request('noise.start', {
            vendor: ni[1],
            ...(arr[2] && {direction: arr[2]}),
            ...(arr[3] && {level: parseInt(arr[3], 10)}),
            ...(arr[4] && {model: arr[4]}),
            options: {...this._channelVars}
          });
        } else {
          await this._request('noise.stop', {});
        }
        return { body: '+OK' };
      } catch (err) {
        return { body: `-ERR ${err.message}` };
      }
    }
    const tt2 = /^uuid_([a-z0-9]+)_turn_taking$/.exec(command);
    if (tt2) {
      try {
        if (arr[1] === 'start') {
          /* 'interrupt[=<threshold>]' may appear anywhere after 'start':
           * it enables the vendor's interruption-prediction model
           * (mediajam extension; the FS modules predate it) */
          const positional = [];
          let interrupt, interruptThreshold;
          for (const tok of arr.slice(2)) {
            const m = /^interrupt(?:=([\d.]+))?$/.exec(tok);
            if (m) {
              interrupt = true;
              if (m[1]) interruptThreshold = parseFloat(m[1]);
            } else {
              positional.push(tok);
            }
          }
          await this._request('tt.start', {
            vendor: tt2[1],
            ...(positional[0] && {threshold: parseFloat(positional[0])}),
            ...(positional[1] && {model: positional[1]}),
            ...(interrupt && {interrupt}),
            ...(interruptThreshold && {interruptThreshold})
          });
        } else if (arr[1] === 'configure') {
          /* '<uuid> configure <json>': change the running session, e.g.
           * {"agentMessage":"...","language":"en-US"} so the vendor can hold
           * the turn while the caller reads out a number or address
           * (mediajam extension). The result json follows '+OK '. */
          const str = Array.isArray(args) ? args.join(' ') : String(args || '');
          const json = str.indexOf('{');
          if (json < 0) return { body: '-ERR configure json required' };
          const res = await this._request('tt.configure', JSON.parse(str.slice(json)));
          return { body: `+OK ${JSON.stringify(res || {})}` };
        } else {
          await this._request('tt.stop', {});
        }
        return { body: '+OK' };
      } catch (err) {
        return { body: `-ERR ${err.message}` };
      }
    }
    /* uuid_deepgramflux_configure '<uuid> <bugname> <Configure json>': a
     * mid-stream Flux Configure. Its fields are translated back into the
     * DEEPGRAMFLUX_* options a transcribe is started with and sent as an
     * stt.configure patch; mediajam builds the vendor message and tracks the
     * session's resulting config, so a later reuse diffs against the truth.
     * An empty list clears (the option is removed). */
    if (command === 'uuid_deepgramflux_configure') {
      const str = Array.isArray(args) ? args.join(' ') : String(args || '');
      const [, bugname] = str.split(' ', 2);
      const json = str.indexOf('{');
      if (json < 0) return { body: '-ERR Configure json required' };
      try {
        const msg = JSON.parse(str.slice(json));
        const options = fluxConfigureOptions(msg);
        if (Object.keys(options).length === 0) return { body: '-ERR nothing to configure' };
        await this._request('stt.configure', {bugname, options});
        return { body: '+OK' };
      } catch (err) {
        return { body: `-ERR ${err.message}` };
      }
    }
    /* uuid_<vendor>_finalize '<uuid> <bugname>': ask for the final transcript now */
    if (/^uuid_[a-z]+_finalize$/.test(command)) {
      const [, bugname] = (Array.isArray(args) ? args.join(' ') : String(args || '')).split(' ');
      if (!bugname) return { body: '-ERR bugname required' };
      try {
        await this._request('stt.finalize', {bugname});
        return { body: '+OK' };
      } catch (err) {
        return { body: `-ERR ${err.message}` };
      }
    }
    /* uuid_<vendor>_s2s: the llm task interface. args arrive
     * '^^|<uuid>|<command>[|...]'; map to s2s.* commands. ultravox passes
     * only host/path (a pre-authenticated joinUrl — no authType/apiKey);
     * elevenlabs prefixes in/out sample rates before host/path (the agent
     * speaks fixed-rate pcm independent of the endpoint codec); assemblyai
     * passes host/path/apiKey with no authType slot; google passes apiKey
     * first then optional host/path (key rides a ?key= query param). openai,
     * xai, qwen, gptlive, kugelaudio and voicelive all use the default mapping below
     * (host, path, authType, apiKey). nova passes aws region, model and
     * static credentials (Bedrock stream, not a websocket). rime passes
     * host, path, authType, apiKey and a request id (sent to Rime as
     * x-request-id). phonic passes host, path, authType, apiKey. */
    const s2 = new RegExp('^uuid_(openai|voice_agent|ultravox|elevenlabs|assemblyai|google|xai|qwen|gptlive|' +
      'voicelive|nova|rime|phonic|kugelaudio)_s2s$').exec(command);
    if (s2) {
      const vendor = s2[1];
      const raw = Array.isArray(args) ? args.join('|') : String(args || '');
      const parts = raw.replace(/^\^\^\|/, '').split('|');
      const cmd = parts[1];
      try {
        switch (cmd) {
          case 'session.create':
            if (vendor === 'elevenlabs') {
              /* args: inRate, outRate, host, path[, 'no_initial_config'] */
              await this._request('s2s.start', {
                vendor,
                inRate: parseInt(parts[2], 10) || 0,
                outRate: parseInt(parts[3], 10) || 0,
                host: parts[4], path: parts[5]
              });
            } else if (vendor === 'assemblyai') {
              /* args: host, path, apiKey (no authType slot) */
              await this._request('s2s.start', {
                vendor, host: parts[2], path: parts[3], apiKey: parts[4]
              });
            } else if (vendor === 'google') {
              /* args: apiKey[, host[, path]] — key first, host/path optional */
              await this._request('s2s.start', {
                vendor, apiKey: parts[2], host: parts[3], path: parts[4]
              });
            } else if (vendor === 'xai') {
              /* xai voice agent (own branch): args host, path, authType, apiKey
               * (host=api.x.ai, path=v1/realtime?model=..., authType=bearer) */
              await this._request('s2s.start', {
                vendor, host: parts[2], path: parts[3], authType: parts[4], apiKey: parts[5]
              });
            } else if (vendor === 'voicelive') {
              /* azure voice live (own branch): args host, path, authType, apiKey
               * (host=<resource>.services.ai.azure.com,
               * path=voice-live/realtime?api-version=...&model=...,
               * authType=query for api-key or bearer for an Entra token) */
              await this._request('s2s.start', {
                vendor, host: parts[2], path: parts[3], authType: parts[4], apiKey: parts[5]
              });
            } else if (vendor === 'rime') {
              /* rime prism: args host, path, authType, apiKey[, requestId] */
              await this._request('s2s.start', {
                vendor, host: parts[2], path: parts[3], authType: parts[4], apiKey: parts[5],
                requestId: parts[6] || undefined
              });
            } else if (vendor === 'phonic') {
              /* phonic sts: args host, path, authType, apiKey */
              await this._request('s2s.start', {
                vendor, host: parts[2], path: parts[3], authType: parts[4], apiKey: parts[5]
              });
            } else if (vendor === 'nova') {
              /* args: region, model, accessKeyId, secretAccessKey[, sessionToken] */
              await this._request('s2s.start', {
                vendor, region: parts[2], model: parts[3],
                accessKeyId: parts[4], secretAccessKey: parts[5], sessionToken: parts[6] || undefined
              });
            } else {
              await this._request('s2s.start', {
                vendor, host: parts[2], path: parts[3], authType: parts[4], apiKey: parts[5]
              });
            }
            return { body: '+OK' };
          case 'client.event': {
            const event = JSON.parse(parts.slice(2).join('|'));
            await this._request('s2s.clientEvent', { event });
            return { body: '+OK' };
          }
          case 'session.delete':
            await this._request('s2s.stop', {});
            return { body: '+OK' };
          default:
            return { body: `-ERR unknown s2s command ${cmd}` };
        }
      } catch (err) {
        return { body: `-ERR ${err.message}` };
      }
    }
    /* uuid_<vendor>_tts_streaming: the TtsStreamingBuffer token interface.
     * args arrive '^^|<uuid>|<command>[|<text>]' (FS multi-char delimiter
     * convention); map to the mediajam tts.* command set. */
    const tt = /^uuid_([a-z0-9]+)_tts_streaming$/.exec(command);
    if (tt) {
      const vendor = tt[1];
      const raw = Array.isArray(args) ? args.join('|') : String(args || '');
      const parts = raw.replace(/^\^\^\|/, '').split('|');
      const cmd = (parts[1] || '').trim();
      /* text is passed through exactly: the next chunk after a sentence end begins with
         its space, and the vendor concatenates sends ("capital.Confirmo") */
      const text = parts.slice(2).join('|');
      try {
        switch (cmd) {
          case 'connect':
            await this._request('tts.start', { vendor, options: { ...this._channelVars } });
            return { body: '+OK' };
          case 'send':
            await this._request('tts.send', { text });
            return { body: '+OK' };
          case 'flush':
            await this._request('tts.flush', {});
            return { body: '+OK' };
          case 'clear':
            await this._request('tts.clear', {});
            return { body: '+OK' };
          case 'style':
            /* voice style for the text sent after it (agent emotion); a dialect without one answers an error */
            await this._request('tts.style', { style: JSON.parse(text) });
            return { body: '+OK' };
          case 'stop':
          case 'close':
            await this._request('tts.stop', {});
            return { body: '+OK' };
          default:
            return { body: `-ERR unknown tts_streaming command ${cmd}` };
        }
      } catch (err) {
        return { body: `-ERR ${err.message}` };
      }
    }
    /* dialogflow (ES/CX/CES): the feature-server dialogflow task builds raw
     * FreeSWITCH api arg strings ('<uuid> <project> <lang> [event] [text]',
     * plus the CX/CES location/agent/environment-or-deployment/singleUtterance
     * variants; CES may add trailing base64 session variables) via
     * _buildStartArgs/_startBotES; translate positionally into mediajam
     * dialogflow.* control commands. Credentials arrive via
     * ep.set('GOOGLE_APPLICATION_CREDENTIALS', ...) beforehand and are stashed
     * in _channelVars; forward them (and any other channel vars) as
     * data.options, matching the tts/stt vendor-options convention above. */
    const df = /^dialogflow(_cx|_ces)?_(start|stop|writesdone|tool_result|input)$/.exec(command);
    if (df) {
      const variant = df[1] === '_cx' ? 'cx' : (df[1] === '_ces' ? 'ces' : 'es');
      const action = df[2];
      try {
        if (action === 'input') {
          /* '<uuid> <base64 json>' -> dialogflow.input: app input (event, text,
           * dtmf, variables) sent into the live CES session. mediajam replies
           * whether it went out or is held until the agent's turn ends. */
          if (variant !== 'ces') return { body: `-ERR ${command}: mid-call input is ces only` };
          const raw = Array.isArray(args) ? args.join(' ') : String(args || '');
          const t = tokenizeQuoted(raw).slice(1); // drop leading <uuid>
          const input = JSON.parse(Buffer.from(t[0] || '', 'base64').toString('utf8'));
          const res = await this._request('dialogflow.input', input);
          return { body: `+OK ${res?.status || 'sent'}` };
        }
        if (action === 'tool_result') {
          const raw = Array.isArray(args) ? args.join(' ') : String(args || '');
          const t = tokenizeQuoted(raw).slice(1); // drop leading <uuid>
          if (variant === 'ces') {
            /* '<uuid> <base64 json>' -> mid-stream send; CES's bidi stream owns
             * the turn awaiting the result, so a restart would abandon it.
             * base64 keeps a bare "'" in app-supplied text from splitting the arg. */
            const json = Buffer.from(t[0] || '', 'base64').toString('utf8');
            await this._request('dialogflow.toolResult', { toolResponses: JSON.parse(json) });
          } else if (variant === 'cx') {
            /* '<uuid> <project> <location> <agent> <env|none> <lang> '<json>''
             * -> primes a fresh turn; CX's stream is per-turn. */
            const data = { variant, project: t[0], location: t[1], agent: t[2], language: t[4] };
            if (t[3] && t[3] !== 'none') data.environment = t[3];
            data.toolResult = JSON.parse(t[5]);
            data.options = { ...this._channelVars };
            await this._request('dialogflow.start', data);
          } else {
            // ES has no client-side tool calls; don't guess at CX's arg layout
            return { body: `-ERR ${command}: tool results are cx/ces only` };
          }
        } else if (action === 'start') {
          const raw = Array.isArray(args) ? args.join(' ') : String(args || '');
          const t = tokenizeQuoted(raw).slice(1); // drop leading <uuid>
          let data;
          if (variant === 'es') {
            data = { variant, project: t[0], language: t[1] };
            if (t[2] !== undefined && t[2] !== 'none') data.event = t[2];
            if (t[3] !== undefined && t[3] !== 'none') data.text = t[3];
          } else {
            data = { variant, project: t[0], location: t[1], agent: t[2], language: t[4] };
            if (t[3] && t[3] !== 'none') data[variant === 'cx' ? 'environment' : 'deployment'] = t[3];
            if (t[5] && t[5] !== 'none') data.event = t[5];
            if (t[6] && t[6] !== 'none') data.text = t[6];
            data.singleUtterance = t[7] !== '0';
            /* CES session variables: base64 JSON (like tool_result) so app-supplied
             * values with spaces or quotes survive the arg string */
            if (variant === 'ces' && t[8] && t[8] !== 'none') {
              data.variables = JSON.parse(Buffer.from(t[8], 'base64').toString('utf8'));
            }
          }
          data.options = { ...this._channelVars };
          await this._request('dialogflow.start', data);
        } else if (action === 'stop') {
          await this._request('dialogflow.stop', {});
        } else {
          await this._request('dialogflow.writesDone', {});
        }
        return { body: '+OK' };
      } catch (err) {
        return { body: `-ERR ${err.message}` };
      }
    }
    switch (command) {
      case 'uuid_jambonz_licensing':
        // licensing subsystem is not present in mediajam; respond as FS
        // does for an unavailable module so callers degrade gracefully
        return { body: '-ERR licensing not available' };
      case 'uuid_break':
        await this._request('play.stop', {});
        return { body: '+OK' };
      case 'send_dtmf': {
        const spec = arr.find((a) => a !== this.uuid) || '';
        await this._sendDtmf(spec);
        return { body: '+OK' };
      }
      case 'uuid_dub':
        // mod_dub channel gain: '<uuid> setGain <db>' — the config verb's
        // boostAudioSignal/gainAdjustment and the dial gain. Maps to endpoint.set
        // gainDb (scales the main channel audio). Track ops (addTrack/playOnTrack/
        // sayOnTrack/...) come through ep.dub(), not this api() path.
        if (arr[1] === 'setGain') {
          await this.setGain(arr[2]);
          return { body: '+OK' };
        }
        return { body: `-ERR unsupported uuid_dub command: ${arr[1] || ''}` };
      default:
        throw new Error(`mediajam: api command not supported: ${command}`);
    }
  }

  /** fsmrf execute() passthrough for the FS apps in use. */
  async execute(app, arg) {
    switch (app) {
      case 'send_dtmf':
        await this._sendDtmf(arg);
        return {};
      case 'set_mute': {
        const muted = /true/.test(arg || '');
        await this._request(muted ? 'endpoint.mute' : 'endpoint.unmute', { direction: 'in' });
        this.muted = muted;
        return {};
      }
      case 'start_dtmf':
        // inband DTMF detection: pending server-side support
        this.inbandDtmfEnabled = true;
        return {};
      case 'avmd_start':
        // voicemail-beep detection (AMD); emits amd.beep -> avmd::beep
        await this._request('amd.start', {});
        return {};
      case 'avmd_stop':
        // one-shot auto-stops on the beep, so "no amd active" is benign
        await this._request('amd.stop', {}).catch(() => {});
        return {};
      case 'hangup':
        await this.destroy();
        return {};
      default:
        throw new Error(`mediajam: execute app not supported: ${app}`);
    }
  }

  async _sendDtmf(spec) {
    const [digits, duration] = String(spec).split('@');
    const data = { digits };
    if (duration) data.durationMs = parseInt(duration, 10);
    await this._request('dtmf.send', data);
  }

  async set(param, value) {
    const obj = typeof param === 'object' ? param : { [param]: value };
    /* licensing: the SBC returns its token-2 as this channel var. Validate it
     * against the token-1 we minted (FS parity: mod_jambonz_token). A bad
     * token-2 means the call egressed through an unlicensed drachtio — tear the
     * endpoint down (the media-tier backstop; the SBC is the primary gate). */
    if ('jambonz_session_token_2' in obj) {
      const token2 = obj.jambonz_session_token_2;
      delete obj.jambonz_session_token_2;
      await this._validateSessionToken2(token2);
    }
    for (const [k, v] of Object.entries(obj)) {
      if (v === '' || v === null || v === undefined) delete this._channelVars[k];
      else this._channelVars[k] = String(v);
    }
    const options = {};
    for (const [k, v] of Object.entries(obj)) {
      switch (k) {
        case 'media_timeout':
          options.mediaTimeoutMs = parseInt(v, 10);
          break;
        case 'media_hold_timeout':
          options.holdTimeoutMs = parseInt(v, 10);
          break;
        default:
          // many FS channel variables have no mediajam equivalent; ignore
          break;
      }
    }
    if (Object.keys(options).length > 0) await this._request('endpoint.set', options);
    return this;
  }

  async export(param, value) {
    return this.set(param, value);
  }

  /* Validate the SBC's outbound token-2 against the stashed token-1. No-op when
   * no token-1 was minted (unlicensed binary: licensing.generate-token returned
   * nothing). On failure, signal an unexpected teardown ('destroy') so the
   * feature-server drops the call — its media-timeout path already handles it. */
  async _validateSessionToken2(token2) {
    if (!this._sessionToken1 || !token2) return;
    /* token-2 is a one-time proof minted at call setup, and the feature-server
     * sets it again on every later provisional and on the final response, still
     * carrying its original timestamp. Re-validating that same token after the
     * 40s window fails as 'expired' on any call that rings that long, tearing
     * the endpoint down before answer. Check each token once. */
    if (token2 === this._validatedToken2) return;
    try {
      await this._request('licensing.validate-token-2', { token1: this._sessionToken1, token2 });
      this._validatedToken2 = token2;
    } catch (err) {
      if (this.connected) {
        this.connected = false;
        this.emit('destroy', { reason: 'license-violation', message: err.message });
        this._request('endpoint.destroy', {}).catch(() => {});
      }
    }
  }

  async modify(sdp) {
    const { localSdp } = await this._request('endpoint.modify', { remoteSdp: sdp });
    this.remote = parseSdp(sdp);
    if (localSdp) this.local = parseSdp(localSdp);
    // drachtio-fsmrf's Endpoint.modify() resolves to the (re)negotiated local
    // SDP string, and the feature-server puts that value straight into the 200 OK
    // it sends back on a re-INVITE. Return the same here — returning `this` would
    // make the feature-server answer with a serialized Endpoint object as the SDP
    // body, corrupting media renegotiation (e.g. a carrier moving its RTP port).
    return this.local.sdp;
  }

  async bridge(other) {
    const otherEndpointId = typeof other === 'string' ? other : other.uuid;
    await this._request('bridge.create', { otherEndpointId });
    return this;
  }

  async unbridge() {
    await this._request('bridge.destroy', {});
    return this;
  }

  async mute() {
    await this._request('endpoint.mute', { direction: 'in' });
    this.muted = true;
    return this;
  }

  async unmute() {
    await this._request('endpoint.unmute', { direction: 'in' });
    this.muted = false;
    return this;
  }

  async toggleMute() {
    return this.muted ? this.unmute() : this.mute();
  }

  async getChannelVariables() {
    return this._request('endpoint.info', {});
  }

  async destroy() {
    if (!this.connected) return;
    this.connected = false;
    // fsmrf semantics: an app-initiated destroy() does not emit 'destroy' --
    // the event is reserved for unexpected teardown (media timeout, server
    // shutdown). The feature-server's media-timeout handlers depend on this.
    this._selfDestroyed = true;
    await this._request('endpoint.destroy', {}).catch(() => {});
  }

  /* fsmrf methods pending mediajam Phase 2 (vendor adapter framework).
   * Present so callers fail with a descriptive rejection rather than a
   * TypeError; each names the protocol family that will back it. */
  /** Begin transcription; mirrors fsmrf's signature. Vendor tuning rides
   * in previously-set channel vars (DEEPGRAM_*, GOOGLE_*, ...), which are
   * forwarded as stt.start options. */
  async startTranscription(opts = {}) {
    let vendor = opts.vendor;
    if (vendor === 'microsoft') vendor = 'azure';
    if (vendor === 'polly') vendor = 'aws';
    const bugname = opts.bugname ||
      (opts.vendor?.startsWith('custom:') ? `${opts.vendor}_transcribe` : `${vendor}_transcribe`);
    await this._request('stt.start', {
      vendor,
      language: opts.locale || 'en-US',
      interim: opts.interim === true,
      channels: opts.channels === 2 ? 2 : 1,
      bugname,
      options: {...this._channelVars}
    });
  }

  async stopTranscription(opts = {}) {
    let vendor = opts.vendor;
    if (vendor === 'microsoft') vendor = 'azure';
    if (vendor === 'polly') vendor = 'aws';
    const data = {};
    if (opts.bugname) data.bugname = opts.bugname;
    else if (vendor) data.vendor = vendor;
    await this._request('stt.stop', data).catch((err) => {
      // stopping an already-ended session is not an error worth surfacing
      if (err.code !== 'conflict') throw err;
    });
  }
  startTranscriptionTimers() {
    return Promise.reject(new Error('mediajam: startTranscriptionTimers pending Phase 2 (stt.*)'));
  }
  async forkAudioStart(opts = {}) {
    const sampleRate = typeof opts.sampling === 'string'
      ? parseInt(opts.sampling, 10) * (opts.sampling.endsWith('k') ? 1000 : 1)
      : opts.sampling;
    const data = {
      wsUrl: opts.wsUrl,
      mixType: opts.mixType,
      bugname: opts.bugname
    };
    if (sampleRate) data.sampleRate = sampleRate;
    if (opts.metadata) data.metadata = opts.metadata;
    if (opts.bidirectionalAudio) {
      data.bidirectionalAudio = {
        enabled: !!opts.bidirectionalAudio.enabled,
        streaming: !!opts.bidirectionalAudio.streaming,
        sampleRate: opts.bidirectionalAudio.sampleRate || 0
      };
    }
    /* HTTP Basic auth for the websocket upgrade. The feature-server sets it
     * as MOD_AUDIO_BASIC_AUTH_* channel vars (ep.set) before forkAudioStart,
     * exactly as mod_audio_fork consumed them; forward as wsAuth so mediajam
     * adds the Authorization header. The recording server requires this. */
    const username = opts.wsAuth?.username ?? this._channelVars.MOD_AUDIO_BASIC_AUTH_USERNAME;
    const password = opts.wsAuth?.password ?? this._channelVars.MOD_AUDIO_BASIC_AUTH_PASSWORD;
    if (username) data.wsAuth = {username, password: password || ''};
    await this._request('fork.start', data);
    return this;
  }

  async forkAudioStop(bugname, metadata) {
    const data = {};
    if (bugname) data.bugname = bugname;
    if (metadata) data.metadata = metadata;
    await this._request('fork.stop', data);
    return this;
  }

  async forkAudioPause(bugname) {
    await this._request('fork.pause', bugname ? {bugname} : {});
    return this;
  }

  async forkAudioResume(bugname) {
    await this._request('fork.resume', bugname ? {bugname} : {});
    return this;
  }

  async forkAudioSendText(bugname, metadata) {
    await this._request('fork.sendText', {bugname, metadata});
    return this;
  }

  /* Move an existing (managed) listen fork into a conference room as a bot
   * member WITHOUT reconnecting its WebSocket — the bot's audio mixes into the
   * room (heard by all) and it hears the conference. Ownership transfers to the
   * room (it survives this caller's hangup and is reaped with the room). The
   * fork stays controllable by bugname (pause/resume/sendText/stop) and its
   * events keep arriving as fork.* on this endpoint. Returns {botMemberId,botId}. */
  async forkAdoptIntoConference(room, bugname) {
    const data = {room};
    if (bugname) data.bugname = bugname;
    const res = await this._request('room.fork.adopt', data);
    return {botMemberId: res?.botMemberId, botId: res?.botId};
  }

  /* Move an adopted fork back onto this endpoint (1:1), WS preserved; the bot
   * member is removed from the room. */
  async forkReleaseFromConference(bugname) {
    await this._request('room.fork.release', bugname ? {bugname} : {});
    return this;
  }

  /* Move this endpoint's live speech-to-speech session into a conference room
   * as a bot member WITHOUT reconnecting the vendor WebSocket — the agent hears
   * the conference and its audio mixes into the room (heard by all). Ownership
   * transfers to the room (it survives this caller's hangup and is reaped with
   * the room). The s2s.* events keep arriving on this endpoint's conn unchanged.
   * Returns {botMemberId, botId}. */
  async s2sAdoptIntoConference(room) {
    const res = await this._request('s2s.joinRoom', {room});
    return {botMemberId: res?.botMemberId, botId: res?.botId};
  }

  /* Move the adopted s2s session back onto this endpoint (1:1), WS preserved;
   * the bot member is removed from the room. */
  async s2sReleaseFromConference() {
    await this._request('s2s.leaveRoom', {});
    return this;
  }

  /* Nested-listen conf-bot (a fork born in a room): issued via this (the
   * conference's) endpoint so its conf-bot-* events route to the conference
   * verb on this endpoint's conn. Returns {botMemberId, botId}. */
  async startConferenceFork(room, opts = {}) {
    const data = {room, wsUrl: opts.wsUrl};
    if (opts.sampleRate) data.sampleRate = opts.sampleRate;
    if (opts.metadata) data.metadata = opts.metadata;
    if (opts.bidirectionalAudio) {
      data.bidirectionalAudio = {
        enabled: !!opts.bidirectionalAudio.enabled,
        streaming: !!opts.bidirectionalAudio.streaming,
        sampleRate: opts.bidirectionalAudio.sampleRate || 0
      };
    }
    const username = opts.wsAuth?.username ?? this._channelVars.MOD_AUDIO_BASIC_AUTH_USERNAME;
    const password = opts.wsAuth?.password ?? this._channelVars.MOD_AUDIO_BASIC_AUTH_PASSWORD;
    if (username) data.wsAuth = {username, password: password || ''};
    const res = await this._request('room.fork.start', data);
    return {botMemberId: res?.botMemberId, botId: res?.botId};
  }

  async stopConferenceFork(room, member) {
    await this._request('room.fork.stop', {room, member});
    return this;
  }

  async sendConferenceForkText(room, member, text) {
    await this._request('room.fork.sendText', {room, member, text});
    return this;
  }

  /* Speak one-shot TTS into the room this endpoint is in, heard by every member.
   * sayUrl is the mediajam say: URL the feature-server builds from the
   * synthesizer + resolved credentials (exactly as the 1:1 say verb does), so
   * credential lookup stays feature-server-side. Synthesized at the room rate.
   * Emits say-start (first audio) / say-done (completed|stopped|replaced|
   * room-destroyed) on this conn, reshaped into conference::maintenance for the
   * conference verb. opts.id is an optional app correlation id echoed in events.
   * Returns {sayId, id?}. */
  async roomSay(sayUrl, opts = {}) {
    const room = opts.room || this._roomName;
    if (!room) throw new Error('roomSay: endpoint is not in a room');
    const data = {room, url: sayUrl};
    if (opts.id) data.id = opts.id;
    if (opts.playId) data.playId = opts.playId;
    if (opts.replace) data.replace = true;
    const res = await this._request('room.say', data);
    return {sayId: res?.sayId, ...(res?.id && {id: res.id})};
  }

  async stopRoomSay(opts = {}) {
    const room = opts.room || this._roomName;
    if (!room) return this;
    await this._request('room.sayStop', {room, ...(opts.sayId && {sayId: opts.sayId})});
    return this;
  }

  /* Play a file/tone into the room (the event-bearing sibling of the conference
   * entry beep): emits play-start (on accept) / play-done on this conn. Returns
   * {playId, id?}. */
  async roomPlay(url, opts = {}) {
    const room = opts.room || this._roomName;
    if (!room) throw new Error('roomPlay: endpoint is not in a room');
    const data = {room, url: translatePlayUrl(url)};
    if (opts.id) data.id = opts.id;
    if (opts.playId) data.playId = opts.playId;
    if (opts.replace) data.replace = true;
    const res = await this._request('room.play', data);
    return {playId: res?.playId, ...(res?.id && {id: res.id})};
  }

  async stopRoomPlay(opts = {}) {
    const room = opts.room || this._roomName;
    if (!room) return this;
    await this._request('room.playStop', {room, ...(opts.playId && {playId: opts.playId})});
    return this;
  }
  /* fsmrf-compatible VAD detection. Note on option mapping: fsmrf passed
   * its options to mod_vad_silero POSITIONALLY and in the wrong order
   * (module reads silence-ms, speech-pad-ms, min-speech-ms; fsmrf sent
   * silenceMs, voiceMs, speechPadMs) — here voiceMs maps to minSpeechMs
   * by MEANING, matching the option names' documented intent rather than
   * the FS accident. */
  /* Signature of the params that define a distinct silero session (vendor is
   * always silero). Consumers requesting the same signature share one session. */
  _vadSignature(opts) {
    const num = (v) => (typeof v === 'number' ? v : null);
    return JSON.stringify([
      opts.strategy || 'continuous',
      num(opts.threshold), num(opts.silenceMs), num(opts.voiceMs), num(opts.speechPadMs)
    ]);
  }

  async startVadDetection(opts) {
    opts = opts || {};
    /* mediajam has one VAD implementation (silero); requests for the FS
     * 'native' energy vad get silero too — its mode knob has no analog
     * and is ignored. Callers listen via media-events' vadDetectionEvent
     * selector, so both vendors' events arrive the same way. */
    const sig = this._vadSignature(opts);
    const existing = this._vadRefs.get(sig);
    if (existing) {
      // a session with identical params is already running — share it
      existing.count++;
      return this;
    }
    // claim the slot synchronously (before the await) so a concurrent
    // same-signature start shares rather than spawning a second session
    this._vadRefs.set(sig, {bugname: opts.bugname, count: 1});
    try {
      await this._request('vad.start', {
        vendor: 'silero',
        strategy: opts.strategy || 'continuous',
        ...(typeof opts.threshold === 'number' && {threshold: opts.threshold}),
        ...(typeof opts.silenceMs === 'number' && {silenceMs: opts.silenceMs}),
        ...(typeof opts.voiceMs === 'number' && {minSpeechMs: opts.voiceMs}),
        ...(typeof opts.speechPadMs === 'number' && {speechPadMs: opts.speechPadMs}),
        ...(opts.bugname && {bugname: opts.bugname})
      });
    } catch (err) {
      this._vadRefs.delete(sig);
      throw err;
    }
    return this;
  }
  async stopVadDetection(opts) {
    opts = opts || {};
    const sig = this._vadSignature(opts);
    const entry = this._vadRefs.get(sig);
    if (entry) {
      if (--entry.count > 0) return this; // other consumers still need it
      this._vadRefs.delete(sig);
      await this._request('vad.stop', {
        vendor: 'silero',
        ...(entry.bugname && {bugname: entry.bugname})
      });
      return this;
    }
    // untracked (e.g. started before this code path) — best-effort direct stop
    await this._request('vad.stop', {
      vendor: 'silero',
      ...(opts.bugname && {bugname: opts.bugname})
    });
    return this;
  }
  /* dub (mod_dub): fsmrf passes {action, track, play, loop, gain, say}.
   * Map each action onto the mediajam dub.* command family. gain is in
   * dB (the dub verb's gain), carried as gainDb. */
  async dub(opts = {}) {
    const {action, track} = opts;
    switch (action) {
      case 'addTrack':
        await this._request('dub.addTrack', {track});
        break;
      case 'removeTrack':
        await this._request('dub.removeTrack', {track});
        break;
      case 'silenceTrack':
        await this._request('dub.silenceTrack', {track});
        break;
      case 'playOnTrack':
        await this._request('dub.playOnTrack', {
          track,
          url: opts.play,
          ...(opts.loop && {loop: true}),
          ...(typeof opts.gain === 'number' && opts.gain !== 0 && {gainDb: opts.gain})
        });
        break;
      case 'sayOnTrack':
        await this._request('dub.sayOnTrack', {
          track,
          say: opts.say,
          ...(typeof opts.gain === 'number' && opts.gain !== 0 && {gainDb: opts.gain})
        });
        break;
      default:
        throw new Error(`mediajam: unknown dub action '${action}'`);
    }
    return this;
  }
  /* mod_dub setGain — scales the channel audio; maps to endpoint.set gainDb */
  async setGain(gain) {
    await this._request('endpoint.set', {gainDb: typeof gain === 'number' ? gain : parseInt(gain, 10) || 0});
    return this;
  }
  /**
   * Join a conference room (fsmrf ep.join). opts.flags mirror mod_conference:
   * {moderator, endconf, mute, 'dist-dtmf'}. Returns {memberId, confUuid} in
   * fsmrf's shape (memberId as a string). The room is lazily created on first
   * join (mediajam side).
   */
  async join(conf, opts = {}) {
    const flags = (opts && opts.flags) || {};
    const data = { room: conf };
    if (flags.moderator) data.moderator = true;
    if (flags.endconf) data.endConf = true;
    if (flags.mute) data.startMuted = true;
    // flags['dist-dtmf']: this member's DTMF is regenerated as RFC 2833 on
    // every other member's leg (mod_conference dist-dtmf semantics — the flag
    // is on the sender, recipients need nothing).
    if (flags['dist-dtmf']) data.distDtmf = true;
    const res = await this._request('room.join', data);
    this._roomName = conf;
    this._roomMemberId = res.memberId;
    this._roomUuid = res.roomUuid;
    return { memberId: String(res.memberId), confUuid: res.roomUuid };
  }

  // fsmrf esl event-filter / reset hooks: mediajam scopes conference events
  // per endpoint (own `conn`), so these are no-ops.
  filter() {}
  resetEslCustomEvent() {}

  /**
   * Coach/whisper support: the member ids of conference participants NOT
   * carrying the given tag, so the verb can `relate ... nospeak` (its audio is
   * heard only by the tagged subset).
   */
  async getNonMatchingConfParticipants(confName, tag) {
    const res = await this._request('room.getTagMembers', {room: confName, tag: tag || '', nomatch: true});
    return Array.isArray(res?.memberIds) ? res.memberIds : [];
  }

  /**
   * Translate a FreeSWITCH `conference` api call into the mediajam room.*
   * control commands. Accepts both fsmrf forms:
   *   api('conference', [name, 'get', 'count'])           (array args)
   *   api('conference <name> kick <id>')                  (single string)
   *   api('conference', '<name> set max_members 5')       (string args)
   * Returns the fsmrf-shaped { body } (a '+OK'/'-ERR' string or a count).
   */
  async _conferenceApi(command, args) {
    let tokens;
    if (command === 'conference') {
      tokens = Array.isArray(args) ? args.map(String) : String(args || '').trim().split(/\s+/);
    } else {
      tokens = command.trim().split(/\s+/).slice(1); // drop leading 'conference'
    }
    const [room, verb, ...rest] = tokens;
    if (!room || !verb) return { body: '-ERR missing conference name or command' };

    const ok = { body: '+OK' };
    const memberOp = async (cmd, target) => {
      const member = parseInt(target, 10);
      // 'non_moderator' / 'all' selectors pair with the tag/relationship model
      // (Phase 2); for now they no-op rather than erroring the verb.
      if (Number.isNaN(member)) return ok;
      await this._request(cmd, { room, member });
      return ok;
    };

    try {
      switch (verb) {
        case 'get':
        case 'list':
          if (rest[rest.length - 1] === 'count') {
            const res = await this._request('room.query', { room });
            return { body: res.found ? String(res.count) : '0' };
          }
          return ok;
        case 'mute':
          return memberOp('room.member.mute', rest[0]);
        case 'unmute':
          return memberOp('room.member.unmute', rest[0]);
        case 'deaf':
          return memberOp('room.member.deaf', rest[0]);
        case 'undeaf':
          return memberOp('room.member.undeaf', rest[0]);
        case 'kick':
          return memberOp('room.member.kick', rest[0]);
        case 'set':
          if (rest[0] === 'max_members') {
            await this._request('room.setMaxMembers', { room, max: parseInt(rest[1], 10) || 0 });
          }
          // endconference_grace_time et al. accepted as no-ops (Phase 1 reaps
          // an empty room immediately).
          return ok;
        case 'tag': {
          // tag <memberId> [tag]   (omitted tag clears it)
          const member = parseInt(rest[0], 10);
          if (Number.isNaN(member)) return ok;
          await this._request('room.member.setTag', {room, member, tag: rest[1] || ''});
          return ok;
        }
        case 'relate': {
          // relate <memberId> <csv targets> <nospeak|nohear|clear>
          const member = parseInt(rest[0], 10);
          const targets = String(rest[1] || '').split(',')
            .map((s) => parseInt(s, 10)).filter((n) => !Number.isNaN(n));
          const mode = rest[2];
          if (Number.isNaN(member) || !mode) return ok;
          await this._request('room.relate', {room, member, targets, mode});
          return ok;
        }
        case 'play': {
          // conference <conf> play <file> [<member>] — whole-room announcement /
          // entry beep. tone_stream:// / silence_stream:// are translated the
          // same way as endpoint play (tone_stream passes through to mediajam's
          // native TGML parser); file/http urls pass through. (member-targeted
          // play: Phase 2 TODO.)
          const url = rest[0];
          if (!url) return ok;
          await this._request('room.play', {room, url: translatePlayUrl(url)});
          return ok;
        }
        case 'record':
          return ok; // conference recording — Phase 2 TODO
        default:
          return { body: `-ERR unsupported conference command: ${verb}` };
      }
    } catch (err) {
      return { body: `-ERR ${err.message}` };
    }
  }

  addCustomEventListener(event, handler) {
    let handlers = this._customEventListeners.get(event);
    if (!handlers) {
      handlers = new Set();
      this._customEventListeners.set(event, handlers);
    }
    handlers.add(handler);
  }

  removeCustomEventListener(event, handler) {
    const handlers = this._customEventListeners.get(event);
    if (!handlers) return;
    if (handler) handlers.delete(handler);
    else handlers.clear();
    if (handlers.size === 0) this._customEventListeners.delete(event);
  }

  /** Routes a protocol event frame to fsmrf-compatible emissions. */
  _onEvent(evt, data) {
    // A room-born conf-bot's fork.* events carry bugname=conf_bot:<room>:<member>;
    // reshape into conference::maintenance conf-bot-* on this conn so the
    // conference verb (esl::event::CUSTOM::*) routes them to its listen child.
    if (evt.startsWith('fork.') && typeof data?.bugname === 'string' && data.bugname.startsWith('conf_bot:')) {
      const action = CONF_BOT_ACTIONS[evt];
      if (action) {
        const body = data.json ?? data.body ?? '';
        const headers = {
          'Event-Name': 'CUSTOM',
          'Event-Subclass': 'conference::maintenance',
          'Action': action,
          'Bot-ID': data.bugname,
          'Event-Date-Timestamp': String(Date.now() * 1000)
        };
        this._conn.emit('esl::event::CUSTOM::*', {
          getHeader: (n) => (n in headers ? headers[n] : null),
          getBody: () => (typeof body === 'string' ? body : JSON.stringify(body))
        });
      }
      return;
    }
    switch (evt) {
      case 'endpoint.destroyed':
        this.connected = false;
        for (const [, p] of this._pendingPlays) {
          p.resolve({reason: 'destroyed', playbackSeconds: 0, playbackMilliseconds: 0, playbackLastOffsetPos: 0});
        }
        this._pendingPlays.clear();
        this.ms._endpointGone(this.uuid);
        if (!this._selfDestroyed) this.emit('destroy', { reason: data?.reason });
        break;
      case 'dtmf':
        this.emit('dtmf', { dtmf: data.digit, duration: data.durationMs, source: data.source });
        break;
      case 'play.start': {
        const file = this._pendingPlays.get(data.playId)?.file;
        this.emit('playback-start',
          { playId: data.playId, ...(file && {file}), ...ttsVars(data.tts) });
        break;
      }
      case 'play.done': {
        const p = this._pendingPlays.get(data.playId);
        if (p) {
          this._pendingPlays.delete(data.playId);
          // FS reports playback_seconds/_ms from samples read (read-ahead
          // included); mediajam carries that in playbackMs. durationMs
          // (audio actually played) is the fallback for older servers.
          const ms = data.playbackMs ?? data.durationMs ?? 0;
          p.resolve({
            reason: data.reason,
            playbackSeconds: Math.floor(ms / 1000),
            playbackMilliseconds: ms,
            playbackLastOffsetPos: data.lastOffsetPos ?? 0
          });
        }
        this.emit('playback-stop',
          { playId: data.playId, reason: data.reason, ...(p?.file && {file: p.file}),
            ...ttsVars(data.tts) });
        break;
      }
      case 'say-start':
      case 'say-done':
      case 'play-start':
      case 'play-done': {
        // room say/play lifecycle → conference::maintenance so the conference
        // verb routes it (camelized: _onSayStart/_onSayDone/_onPlayStart/
        // _onPlayDone) and posts to its statusHook. Carries the optional app
        // correlation id; say-done/play-done carry reason + durationMs.
        const headers = {
          'Event-Name': 'CUSTOM',
          'Event-Subclass': 'conference::maintenance',
          'Action': evt,
          'Conference-Name': data.room || '',
          'Say-ID': data.sayId != null ? String(data.sayId) : '',
          'Play-ID': data.playId != null ? String(data.playId) : '',
          'App-ID': data.id != null ? String(data.id) : '',
          'Reason': data.reason || '',
          'Duration-Ms': data.durationMs != null ? String(data.durationMs) : '',
          'Vendor': data.vendor || '',
          'Tts-Error': data.error || '',
          'Event-Date-Timestamp': String(Date.now() * 1000)
        };
        this._conn.emit('esl::event::CUSTOM::*', {
          getHeader: (n) => (n in headers ? headers[n] : null)
        });
        break;
      }
      case 'room.memberAdd':
      case 'room.memberDel':
      case 'room.startTalking':
      case 'room.stopTalking':
      case 'room.tagChanged': {
        // Re-shape into the FreeSWITCH conference::maintenance CUSTOM event the
        // conference verb consumes via ep.conn.on('esl::event::CUSTOM::*').
        const headers = {
          'Event-Name': 'CUSTOM',
          'Event-Subclass': 'conference::maintenance',
          'Action': ROOM_ACTIONS[evt],
          'Member-ID': String(data.memberId ?? ''),
          'Conference-Size': String(data.count ?? 0),
          'Conference-Unique-ID': data.roomUuid || '',
          'Channel-Call-UUID': this.uuid,
          'Member-Type': data.kind || 'normal',
          'Tag': data.tag || '', // coach/whisper: conference.js _onTag reads this
          'Event-Date-Timestamp': String(Date.now() * 1000) // FS uses microseconds
        };
        const eventObj = { getHeader: (name) => (name in headers ? headers[name] : null) };
        this._conn.emit('esl::event::CUSTOM::*', eventObj);
        break;
      }
      default: {
        // normalized media-server events (fork.*, stt.*, tts.*, s2s.*) are
        // delivered under their wire names. Handlers get the fsmrf custom-
        // event contract: (parsedBodyOrText, eventObj) where eventObj
        // supports getHeader (media-bugname et al.) for bug filtering.
        let payload = data;
        if (data && typeof data.json === 'string') {
          try {
            payload = JSON.parse(data.json);
          } catch {
            payload = data.json;
          }
        } else if (data && data.body !== undefined) {
          payload = data.body;
        }
        const eventObj = {
          getHeader: (name) => {
            switch (name) {
              case 'media-bugname': return data?.bugname;
              case 'transcription-vendor': return data?.vendor;
              case 'transcription-session-finished': return data?.finished;
              default: {
                const k = HEADER_ALIASES[name];
                if (k && payload && payload[k] !== undefined) return payload[k];
                return data?.[name];
              }
            }
          }
        };
        // some wire events are delivered under a different legacy name
        const name = EVENT_NAME_ALIASES[evt] || evt;
        const handlers = this._customEventListeners.get(name);
        if (handlers) for (const h of handlers) h(payload, eventObj);
        this.emit(name, payload, eventObj);
      }
    }
  }
}


/**
 * say:-url (TTS) plays carry synthesis metadata on play events; surface it
 * with the legacy variable_tts_* names the feature-server expects on
 * playback-start / playback-stop.
 */
function ttsVars(tts) {
  if (!tts) return {};
  const out = {
    ...(tts.playbackId && {variable_tts_playback_id: tts.playbackId}),
    ...(tts.ttfbMs !== undefined && {variable_tts_time_to_first_byte_ms: String(tts.ttfbMs)}),
    ...(tts.cacheFilename && {variable_tts_cache_filename: tts.cacheFilename}),
    ...(tts.error && {variable_tts_error: tts.error}),
    ...(tts.responseCode !== undefined && {variable_tts_response_code: String(tts.responseCode)}),
  };
  /* vendor dial/response metadata (request id, connect timings, voice):
   * FS modules exposed these as tts_<vendor>_<field> channel variables
   * and the feature-server turns every variable_tts_* into an otel span
   * attribute */
  if (tts.vendor && tts.info) {
    for (const [k, v] of Object.entries(tts.info)) {
      out[`variable_tts_${tts.vendor}_${k}`] = String(v);
    }
  }
  return out;
}

/* The Flux Configure vocabulary, mapped to the DEEPGRAMFLUX_* options mediajam's
 * deepgramflux dialect reads. Lists join comma-separated; '' removes. */
const FLUX_LISTS = {
  keyterms: 'DEEPGRAMFLUX_SPEECH_KEYTERMS',
  language_hints: 'DEEPGRAMFLUX_SPEECH_LANGUAGE_HINTS'
};
const FLUX_THRESHOLDS = {
  eot_threshold: 'DEEPGRAMFLUX_SPEECH_EOT_THRESHOLD',
  eager_eot_threshold: 'DEEPGRAMFLUX_SPEECH_EAGER_EOT_THRESHOLD',
  eot_timeout_ms: 'DEEPGRAMFLUX_SPEECH_EOT_TIMEOUT_MS'
};

function fluxConfigureOptions(msg) {
  const options = {};
  for (const [field, opt] of Object.entries(FLUX_LISTS)) {
    if (Array.isArray(msg[field])) options[opt] = msg[field].join(',');
  }
  for (const [field, opt] of Object.entries(FLUX_THRESHOLDS)) {
    const v = msg.thresholds?.[field];
    if (v !== undefined && v !== null) options[opt] = String(v);
  }
  return options;
}

module.exports = Endpoint;
