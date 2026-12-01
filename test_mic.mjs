import { test } from "node:test";
import assert from "node:assert/strict";

import {
  TARGET_RATE, MAX_SECONDS, MIN_SECONDS, MicError,
  joinChunks, peakLevel, isTooShort, encodeWav, postTranscribe,
  createRecorder, browserEnv,
} from "./static/mic.js";

// ---- fakes -----------------------------------------------------------------------------
//
// Everything the module takes from the browser arrives through `env`, so the recorder can be
// driven here without a page. The fakes mirror only what mic.js touches.

function makeEnv({
  sampleRate = 48000,
  getUserMediaError = null,
  noAudio = false,
} = {}) {
  const state = {
    urls: [], revoked: [], addModules: [], constraints: [], levels: [], states: [],
    autoStops: 0, tracksStopped: 0, contexts: 0,
  };
  let ctx = null, node = null;

  class FakeBuffer {
    constructor(length, rate) {
      this.length = length; this.sampleRate = rate; this._data = new Float32Array(length);
    }
    getChannelData() { return this._data; }
    copyToChannel(source) { this._data.set(source.subarray(0, this.length)); }
  }

  class FakeOffline {
    constructor(channels, length, rate) {
      this._length = length; this._rate = rate; this._source = null;
    }
    createBuffer(channels, length, rate) { return new FakeBuffer(length, rate); }
    createBufferSource() {
      const self = this;
      return { buffer: null, connect() {}, start() { self._source = this.buffer; } };
    }
    get destination() { return {}; }
    async startRendering() {
      const out = new FakeBuffer(this._length, this._rate);
      if (this._source) out._data.set(this._source.getChannelData(0).subarray(0, this._length));
      return out;
    }
  }

  class FakeWorkletNode {
    constructor(context, name) {
      this.context = context; this.processorName = name;
      this.port = { onmessage: null, postMessage() {} };
      node = this;
    }
    connect(target) { this._target = target; return target; }
    disconnect() { this._disconnected = true; }
  }

  class FakeAudioCtx {
    constructor() {
      this.sampleRate = sampleRate; this.state = "suspended"; this.currentTime = 0;
      this.destination = { name: "destination" };
      state.contexts++;
      ctx = this;
    }
    async resume() { this.state = "running"; }
    audioWorklet = { addModule: async (url) => { state.addModules.push(url); } };
    createMediaStreamSource(stream) {
      this._stream = stream;
      if (!this._sourceNode) {
        this._sourceNode = { connect() {}, disconnect() { this._disconnected = true; } };
      }
      return this._sourceNode;
    }
    createGain() {
      const gain = {
        gain: { value: 1 },
        connect(target) { gain._target = target; return target; },
        disconnect() {},
      };
      return gain;
    }
  }

  class FakeBlob {
    constructor(parts, options) {
      this.parts = parts; this.type = options?.type;
      this.size = parts.reduce((total, part) => total + (part.byteLength ?? 0), 0);
    }
  }

  const env = {
    AudioCtx: noAudio ? null : FakeAudioCtx,
    OfflineCtx: FakeOffline,
    AudioWorkletNode: FakeWorkletNode,
    getUserMedia: async (constraints) => {
      state.constraints.push(constraints);
      if (getUserMediaError) throw getUserMediaError;
      return { getTracks: () => [{ stop: () => { state.tracksStopped++; } }] };
    },
    Blob: FakeBlob,
    URL: {
      createObjectURL: () => {
        const url = `blob:fake-${state.urls.length}`;
        state.urls.push(url);
        return url;
      },
      revokeObjectURL: (url) => state.revoked.push(url),
    },
  };
  return { env, state, get ctx() { return ctx; }, get node() { return node; } };
}

function handlersFor(state) {
  return {
    onLevel: peak => state.levels.push(peak),
    onState: next => state.states.push(next),
    onAutoStop: () => { state.autoStops++; },
  };
}

// ---- constants -------------------------------------------------------------------------

test("the capture constants are the ones the server expects", () => {
  assert.equal(TARGET_RATE, 16000);
  assert.equal(MAX_SECONDS, 25);
  assert.equal(MIN_SECONDS, 0.2);
});

// ---- pure helpers ----------------------------------------------------------------------

