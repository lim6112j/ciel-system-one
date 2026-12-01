// Shared browser logic for the VDS and OMS chatbot examples.
//
// The answer request starts immediately; the classifier request waits the
// configured delay. If the chat model wins the race, its text waits for the
// backchannel.
//
// Voice input is opt-in per page: pass `config.voice` and the page also gets a
// microphone button whose transcript goes through the same `send()` the composer
// uses, so a spoken turn and a typed turn are indistinguishable downstream. A page
// that names no button (OMS today) is untouched.

import { createRecorder, browserEnv, postTranscribe } from "./mic.js";

export const FALLBACK_BACKCHANNEL = "그러니까요, 잠깐 확인할게요.";
const ANSWER_FAILURE = "답변을 가져오지 못했어요.";
const DEFAULT_CLIENT_WARNING = "VDS를 사용할 수 없어 기본 추임새를 썼어요.";

// The one home for the microphone failure copy, so the page and the tests read the
// same sentences. `transcribe` is the exception: the server's own detail ("audio is
// silent", "expected 16-bit PCM") is more useful than anything written here.
const VOICE_WARNINGS = {
  permission: "마이크 권한이 거부됐어요. 텍스트로 입력해 주세요.",
  unsupported: "이 브라우저/주소에서는 마이크를 쓸 수 없어요. localhost 또는 https에서 열어 주세요.",
  empty: "녹음된 소리가 없어요.",
  "too-short": "너무 짧게 녹음됐어요. 다시 말씀해 주세요.",
  "empty-transcript": "무슨 말인지 들리지 않았어요. 다시 말씀해 주세요.",
  transcribe: "음성을 인식하지 못했어요.",
  mic: "마이크에서 문제가 생겼어요.",
};

export function voiceWarning(kind, detail) {
  if (kind === "transcribe" && detail) return detail;
  return VOICE_WARNINGS[kind] || detail || VOICE_WARNINGS.mic;
}

export async function runTurn(message, deps, delayMs = 150) {
  deps.renderUser(message);
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const intentUrl = deps.intentUrl || "/api/vds-chat/intent";
  const answerUrl = deps.answerUrl || "/api/vds-chat/answer";
  const clientWarning = deps.clientWarning || DEFAULT_CLIENT_WARNING;
  const classifierLabel = deps.classifierLabel || "VDS";

  const post = (url, body) => deps.fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(response => response.json());

  const answerPromise = post(answerUrl, { message, intent: null })
    .then(data => {
      deps.renderLatency("LLM", data.latency_ms);
      return data.answer || ANSWER_FAILURE;
    })
    .catch(() => ANSWER_FAILURE);

  await sleep(delayMs);
  const intentPromise = post(intentUrl, { message })
    .then(data => {
      deps.renderLatency(classifierLabel, data.latency_ms);
      if (data.degraded && deps.renderWarning) deps.renderWarning(data.warning || clientWarning);
      deps.renderBackchannel(data.backchannel || FALLBACK_BACKCHANNEL);
    })
    .catch(() => {
      if (deps.renderWarning) deps.renderWarning(clientWarning);
      deps.renderBackchannel(FALLBACK_BACKCHANNEL);
    });

  const [, answer] = await Promise.all([intentPromise, answerPromise]);
  deps.renderAnswer(answer);
}

