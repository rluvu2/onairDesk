// Supertonic 3 ONNX 추론 워커 (module worker)
// - onnxruntime-web 동적 로딩 (WebGPU 우선, 실패 시 WASM 폴백)
// - Cache API 기반 모델 캐싱 (베이스 URL과 무관한 합성 캐시 키)
// - 공식 Supertonic web/helper.js(MIT) 추론 파이프라인 포팅 (중첩 배열 대신 TypedArray 사용)
// - 모든 요청은 프로미스 체인으로 직렬 처리

/* ───────────────────────── 상수 ───────────────────────── */

const DEFAULT_ORT_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs";

// 리비전 고정 모델 경로 (기본 → 폴백)
const DEFAULT_MODEL_BASES = [
  "https://huggingface.co/Supertone/supertonic-3/resolve/3cadd1ee6394adea1bd021217a0e650ede09a323/",
  "https://huggingface.co/supertone-oss-archive/supertonic-3/resolve/aafc6e32416a594460b32413efc49d7fe4ce6d46/",
];

const CACHE_NAME = "onair-supertonic3-3cadd1e";
const CACHE_KEY_PREFIX = "https://cache.onair-desk/supertonic3/3cadd1e/";

// 초기화 시 내려받는 파일 (크기는 진행률 계산용 추정치, 실제 Content-Length가 있으면 갱신)
const FILE_TTS_JSON = { path: "onnx/tts.json", size: 8253 };
const FILE_INDEXER = { path: "onnx/unicode_indexer.json", size: 277676 };
const MODEL_FILES = [
  { key: "dp", path: "onnx/duration_predictor.onnx", size: 3700147 },
  { key: "enc", path: "onnx/text_encoder.onnx", size: 36416150 },
  { key: "ve", path: "onnx/vector_estimator.onnx", size: 256534781 },
  { key: "voc", path: "onnx/vocoder.onnx", size: 101424195 },
];

const VOICES = ["M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5"];

// 공식 구현의 지원 언어 목록
const AVAILABLE_LANGS = [
  "en", "ko", "ja", "ar", "bg", "cs", "da", "de", "el", "es", "et", "fi", "fr", "hi", "hr", "hu",
  "id", "it", "lt", "lv", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sv", "tr", "uk", "vi", "na",
];

const PROGRESS_INTERVAL_MS = 100;     // 파일별 진행률 보고 최소 간격
const STALL_TIMEOUT_MS = 60000;       // 데이터가 이만큼 안 들어오면 다운로드 중단
// 끊어읽기: 대사를 문장 단위로 따로 합성(문장마다 자연스러운 끝 억양)하고, 끝 부호에 맞는 쉼을 넣어 잇는다.
// 쉼 길이는 말 속도에 반비례(speed가 낮으면 쉼도 길어짐).
const PAUSE_SENTENCE_SEC = 0.34;      // . 。
const PAUSE_QUESTION_SEC = 0.4;       // ? ？
const PAUSE_EXCLAIM_SEC = 0.36;       // ! ！
const PAUSE_ELLIPSIS_SEC = 0.5;       // … (머뭇거림)
const PAUSE_SPLIT_SEC = 0.22;         // 너무 긴 문장을 쉼표 등에서 나눈 곳
const MIN_SENTENCE_CORE = 4;          // 이보다 짧은 문장(공백·부호·태그 제외)은 이웃 문장과 합쳐 합성
const PART_PAD_START_SEC = 0.015;     // 문장 조각 앞쪽 무음 여유
const PART_PAD_END_SEC = 0.05;        // 문장 조각 뒤쪽 여유(끝소리 감쇠 보존)
const TRIM_THRESHOLD = 0.002;         // 앞뒤 무음 판정 임계값
const TRIM_PAD_SEC = 0.03;            // 트리밍 여유
const EMPTY_SILENCE_SEC = 0.25;       // 합성할 내용이 없을 때 돌려줄 무음 길이
const MAX_CHUNK_DURATION_SEC = 120;   // 비정상 길이 예측 방어

/* ───────────────────────── 상태 ───────────────────────── */

const state = {
  ort: null,
  ortUrl: null,
  modelBases: DEFAULT_MODEL_BASES.slice(),
  sessions: null,          // { dp, enc, ve, voc }
  backend: null,           // "webgpu" | "wasm"
  cfg: null,               // { sampleRate, baseChunkSize, ccf, latentDim }
  indexer: null,           // number[]
  sampleRate: 44100,
  voices: new Map(),       // voice → { ttl: Tensor, dp: Tensor }
};

const textDecoder = new TextDecoder("utf-8");

/* ───────────────────────── 메시지 처리 (직렬) ───────────────────────── */

let chain = Promise.resolve();

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  chain = chain
    .then(() => dispatch(msg))
    .catch((err) => postError(msg.id, err));
});

async function dispatch(msg) {
  switch (msg.type) {
    case "init":
      await handleInit(msg.id, msg.config);
      break;
    case "synth":
      await handleSynth(msg);
      break;
    case "clearCache":
      await handleClearCache(msg.id);
      break;
    default:
      throw new Error(`알 수 없는 요청 유형입니다: ${String(msg.type)}`);
  }
}