test("joinChunks concatenates blocks in order", () => {
  // Exact float32 values, so the assertion is about order and not about rounding.
  const joined = joinChunks([
    new Float32Array([0.5, -0.25]),
    new Float32Array([0.125]),
    new Float32Array([]),
  ]);
  assert.ok(joined instanceof Float32Array);
  assert.deepEqual(Array.from(joined), [0.5, -0.25, 0.125]);
});

test("joinChunks of nothing is an empty buffer", () => {
  assert.equal(joinChunks([]).length, 0);
});

test("peakLevel is the largest magnitude", () => {
  assert.equal(peakLevel(new Float32Array([0.125, -0.5, 0.25])), 0.5);
  assert.equal(peakLevel(new Float32Array([])), 0);
});

test("isTooShort uses the recording duration, not the sample count", () => {
  assert.equal(isTooShort(4800, 48000), true);        // 0.1s
  assert.equal(isTooShort(9600, 48000), false);       // exactly 0.2s is enough
  assert.equal(isTooShort(3200, 16000), false);
});

// ---- WAV encoding ----------------------------------------------------------------------

function readWav(buffer) {
  const view = new DataView(buffer);
  const text = (offset, length) => {
    let out = "";
    for (let i = 0; i < length; i++) out += String.fromCharCode(view.getUint8(offset + i));
    return out;
  };
  return {
    text, view,
    riff: text(0, 4), wave: text(8, 4), fmt: text(12, 4), data: text(36, 4),
    riffSize: view.getUint32(4, true),
    fmtSize: view.getUint32(16, true),
    format: view.getUint16(20, true),
    channels: view.getUint16(22, true),
    rate: view.getUint32(24, true),
    byteRate: view.getUint32(28, true),
    blockAlign: view.getUint16(32, true),
    bits: view.getUint16(34, true),
    dataSize: view.getUint32(40, true),
    samples: Array.from({ length: view.getUint32(40, true) / 2 },
      (_, i) => view.getInt16(44 + i * 2, true)),
  };
}

test("encodeWav writes a 16 kHz mono PCM WAV the stdlib wave module can read", async () => {
  const samples = new Float32Array(4000).fill(0.25);          // 0.25s at 16 kHz
  const buffer = await encodeWav(samples, 16000, makeEnv().env.OfflineCtx);
  const wav = readWav(buffer);

  assert.equal(wav.riff, "RIFF");
  assert.equal(wav.wave, "WAVE");
  assert.equal(wav.fmt, "fmt ");
  assert.equal(wav.data, "data");
  assert.equal(wav.fmtSize, 16);
  assert.equal(wav.format, 1);                                 // PCM
  assert.equal(wav.channels, 1);
  assert.equal(wav.rate, 16000);
  assert.equal(wav.byteRate, 32000);
  assert.equal(wav.blockAlign, 2);
  assert.equal(wav.bits, 16);
  assert.equal(wav.dataSize, 8000);
  assert.equal(wav.riffSize, 36 + 8000);
  assert.equal(buffer.byteLength, 44 + 8000);
});

test("encodeWav scales and clamps the samples", async () => {
  const samples = new Float32Array([1, -1, 0, 2, -2, 0.5]);
  const wav = readWav(await encodeWav(samples, 16000, makeEnv().env.OfflineCtx));
  assert.deepEqual(wav.samples, [32767, -32768, 0, 32767, -32768, 16383]);
});

test("encodeWav resamples the sample rate it was given", async () => {
  // 1s of 48 kHz audio must come out as 1s of 16 kHz, not 48000 samples at 16 kHz.
  const samples = new Float32Array(48000).fill(0.1);
  const wav = readWav(await encodeWav(samples, 48000, makeEnv().env.OfflineCtx));
  assert.equal(wav.dataSize, 32000);
  assert.equal(wav.rate, 16000);
});

// ---- the transcribe call ---------------------------------------------------------------

function fetchOk(body) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetchImpl, calls };
}

test("postTranscribe posts the WAV to the transcribe endpoint", async () => {
  const { fetchImpl, calls } = fetchOk({
    transcript: "시청까지 어떻게 가요?", model: "UsefulSensors/moonshine-tiny-ko",
    lang: "ko", duration_s: 1.8, latency_ms: 260,
  });
  const body = await postTranscribe("WAV-BYTES", { lang: "ko", fetchImpl });

  assert.equal(body.transcript, "시청까지 어떻게 가요?");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/transcribe?lang=ko");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers["Content-Type"], "application/octet-stream");
  assert.equal(calls[0].options.body, "WAV-BYTES");
});

