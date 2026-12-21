/**
 * TTSManager — Supertonic 3 ONNX 추론 워커(tts-worker.js) 래퍼.
 *
 * - module worker 1개를 소유하며, 모델 프리로딩(init)과 합성 요청(synth)을 중계한다.
 * - 합성 요청은 FIFO 큐에 쌓고 워커에는 "한 번에 하나씩"만 전송한다.
 *   (아직 워커로 보내지 않은 작업은 cancelPending()으로 취소 가능)
 * - init() 전에 들어온 synthesize()는 init 완료 후 순서대로 처리된다.
 *
 * 이벤트:
 *   "progress" detail { stage, file, loaded, total, overallLoaded, overallTotal, percent }
 *   "ready"    detail { backend, sampleRate }
 *   "error"    detail { message }   — 초기화 실패/워커 치명 오류(개별 합성 실패는 Promise reject로 전달)
 */

const VALID_VOICES = new Set(["M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5"]);
const DEFAULT_VOICE = "M1";
const DEFAULT_LANG = "ko";
const DEFAULT_SPEED = 1.05;
const MIN_SPEED = 0.5;
const MAX_SPEED = 2.0;
const AUTO_STEPS_WEBGPU = 8;
const AUTO_STEPS_WASM = 5;
const AUTO_STEPS_MOBILE = 5; // 모바일은 백엔드와 상관없이 가볍게 (발열·배터리)
const MIN_STEPS = 1;
const MAX_STEPS = 50;

// 모델 캐시 위치 — tts-worker.js의 CACHE_NAME / CACHE_KEY_PREFIX / 파일 목록과 같아야 한다
const MODEL_CACHE_NAME = "onair-supertonic3-3cadd1e";
const MODEL_CACHE_PREFIX = "https://cache.onair-desk/supertonic3/3cadd1e/";
const MODEL_CACHE_FILES = [
  "onnx/tts.json",
  "onnx/unicode_indexer.json",
  "onnx/duration_predictor.onnx",
  "onnx/text_encoder.onnx",
  "onnx/vector_estimator.onnx",
  "onnx/vocoder.onnx",
];

/** 지정한 name을 가진 Error 생성 */
function makeError(name, message) {
  const err = new Error(message);
  err.name = name;
  return err;
}

/** 취소 오류 (err.name = "CancelledError") */
function cancelledError() {
  return makeError("CancelledError", "합성 작업이 취소되었습니다.");
}

/** 종료 오류 */
function disposedError() {
  return makeError("DisposedError", "TTS 엔진이 종료되었습니다.");
}

export class TTSManager extends EventTarget {
  constructor({ workerUrl = new URL("./tts-worker.js", import.meta.url) } = {}) {
    super();
    this._workerUrl = workerUrl;
    this._worker = null;

    this._nextId = 1;
    /** @type {Map<number, {kind: "init"|"synth"|"clear", resolve: Function, reject: Function, job?: object}>} */
    this._pending = new Map();

    /** 아직 워커로 보내지 않은 합성 작업 (FIFO) */
    this._queue = [];
    /** 워커에서 처리 중인 합성 작업 (최대 1개) */
    this._current = null;
    /** true면 새 작업을 워커로 보내지 않고 기다린다 (화면이 숨겨진 모바일) */
    this._held = false;

    this._initPromise = null;
    this._initOptions = null; // 워커 재시작 시 자동 재초기화를 위한 마지막 init 옵션
    this._ready = false;
    this._backend = null;
    this._sampleRate = null;
    this._disposed = false;
  }

  // ───────────────────────── 공개 상태 ─────────────────────────

  /** 모델 로딩 완료 여부 */
  get ready() {
    return this._ready;
  }

  /** "webgpu" | "wasm" | null(준비 전) */
  get backend() {
    return this._backend;
  }

  /** 출력 샘플레이트(준비 전 null) */
  get sampleRate() {
    return this._sampleRate;
  }

  /** 대기 중 작업 수 + 처리 중 작업(0 또는 1) */
  get queueLength() {
    return this._queue.length + (this._current ? 1 : 0);
  }

  // ───────────────────────── 공개 API ─────────────────────────

