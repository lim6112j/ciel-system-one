import { test } from "node:test";
import assert from "node:assert/strict";

import { runTurn } from "./static/vds_chat.js";
import { CONFIG as VDS_CONFIG } from "./static/vds_chat.js";
import { voiceWarning } from "./static/chat_demo.js";

const tick = () => new Promise(resolve => setImmediate(resolve));

test("backchannel renders before the answer even when the LLM resolves first", async () => {
  const events = [];
  let resolveIntent, resolveAnswer;
  const fetchImpl = (url) => {
    if (url === "/api/vds-chat/intent") {
      return new Promise(resolve => {
        resolveIntent = () => resolve({ json: async () => ({
          intent: "변경", backchannel: "네, 경로 바꿔볼게요.", latency_ms: 42,
        })});
      });
    }
    return new Promise(resolve => {
      resolveAnswer = () => resolve({ json: async () => ({
        answer: "2호선을 타고 시청역에서 내리세요.", latency_ms: 2300,
      })});
    });
  };

  const turn = runTurn("경로 바꿔줘", {
    fetchImpl,
    sleep: async () => {},
    renderUser: () => events.push("user"),
    renderBackchannel: text => events.push(`backchannel:${text}`),
    renderAnswer: text => events.push(`answer:${text}`),
    renderLatency: () => {},
  });

  resolveAnswer();
  await tick();
  assert.deepEqual(events, ["user"], "the LLM answer must not overtake the backchannel");

  resolveIntent();
  await turn;
  assert.deepEqual(events, [
    "user",
    "backchannel:네, 경로 바꿔볼게요.",
    "answer:2호선을 타고 시청역에서 내리세요.",
  ]);
});

test("intent failure still renders a fallback before the answer", async () => {
  const events = [];
  const fetchImpl = (url) => url === "/api/vds-chat/intent"
    ? Promise.reject(new Error("offline"))
    : Promise.resolve({ json: async () => ({ answer: "지도 다시 볼게요.", latency_ms: 10 }) });

  await runTurn("아무 말", {
    fetchImpl,
    renderUser: () => events.push("user"),
    renderBackchannel: text => events.push(`backchannel:${text}`),
    renderAnswer: text => events.push(`answer:${text}`),
    renderLatency: () => {},
  });

  assert.deepEqual(events, [
    "user",
    "backchannel:그러니까요, 잠깐 확인할게요.",
    "answer:지도 다시 볼게요.",
  ]);
});

test("answer failure keeps the backchannel and shows a short failure line", async () => {
  const events = [];
  const fetchImpl = (url) => url === "/api/vds-chat/intent"
    ? Promise.resolve({ json: async () => ({
        intent: "배차요청", backchannel: "네, 가는 길 확인하고 있어요.", latency_ms: 30,
      })})
    : Promise.reject(new Error("provider down"));

  await runTurn("시청까지 어떻게 가요?", {
    fetchImpl,
    renderUser: () => events.push("user"),
    renderBackchannel: text => events.push(`backchannel:${text}`),
    renderAnswer: text => events.push(`answer:${text}`),
    renderLatency: () => {},
  });

  assert.deepEqual(events, [
    "user",
    "backchannel:네, 가는 길 확인하고 있어요.",
    "answer:답변을 가져오지 못했어요.",
  ]);
});

test("a degraded intent is shown to the user, not hidden behind a fallback", async () => {
  const events = [];
  let warning = null;
  const fetchImpl = (url) => url === "/api/vds-chat/intent"
    ? Promise.resolve({ json: async () => ({
        intent: "기타", backchannel: "그러니까요, 잠깐 확인할게요.",
        confidence: 0.1, degraded: true,
        warning: "VDS 헤드 신뢰도가 낮아 기본 추임새를 썼어요.", latency_ms: 5,
      })})
    : Promise.resolve({ json: async () => ({ answer: "2호선을 타세요.", latency_ms: 10 }) });

  await runTurn("시청까지 어떻게 가요?", {
    fetchImpl,
    renderUser: () => events.push("user"),
    renderBackchannel: text => events.push(`backchannel:${text}`),
    renderAnswer: text => events.push(`answer:${text}`),
    renderLatency: () => {},
    renderWarning: text => { warning = text; },
  });

  assert.equal(warning, "VDS 헤드 신뢰도가 낮아 기본 추임새를 썼어요.");
  assert.deepEqual(events, [
    "user",
    "backchannel:그러니까요, 잠깐 확인할게요.",
    "answer:2호선을 타세요.",
  ]);
});

