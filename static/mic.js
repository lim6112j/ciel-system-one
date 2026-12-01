// Microphone capture and transcription, shared by the chat and penguin pages.
//
// WHY THIS IS A MODULE. The capture path used to live inline in penguin.html: a worklet that
// taps the microphone, an OfflineAudioContext that resamples to 16 kHz mono, a PCM WAV
// assembled by hand, and a POST to /api/transcribe. The VDS chat page needs exactly the same
// thing, and a second copy of that is a second place for it to rot.
//
// WHY NOT MediaRecorder. It hands back webm/opus in Chrome and something else again in
// Safari, and decoding that server-side would mean shipping ffmpeg. Raw Float32 from an
// AudioWorklet plus a hand-built WAV means the server only ever sees one format, which the
// stdlib `wave` module reads — no audio dependency anywhere in the repo.
//
// WHY EVERY BROWSER GLOBAL IS INJECTED. Importing this module in node must not touch
// `window`, and driving the recorder in a test must not need a browser. So `env` carries
// AudioCtx, OfflineCtx, AudioWorkletNode, getUserMedia, Blob and URL; `browserEnv()` reads
// them off the page for the real thing, and test_mic.mjs supplies fakes.

export const TARGET_RATE = 16000;      // the rate the browser resamples to and the model expects
export const MAX_SECONDS = 25;         // auto-stop, so a forgotten click cannot record forever
export const MIN_SECONDS = 0.2;        // below this there is no speech to find

export class MicError extends Error {
  /**A failure the caller should surface rather than swallow.

  `kind` is what the UI branches on: "unsupported" (no Web Audio or no getUserMedia),
  "permission" (denied, or an insecure origin), "mic" (any other device failure), "empty"
  (nothing was captured), "too-short", "idle" (stop() with no recording) and "transcribe"
  (the server refused the audio — `status` and `detail` come along).
  */
  constructor(message, kind, extra = {}) {
    super(message);
    this.name = "MicError";
    this.kind = kind;
    Object.assign(this, extra);
  }
}

// ---- pure helpers ----------------------------------------------------------------------

export function joinChunks(chunks) {
  const total = chunks.reduce((count, chunk) => count + chunk.length, 0);
  const joined = new Float32Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.length;
  }
  return joined;
}

export function peakLevel(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const value = Math.abs(samples[i]);
    if (value > peak) peak = value;
  }
  return peak;
}

export function isTooShort(sampleCount, inputRate) {
  return sampleCount / inputRate < MIN_SECONDS;
}

/**
 * Wrap Float32 samples as a 16 kHz mono PCM WAV, resampling from `inputRate`.
 *
 * OfflineAudioContext is injected rather than read off the window so this stays a pure
 * function of its arguments — the header is what the server's `wave` reader parses, and a
 * byte-order or scale mistake there transcribes as loud garbage rather than as an error.
 */
export async function encodeWav(samples, inputRate, OfflineCtx) {
  const outLength = Math.round((samples.length * TARGET_RATE) / inputRate);
  const off = new OfflineCtx(1, outLength, TARGET_RATE);
  const buf = off.createBuffer(1, samples.length, inputRate);
  buf.copyToChannel(samples, 0);
  const src = off.createBufferSource();
  src.buffer = buf;
  src.connect(off.destination);
  src.start();
  const rendered = await off.startRendering();
  const out = rendered.getChannelData(0);

  const buffer = new ArrayBuffer(44 + out.length * 2);
  const view = new DataView(buffer);
  const text = (offset, value) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + out.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);              // PCM header size
  view.setUint16(20, 1, true);               // format = PCM
  view.setUint16(22, 1, true);               // channels = mono
  view.setUint32(24, TARGET_RATE, true);
  view.setUint32(28, TARGET_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true);               // block align
  view.setUint16(34, 16, true);              // bits per sample
  text(36, "data");
  view.setUint32(40, out.length * 2, true);
  for (let i = 0; i < out.length; i++) {
    const sample = Math.max(-1, Math.min(1, out[i]));
    view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return buffer;
}