function postError(id, err) {
  const message = err && err.message ? err.message : String(err || "알 수 없는 오류");
  try {
    self.postMessage({ type: "error", id: id === undefined ? null : id, message });
  } catch (_) {
    // postMessage 자체가 실패하면 더 할 수 있는 것이 없음
  }
}

/* ───────────────────────── init ───────────────────────── */

async function handleInit(id, config) {
  const cfg = config && typeof config === "object" ? config : {};
  const requested = cfg.backend === "wasm" ? "wasm" : "auto";
  const ortUrl = typeof cfg.ortUrl === "string" && cfg.ortUrl.trim() ? cfg.ortUrl.trim() : DEFAULT_ORT_URL;
  // 저메모리 모드(모바일): 모델을 하나씩 받아 세션을 만들고 바로 버퍼를 놓아 메모리 최고점을 낮춘다
  const lowMemory = cfg.lowMemory === true;

  // 이미 준비되어 있고 요청과 호환되면 그대로 ready
  if (state.sessions && (requested === "auto" || state.backend === "wasm")) {
    self.postMessage({ type: "ready", id, backend: state.backend, sampleRate: state.sampleRate });
    return;
  }

  state.modelBases = normalizeBases(cfg.modelBases);

  if (!state.ort) {
    state.ort = await loadOrt(ortUrl);
    state.ortUrl = ortUrl;
  }

  await releaseSessions();

  const allFiles = [FILE_TTS_JSON, FILE_INDEXER].concat(MODEL_FILES);
  const tracker = createProgressTracker(id, allFiles);

  if (lowMemory) {
    const result = await initSequential(id, requested, tracker);
    state.sessions = result.sessions;
    state.backend = result.backend;
    self.postMessage({ type: "ready", id, backend: result.backend, sampleRate: state.sampleRate });
    return;
  }

  const abort = new AbortController();
  const guard = (p) => p.catch((e) => {
    abort.abort();
    throw e;
  });

  // 설정·인덱서·모델을 병렬로 확보 (캐시 우선)
  const results = await Promise.all([
    guard(loadJsonFile(FILE_TTS_JSON.path, tracker, abort.signal)),
    guard(loadJsonFile(FILE_INDEXER.path, tracker, abort.signal)),
    ...MODEL_FILES.map((f) => guard(loadBytes(f.path, tracker, abort.signal).then((r) => r.bytes))),
  ]);

  const ttsJson = results[0];
  const indexer = results[1];
  if (!Array.isArray(indexer) || indexer.length === 0) {
    await deleteCacheKey(FILE_INDEXER.path);
    throw new Error("unicode_indexer.json 형식이 올바르지 않습니다.");
  }
  state.cfg = readModelConfig(ttsJson);
  state.sampleRate = state.cfg.sampleRate;
  state.indexer = indexer;

  const modelBytes = {};
  MODEL_FILES.forEach((f, i) => {
    modelBytes[f.key] = results[2 + i];
  });

  let backend = "wasm";
  if (requested === "auto" && (await hasWebGPU())) backend = "webgpu";

  let sessions = null;
  if (backend === "webgpu") {
    try {
      sessions = await createSessions(modelBytes, "webgpu", id, tracker);
      // 실제 추론이 가능한지 짧게 확인 (셰이더 컴파일 겸 워밍업)
      state.sessions = sessions;
      state.backend = "webgpu";
      await warmUp(id, tracker);
    } catch (err) {
      console.warn("[tts-worker] WebGPU 초기화 실패, WASM으로 전환합니다:", err);
      state.sessions = null;
      state.backend = null;
      if (sessions) await releaseSessionSet(sessions);
      sessions = null;
      backend = "wasm";
    }
  }

  if (!sessions) {
    try {
      sessions = await createSessions(modelBytes, "wasm", id, tracker);
    } catch (err) {
      throw await sessionFailure(err);
    }
  }

  state.sessions = sessions;
  state.backend = backend;

  // 큰 모델 버퍼 참조 해제 (GC 대상)
  for (const k of Object.keys(modelBytes)) modelBytes[k] = null;

  self.postMessage({ type: "ready", id, backend, sampleRate: state.sampleRate });
}

function normalizeBases(bases) {
  if (!Array.isArray(bases)) return DEFAULT_MODEL_BASES.slice();
  const out = bases
    .filter((b) => typeof b === "string" && b.trim())
    .map((b) => {
      const t = b.trim();
      return t.endsWith("/") ? t : t + "/";
    });
  return out.length ? out : DEFAULT_MODEL_BASES.slice();
}

async function loadOrt(url) {
  let absUrl = url;
  try {
    absUrl = new URL(url, self.location.href).href;
  } catch (_) {
    // 그대로 사용
  }
  let mod;
  try {
    mod = await import(absUrl);
  } catch (err) {
    throw new Error(`onnxruntime-web을 불러오지 못했습니다: ${err && err.message ? err.message : err}`);
  }
  const ort = mod && mod.InferenceSession ? mod : (mod && mod.default);
  if (!ort || !ort.InferenceSession || !ort.Tensor) {
    throw new Error("onnxruntime-web 모듈 형식이 올바르지 않습니다.");
  }
  if (ort.env && ort.env.wasm) {
    try {
      ort.env.wasm.wasmPaths = absUrl.slice(0, absUrl.lastIndexOf("/") + 1);
      if (self.crossOriginIsolated) {
        const hw = (self.navigator && self.navigator.hardwareConcurrency) || 2;
        ort.env.wasm.numThreads = Math.max(1, Math.min(4, hw));
      } else {
        ort.env.wasm.numThreads = 1;
      }
    } catch (err) {
      console.warn("[tts-worker] ort.env.wasm 설정 실패:", err);
    }
  }
  return ort;
}

