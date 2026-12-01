# VDS Chatbot Voice Input — Design

**Date:** 2026-11-30

## Intent and why

Add microphone input to `/vds_chat.html` so a spoken Korean route question goes through the same intent → 추임새 → LLM answer turn as a typed one. Reuse the existing local Moonshine engine (`asr.py` + `POST /api/transcribe`), and move the penguin demo's inline Web Audio capture into a shared, testable module rather than copying it.

## Goals

- 🎤 button on the VDS chat page: click to start, click again to stop.
- Transcript becomes the user's message of the existing two-stage turn; ordering and the 50–500 ms delay slider are unchanged.
- Local `moonshine-tiny-ko` recognition with `echoCancellation` and `noiseSuppression`; no new package or server endpoint.
- Level meter and `model · duration · latency` line so a user can tell a microphone problem from a recognition problem.
- One capture implementation (`static/mic.js`) shared with `penguin.html`; the recorder is node-testable without a browser.

## Non-goals

- No speech synthesis / spoken answers.
- No edit-before-send step: the transcript is sent immediately.
- No language selector on the VDS page (the whole page is Korean, so `lang="ko"` is fixed).
- No change to `oms_chat.html`, `server.py`, `pyproject.toml`, or any model-repo file.
- No new STT model and no training.

## Anti-goals

- **Web Speech API:** rejected as the primary path — Chrome/Safari-only, model choice is hidden, and Chrome's service needs the network. The repo already has a local engine used by the penguin demo.
- **Duplicating the penguin capture code:** rejected — a second Web Audio → WAV path is a second place for byte order, sample rate and worklet-lifetime bugs to rot.
- **A client-only silence filter:** rejected as the source of truth. It would not protect curl clients, and the server must not load a checkpoint just to be told the upload was silence.
- **Showing the transcript only inside an answer:** rejected — the heard sentence must be visible as the user's message, otherwise a mis-hearing is invisible.

## Constraints

### Measured STT quality

`moonshine-tiny-ko` is cached in the development environment. Measured with macOS `say -v Yuna` audio converted to 16 kHz mono PCM:

| Input | Result |
| --- | --- |
| `시청까지 어떻게 가요?` (1.8 s) | exact |
| `내일 아침 일곱 시에 중앙시장 가는 길 알려줘.` (3.4 s) | exact; 259 ms after the 6.8 s first load |
| -20 dB / -30 dB attenuated | both exact — level is not the problem |
| white noise at 10 dB SNR | hallucinated, repeated text |
| 1 s digital silence | `네. 네.` |

So the failure modes are **noise** and **silence**, not a broken Korean checkpoint. The browser constraints request `echoCancellation: true` and `noiseSuppression: true`; the server rejects digital silence.

### Interfaces

`static/mic.js` exports:

```js
TARGET_RATE = 16000; MAX_SECONDS = 25; MIN_SECONDS = 0.2;
class MicError { kind, status?, detail? }
joinChunks(chunks); peakLevel(samples); isTooShort(sampleCount, inputRate);
encodeWav(samples, inputRate, OfflineCtx);   // → ArrayBuffer, 16 kHz mono PCM
postTranscribe(wav, { lang, fetchImpl });    // → transcript JSON or MicError("transcribe")
browserEnv();                                 // window/navigator read lazily
createRecorder(env, { onLevel, onState, onAutoStop });
// → { start(), stop() → { wav }, cancel(), get recording() }
```

Error kinds: `unsupported`, `permission`, `mic`, `empty`, `too-short`, `idle`, `transcribe`.
`chat_demo.js` exports pure `voiceWarning(kind, detail)` and accepts optional `config.voice = { buttonId, levelId, metaId, lang, idleLabel }`.

### Silence guard

`asr.MIN_PEAK = 1e-3` (about -60 dBFS) and `_is_silent(samples)`. `transcribe()` checks it after decoding and **before `_load(lang)`**, raising `AsrError` with no status, so `/api/transcribe` answers 400. Speech attenuated by 30 dB peaks near 0.016 and passes.

## Approaches

- **1 — reuse local Moonshine and extract `static/mic.js` (chosen).** No new dependency, one capture implementation, node-testable with injected Web Audio globals. Costs one refactor of the working penguin page.
- **2 — add the VDS mic button but leave penguin.html untouched.** Smaller diff for the new page, but duplicates the capture path and leaves the recorder untested. Rejected.
- **3 — browser Web Speech API.** No model download, but a different recognition engine, network dependence in Chrome, and browser-specific availability. Rejected as the primary path; can be revisited as a second arm later.

## Decided how

### Current repo

- **Create `static/mic.js`** — the shared recorder, pure helpers, WAV encoder and transcribe call above.
- **Modify `static/chat_demo.js`** — extract the submit body to `send(message)`, shared by composer and voice; `send()` cancels an in-flight recording. Wire `config.voice` only when its button exists. `finishRecording()` is the single audio → transcribe → turn path for both click-stop and auto-stop. Pin the Korean failure copy in exported `voiceWarning()`.
- **Modify `static/vds_chat.js`** — add `voice` config with `lang: "ko"` and the VDS element ids.
- **Modify `static/vds_chat.html`** — `#mic` button inside the composer (`type="button"`), `#mic-level` meter, `#voice-meta`, recording/pulse CSS, and one paragraph explaining local STT and the first download.
- **Modify `static/penguin.html`** — delete the inline worklet/WAV/recorder code and its old click wiring; import `/mic.js`. Keep the button labels, level scale, `#asrMeta`, selected language, `hearAndObey()` and history call. The only behavior change: ignore mic clicks while a turn is busy.
- **Modify `asr.py`** — `MIN_PEAK`, `_is_silent`, and the pre-load guard.
- **Modify `README.md`** — VDS voice usage and diagnosis; the measured noise limit and the silence guard in the ASR section.

### Server and routes

No change. `POST /api/transcribe` already validates the body size and language, maps `AsrError` without a status to 400 and with a status to 502, and runs the synchronous model call in the threadpool.

## Tests

- `test_mic.mjs` — constants; ordered chunk joining; peak level; too-short boundary; WAV header fields, sample scaling/clamping and 48→16 kHz length; transcribe URL/header/body and error mapping; non-browser `browserEnv()`; recorder start constraints, context reuse, permission/unsupported/device failures, full capture, empty/too-short, cancel, auto-stop and post-stop audio.
- `test_vds_chat_ui.mjs` — existing ordering/fallback/degraded/delay tests stay green; pin `CONFIG.voice` and every `voiceWarning()` sentence.
- `test_asr.py` — silence floor boundary, quiet-but-real signal, and `transcribe()` refusing silence before `_load`.
- `test_server.py` — VDS page smoke pins the three voice element ids; `/mic.js` is served; a real silent WAV answers 400 without touching the model.
- Regression: `test_vds_chat.py`, `test_oms_chat.py`, `test_oms_chat_ui.mjs`, `test_penguin_sim.mjs`, `test_penguin_commands.mjs`.
- Manual: VDS 🎤 → speak `시청까지 어떻게 가요?` → transcript + backchannel + answer; penguin English/Korean commands unchanged. Microphone and a visual browser check remain a manual smoke step.

## Files

- Create: `static/mic.js`, `test_mic.mjs`, this spec
- Modify: `static/chat_demo.js`, `static/vds_chat.js`, `static/vds_chat.html`, `static/penguin.html`, `asr.py`, `test_vds_chat_ui.mjs`, `test_asr.py`, `test_server.py`, `README.md`