  /**
   * 워커를 만들고 모델을 프리로딩한다. 중복 호출 시 같은 Promise를 반환한다.
   * 실패하면 다음 호출에서 다시 시도할 수 있다.
   * @returns {Promise<{backend: string, sampleRate: number}>}
   */
  init({ backend = "auto", lowMemory = false, mobile = false } = {}) {
    if (this._disposed) return Promise.reject(disposedError());
    if (this._initPromise) return this._initPromise;

    const normalizedBackend = backend === "wasm" ? "wasm" : "auto";
    this._initOptions = { backend: normalizedBackend, lowMemory: lowMemory === true, mobile: mobile === true };

    let worker;
    try {
      worker = this._ensureWorker();
    } catch (err) {
      const message = `TTS 워커를 시작할 수 없습니다: ${err && err.message ? err.message : String(err)}`;
      this._emitError(message);
      const failure = makeError("TTSInitError", message);
      this._rejectQueue(failure);
      return Promise.reject(failure);
    }

    const id = this._nextId++;
    const promise = new Promise((resolve, reject) => {
      this._pending.set(id, { kind: "init", resolve, reject });
    });
    this._initPromise = promise;

    try {
      worker.postMessage({
        type: "init",
        id,
        config: { backend: normalizedBackend, lowMemory: this._initOptions.lowMemory },
      });
    } catch (err) {
      const entry = this._pending.get(id);
      this._pending.delete(id);
      this._initPromise = null;
      const message = `TTS 초기화 요청 전송 실패: ${err && err.message ? err.message : String(err)}`;
      const failure = makeError("TTSInitError", message);
      if (entry) entry.reject(failure);
      this._rejectQueue(failure);
      this._emitError(message);
    }

    return promise;
  }

  /**
   * 텍스트를 음성으로 합성한다. 요청 순서대로(FIFO) 처리된다.
   * @returns {Promise<{audio: Float32Array, sampleRate: number, duration: number}>}
   */
  synthesize(text, { voice, lang, speed = DEFAULT_SPEED, steps = "auto" } = {}) {
    if (this._disposed) return Promise.reject(disposedError());

    const cleanText = typeof text === "string" ? text.trim() : "";
    if (!cleanText) {
      return Promise.reject(makeError("TTSInputError", "합성할 텍스트가 비어 있습니다."));
    }

    const job = {
      id: null,
      text: cleanText,
      voice: VALID_VOICES.has(voice) ? voice : DEFAULT_VOICE,
      lang: typeof lang === "string" && lang.trim() ? lang.trim() : DEFAULT_LANG,
      speed: this._normalizeSpeed(speed),
      steps, // "auto"는 전송 시점에 백엔드 기준으로 해석
      resolve: null,
      reject: null,
    };

    const promise = new Promise((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
    });

    this._queue.push(job);

    // 워커가 비정상 종료된 뒤라면 마지막 옵션으로 자동 재초기화
    if (!this._ready && !this._initPromise && this._initOptions) {
      this.init(this._initOptions).catch(() => {
        /* 오류는 error 이벤트와 큐 reject로 전달됨 */
      });
    }

    this._pump();
    return promise;
  }

  /** 아직 워커로 보내지 않은 합성 작업을 모두 취소(reject, err.name = "CancelledError") */
  cancelPending() {
    if (this._queue.length === 0) return;
    const jobs = this._queue;
    this._queue = [];
    for (const job of jobs) {
      try {
        job.reject(cancelledError());
      } catch {
        /* 무시 */
      }
    }
  }

  /**
   * true면 아직 워커로 보내지 않은 합성 작업을 보내지 않고 기다린다(처리 중인 1개는 그대로 끝남),
   * false면 다시 보낸다. 화면이 숨겨진 모바일에서 백그라운드 GPU 작업이 실패하지 않게 쓴다.
   */
  holdDispatch(on) {
    this._held = !!on;
    if (!this._held) this._pump();
  }

  /**
   * 모델 파일이 브라우저 캐시에 모두 있는지 확인한다 (네트워크·워커 없이 메인 스레드에서).
   * @returns {Promise<{supported: boolean, complete: boolean, cachedFiles: number, totalFiles: number}>}
   */
  async checkModelCache() {
    const totalFiles = MODEL_CACHE_FILES.length;
    if (typeof caches === "undefined" || !caches || typeof caches.open !== "function") {
      return { supported: false, complete: false, cachedFiles: 0, totalFiles };
    }
    try {
      if (typeof caches.has === "function" && !(await caches.has(MODEL_CACHE_NAME))) {
        return { supported: true, complete: false, cachedFiles: 0, totalFiles };
      }
      const cache = await caches.open(MODEL_CACHE_NAME);
      let cachedFiles = 0;
      for (const p of MODEL_CACHE_FILES) {
        if (await cache.match(MODEL_CACHE_PREFIX + p)) cachedFiles += 1;
      }
      return { supported: true, complete: cachedFiles === totalFiles, cachedFiles, totalFiles };
    } catch {
      return { supported: false, complete: false, cachedFiles: 0, totalFiles };
    }
  }