async function hasWebGPU() {
  try {
    const nav = self.navigator;
    if (!nav || !nav.gpu || typeof nav.gpu.requestAdapter !== "function") return false;
    const adapter = await nav.gpu.requestAdapter();
    return !!adapter;
  } catch (_) {
    return false;
  }
}

function readModelConfig(json) {
  const ae = (json && json.ae) || {};
  const ttl = (json && json.ttl) || {};
  return {
    sampleRate: positiveInt(ae.sample_rate, 44100),
    baseChunkSize: positiveInt(ae.base_chunk_size, 512),
    ccf: positiveInt(ttl.chunk_compress_factor, 6),
    latentDim: positiveInt(ttl.latent_dim, 24),
  };
}

function positiveInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

async function createSessions(modelBytes, provider, id, tracker) {
  const ort = state.ort;
  const created = {};
  const total = MODEL_FILES.length;
  try {
    for (let i = 0; i < total; i++) {
      const f = MODEL_FILES[i];
      postCompileProgress(id, tracker, f.path, i, total);
      let bytes = modelBytes[f.key];
      // 이전 시도에서 버퍼가 분리(detach)됐다면 다시 확보
      if (!bytes || bytes.byteLength === 0) {
        bytes = (await loadBytes(f.path, null, null)).bytes;
        modelBytes[f.key] = bytes;
      }
      created[f.key] = await ort.InferenceSession.create(bytes, {
        executionProviders: [provider],
        graphOptimizationLevel: "all",
      });
    }
    postCompileProgress(id, tracker, MODEL_FILES[total - 1].path, total, total);
    return created;
  } catch (err) {
    await releaseSessionSet(created);
    throw err;
  }
}

/* ───────────────────────── 저메모리(모바일) 초기화 ───────────────────────── */