/**POST one WAV to the transcription endpoint and return its JSON body. */
export async function postTranscribe(wav, { lang, fetchImpl }) {
  const call = fetchImpl || ((...args) => fetch(...args));
  const response = await call(`/api/transcribe?lang=${encodeURIComponent(lang)}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: wav,
  });
  const body = await response.json();
  if (!response.ok) {
    // The server's detail is the useful part ("audio is silent", "expected 16-bit PCM"), so
    // it travels with the error instead of being replaced by a generic sentence.
    const detail = typeof body?.detail === "string" ? body.detail : `HTTP ${response.status}`;
    throw new MicError(detail, "transcribe", { status: response.status, detail });
  }
  return body;
}

/**The browser globals, read late so importing this module never touches `window`. */
export function browserEnv() {
  const win = typeof window !== "undefined" ? window : {};
  const nav = typeof navigator !== "undefined" ? navigator : {};
  return {
    AudioCtx: win.AudioContext || win.webkitAudioContext || null,
    OfflineCtx: win.OfflineAudioContext || win.webkitOfflineAudioContext || null,
    AudioWorkletNode: win.AudioWorkletNode || null,
    getUserMedia: nav.mediaDevices?.getUserMedia
      ? nav.mediaDevices.getUserMedia.bind(nav.mediaDevices)
      : null,
    Blob: typeof Blob !== "undefined" ? Blob : null,
    URL: typeof URL !== "undefined" ? URL : null,
  };
}

// ---- the recorder ----------------------------------------------------------------------

// Inlined as a blob URL so the page needs no second asset file: the repo has no build step
// and no directory to put a worklet in.
const WORKLET_SOURCE = `
  class Tap extends AudioWorkletProcessor {
    process(inputs) {
      const ch = inputs[0] && inputs[0][0];
      if (ch) this.port.postMessage(new Float32Array(ch));
      return true;
    }
  }
  registerProcessor("tap", Tap);
`;

function micFailure(error) {
  const name = error?.name || "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return new MicError("microphone permission denied", "permission");
  }
  return new MicError(`could not start the microphone: ${error?.message || error}`, "mic");
}

/**
 * A start/stop/cancel recorder over an injected Web Audio environment.
 *
 * `stop()` resolves to `{ wav }` or rejects with a MicError; `cancel()` drops whatever was
 * captured. Hitting MAX_SECONDS does not stop anything by itself — it calls
 * `handlers.onAutoStop()` and leaves the finish to the page, so there is exactly one code
 * path that turns a recording into a turn.
 */
export function createRecorder(env, handlers = {}) {
  let ctx = null, stream = null, sourceNode = null, workletNode = null;
  let chunks = [], recording = false, startedAt = 0;

  function takeCapture() {
    const inputRate = ctx?.sampleRate ?? 0;
    const captured = chunks;
    chunks = [];
    return { captured, inputRate };
  }

  /**Stop the microphone and drop all state. Never encodes, never throws. */
  function halt() {
    recording = false;
    try { sourceNode?.disconnect(); } catch {}
    try { workletNode?.disconnect(); } catch {}
    stream?.getTracks().forEach(track => track.stop());
    sourceNode = null;
    workletNode = null;
    stream = null;
    handlers.onState?.("idle");
  }

  async function encodeCapture({ captured, inputRate }) {
    if (!captured.length) throw new MicError("nothing was captured", "empty");
    const joined = joinChunks(captured);
    if (isTooShort(joined.length, inputRate)) {
      throw new MicError(`recording too short: ${joined.length / inputRate}s`, "too-short");
    }
    const wav = await encodeWav(joined, inputRate, env.OfflineCtx);
    return new env.Blob([wav], { type: "application/octet-stream" });
  }

  async function start() {
    if (recording) return;
    if (!env.AudioCtx || !env.AudioWorkletNode || typeof env.getUserMedia !== "function") {
      throw new MicError("this browser has no Web Audio microphone support", "unsupported");
    }
    // The context is created once and reused: a fresh one per click would re-run the autoplay
    // gesture dance and, on some browsers, re-prompt for permission.
    if (!ctx) {
      ctx = new env.AudioCtx();
      const url = env.URL.createObjectURL(
        new env.Blob([WORKLET_SOURCE], { type: "application/javascript" }),
      );
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        env.URL.revokeObjectURL(url);
      }
    }
    if (ctx.state === "suspended") await ctx.resume();

    try {
      stream = await env.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    } catch (error) {
      throw micFailure(error);
    }

    sourceNode = ctx.createMediaStreamSource(stream);
    workletNode = new env.AudioWorkletNode(ctx, "tap");
    chunks = [];
    workletNode.port.onmessage = event => {
      if (!recording) return;
      chunks.push(event.data);
      handlers.onLevel?.(peakLevel(event.data));
      if (ctx.currentTime - startedAt > MAX_SECONDS) handlers.onAutoStop?.();
    };
    sourceNode.connect(workletNode);
    // A worklet with no destination can be optimised away in some browsers; a muted gain
    // keeps it alive without echoing the microphone back to the speakers.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    workletNode.connect(mute).connect(ctx.destination);

    recording = true;
    startedAt = ctx.currentTime;
    handlers.onState?.("recording");
  }

  async function stop() {
    if (!recording) throw new MicError("not recording", "idle");
    const capture = takeCapture();
    halt();
    return { wav: await encodeCapture(capture) };
  }

  function cancel() {
    if (!recording) return;
    takeCapture();
    halt();
  }

  return { start, stop, cancel, get recording() { return recording; } };
}