test("postTranscribe url-encodes the language", async () => {
  const { fetchImpl, calls } = fetchOk({ transcript: "hi" });
  await postTranscribe("WAV", { lang: "ko KR", fetchImpl });
  assert.equal(calls[0].url, "/api/transcribe?lang=ko%20KR");
});

test("postTranscribe raises a MicError carrying the server detail", async () => {
  const fetchImpl = async () => ({
    ok: false, status: 400, json: async () => ({ detail: "audio is silent (peak < 1e-3)" }),
  });
  await assert.rejects(
    postTranscribe("WAV", { lang: "ko", fetchImpl }),
    error => {
      assert.ok(error instanceof MicError);
      assert.equal(error.kind, "transcribe");
      assert.equal(error.status, 400);
      assert.equal(error.detail, "audio is silent (peak < 1e-3)");
      return true;
    },
  );
});

test("postTranscribe falls back to the status when the detail is not a string", async () => {
  const fetchImpl = async () => ({ ok: false, status: 502, json: async () => ({ detail: [{ a: 1 }] }) });
  await assert.rejects(
    postTranscribe("WAV", { lang: "ko", fetchImpl }),
    error => {
      assert.equal(error.kind, "transcribe");
      assert.equal(error.status, 502);
      assert.equal(error.detail, "HTTP 502");
      return true;
    },
  );
});

// ---- the environment -------------------------------------------------------------------

test("browserEnv is safe to call with no browser at all", () => {
  // node has `navigator`, `Blob` and `URL` but no Web Audio, which is exactly the case this
  // guards: importing and probing the module must not throw and must report no microphone.
  const env = browserEnv();
  assert.equal(env.AudioCtx, null);
  assert.equal(env.OfflineCtx, null);
  assert.equal(env.AudioWorkletNode, null);
  assert.equal(env.getUserMedia, null);
});

// ---- the recorder ----------------------------------------------------------------------

test("start asks for a noise-suppressed mono microphone", async () => {
  const { env, state } = makeEnv();
  const recorder = createRecorder(env, handlersFor(state));

  await recorder.start();

  assert.deepEqual(state.constraints, [{
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  }]);
  assert.equal(state.contexts, 1);
  assert.equal(state.addModules.length, 1);
  assert.equal(state.urls.length, 1);
  assert.deepEqual(state.revoked, state.urls, "the worklet blob URL is released");
  assert.equal(state.states.at(-1), "recording");
  assert.equal(recorder.recording, true);
});

test("start resumes a suspended audio context", async () => {
  const made = makeEnv();
  assert.equal(made.ctx, null);
  const recorder = createRecorder(made.env, handlersFor(made.state));
  await recorder.start();
  assert.equal(made.ctx.state, "running");
});

test("a denied microphone is a permission failure, not a crash", async () => {
  const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
  const { env } = makeEnv({ getUserMediaError: denied });
  const recorder = createRecorder(env, handlersFor(makeEnv().state));

  await assert.rejects(recorder.start(), error => {
    assert.ok(error instanceof MicError);
    assert.equal(error.kind, "permission");
    return true;
  });
});

test("a SecurityError from an insecure origin is reported as a permission failure", async () => {
  const { env } = makeEnv({ getUserMediaError: Object.assign(new Error("insecure"), { name: "SecurityError" }) });
  const recorder = createRecorder(env, handlersFor(makeEnv().state));
  await assert.rejects(recorder.start(), error => {
    assert.equal(error.kind, "permission");
    return true;
  });
});

test("a busy microphone reports as a device failure", async () => {
  const { env } = makeEnv({ getUserMediaError: Object.assign(new Error("in use"), { name: "NotReadableError" }) });
  const recorder = createRecorder(env, handlersFor(makeEnv().state));
  await assert.rejects(recorder.start(), error => {
    assert.equal(error.kind, "mic");
    return true;
  });
});

test("a browser with no Web Audio at all is reported as unsupported", async () => {
  const { env } = makeEnv({ noAudio: true });
  const recorder = createRecorder(env, handlersFor(makeEnv().state));
  await assert.rejects(recorder.start(), error => {
    assert.equal(error.kind, "unsupported");
    return true;
  });
});