// 메모리 부족으로 보이는 오류인지 (이 경우 캐시는 멀쩡하므로 지우지 않는다)
function isMemoryError(err) {
  const msg = String((err && (err.message || err.name)) || err || "");
  return /memory|alloc|RangeError|OOM|out of bounds|Aborted\(/i.test(msg);
}

// WASM 세션 생성 실패 처리: 메모리 부족이면 안내, 그 외에는 캐시 손상 가능성 → 모델 캐시 삭제
async function sessionFailure(err) {
  const detail = err && err.message ? err.message : String(err);
  if (isMemoryError(err)) {
    return new Error(`메모리가 부족해 음성 모델을 올리지 못했습니다. 다른 탭과 앱을 닫고 다시 시도하세요. (${detail})`);
  }
  await purgeModelCache();
  return new Error(`TTS 모델 세션을 만들지 못했습니다: ${detail}`);
}

function sessionOptions(provider, lowMemory) {
  const opts = { executionProviders: [provider], graphOptimizationLevel: "all" };
  if (lowMemory && provider === "wasm") {
    // 메모리 아레나/패턴 사전 할당을 끄면 최고 메모리가 줄어든다 (속도는 약간 손해)
    opts.enableCpuMemArena = false;
    opts.enableMemPattern = false;
  }
  return opts;
}

// 큰 모델부터 하나씩: 받기(또는 캐시 읽기) → 세션 생성 → 버퍼 해제
async function createSessionsSequential(provider, id, tracker) {
  const ort = state.ort;
  const order = MODEL_FILES.slice().sort((a, b) => b.size - a.size);
  const created = {};
  try {
    for (let i = 0; i < order.length; i++) {
      const f = order[i];
      let bytes = (await loadBytes(f.path, tracker, null)).bytes;
      postCompileProgress(id, tracker, f.path, i, order.length);
      created[f.key] = await ort.InferenceSession.create(bytes, sessionOptions(provider, true));
      bytes = null; // 다음 모델을 받기 전에 GC가 회수할 수 있게
      await new Promise((r) => setTimeout(r, 0));
    }
    postCompileProgress(id, tracker, order[order.length - 1].path, order.length, order.length);
    return created;
  } catch (err) {
    await releaseSessionSet(created);
    throw err;
  }
}

async function initSequential(id, requested, tracker) {
  const ttsJson = await loadJsonFile(FILE_TTS_JSON.path, tracker, null);
  const indexer = await loadJsonFile(FILE_INDEXER.path, tracker, null);
  if (!Array.isArray(indexer) || indexer.length === 0) {
    await deleteCacheKey(FILE_INDEXER.path);
    throw new Error("unicode_indexer.json 형식이 올바르지 않습니다.");
  }
  state.cfg = readModelConfig(ttsJson);
  state.sampleRate = state.cfg.sampleRate;
  state.indexer = indexer;

  if (requested === "auto" && (await hasWebGPU())) {
    let sessions = null;
    try {
      sessions = await createSessionsSequential("webgpu", id, tracker);
      state.sessions = sessions;
      state.backend = "webgpu";
      await warmUp(id, tracker);
      return { sessions, backend: "webgpu" };
    } catch (err) {
      console.warn("[tts-worker] WebGPU 초기화 실패(저메모리 모드), WASM으로 전환합니다:", err);
      state.sessions = null;
      state.backend = null;
      if (sessions) await releaseSessionSet(sessions);
    }
  }
  try {
    const sessions = await createSessionsSequential("wasm", id, tracker);
    return { sessions, backend: "wasm" };
  } catch (err) {
    throw await sessionFailure(err);
  }
}

function postCompileProgress(id, tracker, file, loaded, total) {
  const overall = tracker ? tracker.overall() : { loaded: 0, total: 0 };
  self.postMessage({
    type: "progress",
    id,
    stage: "compile",
    file,
    loaded,
    total,
    overallLoaded: overall.total,
    overallTotal: overall.total,
  });
}

async function warmUp(id, tracker) {
  let style;
  try {
    style = await getVoiceStyle("M1");
  } catch (err) {
    // 보이스 로딩 실패는 백엔드 문제가 아니므로 워밍업만 생략
    console.warn("[tts-worker] 워밍업 보이스 로딩 실패, 워밍업 생략:", err);
    return;
  }
  postCompileProgress(id, tracker, "warmup", MODEL_FILES.length, MODEL_FILES.length);
  await inferChunk("Hello.", "en", style, 1, 1.05);
}

async function releaseSessionSet(set) {
  if (!set) return;
  for (const key of Object.keys(set)) {
    const s = set[key];
    if (s && typeof s.release === "function") {
      try {
        await s.release();
      } catch (_) {
        // 해제 실패는 무시
      }
    }
  }
}

async function releaseSessions() {
  const s = state.sessions;
  state.sessions = null;
  state.backend = null;
  await releaseSessionSet(s);
}

/* ───────────────────────── 진행률 ───────────────────────── */

function createProgressTracker(id, files) {
  const totals = new Map();
  const loaded = new Map();
  const lastSent = new Map();
  for (const f of files) {
    totals.set(f.path, f.size);
    loaded.set(f.path, 0);
  }
  const overall = () => {
    let l = 0;
    let t = 0;
    for (const [path, total] of totals) {
      const v = loaded.get(path) || 0;
      t += Math.max(total, v);
      l += v;
    }
    return { loaded: l, total: t };
  };
  return {
    setTotal(path, total) {
      if (Number.isFinite(total) && total > 0) totals.set(path, total);
    },
    update(path, value, force) {
      loaded.set(path, value);
      const now = (self.performance && self.performance.now()) || Date.now();
      const last = lastSent.get(path) || 0;
      if (!force && now - last < PROGRESS_INTERVAL_MS) return;
      lastSent.set(path, now);
      const o = overall();
      const total = Math.max(totals.get(path) || 0, value);
      self.postMessage({
        type: "progress",
        id,
        stage: "download",
        file: path,
        loaded: value,
        total,
        overallLoaded: o.loaded,
        overallTotal: o.total,
      });
    },
    overall,
  };
}

/* ───────────────────────── 캐시 / 다운로드 ───────────────────────── */

async function openCache() {
  if (typeof caches === "undefined" || !caches || typeof caches.open !== "function") return null;
  try {
    return await caches.open(CACHE_NAME);
  } catch (err) {
    // 비공개 모드 등에서 실패할 수 있음 → 캐시 없이 진행
    console.warn("[tts-worker] Cache API를 사용할 수 없습니다:", err);
    return null;
  }
}

async function deleteCacheKey(path) {
  const cache = await openCache();
  if (!cache) return;
  try {
    await cache.delete(CACHE_KEY_PREFIX + path);
  } catch (_) {
    // 무시
  }
}

async function purgeModelCache() {
  for (const f of MODEL_FILES) await deleteCacheKey(f.path);
}

function contentTypeFor(path) {
  return path.endsWith(".json") ? "application/json" : "application/octet-stream";
}

/**
 * 파일 바이트를 확보한다 (캐시 → 기본 베이스 → 폴백 베이스).
 * @returns {Promise<{bytes: Uint8Array, fromCache: boolean}>}
 */
async function loadBytes(path, tracker, signal, opts) {
  const options = opts || {};
  const key = CACHE_KEY_PREFIX + path;
  const cache = await openCache();

  if (cache && !options.skipCache) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        const buf = new Uint8Array(await hit.arrayBuffer());
        if (buf.byteLength > 0) {
          if (tracker) {
            tracker.setTotal(path, buf.byteLength);
            tracker.update(path, buf.byteLength, true);
          }
          return { bytes: buf, fromCache: true };
        }
        await cache.delete(key);
      }
    } catch (err) {
      console.warn(`[tts-worker] 캐시 읽기 실패 (${path}):`, err);
    }
  }

  let lastErr = null;
  for (const base of state.modelBases) {
    if (signal && signal.aborted) throw new Error("다운로드가 취소되었습니다.");
    try {
      const bytes = await downloadFile(base + path, path, tracker, signal);
      if (cache) {
        try {
          await cache.put(key, new Response(bytes, {
            headers: {
              "Content-Type": contentTypeFor(path),
              "Content-Length": String(bytes.byteLength),
            },
          }));
        } catch (err) {
          // 저장 공간 부족 등 — 캐시 없이 계속
          console.warn(`[tts-worker] 캐시 저장 실패 (${path}):`, err);
        }
      }
      return { bytes, fromCache: false };
    } catch (err) {
      lastErr = err;
      if (signal && signal.aborted) throw new Error("다운로드가 취소되었습니다.");
      console.warn(`[tts-worker] 다운로드 실패 (${base}${path}):`, err);
      if (tracker) tracker.update(path, 0, true);
    }
  }
  const reason = lastErr && lastErr.message ? lastErr.message : String(lastErr || "알 수 없는 오류");
  throw new Error(`모델 파일을 내려받지 못했습니다 (${path}): ${reason}`);
}