  /** 모델 캐시(Cache API)를 삭제한다. */
  clearCache() {
    if (this._disposed) return Promise.reject(disposedError());

    let worker;
    try {
      worker = this._ensureWorker();
    } catch (err) {
      return Promise.reject(
        makeError("TTSError", `TTS 워커를 시작할 수 없습니다: ${err && err.message ? err.message : String(err)}`)
      );
    }

    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { kind: "clear", resolve: () => resolve(), reject });
      try {
        worker.postMessage({ type: "clearCache", id });
      } catch (err) {
        this._pending.delete(id);
        reject(makeError("TTSError", `캐시 삭제 요청 전송 실패: ${err && err.message ? err.message : String(err)}`));
      }
    });
  }

  /** 워커 종료 및 모든 대기 작업 reject */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const err = disposedError();
    this._teardownWorker(err);
    this._initOptions = null;
  }

  // ───────────────────────── 내부 구현 ─────────────────────────

  /** 워커가 없으면 생성하고 핸들러를 연결한다. */
  _ensureWorker() {
    if (this._worker) return this._worker;
    if (typeof Worker === "undefined") {
      throw new Error("이 브라우저는 Web Worker를 지원하지 않습니다.");
    }
    const worker = new Worker(this._workerUrl, { type: "module" });
    worker.onmessage = (event) => this._handleMessage(event.data);
    worker.onerror = (event) => {
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      const detail = event && event.message ? event.message : "알 수 없는 워커 오류";
      this._handleFatal(`TTS 워커 오류: ${detail}`);
    };
    worker.onmessageerror = () => {
      this._handleFatal("TTS 워커 메시지를 해석할 수 없습니다.");
    };
    this._worker = worker;
    return worker;
  }

  /** 워커 메시지 처리 */
  _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const { type, id } = msg;
    const entry = id != null ? this._pending.get(id) : undefined;

    switch (type) {
      case "progress": {
        const overallLoaded = Number(msg.overallLoaded) || 0;
        const overallTotal = Number(msg.overallTotal) || 0;
        let percent = overallTotal > 0 ? (overallLoaded / overallTotal) * 100 : 0;
        if (msg.stage === "compile" && percent < 100 && overallTotal > 0 && overallLoaded >= overallTotal) {
          percent = 100;
        }
        percent = Math.max(0, Math.min(100, percent));
        this.dispatchEvent(
          new CustomEvent("progress", {
            detail: {
              stage: msg.stage === "compile" ? "compile" : "download",
              file: typeof msg.file === "string" ? msg.file : "",
              loaded: Number(msg.loaded) || 0,
              total: Number(msg.total) || 0,
              overallLoaded,
              overallTotal,
              percent,
            },
          })
        );
        return;
      }

      case "ready": {
        this._ready = true;
        this._backend = msg.backend === "webgpu" ? "webgpu" : "wasm";
        this._sampleRate = Number(msg.sampleRate) > 0 ? Number(msg.sampleRate) : 44100;
        if (entry) {
          this._pending.delete(id);
          entry.resolve({ backend: this._backend, sampleRate: this._sampleRate });
        }
        this.dispatchEvent(
          new CustomEvent("ready", { detail: { backend: this._backend, sampleRate: this._sampleRate } })
        );
        this._pump();
        return;
      }

      case "result": {
        if (!entry) return;
        this._pending.delete(id);
        const job = entry.job;
        if (job && this._current === job) this._current = null;

        let audio = msg.audio;
        if (audio instanceof ArrayBuffer) audio = new Float32Array(audio);
        if (!(audio instanceof Float32Array)) {
          entry.reject(makeError("TTSError", "TTS 결과 오디오 형식이 올바르지 않습니다."));
        } else {
          const sampleRate = Number(msg.sampleRate) > 0 ? Number(msg.sampleRate) : this._sampleRate || 44100;
          const duration = Number.isFinite(msg.duration) && msg.duration >= 0 ? msg.duration : audio.length / sampleRate;
          entry.resolve({ audio, sampleRate, duration });
        }
        this._pump();
        return;
      }

      case "cleared": {
        if (!entry) return;
        this._pending.delete(id);
        entry.resolve();
        return;
      }

      case "error": {
        const message = typeof msg.message === "string" && msg.message ? msg.message : "TTS 처리 중 오류가 발생했습니다.";
        if (!entry) {
          // 요청과 연결되지 않은 오류
          this._emitError(message);
          return;
        }
        this._pending.delete(id);

        if (entry.kind === "init") {
          this._initPromise = null;
          this._ready = false;
          const failure = makeError("TTSInitError", message);
          entry.reject(failure);
          // 초기화가 실패하면 대기 중 합성은 처리될 수 없으므로 함께 실패 처리
          this._rejectQueue(failure);
          this._emitError(message);
          return;
        }

        if (entry.kind === "synth") {
          const job = entry.job;
          if (job && this._current === job) this._current = null;
          entry.reject(makeError("TTSError", message));
          this._pump();
          return;
        }

        entry.reject(makeError("TTSError", message));
        return;
      }

      default:
        return;
    }
  }

  /** 대기 중 합성 작업을 하나 꺼내 워커로 전송 (한 번에 하나씩) */
  _pump() {
    if (this._disposed || this._held || this._current || !this._ready || !this._worker) return;

    while (this._queue.length > 0 && !this._current) {
      const job = this._queue.shift();
      const id = this._nextId++;
      job.id = id;
      this._current = job;
      this._pending.set(id, { kind: "synth", resolve: job.resolve, reject: job.reject, job });

      try {
        this._worker.postMessage({
          type: "synth",
          id,
          text: job.text,
          lang: job.lang,
          voice: job.voice,
          speed: job.speed,
          steps: this._resolveSteps(job.steps),
        });
      } catch (err) {
        // 전송 실패 시 해당 작업만 실패 처리하고 다음 작업으로 진행
        this._pending.delete(id);
        this._current = null;
        job.reject(
          makeError("TTSError", `합성 요청 전송 실패: ${err && err.message ? err.message : String(err)}`)
        );
      }
    }
  }

  /** "auto" → 모바일 5, 그 외 WebGPU 8 / WASM 5. 숫자(문자열 포함)는 정수로 보정 */
  _resolveSteps(steps) {
    const mobile = !!(this._initOptions && this._initOptions.mobile);
    const auto = mobile ? AUTO_STEPS_MOBILE : this._backend === "webgpu" ? AUTO_STEPS_WEBGPU : AUTO_STEPS_WASM;
    if (steps === "auto" || steps == null || steps === "") return auto;
    const n = Math.round(Number(steps));
    if (!Number.isFinite(n) || n < MIN_STEPS || n > MAX_STEPS) return auto;
    return n;
  }

  /** 속도 보정 */
  _normalizeSpeed(speed) {
    const n = Number(speed);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_SPEED;
    return Math.max(MIN_SPEED, Math.min(MAX_SPEED, n));
  }

  /** 큐(미전송 작업) 전부 reject */
  _rejectQueue(err) {
    if (this._queue.length === 0) return;
    const jobs = this._queue;
    this._queue = [];
    for (const job of jobs) {
      try {
        job.reject(err);
      } catch {
        /* 무시 */
      }
    }
  }

  /** 워커 치명 오류: 모든 작업 실패 처리 후 워커 재생성 가능 상태로 되돌림 */
  _handleFatal(message) {
    const err = makeError("TTSError", message);
    this._teardownWorker(err);
    this._emitError(message);
  }

  /** 워커 종료 + 상태 초기화 + 모든 대기 작업 reject */
  _teardownWorker(err) {
    if (this._worker) {
      try {
        this._worker.onmessage = null;
        this._worker.onerror = null;
        this._worker.onmessageerror = null;
        this._worker.terminate();
      } catch {
        /* 무시 */
      }
      this._worker = null;
    }

    const entries = Array.from(this._pending.values());
    this._pending.clear();
    for (const entry of entries) {
      try {
        entry.reject(err);
      } catch {
        /* 무시 */
      }
    }

    this._current = null;
    this._rejectQueue(err);

    this._initPromise = null;
    this._ready = false;
    this._backend = null;
    this._sampleRate = null;
  }

  /** "error" 이벤트 발생 */
  _emitError(message) {
    this.dispatchEvent(new CustomEvent("error", { detail: { message } }));
  }
}

export default TTSManager;