test("a full recording becomes a WAV blob and releases the microphone", async () => {
  const made = makeEnv();
  const recorder = createRecorder(made.env, handlersFor(made.state));
  await recorder.start();

  made.node.port.onmessage({ data: new Float32Array(4800).fill(0.25) });    // 0.1s
  made.node.port.onmessage({ data: new Float32Array(4800).fill(-0.5) });    // 0.1s
  assert.deepEqual(made.state.levels, [0.25, 0.5]);

  const { wav } = await recorder.stop();

  assert.equal(made.state.tracksStopped, 1);
  assert.equal(made.state.states.at(-1), "idle");
  assert.equal(recorder.recording, false);
  assert.equal(wav.type, "application/octet-stream");
  // 0.2s of 48 kHz audio resamples to 3200 samples at 16 kHz.
  assert.equal(wav.size, 44 + 3200 * 2);
  assert.equal(readWav(wav.parts[0]).dataSize, 3200 * 2);
});

test("a click with no audio in it fails as empty rather than sending a blank turn", async () => {
  const { env, state } = makeEnv();
  const recorder = createRecorder(env, handlersFor(state));
  await recorder.start();

  await assert.rejects(recorder.stop(), error => {
    assert.ok(error instanceof MicError);
    assert.equal(error.kind, "empty");
    return true;
  });
  assert.equal(state.tracksStopped, 1, "the microphone is released even on failure");
});

test("a click too short to hold speech is rejected", async () => {
  const made = makeEnv();
  const recorder = createRecorder(made.env, handlersFor(made.state));
  await recorder.start();
  made.node.port.onmessage({ data: new Float32Array(480).fill(0.25) });    // 10ms

  await assert.rejects(recorder.stop(), error => {
    assert.equal(error.kind, "too-short");
    return true;
  });
});

test("cancel throws the recording away and stops the microphone", async () => {
  const made = makeEnv();
  const recorder = createRecorder(made.env, handlersFor(made.state));
  await recorder.start();
  made.node.port.onmessage({ data: new Float32Array(4800).fill(0.25) });

  recorder.cancel();

  assert.equal(recorder.recording, false);
  assert.equal(made.state.tracksStopped, 1);
  assert.equal(made.state.states.at(-1), "idle");
  await assert.rejects(recorder.stop(), error => {
    assert.equal(error.kind, "idle");
    return true;
  });
});

test("a forgotten recording stops itself at MAX_SECONDS", async () => {
  const made = makeEnv();
  const recorder = createRecorder(made.env, handlersFor(made.state));
  await recorder.start();
  made.node.port.onmessage({ data: new Float32Array(4800).fill(0.25) });

  made.ctx.currentTime = MAX_SECONDS + 1;
  made.node.port.onmessage({ data: new Float32Array(4800).fill(0.25) });

  assert.equal(made.state.autoStops, 1, "the page is told so it can finish the turn");
  assert.equal(made.state.levels.length, 2, "the block that tripped the limit is still captured");
  const { wav } = await recorder.stop();
  assert.equal(readWav(wav.parts[0]).dataSize, 3200 * 2);
});

test("audio that arrives after the recording ended is ignored", async () => {
  const made = makeEnv();
  const recorder = createRecorder(made.env, handlersFor(made.state));
  await recorder.start();
  made.node.port.onmessage({ data: new Float32Array(4800).fill(0.25) });   // 0.1s
  made.node.port.onmessage({ data: new Float32Array(4800).fill(0.25) });   // 0.1s
  await recorder.stop();

  const levelsBefore = made.state.levels.length;
  made.node.port.onmessage({ data: new Float32Array(4800).fill(0.9) });
  assert.equal(made.state.levels.length, levelsBefore);
  await assert.rejects(recorder.stop(), error => {
    assert.equal(error.kind, "idle");
    return true;
  });
});

test("one audio context is reused across recordings", async () => {
  const { env, state } = makeEnv();
  const recorder = createRecorder(env, handlersFor(state));
  await recorder.start();
  await recorder.stop().catch(() => {});
  await recorder.start();
  assert.equal(state.contexts, 1);
  assert.equal(state.addModules.length, 1, "the worklet is registered once");
});