async function downloadFile(url, path, tracker, outerSignal) {
  const ctrl = new AbortController();
  let stalled = false;
  let stallTimer = null;
  const onOuterAbort = () => ctrl.abort();
  if (outerSignal) {
    if (outerSignal.aborted) ctrl.abort();
    else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      ctrl.abort();
    }, STALL_TIMEOUT_MS);
  };

  try {
    armStall();
    const res = await fetch(url, { mode: "cors", credentials: "omit", signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const encoding = res.headers.get("content-encoding");
    const lenHeader = parseInt(res.headers.get("content-length") || "", 10);
    const expected = !encoding && Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : 0;
    if (tracker && expected > 0) tracker.setTotal(path, expected);

    if (!res.body || typeof res.body.getReader !== "function") {
      const all = new Uint8Array(await res.arrayBuffer());
      if (tracker) tracker.update(path, all.byteLength, true);
      return all;
    }

    const reader = res.body.getReader();
    let buffer = new Uint8Array(expected > 0 ? expected : 1 << 20);
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      armStall();
      if (offset + value.byteLength > buffer.length) {
        const grown = new Uint8Array(Math.max(buffer.length * 2, offset + value.byteLength));
        grown.set(buffer.subarray(0, offset));
        buffer = grown;
      }
      buffer.set(value, offset);
      offset += value.byteLength;
      if (tracker) tracker.update(path, offset, false);
    }

    if (expected > 0 && offset < expected) {
      throw new Error(`불완전한 다운로드 (${offset}/${expected} 바이트)`);
    }
    if (offset === 0) throw new Error("빈 응답");
    if (tracker) tracker.update(path, offset, true);
    return offset === buffer.length ? buffer : buffer.slice(0, offset);
  } catch (err) {
    if (stalled) throw new Error(`다운로드가 ${Math.round(STALL_TIMEOUT_MS / 1000)}초 동안 멈췄습니다.`);
    throw err;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
  }
}

async function loadJsonFile(path, tracker, signal) {
  let r = await loadBytes(path, tracker, signal);
  try {
    return JSON.parse(textDecoder.decode(r.bytes));
  } catch (err) {
    if (!r.fromCache) throw new Error(`${path} 파싱 실패: ${err && err.message ? err.message : err}`);
    // 캐시가 손상된 경우 지우고 네트워크에서 다시 받음
    await deleteCacheKey(path);
    r = await loadBytes(path, tracker, signal, { skipCache: true });
    try {
      return JSON.parse(textDecoder.decode(r.bytes));
    } catch (err2) {
      throw new Error(`${path} 파싱 실패: ${err2 && err2.message ? err2.message : err2}`);
    }
  }
}

/* ───────────────────────── clearCache ───────────────────────── */

async function handleClearCache(id) {
  if (typeof caches !== "undefined" && caches && typeof caches.delete === "function") {
    try {
      await caches.delete(CACHE_NAME);
    } catch (err) {
      throw new Error(`모델 캐시를 삭제하지 못했습니다: ${err && err.message ? err.message : err}`);
    }
  }
  self.postMessage({ type: "cleared", id });
}

/* ───────────────────────── 보이스 스타일 ───────────────────────── */

function styleToTensor(obj, name) {
  if (!obj || !Array.isArray(obj.dims) || obj.data === undefined) {
    throw new Error(`보이스 스타일 형식이 올바르지 않습니다 (${name}).`);
  }
  const dims = obj.dims.map((d) => Number(d));
  if (dims.some((d) => !Number.isInteger(d) || d <= 0)) {
    throw new Error(`보이스 스타일 차원이 올바르지 않습니다 (${name}).`);
  }
  if (dims[0] !== 1) throw new Error("단일 화자 스타일만 지원합니다.");
  const flat = Array.isArray(obj.data) ? obj.data.flat(Infinity) : [];
  const expected = dims.reduce((a, b) => a * b, 1);
  if (flat.length !== expected) {
    throw new Error(`보이스 스타일 데이터 길이가 맞지 않습니다 (${name}: ${flat.length}/${expected}).`);
  }
  return new state.ort.Tensor("float32", Float32Array.from(flat), dims);
}