export function wireChat(config) {
  const $ = id => document.getElementById(id);
  const log = $("log");
  const form = $("composer");
  const input = $("message");
  const status = $("status");
  const warning = $("warning");
  const delay = $(config.delayId);
  const delayValue = $(config.delayValueId);
  const submitButton = form.querySelector('button[type="submit"]');
  const latencies = {};

  // Voice pieces, resolved once. `voice` is the config object itself so a page that
  // passes none never looks any of this up.
  const voice = config.voice || null;
  const micButton = voice ? $(voice.buttonId) : null;
  const level = voice?.levelId ? $(voice.levelId) : null;
  const meta = voice?.metaId ? $(voice.metaId) : null;

  const appendTurn = (who, text, answerText = null) => {
    const turn = document.createElement("div");
    turn.className = "turn";
    const label = document.createElement("div");
    label.className = "who";
    label.textContent = who;
    const body = document.createElement("div");
    body.className = "text";
    body.textContent = text;
    turn.append(label);
    if (text) turn.append(body);
    if (answerText !== null) {
      const answer = document.createElement("div");
      answer.className = "answer";
      answer.textContent = answerText;
      turn.append(answer);
    }
    log.append(turn);
    log.scrollTop = log.scrollHeight;
  };

  const renderLatency = (label, ms) => {
    latencies[label] = Math.round(ms);
    const parts = [];
    for (const key of [config.classifierLabel, "LLM"]) {
      if (key in latencies) parts.push(`${key} ${latencies[key]}ms`);
    }
    status.textContent = parts.join(" · ");
  };

  const renderWarning = text => {
    warning.textContent = text;
    warning.hidden = false;
  };

  const setBusy = on => {
    // The submit button is selected by type, not by position: the microphone button
    // sits next to it in the form and `querySelector("button")` would grab whichever
    // comes first in the markup.
    if (on) form.dataset.busy = "1";
    else delete form.dataset.busy;
    input.disabled = on;
    submitButton.disabled = on;
    if (micButton) micButton.disabled = on;
  };

  const turnDeps = {
    fetchImpl: window.fetch.bind(window),
    intentUrl: config.intentUrl,
    answerUrl: config.answerUrl,
    clientWarning: config.clientWarning,
    classifierLabel: config.classifierLabel,
    renderUser: text => appendTurn("나", text),
    renderBackchannel: text => appendTurn(config.backchannelWho, text),
    renderAnswer: text => appendTurn(config.answerWho, "", text),
    renderLatency,
    renderWarning,
  };

  let recorder = null;

  /**One turn, from either the composer or the microphone. */
  async function send(message) {
    // A typed send during a recording throws the audio away rather than queueing a
    // second turn behind it: one click, one turn.
    recorder?.cancel();
    if (!message || form.dataset.busy === "1") return;
    setBusy(true);
    warning.hidden = true;
    warning.textContent = "";

    try {
      await runTurn(message, turnDeps, Number(delay.value));
    } finally {
      setBusy(false);
      input.value = "";
      input.focus();
    }
  }

  // ---- the microphone ------------------------------------------------------------
  //
  // Everything browser-specific lives in mic.js; this is only the wiring between it
  // and the turn above. The auto-stop at MAX_SECONDS routes back through the same
  // finishRecording() a click uses, so there is exactly one path from audio to turn.

  async function finishRecording() {
    let wav;
    try {
      ({ wav } = await recorder.stop());
    } catch (error) {
      renderWarning(voiceWarning(error.kind, error.detail));
      return;
    }

    // Held for the whole transcription so a second click cannot start a new recording
    // while one is still being recognised.
    micButton.disabled = true;
    status.textContent = "음성 인식 중…";
    try {
      const body = await postTranscribe(wav, {
        lang: voice.lang,
        fetchImpl: window.fetch.bind(window),
      });
      if (meta) {
        meta.textContent = `${body.model} · ${body.duration_s}s audio · ${body.latency_ms} ms`;
      }
      // The transcript the user sees is the one that was sent, so a mis-hearing is
      // visible in the log instead of being invisible in a silently wrong answer.
      const transcript = String(body.transcript || "").trim();
      if (!transcript) {
        renderWarning(voiceWarning("empty-transcript"));
        return;
      }
      await send(transcript);
    } catch (error) {
      renderWarning(voiceWarning(error.kind, error.detail));
    } finally {
      micButton.disabled = false;
    }
  }

  if (micButton) {
    recorder = createRecorder(browserEnv(), {
      onLevel: peak => {
        if (level) level.style.width = `${Math.min(100, peak * 140)}%`;
      },
      onState: next => {
        const recording = next === "recording";
        micButton.classList.toggle("rec", recording);
        micButton.textContent = recording
          ? "⏺ 듣는 중… (클릭하면 중지)"
          : (voice.idleLabel || "🎤 말하기");
        if (!recording && level) level.style.width = "0%";
      },
      onAutoStop: () => finishRecording(),
    });

    micButton.addEventListener("click", async () => {
      if (form.dataset.busy === "1") return;
      if (recorder.recording) {
        await finishRecording();
        return;
      }
      try {
        await recorder.start();
        status.textContent = "🎤 듣는 중… 말씀해 주세요";
      } catch (error) {
        renderWarning(voiceWarning(error.kind, error.detail));
      }
    });
  }

  // ---- the composer --------------------------------------------------------------

  delay.addEventListener("input", () => {
    delayValue.textContent = `${delay.value}ms`;
  });

  document.querySelectorAll("[data-example]").forEach(button => {
    button.addEventListener("click", () => {
      input.value = button.dataset.example;
      input.focus();
    });
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    await send(input.value.trim());
  });
}