test("the configured delay holds VDS but not the LLM request", async () => {
  const events = [];
  const sleeps = [];
  const latencies = [];
  const fetchImpl = (url) => {
    events.push(`fetch:${url}`);
    return Promise.resolve({ json: async () => url === "/api/vds-chat/intent"
      ? { backchannel: "네, 가는 길 확인하고 있어요.", latency_ms: 40 }
      : { answer: "2호선을 타세요.", latency_ms: 10 } });
  };

  await runTurn("시청까지 어떻게 가요?", {
    fetchImpl,
    sleep: async ms => { sleeps.push(ms); events.push(`sleep:${ms}`); },
    renderUser: () => events.push("user"),
    renderBackchannel: text => events.push(`backchannel:${text}`),
    renderAnswer: text => events.push(`answer:${text}`),
    renderLatency: (label, ms) => latencies.push([label, ms]),
  }, 50);

  assert.deepEqual(sleeps, [50]);
  assert.deepEqual(latencies.filter(([label]) => label === "VDS"), [["VDS", 40]]);
  assert.deepEqual(events, [
    "user",
    "fetch:/api/vds-chat/answer",
    "sleep:50",
    "fetch:/api/vds-chat/intent",
    "backchannel:네, 가는 길 확인하고 있어요.",
    "answer:2호선을 타세요.",
  ]);
});

test("vds wrapper points at the vds endpoints", () => {
  assert.equal(VDS_CONFIG.intentUrl, "/api/vds-chat/intent");
  assert.equal(VDS_CONFIG.answerUrl, "/api/vds-chat/answer");
  assert.equal(VDS_CONFIG.delayId, "vds-delay");
  assert.equal(VDS_CONFIG.classifierLabel, "VDS");
});

test("an untouched slider uses the 150ms default", async () => {
  const sleeps = [];
  const fetchImpl = () => Promise.resolve({ json: async () => ({
    backchannel: "네, 가는 길 확인하고 있어요.", answer: "지도 볼게요.", latency_ms: 1,
  }) });

  await runTurn("아무 말", {
    fetchImpl,
    sleep: async ms => { sleeps.push(ms); },
    renderUser: () => {},
    renderBackchannel: () => {},
    renderAnswer: () => {},
    renderLatency: () => {},
  });

  assert.deepEqual(sleeps, [150]);
});

// ---- voice ------------------------------------------------------------------------------

test("the vds page opts into voice with the korean model", () => {
  assert.equal(VDS_CONFIG.voice.buttonId, "mic");
  assert.equal(VDS_CONFIG.voice.lang, "ko");
  assert.equal(VDS_CONFIG.voice.levelId, "mic-level");
  assert.equal(VDS_CONFIG.voice.metaId, "voice-meta");
});

test("every microphone failure has a sentence the user can act on", () => {
  assert.equal(voiceWarning("permission"), "마이크 권한이 거부됐어요. 텍스트로 입력해 주세요.");
  assert.equal(voiceWarning("unsupported"),
    "이 브라우저/주소에서는 마이크를 쓸 수 없어요. localhost 또는 https에서 열어 주세요.");
  assert.equal(voiceWarning("empty"), "녹음된 소리가 없어요.");
  assert.equal(voiceWarning("too-short"), "너무 짧게 녹음됐어요. 다시 말씀해 주세요.");
  assert.equal(voiceWarning("empty-transcript"), "무슨 말인지 들리지 않았어요. 다시 말씀해 주세요.");
  assert.equal(voiceWarning("mic"), "마이크에서 문제가 생겼어요.");
});

test("a transcribe failure shows the server's own detail when it has one", () => {
  // The server names the actual problem ("audio is silent", "expected 16-bit PCM"), which
  // beats any generic sentence this module could write.
  assert.equal(voiceWarning("transcribe", "audio is silent (peak < 1e-3)"),
    "audio is silent (peak < 1e-3)");
  assert.equal(voiceWarning("transcribe"), "음성을 인식하지 못했어요.");
});

test("an unknown failure falls back instead of showing undefined", () => {
  assert.equal(voiceWarning("nonsense"), "마이크에서 문제가 생겼어요.");
  assert.equal(voiceWarning("nonsense", "원인을 알 수 없어요."), "원인을 알 수 없어요.");
});