async function getVoiceStyle(voice) {
  const cached = state.voices.get(voice);
  if (cached) return cached;
  const json = await loadJsonFile(`voice_styles/${voice}.json`, null, null);
  const style = {
    ttl: styleToTensor(json && json.style_ttl, "style_ttl"),
    dp: styleToTensor(json && json.style_dp, "style_dp"),
  };
  state.voices.set(voice, style);
  return style;
}

/* ───────────────────────── synth ───────────────────────── */

async function handleSynth(msg) {
  if (!state.sessions || !state.ort || !state.cfg || !state.indexer) {
    throw new Error("TTS 엔진이 아직 준비되지 않았습니다.");
  }
  const text = typeof msg.text === "string" ? msg.text : "";
  const lang = normalizeLang(msg.lang);
  const voice = normalizeVoice(msg.voice);
  const speed = clampNumber(msg.speed, 0.5, 2.0, 1.05);
  const steps = resolveSteps(msg.steps);

  const style = await getVoiceStyle(voice);
  const audio = await synthesizeText(text, lang, style, steps, speed);
  const sampleRate = state.sampleRate;

  self.postMessage(
    { type: "result", id: msg.id, audio, sampleRate, duration: audio.length / sampleRate },
    [audio.buffer],
  );
}

function normalizeLang(lang) {
  let l = typeof lang === "string" ? lang.trim().toLowerCase() : "";
  if (l.includes("-")) l = l.split("-")[0];
  if (l.includes("_")) l = l.split("_")[0];
  if (AVAILABLE_LANGS.includes(l)) return l;
  console.warn(`[tts-worker] 지원하지 않는 언어(${String(lang)}), 'na'로 처리합니다.`);
  return "na";
}

function normalizeVoice(voice) {
  const v = typeof voice === "string" ? voice.trim().toUpperCase() : "";
  if (VOICES.includes(v)) return v;
  console.warn(`[tts-worker] 알 수 없는 보이스(${String(voice)}), M1로 대체합니다.`);
  return "M1";
}

function clampNumber(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function resolveSteps(steps) {
  const n = Number(steps);
  if (steps !== "auto" && steps !== null && steps !== "" && Number.isFinite(n) && n >= 1) {
    return Math.min(64, Math.round(n));
  }
  return state.backend === "webgpu" ? 8 : 5;
}

function makeSilence(sec) {
  return new Float32Array(Math.max(1, Math.round(sec * state.sampleRate)));
}

async function synthesizeText(text, lang, style, steps, speed) {
  const maxLen = lang === "ko" || lang === "ja" ? 120 : 300;
  const pieces = splitForSpeech(text, maxLen);
  const parts = [];
  for (const piece of pieces) {
    const wav = await inferChunk(piece.text, lang, style, steps, speed);
    const trimmed = wav && wav.length > 0 ? trimEdges(wav) : null;
    if (trimmed) parts.push({ wav: trimmed, pause: piece.pause });
  }
  if (parts.length === 0) return makeSilence(EMPTY_SILENCE_SEC);

  // 문장 조각 사이에 끝 부호에 맞는 쉼을 넣어 연결 (말이 느릴수록 쉼도 길게)
  const sr = state.sampleRate;
  const pace = speed > 0 ? speed : 1;
  const gaps = parts.map((p, i) => (i < parts.length - 1 ? Math.round((p.pause / pace) * sr) : 0));
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].wav.length + gaps[i];
  const joined = new Float32Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    joined.set(parts[i].wav, offset);
    offset += parts[i].wav.length + gaps[i];
  }
  return postProcess(joined);
}

/** 조각 앞뒤의 무음을 잘라 쉼 길이를 일정하게 (소리가 없으면 null) */
function trimEdges(wav) {
  const n = wav.length;
  let first = -1;
  for (let i = 0; i < n; i++) {
    if (Math.abs(wav[i]) >= TRIM_THRESHOLD) { first = i; break; }
  }
  if (first < 0) return null;
  let last = first;
  for (let i = n - 1; i >= first; i--) {
    if (Math.abs(wav[i]) >= TRIM_THRESHOLD) { last = i; break; }
  }
  const sr = state.sampleRate;
  const start = Math.max(0, first - Math.round(PART_PAD_START_SEC * sr));
  const end = Math.min(n, last + 1 + Math.round(PART_PAD_END_SEC * sr));
  return wav.slice(start, end);
}

/** 앞뒤 무음 트리밍 + 피크 정규화 */
function postProcess(wav) {
  const n = wav.length;
  let first = -1;
  for (let i = 0; i < n; i++) {
    if (Math.abs(wav[i]) >= TRIM_THRESHOLD) {
      first = i;
      break;
    }
  }
  if (first < 0) return makeSilence(EMPTY_SILENCE_SEC);
  let last = first;
  for (let i = n - 1; i >= first; i--) {
    if (Math.abs(wav[i]) >= TRIM_THRESHOLD) {
      last = i;
      break;
    }
  }
  const pad = Math.round(TRIM_PAD_SEC * state.sampleRate);
  const start = Math.max(0, first - pad);
  const end = Math.min(n, last + 1 + pad);
  const out = wav.slice(start, end);

  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  if (peak > 0.99) {
    const gain = 0.95 / peak;
    for (let i = 0; i < out.length; i++) out[i] *= gain;
  }
  return out;
}

function pickOutput(outputs, name) {
  if (!outputs) throw new Error(`모델 출력이 없습니다 (${name}).`);
  if (outputs[name]) return outputs[name];
  const keys = Object.keys(outputs);
  if (keys.length > 0 && outputs[keys[0]]) return outputs[keys[0]];
  throw new Error(`모델 출력이 없습니다 (${name}).`);
}

/** 전처리된 텍스트 → 토큰 id (id < 0 또는 미정의 문자는 제거) */
function textToIds(text) {
  const indexer = state.indexer;
  const out = new BigInt64Array(text.length);
  let n = 0;
  for (let j = 0; j < text.length; j++) {
    const cp = text.codePointAt(j);
    const id = cp < indexer.length ? indexer[cp] : -1;
    if (typeof id === "number" && Number.isFinite(id) && id >= 0) {
      out[n++] = BigInt(id);
    }
  }
  return out.slice(0, n);
}

function gaussianNoise(size) {
  const out = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    // Box–Muller 변환 (공식 구현과 동일하게 u1 ≥ 1e-4)
    const u1 = Math.max(0.0001, Math.random());
    const u2 = Math.random();
    out[i] = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }
  return out;
}

/** 텍스트 청크 하나를 추론해 파형(Float32Array)을 돌려준다. 합성할 내용이 없으면 null. */
async function inferChunk(chunk, lang, style, steps, speed) {
  const ort = state.ort;
  const sessions = state.sessions;
  const cfg = state.cfg;
  if (!ort || !sessions || !cfg) throw new Error("TTS 엔진이 아직 준비되지 않았습니다.");

  const processed = preprocessText(chunk, lang);
  const ids = textToIds(processed);
  const L = ids.length;
  if (L === 0) return null;

  const textIds = new ort.Tensor("int64", ids, [1, L]);
  const textMask = new ort.Tensor("float32", new Float32Array(L).fill(1), [1, 1, L]);

  // 길이 예측
  const dpOut = await sessions.dp.run({ text_ids: textIds, style_dp: style.dp, text_mask: textMask });
  let duration = Number(pickOutput(dpOut, "duration").data[0]) / speed;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  duration = Math.min(duration, MAX_CHUNK_DURATION_SEC);

  // 텍스트 인코딩
  const encOut = await sessions.enc.run({ text_ids: textIds, style_ttl: style.ttl, text_mask: textMask });
  const textEmb = pickOutput(encOut, "text_emb");

  // 잠재 노이즈 샘플링
  const sr = state.sampleRate;
  const wavLen = Math.floor(duration * sr);
  const chunkSize = cfg.baseChunkSize * cfg.ccf;
  const latentLen = Math.max(1, Math.floor((wavLen + chunkSize - 1) / chunkSize));
  const latentDim = cfg.latentDim * cfg.ccf;

  let xt = gaussianNoise(latentDim * latentLen);
  const latentMask = new ort.Tensor("float32", new Float32Array(latentLen).fill(1), [1, 1, latentLen]);
  const totalStep = new ort.Tensor("float32", new Float32Array([steps]), [1]);

  // 디노이징 루프
  for (let step = 0; step < steps; step++) {
    const veOut = await sessions.ve.run({
      noisy_latent: new ort.Tensor("float32", xt, [1, latentDim, latentLen]),
      text_emb: textEmb,
      style_ttl: style.ttl,
      latent_mask: latentMask,
      text_mask: textMask,
      current_step: new ort.Tensor("float32", new Float32Array([step]), [1]),
      total_step: totalStep,
    });
    const den = pickOutput(veOut, "denoised_latent").data;
    xt = den instanceof Float32Array ? den : Float32Array.from(den);
    if (xt.length !== latentDim * latentLen) {
      throw new Error("vector_estimator 출력 크기가 예상과 다릅니다.");
    }
  }

  // 보코더
  const vocOut = await sessions.voc.run({
    latent: new ort.Tensor("float32", xt, [1, latentDim, latentLen]),
  });
  const wavData = pickOutput(vocOut, "wav_tts").data;
  const n = Math.min(wavData.length, Math.floor(sr * duration));
  if (n <= 0) return null;
  return wavData instanceof Float32Array ? wavData.slice(0, n) : Float32Array.from(wavData.slice(0, n));
}

/* ───────────────────────── 텍스트 전처리 (공식 helper.js 포팅) ───────────────────────── */

function preprocessText(text, lang) {
  text = String(text).normalize("NFKD");

  // 이모지 제거
  const emojiPattern = /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]+/gu;
  text = text.replace(emojiPattern, "");

  // 대시/따옴표/기호 치환
  const replacements = {
    "–": "-",
    "‑": "-",
    "—": "-",
    "_": " ",
    "\u201C": '"',
    "\u201D": '"',
    "\u2018": "'",
    "\u2019": "'",
    "´": "'",
    "`": "'",
    "[": " ",
    "]": " ",
    "|": " ",
    "/": " ",
    "#": " ",
    "→": " ",
    "←": " ",
  };
  for (const [k, v] of Object.entries(replacements)) {
    text = text.replaceAll(k, v);
  }

  // 특수 기호 제거
  text = text.replace(/[♥☆♡©\\]/g, "");

  // 알려진 표현 치환
  const exprReplacements = {
    "@": " at ",
    "e.g.,": "for example, ",
    "i.e.,": "that is, ",
  };
  for (const [k, v] of Object.entries(exprReplacements)) {
    text = text.replaceAll(k, v);
  }

  // 구두점 앞 공백 제거
  text = text.replace(/ ,/g, ",");
  text = text.replace(/ \./g, ".");
  text = text.replace(/ !/g, "!");
  text = text.replace(/ \?/g, "?");
  text = text.replace(/ ;/g, ";");
  text = text.replace(/ :/g, ":");
  text = text.replace(/ '/g, "'");

  // 중복 따옴표 제거
  while (text.includes('""')) {
    text = text.replace('""', '"');
  }
  while (text.includes("''")) {
    text = text.replace("''", "'");
  }
  while (text.includes("``")) {
    text = text.replace("``", "`");
  }

  // 공백 정리
  text = text.replace(/\s+/g, " ").trim();

  // 끝에 구두점·따옴표·닫는 괄호가 없으면 마침표 추가
  if (!/[.!?;:,'\"')\]}…。」』】〉》›»]$/.test(text)) {
    text += ".";
  }

  if (!AVAILABLE_LANGS.includes(lang)) {
    throw new Error(`지원하지 않는 언어입니다: ${lang}`);
  }

  return `<${lang}>${text}</${lang}>`;
}

/* ───────────────────────── 끊어읽기용 문장 분할 ───────────────────────── */

// 문장 경계: 끝 부호(. ! ? …) + 공백 (흔한 영어 약어·단일 대문자 약어 제외, 공식 helper.js 정규식 기반),
// 일본어·중국어식 끝 부호(。！？)는 공백 없이도 경계
const SENTENCE_SPLIT_RE = /(?<!Mr\.|Mrs\.|Ms\.|Dr\.|Prof\.|Sr\.|Jr\.|Ph\.D\.|etc\.|e\.g\.|i\.e\.|vs\.|Inc\.|Ltd\.|Co\.|Corp\.|St\.|Ave\.|Blvd\.)(?<!\b[A-Z]\.)(?<=[.!?…])\s+|(?<=[。！？])\s*/;
const EXPR_TAG_RE = /<\s*(laugh|sigh|breath)\s*\/?\s*>/gi;

/** 문장의 실제 글자 수(공백·부호·표현 태그 제외) */
function sentenceCore(s) {
  return s.replace(EXPR_TAG_RE, "").replace(/[\s.,!?…~·'"“”‘’。、，！？:;-]/g, "").length;
}

/** 끝 부호로 쉼 길이 결정 */
function pauseAfter(s) {
  const t = s.replace(EXPR_TAG_RE, "").trim();
  if (/(…|\.\.\.)["'”’」』]*$/.test(t)) return PAUSE_ELLIPSIS_SEC;
  if (/[?？]["'”’」』]*$/.test(t)) return PAUSE_QUESTION_SEC;
  if (/[!！]["'”’」』]*$/.test(t)) return PAUSE_EXCLAIM_SEC;
  if (/[.。]["'”’」』]*$/.test(t)) return PAUSE_SENTENCE_SEC;
  return PAUSE_SPLIT_SEC;
}

/** 너무 긴 문장을 쉼표 → 공백 순으로 maxLen 이하 조각으로 나눈다 */
function splitLong(sentence, maxLen) {
  if (sentence.length <= maxLen) return [sentence];
  const out = [];
  let rest = sentence;
  while (rest.length > maxLen) {
    const window = rest.slice(0, maxLen);
    let cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("， "), window.lastIndexOf("、"));
    if (cut < maxLen * 0.4) cut = window.lastIndexOf(" ");
    if (cut < maxLen * 0.4) cut = maxLen - 1;
    out.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

/**
 * 대사 → 합성 조각 목록 [{ text, pause }]. 문장마다 한 조각(아주 짧은 문장은 이웃과 합침),
 * 긴 문장은 쉼표에서 나눔. pause = 그 조각 뒤에 넣을 쉼(초).
 */
function splitForSpeech(text, maxLen) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const raw = clean.split(SENTENCE_SPLIT_RE).map((s) => (s || "").trim()).filter(Boolean);

  // 아주 짧은 문장("네." "아." 태그만 있는 조각)은 다음 문장과 합친다 (마지막이면 앞 문장에 붙임)
  const merged = [];
  let carry = "";
  for (const s of raw) {
    const cur = carry ? `${carry} ${s}` : s;
    if (sentenceCore(cur) < MIN_SENTENCE_CORE) {
      carry = cur;
      continue;
    }
    merged.push(cur);
    carry = "";
  }
  if (carry) {
    if (merged.length) merged[merged.length - 1] = `${merged[merged.length - 1]} ${carry}`;
    else merged.push(carry);
  }

  const pieces = [];
  for (const sentence of merged) {
    for (const part of splitLong(sentence, maxLen)) pieces.push({ text: part, pause: pauseAfter(part) });
  }
  return pieces;
}
