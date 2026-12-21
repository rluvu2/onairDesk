// 오디오 엔진 — Web Audio API 기반 재생 큐, 화자별 패닝, 화자 교대 오버랩, WAV 내보내기
// 신호 흐름: source → gain → panner → analyser → master gain → compressor → destination
// 광고(speakerIndex -1)는 센터에 고정된 AUX 채널로 라우팅한다.
// file 출력(모바일): 같은 체인으로 약 1분씩 오프라인 렌더해 22.05kHz WAV 파일로 이어 붙이고,
// 숨은 <audio src=blob>로 재생한다 — 화면이 꺼져도 운영체제가 일반 오디오 파일처럼 계속 재생한다.

export const DEFAULT_PANS = {
  1: [0],
  2: [-0.35, 0.35],
  3: [-0.5, 0, 0.5],
  4: [-0.6, -0.2, 0.2, 0.6],
  5: [-0.6, -0.3, 0, 0.3, 0.6],
  6: [-0.65, -0.39, -0.13, 0.13, 0.39, 0.65],
};

// ---- 타이밍 상수 ----
const TURN_GAP = 0.45;          // 줄 사이 기본 간격(초) — 사람이 말을 받는 호흡 (화자 교대면 overlap만큼 당김)
const START_LEAD = 0.08;        // 큐가 비어 있을 때 첫 클립 시작 여유(초)
const MIN_LEAD = 0.06;          // 예약 시 현재 시각 대비 최소 여유(초)
const TICK_MS = 40;             // linestart/lineend 판정 틱 간격(ms)
const DEFAULT_OVERLAP_MS = 120; // 화자 교대 겹침 기본값(ms)
const MAX_OVERLAP_MS = 1000;    // 겹침 상한(안전장치)

// ---- 내보내기 상수 ----
const EXPORT_RATE = 44100;
const EXPORT_LEAD_IN = 0.3;
const EXPORT_TAIL = 0.6;
const EXPORT_BLOCK_SEC = 60;                // 이만큼 모일 때마다 블록으로 렌더 (메모리는 블록 몇 개 분량만 사용)
const WAV_MAX_DATA_BYTES = 0xffffffff - 36; // RIFF 크기 한도 ≈ 4GB (스테레오 16bit 44.1kHz로 약 6시간 45분)
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

// ---- 파일 재생(file 출력, 모바일) 상수 ----
const FILE_RATE = 22050;                    // 파일 샘플레이트 (44.1kHz로 렌더한 뒤 1/2 데시메이션)
const FILE_BLOCK_SEC = 60;                  // 이만큼 모이면 블록으로 렌더
const FILE_MAX_BLOCK_SEC = 120;             // 한 번에 렌더할 최대 길이 (넘으면 나눔)
const FILE_LOW_WATER_SEC = 25;              // 재생 위치보다 앞선 렌더 분량이 이보다 적으면 바로 렌더
const FILE_SWAP_REMAIN_SEC = 40;            // 재생 중인 파일의 남은 길이가 이보다 적으면 새 파일로 교체
const FILE_SWAP_GROW_SEC = 120;             // 새 파일이 이만큼 길어지면 교체
const FILE_SWAP_GAP_SEC = 0.12;             // 화면이 보일 때는 줄 사이 무음이 이만큼 남았을 때만 교체
const FILE_LOAD_TIMEOUT_MS = 15000;
const FILE_MAX_OVERLAP_SEC = TURN_GAP - 0.04; // 파일 타임라인에서는 줄이 겹치지 않게 (블록을 무음에서 끊기 위해)
const FILE_HALF_BAND_TAPS = 63;             // 데시메이션 하프밴드 FIR 길이 (블랙먼 창)
const ENV_RATE = 20;                        // 클립 레벨 포락선: 초당 값 수 (50ms RMS)

// ---- 마스터 체인 설정 ----
const MASTER_GAIN = 0.9;
const LEVEL_FLOOR_DB = -60;
const LEVEL_DECAY = 0.85;
const ENV_ANALYSER_SCALE = 0.7;             // 포락선을 실시간 분석기(팬 뒤 모노 다운믹스) 수준에 맞추는 배율

const AUX_INDEX = -1;

/** 방송용 완만한 컴프레서 설정 */
function applyCompressorSettings(comp) {
  try {
    comp.threshold.value = -18;
    comp.knee.value = 12;
    comp.ratio.value = 3;
    comp.attack.value = 0.01;
    comp.release.value = 0.25;
  } catch (_) {
    // 일부 구현에서 파라미터 설정 실패 시 기본값 사용
  }
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function toFiniteNumber(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 인원 수에 대한 기본 팬 배열 (DEFAULT_PANS에 없으면 균등 분산) */
function defaultPansFor(count) {
  if (DEFAULT_PANS[count]) return DEFAULT_PANS[count].slice();
  if (count <= 1) return [0];
  const spread = 0.7;
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(-spread + (2 * spread * i) / (count - 1));
  }
  return out;
}

/** 다양한 입력을 Float32Array로 정규화 */
function toFloat32(audio) {
  if (audio instanceof Float32Array) return audio;
  if (audio instanceof ArrayBuffer) return new Float32Array(audio);
  if (ArrayBuffer.isView(audio)) {
    const out = new Float32Array(audio.length);
    for (let i = 0; i < audio.length; i++) out[i] = Number(audio[i]) || 0;
    return out;
  }
  if (Array.isArray(audio)) return Float32Array.from(audio, (x) => Number(x) || 0);
  throw new TypeError("오디오 데이터 형식이 올바르지 않습니다.");
}

function validateSampleRate(sr) {
  const n = Number(sr);
  if (!Number.isFinite(n) || n < 3000 || n > 384000) {
    throw new RangeError(`지원하지 않는 샘플레이트입니다: ${sr}`);
  }
  return n;
}

/** 모노 AudioBuffer 생성 (클립 고유 샘플레이트 유지 — 재생 시 컨텍스트가 자동 리샘플링) */
function createMonoBuffer(ctx, audio, sampleRate) {
  const len = Math.max(1, audio.length);
  const buffer = ctx.createBuffer(1, len, sampleRate);
  if (audio.length > 0) {
    if (typeof buffer.copyToChannel === "function") {
      buffer.copyToChannel(audio, 0, 0);
    } else {
      buffer.getChannelData(0).set(audio);
    }
  }
  return buffer;
}

/** 스테레오 패너 생성 (StereoPannerNode 미지원 시 통과 노드) */
function createPanner(ctx, pan) {
  if (typeof ctx.createStereoPanner === "function") {
    const p = ctx.createStereoPanner();
    p.pan.value = clamp(pan, -1, 1);
    return { node: p, isStereo: true };
  }
  const g = ctx.createGain();
  return { node: g, isStereo: false };
}

/**
 * 예약 규칙(실시간/내보내기 공통):
 * 다음 시작 = 이전 끝 + turnGap - (화자 교대면 overlap), 이전 시작보다 앞서지 않음
 */
function computeNextStart(prev, speakerIndex, overlapSec) {
  const change = prev.speakerIndex !== speakerIndex;
  let start = prev.endTime + TURN_GAP - (change ? overlapSec : 0);
  if (start < prev.startTime) start = prev.startTime;
  return start;
}

/** 16bit PCM WAV 헤더 (44바이트, 기본 스테레오) */
function wavHeader(dataBytes, sampleRate, numCh = 2) {
  const bytesPerSample = 2;
  const blockAlign = numCh * bytesPerSample;
  const buf = new ArrayBuffer(44);
  const dv = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  dv.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  dv.setUint32(16, 16, true);          // fmt 청크 크기
  dv.setUint16(20, 1, true);           // PCM
  dv.setUint16(22, numCh, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * blockAlign, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, bytesPerSample * 8, true);
  writeStr(36, "data");
  dv.setUint32(40, dataBytes, true);
  return buf;
}

/** -1..1 실수 → 16bit 정수 (넘치면 자름) */
function toInt16(x) {
  const s = x > 1 ? 1 : x < -1 ? -1 : x || 0;
  return s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
}

/** 렌더된 블록(AudioBuffer) → 16bit PCM 스테레오 인터리브(리틀 엔디언) ArrayBuffer */
function pcm16Interleaved(audioBuffer) {
  const frames = audioBuffer.length;
  const left = audioBuffer.getChannelData(0);
  const right = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : left;
  const out = new ArrayBuffer(frames * 4);
  const conv = toInt16;
  if (LITTLE_ENDIAN) {
    const pcm = new Int16Array(out);
    for (let i = 0, j = 0; i < frames; i++, j += 2) {
      pcm[j] = conv(left[i]);
      pcm[j + 1] = conv(right[i]);
    }
  } else {
    const dv = new DataView(out);
    for (let i = 0, off = 0; i < frames; i++, off += 4) {
      dv.setInt16(off, conv(left[i]), true);
      dv.setInt16(off + 2, conv(right[i]), true);
    }
  }
  return out;
}

/** OfflineAudioContext 렌더 (프로미스/콜백 방식 모두 지원) */
function renderOffline(offline) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (buf) => {
      if (!settled) {
        settled = true;
        resolve(buf);
      }
    };
    const fail = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    offline.oncomplete = (e) => done(e.renderedBuffer);
    try {
      const p = offline.startRendering();
      if (p && typeof p.then === "function") p.then(done, fail);
    } catch (err) {
      fail(err);
    }
  });
}

// ===================== 파일 재생(file 출력) 도우미 =====================

let halfBand = null;

/**
 * 2:1 데시메이션용 하프밴드 FIR (블랙먼 창 sinc, 차단 = 출력 나이퀴스트).
 * 하프밴드는 중심을 뺀 짝수 오프셋 계수가 0이므로 중심 + 홀수 오프셋 계수만 보관한다.
 */
function halfBandFilter() {
  if (halfBand) return halfBand;
  const n = FILE_HALF_BAND_TAPS;
  const c = (n - 1) / 2;
  const coef = (k) => {
    const sinc = k === 0 ? 0.5 : Math.sin((Math.PI * k) / 2) / (Math.PI * k);
    const i = k + c;
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (n - 1));
    return sinc * w;
  };
  const center = coef(0);
  const odd = [];
  for (let k = 1; k <= c; k += 2) odd.push(coef(k));
  // 직류 이득 1로 정규화 (쓰는 계수 기준)
  const sum = center + 2 * odd.reduce((s, v) => s + v, 0);
  halfBand = { center: center / sum, odd: Float32Array.from(odd, (v) => v / sum), reach: c };
  return halfBand;
}

/** 44.1kHz → 22.05kHz: 하프밴드 FIR로 거른 뒤 짝수 샘플만 (지연 없음, 입력 바깥은 0) */
function decimate2(input, outLen) {
  const { center, odd, reach } = halfBandFilter();
  const n = input.length;
  const taps = odd.length;
  const out = new Float32Array(outLen);
  for (let o = 0; o < outLen; o++) {
    const i = o * 2;
    let acc = i < n ? center * input[i] : 0;
    if (i - reach >= 0 && i + reach < n) {
      for (let j = 0, k = 1; j < taps; j++, k += 2) acc += odd[j] * (input[i - k] + input[i + k]);
    } else {
      for (let j = 0, k = 1; j < taps; j++, k += 2) {
        const a = i - k;
        const b = i + k;
        acc += odd[j] * ((a >= 0 && a < n ? input[a] : 0) + (b >= 0 && b < n ? input[b] : 0));
      }
    }
    out[o] = acc;
  }
  return out;
}

/** 두 채널(같은 길이) → 16bit PCM. channels 1이면 (L+R)/√2 모노, 2면 인터리브 */
function pcm16FromChannels(left, right, channels) {
  const frames = left.length;
  const out = new ArrayBuffer(frames * 2 * channels);
  if (LITTLE_ENDIAN) {
    const pcm = new Int16Array(out);
    if (channels === 1) {
      for (let i = 0; i < frames; i++) pcm[i] = toInt16((left[i] + right[i]) * Math.SQRT1_2);
    } else {
      for (let i = 0, j = 0; i < frames; i++, j += 2) {
        pcm[j] = toInt16(left[i]);
        pcm[j + 1] = toInt16(right[i]);
      }
    }
  } else {
    const dv = new DataView(out);
    if (channels === 1) {
      for (let i = 0; i < frames; i++) dv.setInt16(i * 2, toInt16((left[i] + right[i]) * Math.SQRT1_2), true);
    } else {
      for (let i = 0, off = 0; i < frames; i++, off += 4) {
        dv.setInt16(off, toInt16(left[i]), true);
        dv.setInt16(off + 2, toInt16(right[i]), true);
      }
    }
  }
  return out;
}

/** RMS → 0..1 (dB 스케일, 레벨 미터와 같은 매핑) */
function rmsToLevel(rms) {
  if (!(rms > 1e-6)) return 0;
  const db = 20 * Math.log10(rms);
  return clamp((db - LEVEL_FLOOR_DB) / -LEVEL_FLOOR_DB, 0, 1);
}

/** 클립 레벨 포락선 (50ms RMS → 0..1) — 파일 재생 중 VU 표시용 */
function levelEnvelope(data, sr) {
  const win = Math.max(1, Math.round(sr / ENV_RATE));
  const n = Math.max(1, Math.ceil(data.length / win));
  const env = new Float32Array(n);
  for (let w = 0; w < n; w++) {
    const s = w * win;
    const e = Math.min(data.length, s + win);
    let sum = 0;
    for (let i = s; i < e; i++) sum += data[i] * data[i];
    env[w] = rmsToLevel(Math.sqrt(sum / Math.max(1, e - s)) * ENV_ANALYSER_SCALE);
  }
  return env;
}

let silentUrl = "";

/** 재생 요소를 제스처 안에서 한 번 깨워 둘 50ms 무음 WAV */
function silentWavUrl() {
  if (silentUrl) return silentUrl;
  const frames = Math.round(FILE_RATE * 0.05);
  const blob = new Blob([wavHeader(frames * 2, FILE_RATE, 1), new ArrayBuffer(frames * 2)], { type: "audio/wav" });
  silentUrl = URL.createObjectURL(blob);
  return silentUrl;
}

/** 미디어 요소 이벤트 대기 (error·시간 초과면 reject) */
function waitForMedia(el, type, timeoutMs) {
  return new Promise((resolve, reject) => {
    let timer = 0;
    const cleanup = () => {
      clearTimeout(timer);
      el.removeEventListener(type, ok);
      el.removeEventListener("error", bad);
    };
    const ok = () => {
      cleanup();
      resolve();
    };
    const bad = () => {
      cleanup();
      const code = el.error && el.error.code;
      reject(new Error(`오디오 파일을 열 수 없습니다${code ? ` (코드 ${code})` : ""}`));
    };
    el.addEventListener(type, ok);
    el.addEventListener("error", bad);
    timer = setTimeout(() => {
      cleanup();
      reject(new Error("오디오 파일을 여는 데 너무 오래 걸립니다."));
    }, timeoutMs);
  });
}

function pageHidden() {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export class AudioEngine extends EventTarget {
  constructor() {
    super();
    this._ctx = null;
    this._master = null;
    this._compressor = null;
    this._masterAnalyser = null;

    // 채널 구성(그래프와 독립적으로 보관 → 내보내기에도 사용)
    this._count = 0;
    this._pans = [];
    this._gains = [];
    this._mutes = [];
    this._aux = { pan: 0, gain: 1, muted: false };

    // 실제 노드
    this._channels = [];      // [{ input, panner, analyser, buf, isStereo }]
    this._auxChannel = null;

    this._overlapSec = DEFAULT_OVERLAP_MS / 1000;

    this._scheduled = [];     // 아직 끝나지 않은 예약 클립
    this._timeline = [];      // 예약 순서 전체 기록
    this._last = null;        // 마지막 예약 { startTime, endTime, speakerIndex }
    this._state = "idle";
    this._gen = 0;            // stop/reset 세대 토큰(틱 중 재진입 보호)
    this._tickTimer = null;
    this._pendingDrain = false;

    this._levelState = { master: 0, aux: 0, channels: [] };

    // 출력 경로: "direct"(AudioContext.destination), "element"(MediaStream → 숨은 <audio>),
    // "file"(오프라인 렌더한 WAV 파일을 숨은 <audio src=blob>로 재생, 모바일 기본)
    this._outputPref = "direct";
    this._outputMode = "direct";
    this._streamDest = null;
    this._outEl = null;

    // file 출력 상태
    this._file = null;          // 현재 파일 세션 (_newFileSession)
    this._fileEl = null;        // 숨은 <audio>
    this._fileSrcKind = "";     // 요소의 소스: "" | "silent"(제스처용 무음) | "file"
    this._fileUnlocked = false; // 제스처 안에서 한 번 재생해 둠
    this._filePriming = false;
    this._fileChannels = 2;     // 다음 파일 세션의 채널 수 (setFileOptions)
  }

  // ===================== 컨텍스트 =====================

  /** AudioContext 생성/resume (사용자 제스처에서 호출) */
  async unlock() {
    // iOS 사파리 등: 재생용 오디오 세션을 요청하면 무음 스위치를 켜도 소리가 난다 (지원 브라우저만)
    try {
      const nav = globalThis.navigator;
      if (nav && nav.audioSession && nav.audioSession.type !== "playback") nav.audioSession.type = "playback";
    } catch (_) { /* 미지원 */ }
    if (this._outputMode === "file") {
      // 파일 재생은 AudioContext가 필요 없다 — 재생 요소만 제스처 안에서 깨워 둔다
      await this._unlockFileElement();
      return null;
    }
    const ctx = this._ensureContext();
    // <audio> 출력은 사용자 제스처 안에서 바로 재생을 시작해야 하므로 await보다 먼저 호출한다
    const elementPlay = this._state !== "paused" ? this._playOutputElement() : null;
    if (this._state !== "paused" && ctx.state !== "running" && ctx.state !== "closed") {
      try {
        await ctx.resume();
      } catch (err) {
        console.warn("[AudioEngine] resume 실패:", err);
      }
    }
    if (elementPlay) await elementPlay;
    return ctx;
  }

  /**
   * 출력 경로 선택.
   * - "element": MediaStream → 숨은 <audio> (무음 스위치 영향 없음, 화면이 꺼지면 멈춤). 재생이 막히면 "direct"로.
   * - "file": 음성을 파일로 이어 붙여 숨은 <audio src=blob>로 재생 (화면이 꺼져도 계속). 못 쓰면 "element"로.
   */
  setOutputMode(mode) {
    if (mode === "file") {
      if (this._fileSupported()) {
        this._outputPref = "file";
        this._outputMode = "file";
        return;
      }
      mode = "element";
    }
    if (this._outputMode === "file") {
      if (this._file) this.stop();
      this._outputMode = "direct"; // 컨텍스트가 생기면 _connectOutput이 실제 경로로 바꾼다
    }
    this._outputPref = mode === "element" ? "element" : "direct";
    if (this._ctx && this._ctx.state !== "closed") this._connectOutput();
  }

  /** 실제로 쓰고 있는 출력 경로 ("direct" | "element" | "file") */
  get outputMode() {
    return this._outputMode;
  }

  /** 화면이 다시 켜졌을 때 등: 운영체제가 멈춘 오디오를 다시 깨운다 (일시정지 상태면 그대로) */
  wake() {
    if (this._outputMode === "file") {
      const f = this._file;
      if (!f) return;
      if (this._state !== "paused" && f.current && !f.loading && this._fileEl && this._fileEl.paused && !this._fileAtEnd(f)) {
        this._filePlayElement(f);
      }
      this._fileConsiderSwap(f);
      this._fileKick();
      this._startTicker();
      return;
    }
    if (!this._ctx || this._state === "paused") return;
    if (this._ctx.state !== "running" && this._ctx.state !== "closed") {
      this._ctx.resume().catch(() => { /* 다음 사용자 조작 때 다시 시도 */ });
    }
    if (this._scheduled.length > 0) this._playOutputElement();
  }

  _connectOutput() {
    const ctx = this._ctx;
    if (!ctx || !this._compressor) return;
    const wantElement = this._outputPref === "element"
      && typeof ctx.createMediaStreamDestination === "function"
      && typeof document !== "undefined";
    if (wantElement && !this._streamDest) {
      try {
        this._streamDest = ctx.createMediaStreamDestination();
      } catch (_) {
        this._streamDest = null;
      }
    }
    // 기존 출력 연결만 끊는다 (레벨 측정용 분석기 탭은 유지)
    try { this._compressor.disconnect(ctx.destination); } catch (_) { /* 연결 안 됨 */ }
    if (this._streamDest) {
      try { this._compressor.disconnect(this._streamDest); } catch (_) { /* 연결 안 됨 */ }
    }
    if (wantElement && this._streamDest) {
      this._compressor.connect(this._streamDest);
      this._outputMode = "element";
    } else {
      this._compressor.connect(ctx.destination);
      if (this._outputPref !== "file") this._outputMode = "direct";
      if (this._outEl) {
        try { this._outEl.pause(); } catch (_) { /* 무시 */ }
      }
    }
  }

  _ensureOutputElement() {
    if (this._outEl) return this._outEl;
    if (!this._streamDest || typeof document === "undefined") return null;
    const el = document.createElement("audio");
    el.setAttribute("playsinline", "");
    el.playsInline = true;
    el.preload = "auto";
    el.hidden = true;
    el.setAttribute("aria-hidden", "true");
    el.srcObject = this._streamDest.stream;
    (document.body || document.documentElement).appendChild(el);
    this._outEl = el;
    return el;
  }

  /** element 출력이면 숨은 <audio>를 재생 상태로 (실패하면 기본 출력으로 전환) → Promise<boolean> */
  _playOutputElement() {
    if (this._outputMode !== "element") return Promise.resolve(true);
    const el = this._ensureOutputElement();
    if (!el) {
      this._fallbackToDirect("출력 요소를 만들 수 없습니다");
      return Promise.resolve(false);
    }
    if (!el.paused) return Promise.resolve(true);
    let p;
    try {
      p = el.play();
    } catch (err) {
      this._fallbackToDirect(err);
      return Promise.resolve(false);
    }
    return Promise.resolve(p).then(
      () => true,
      (err) => {
        this._fallbackToDirect(err);
        return false;
      },
    );
  }

  _fallbackToDirect(reason) {
    if (this._outputMode !== "element") return;
    console.warn("[AudioEngine] <audio> 출력을 쓸 수 없어 기본 출력으로 전환합니다:", reason);
    this._outputPref = "direct";
    this._connectOutput();
    this._emit("outputchange", { mode: this._outputMode, reason: String((reason && reason.message) || reason || "") });
  }

  _ensureContext() {
    if (this._ctx && this._ctx.state !== "closed") return this._ctx;
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctor) throw new Error("이 브라우저는 Web Audio API를 지원하지 않습니다.");
    let ctx;
    try {
      ctx = new Ctor({ latencyHint: "playback" });
    } catch (_) {
      ctx = new Ctor();
    }
    this._ctx = ctx;
    this._channels = [];
    this._auxChannel = null;

    this._master = ctx.createGain();
    this._master.gain.value = MASTER_GAIN;
    this._compressor = ctx.createDynamicsCompressor();
    applyCompressorSettings(this._compressor);
    this._masterAnalyser = ctx.createAnalyser();
    this._masterAnalyser.fftSize = 1024;
    this._masterAnalyser.smoothingTimeConstant = 0.3;

    this._master.connect(this._compressor);
    this._streamDest = null; // 새 컨텍스트에는 새 MediaStream 출력이 필요
    if (this._outEl) {
      try { this._outEl.pause(); } catch (_) { /* 무시 */ }
      this._outEl.remove();
      this._outEl = null;
    }
    this._connectOutput(); // destination 또는 MediaStream(<audio>)
    this._compressor.connect(this._masterAnalyser); // 레벨 측정용 탭
    this._masterBuf = this._makeAnalyserBuffer(this._masterAnalyser);

    if (this._count < 1) this._applyConfig(1, null);
    this._buildChannels();
    return ctx;
  }

  _makeAnalyserBuffer(analyser) {
    return typeof analyser.getFloatTimeDomainData === "function"
      ? new Float32Array(analyser.fftSize)
      : new Uint8Array(analyser.fftSize);
  }

  // ===================== 채널 =====================

  _applyConfig(count, pans) {
    const n = clamp(Math.floor(toFiniteNumber(count, 1)), 1, 8);
    const defaults = defaultPansFor(n);
    const src = Array.isArray(pans) ? pans : defaults;
    this._count = n;
    this._pans = [];
    for (let i = 0; i < n; i++) {
      this._pans.push(clamp(toFiniteNumber(src[i], defaults[i] || 0), -1, 1));
    }
    this._gains = new Array(n).fill(1);
    this._mutes = new Array(n).fill(false);
    this._aux = { pan: 0, gain: 1, muted: false };
    this._levelState = { master: 0, aux: 0, channels: new Array(n).fill(0) };
  }

  /** 화자별 체인 + AUX 체인 구성 (새 회차마다 재호출 가능) */
  setupChannels(count, pans = DEFAULT_PANS[count]) {
    // 이전 그래프에 연결된 소스는 끊기므로 먼저 정리 (파일 재생은 이전 파일을 버린다)
    if (this._scheduled.length > 0 || (this._file && this._file.clips.length > 0)) this.stop();
    this._applyConfig(count, pans);
    if (this._ctx && this._ctx.state !== "closed") this._buildChannels();
  }

  _teardownChannels() {
    const all = this._channels.slice();
    if (this._auxChannel) all.push(this._auxChannel);
    for (const ch of all) {
      for (const node of [ch.input, ch.panner, ch.analyser]) {
        try { node.disconnect(); } catch (_) { /* 이미 해제됨 */ }
      }
    }
    this._channels = [];
    this._auxChannel = null;
  }

  _createChannel(pan, gain, muted) {
    const ctx = this._ctx;
    const input = ctx.createGain();
    input.gain.value = muted ? 0 : gain;
    const { node: panner, isStereo } = createPanner(ctx, pan);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.3;
    input.connect(panner);
    panner.connect(analyser);
    analyser.connect(this._master);
    return { input, panner, analyser, isStereo, buf: this._makeAnalyserBuffer(analyser) };
  }

  _buildChannels() {
    this._teardownChannels();
    for (let i = 0; i < this._count; i++) {
      this._channels.push(this._createChannel(this._pans[i], this._gains[i], this._mutes[i]));
    }
    this._auxChannel = this._createChannel(this._aux.pan, this._aux.gain, this._aux.muted);
  }

  /** speakerIndex → 실제 채널 인덱스 (-1 또는 범위 밖은 AUX) */
  _resolveIndex(speakerIndex, count = this._count) {
    const i = Number(speakerIndex);
    if (!Number.isInteger(i) || i < 0 || i >= count) return AUX_INDEX;
    return i;
  }

  _channelNode(index) {
    return index === AUX_INDEX ? this._auxChannel : this._channels[index] || this._auxChannel;
  }

  _settingsFor(index) {
    if (index === AUX_INDEX) return this._aux;
    return { pan: this._pans[index], gain: this._gains[index], muted: this._mutes[index] };
  }

  setPan(i, pan) {
    const idx = this._resolveIndex(i);
    const value = clamp(toFiniteNumber(pan, 0), -1, 1);
    if (idx === AUX_INDEX) this._aux.pan = value;
    else this._pans[idx] = value;
    const ch = this._channelNode(idx);
    if (ch && ch.isStereo && this._ctx) {
      try {
        ch.panner.pan.setTargetAtTime(value, this._ctx.currentTime, 0.02);
      } catch (_) {
        ch.panner.pan.value = value;
      }
    }
  }

  setGain(i, gain) {
    const idx = this._resolveIndex(i);
    const value = clamp(toFiniteNumber(gain, 1), 0, 2);
    if (idx === AUX_INDEX) this._aux.gain = value;
    else this._gains[idx] = value;
    this._applyChannelGain(idx);
  }

  setMute(i, muted) {
    const idx = this._resolveIndex(i);
    const value = !!muted;
    if (idx === AUX_INDEX) this._aux.muted = value;
    else this._mutes[idx] = value;
    this._applyChannelGain(idx);
  }

  _applyChannelGain(idx) {
    const ch = this._channelNode(idx);
    if (!ch || !this._ctx) return;
    const s = this._settingsFor(idx);
    const target = s.muted ? 0 : s.gain;
    try {
      ch.input.gain.setTargetAtTime(target, this._ctx.currentTime, 0.02);
    } catch (_) {
      ch.input.gain.value = target;
    }
  }

  setOverlap(ms) {
    const v = clamp(toFiniteNumber(ms, DEFAULT_OVERLAP_MS), 0, MAX_OVERLAP_MS);
    this._overlapSec = v / 1000;
  }

  // ===================== 예약 =====================

  /** 끊김 없이 예약 → { startTime, duration } */
  enqueue({ id, speakerIndex, audio, sampleRate, meta } = {}) {
    if (this._outputMode === "file") return this._enqueueFile({ id, speakerIndex, audio, sampleRate, meta });
    const data = toFloat32(audio);
    const sr = validateSampleRate(sampleRate);
    const ctx = this._ensureContext();
    const idx = this._resolveIndex(speakerIndex);
    const spk = idx === AUX_INDEX ? AUX_INDEX : idx;

    const buffer = createMonoBuffer(ctx, data, sr);
    const duration = data.length / sr;
    const now = ctx.currentTime;

    const queueEmpty = !this._last || this._scheduled.length === 0 || this._last.endTime <= now;
    let startTime;
    if (queueEmpty) {
      startTime = now + START_LEAD;
    } else {
      startTime = computeNextStart(this._last, spk, this._overlapSec);
      if (startTime < now + MIN_LEAD) startTime = now + MIN_LEAD;
    }
    const endTime = startTime + duration;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const ch = this._channelNode(idx);
    source.connect(ch.input);
    source.onended = () => {
      try { source.disconnect(); } catch (_) { /* 무시 */ }
    };
    try {
      source.start(startTime);
    } catch (err) {
      try { source.disconnect(); } catch (_) { /* 무시 */ }
      throw err;
    }

    const clip = {
      id,
      speakerIndex: spk,
      meta,
      source,
      startTime,
      endTime,
      started: false,
      ended: false,
    };
    this._scheduled.push(clip);
    this._timeline.push({ id, speakerIndex: spk, audio: data, sampleRate: sr, meta });
    this._last = { startTime, endTime, speakerIndex: spk };
    this._pendingDrain = true;

    if (this._state === "idle") this._setState("playing");
    // element 출력이 정지 뒤 멈춰 있으면 다시 재생 (한 번 허용된 요소라 제스처 없이도 재생 가능)
    if (this._state !== "paused") this._playOutputElement();
    this._startTicker();
    return { startTime, duration };
  }

  _startTicker() {
    if (this._tickTimer !== null) return;
    this._tickTimer = setInterval(() => this._tick(), TICK_MS);
  }

  _stopTicker() {
    if (this._tickTimer !== null) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
  }

  _emit(type, detail) {
    try {
      this.dispatchEvent(new CustomEvent(type, { detail }));
    } catch (err) {
      console.error(`[AudioEngine] ${type} 이벤트 처리 중 오류:`, err);
    }
  }

  _tick() {
    if (this._outputMode === "file") {
      this._tickFile();
      return;
    }
    const ctx = this._ctx;
    if (!ctx) {
      this._stopTicker();
      return;
    }
    const now = ctx.currentTime;
    const gen = this._gen;
    const snapshot = this._scheduled.slice();
    for (const clip of snapshot) {
      if (this._gen !== gen) return; // 핸들러에서 stop/reset 호출됨
      if (!clip.started && now >= clip.startTime) {
        clip.started = true;
        this._emit("linestart", { id: clip.id, speakerIndex: clip.speakerIndex, meta: clip.meta });
        if (this._gen !== gen) return;
      }
      if (clip.started && !clip.ended && now >= clip.endTime) {
        clip.ended = true;
        this._emit("lineend", { id: clip.id, speakerIndex: clip.speakerIndex, meta: clip.meta });
        if (this._gen !== gen) return;
      }
    }
    this._scheduled = this._scheduled.filter((c) => !c.ended);

    if (this._scheduled.length === 0) {
      this._stopTicker();
      if (this._pendingDrain) {
        this._pendingDrain = false;
        if (this._state === "playing") this._setState("idle");
        this._emit("drain", {});
      }
    }
  }

  _setState(next) {
    if (this._state === next) return;
    this._state = next;
    this._emit("statechange", { state: next });
  }

  // ===================== 트랜스포트 =====================

  pause() {
    if (this._outputMode === "file") {
      if (this._state === "paused") return Promise.resolve();
      this._setState("paused");
      if (this._fileEl && this._fileSrcKind === "file") {
        try { this._fileEl.pause(); } catch (_) { /* 무시 */ }
      }
      return Promise.resolve();
    }
    if (!this._ctx || this._state === "paused") return Promise.resolve();
    this._setState("paused");
    if (this._outEl) {
      try { this._outEl.pause(); } catch (_) { /* 무시 */ }
    }
    return this._ctx.suspend().catch((err) => {
      console.warn("[AudioEngine] suspend 실패:", err);
    });
  }

  resume() {
    if (this._outputMode === "file") return this._resumeFile();
    if (!this._ctx) return Promise.resolve();
    if (this._state === "paused") {
      this._setState(this._scheduled.length > 0 ? "playing" : "idle");
    }
    this._playOutputElement();
    // iOS는 전화 등으로 끊기면 "interrupted" 상태가 되므로 running이 아니면 모두 재개를 시도
    if (this._ctx.state !== "running" && this._ctx.state !== "closed") {
      return this._ctx.resume().catch((err) => {
        console.warn("[AudioEngine] resume 실패:", err);
      });
    }
    return Promise.resolve();
  }

  /** 예약 전부 중단 (타임라인은 유지) */
  stop() {
    this._gen++;
    this._stopTicker();
    if (this._file) this._fileClose();
    for (const clip of this._scheduled) {
      clip.source.onended = null;
      try { clip.source.stop(); } catch (_) { /* 이미 정지됨 */ }
      try { clip.source.disconnect(); } catch (_) { /* 무시 */ }
    }
    this._scheduled = [];
    this._last = null;
    this._pendingDrain = false;
    if (this._ctx && this._ctx.state === "suspended" && this._state === "paused") {
      this._ctx.resume().catch(() => { /* 무시 */ });
    }
    this._setState("idle");
  }

  /**
   * 방송/재생이 끝났을 때 호출: 숨은 <audio>를 멈춰 잠금 화면의 '재생 중' 표시를 끈다.
   * (재생 도중 버퍼가 잠깐 비는 것만으로는 멈추지 않는다 — 화면이 꺼진 동안 페이지가 정지되지 않게)
   */
  idleOutput() {
    if (this._outputMode === "file") return; // 파일은 끝에 닿으면 스스로 멈춘다
    if (this._outEl && this._scheduled.length === 0) {
      try { this._outEl.pause(); } catch (_) { /* 무시 */ }
    }
  }

  /** stop + 타임라인 비움 */
  reset() {
    this.stop();
    this._timeline = [];
  }

  get state() {
    return this._state;
  }

  get bufferedSeconds() {
    if (this._outputMode === "file") {
      const f = this._file;
      if (!f || !f.prev) return 0;
      return Math.max(0, f.prev.endTime - this._filePos(f));
    }
    if (!this._ctx || this._scheduled.length === 0) return 0;
    const now = this._ctx.currentTime;
    let maxEnd = 0;
    for (const c of this._scheduled) {
      if (!c.ended && c.endTime > maxEnd) maxEnd = c.endTime;
    }
    return Math.max(0, maxEnd - now);
  }

  get pendingCount() {
    if (this._outputMode === "file") {
      const f = this._file;
      return f ? f.clips.length - f.cursor : 0;
    }
    let n = 0;
    for (const c of this._scheduled) if (!c.ended) n++;
    return n;
  }

  get timeline() {
    return this._timeline.map((c) => ({
      id: c.id,
      speakerIndex: c.speakerIndex,
      audio: c.audio,
      sampleRate: c.sampleRate,
      meta: c.meta,
    }));
  }

  /** 타임라인에서 그 클립의 음성 참조를 지운다 (긴 회차 메모리 절약 — 예약·재생에는 영향 없음) */
  releaseClip(id) {
    for (const c of this._timeline) {
      if (c.id === id) c.audio = null;
    }
  }

  // ===================== 레벨 미터 =====================

  _measure(analyser, buf) {
    if (!analyser || !buf) return 0;
    let sum = 0;
    if (buf instanceof Float32Array) {
      analyser.getFloatTimeDomainData(buf);
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    } else {
      analyser.getByteTimeDomainData(buf);
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;
        sum += v * v;
      }
    }
    return rmsToLevel(Math.sqrt(sum / buf.length));
  }

  /** { master, aux, channels } — RMS를 dB 스케일로 0..1 매핑 (감쇠 스무딩 포함) */
  getLevels() {
    if (this._outputMode === "file") return this._fileLevels();
    const n = this._count;
    if (!this._ctx || this._ctx.state === "closed") {
      return { master: 0, aux: 0, channels: new Array(n).fill(0) };
    }
    const st = this._levelState;
    if (!Array.isArray(st.channels) || st.channels.length !== n) st.channels = new Array(n).fill(0);
    const smooth = (prev, next) => Math.max(next, prev * LEVEL_DECAY);
    try {
      st.master = smooth(st.master, this._measure(this._masterAnalyser, this._masterBuf));
      st.aux = smooth(st.aux, this._auxChannel ? this._measure(this._auxChannel.analyser, this._auxChannel.buf) : 0);
      for (let i = 0; i < n; i++) {
        const ch = this._channels[i];
        st.channels[i] = smooth(st.channels[i], ch ? this._measure(ch.analyser, ch.buf) : 0);
      }
    } catch (_) {
      // 측정 실패 시 이전 값 유지
    }
    return { master: st.master, aux: st.aux, channels: st.channels.slice() };
  }

  // ===================== 파일 재생 (file 출력) =====================
  //
  // 클립은 실시간과 같은 예약 규칙으로 파일 위치(초)를 받고, 렌더할 때까지만 음성을 들고 있다.
  // 모인 클립을 블록(약 1분)씩 내보내기와 같은 체인으로 오프라인 렌더 → 22.05kHz 16bit PCM 조각으로 쌓고,
  // 블록마다 [WAV 헤더 + 지금까지의 조각] 새 Blob(복사 없음)을 만든다. 재생 요소는 더 긴 파일로 갈아탄다.

  _fileSupported() {
    return typeof document !== "undefined"
      && typeof Blob === "function"
      && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
      && !!(globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext);
  }

  _ensureFileElement() {
    if (this._fileEl) return this._fileEl;
    const el = document.createElement("audio");
    el.setAttribute("playsinline", "");
    el.playsInline = true;
    el.preload = "auto";
    el.hidden = true;
    el.setAttribute("aria-hidden", "true");
    el.addEventListener("ended", () => this._onFileEnded());
    el.addEventListener("pause", () => this._onFilePause());
    el.addEventListener("play", () => this._onFilePlay());
    (document.body || document.documentElement).appendChild(el);
    this._fileEl = el;
    return el;
  }

  /** 사용자 제스처 안에서 짧은 무음을 한 번 재생해 두어, 이후 제스처 없이도 파일을 재생할 수 있게 한다 */
  _unlockFileElement() {
    if (this._fileUnlocked || this._filePriming) return Promise.resolve();
    const f = this._file;
    if (f && (f.current || f.loading)) return Promise.resolve();
    let el;
    try {
      el = this._ensureFileElement();
    } catch (_) {
      return Promise.resolve();
    }
    this._filePriming = true;
    this._fileSrcKind = "silent";
    let p;
    try {
      el.src = silentWavUrl();
      p = el.play(); // await보다 먼저 — 제스처 안에서 호출되어야 한다
    } catch (err) {
      p = Promise.reject(err);
    }
    const primed = Promise.resolve(p)
      .then(
        () => { this._fileUnlocked = true; },
        () => { /* 허용되지 않음 — 다음 제스처에서 다시 시도 */ },
      )
      .then(() => {
        if (this._fileSrcKind === "silent") {
          try { el.pause(); } catch (_) { /* 무시 */ }
        }
        this._filePriming = false;
      });
    // 재생 약속이 끝나지 않는 브라우저가 있어도 호출한 쪽이 멈추지 않게
    return Promise.race([primed, new Promise((resolve) => setTimeout(resolve, 1500))]);
  }

  _newFileSession() {
    if (this._count < 1) this._applyConfig(1, null);
    const f = {
      gen: this._gen,
      mix: {
        count: this._count,
        pans: this._pans.slice(),
        gains: this._gains.slice(),
        mutes: this._mutes.slice(),
        aux: { ...this._aux },
      },
      channels: this._fileChannels,
      clips: [],          // { id, speakerIndex, meta, start, end, env, started, ended } (음성 없음)
      cursor: 0,          // 아직 끝나지 않은 첫 클립
      pending: [],        // 아직 렌더하지 않은 { data, sr, idx, startTime, endTime }
      prev: null,         // 마지막 클립 { startTime, endTime, speakerIndex } — 예약 규칙용
      parts: [],          // 렌더한 PCM Blob 조각
      dataBytes: 0,
      blockStart: 0,      // 렌더한 구간의 끝(초) = 다음 블록 시작
      eos: false,         // endStream() — 이번 실행의 줄을 다 넣음
      finalRendered: false,
      latest: null,       // 가장 최근 파일 { blob, duration, complete, sampleRate, channels }
      current: null,      // 재생 요소에 올린 파일
      url: "",
      loading: false,
      broken: false,      // 파일 열기 실패 → 재개 때 다시 연다
      waiting: false,     // 재생이 파일 끝에서 다음 파일을 기다리는 중
      pos: 0,             // 마지막으로 안 재생 위치(초)
      rendering: false,
      renderQueued: false,
      renderFails: 0,
      pendingDrain: false,
    };
    this._file = f;
    return f;
  }

  _enqueueFile({ id, speakerIndex, audio, sampleRate, meta }) {
    const data = toFloat32(audio);
    const sr = validateSampleRate(sampleRate);
    let f = this._file;
    if (!f || f.gen !== this._gen) f = this._newFileSession();
    const idx = this._resolveIndex(speakerIndex, f.mix.count);
    const duration = data.length / sr;
    // 줄이 겹치지 않게 (블록을 줄 사이 무음에서 끊는다)
    const overlap = Math.min(this._overlapSec, FILE_MAX_OVERLAP_SEC);
    let startTime = f.prev ? computeNextStart(f.prev, idx, overlap) : EXPORT_LEAD_IN;
    if (startTime < f.blockStart + 0.02) startTime = f.blockStart + 0.02; // 이미 렌더한 구간 뒤로
    const endTime = startTime + duration;
    f.clips.push({ id, speakerIndex: idx, meta, start: startTime, end: endTime, env: levelEnvelope(data, sr), started: false, ended: false });
    f.pending.push({ data, sr, idx, startTime, endTime });
    f.prev = { startTime, endTime, speakerIndex: idx };
    f.pendingDrain = true;
    if (f.eos || f.finalRendered) {
      // endStream 뒤에 더 들어오면 파일을 다시 연다
      f.eos = false;
      f.finalRendered = false;
    }
    if (this._state === "idle") this._setState("playing");
    this._fileKick();
    this._startTicker();
    return { startTime, duration };
  }

  _fileKick() {
    const f = this._file;
    if (!f || f.gen !== this._gen) return;
    if (f.rendering) {
      f.renderQueued = true;
      return;
    }
    f.rendering = true;
    f.renderQueued = false;
    this._fileRenderLoop(f).then(
      () => {
        f.rendering = false;
        f.renderFails = 0;
        if (f.renderQueued && this._file === f) this._fileKick();
      },
      (err) => {
        f.rendering = false;
        if (this._file !== f || f.gen !== this._gen) return;
        f.renderFails += 1;
        console.warn("[AudioEngine] 파일 렌더링 실패:", err);
        if (f.renderFails < 3) {
          setTimeout(() => this._fileKick(), 1500 * f.renderFails);
          return;
        }
        f.renderFails = 0;
        this.pause();
        this._emit("playblocked", { reason: String((err && err.message) || err || ""), kind: "error" });
      },
    );
  }

  async _fileRenderLoop(f) {
    for (;;) {
      if (this._file !== f || f.gen !== this._gen) return;
      f.renderQueued = false;
      const plan = this._filePlan(f);
      if (!plan) return;
      await this._fileRenderBlock(f, plan);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /** 지금 렌더할 블록 → { count, end, final } 또는 null */
  _filePlan(f) {
    const pend = f.pending;
    if (pend.length === 0) {
      if (f.eos && !f.finalRendered) {
        const lastEnd = f.prev ? f.prev.endTime : f.blockStart;
        return { count: 0, end: Math.max(f.blockStart + 0.05, lastEnd + EXPORT_TAIL), final: true };
      }
      return null;
    }
    const lastEnd = pend[pend.length - 1].endTime;
    const need = !f.latest || f.waiting || f.blockStart - this._filePos(f) < FILE_LOW_WATER_SEC;
    if (!f.eos && !need && lastEnd - f.blockStart < FILE_BLOCK_SEC) return null;
    let count = 1;
    while (count < pend.length && pend[count].endTime - f.blockStart <= FILE_MAX_BLOCK_SEC) count++;
    const lastIn = pend[count - 1].endTime;
    if (count < pend.length) return { count, end: (lastIn + pend[count].startTime) / 2, final: false };
    if (f.eos) return { count, end: lastIn + EXPORT_TAIL, final: true };
    // 다음 클립을 아직 모름: 가능한 가장 짧은 줄 간격의 절반에서 끊는다
    const overlap = Math.min(this._overlapSec, FILE_MAX_OVERLAP_SEC);
    return { count, end: lastIn + Math.max(0.01, (TURN_GAP - overlap) / 2), final: false };
  }

  async _fileRenderBlock(f, plan) {
    const OfflineCtor = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    const startFrame = Math.round(f.blockStart * FILE_RATE);
    const endFrame = Math.max(startFrame + 1, Math.round(plan.end * FILE_RATE));
    const frames = endFrame - startFrame;
    const bytes = frames * 2 * f.channels;
    if (f.dataBytes + bytes > WAV_MAX_DATA_BYTES) throw new Error("음성 파일이 WAV 한도를 넘습니다.");
    const items = f.pending.slice(0, plan.count);
    let pcm;
    if (items.length === 0) {
      pcm = new ArrayBuffer(bytes); // 무음 꼬리
    } else {
      const rendered = await this._renderBlock(OfflineCtor, f.mix, items, startFrame * 2, frames * 2);
      if (this._file !== f || f.gen !== this._gen) return;
      const left = decimate2(rendered.getChannelData(0), frames);
      const right = rendered.numberOfChannels > 1 ? decimate2(rendered.getChannelData(1), frames) : left;
      pcm = pcm16FromChannels(left, right, f.channels);
    }
    f.parts.push(new Blob([pcm]));
    f.dataBytes += bytes;
    f.blockStart = endFrame / FILE_RATE;
    f.pending.splice(0, items.length); // 렌더한 클립의 음성은 놓는다
    this._fileSnapshot(f, plan.final);
  }

  _fileSnapshot(f, final) {
    const complete = !!final && f.eos && f.pending.length === 0;
    if (complete) f.finalRendered = true;
    const blob = new Blob([wavHeader(f.dataBytes, FILE_RATE, f.channels), ...f.parts], { type: "audio/wav" });
    f.latest = { blob, duration: f.blockStart, complete, sampleRate: FILE_RATE, channels: f.channels };
    this._fileConsiderSwap(f);
    if (complete) this._emitFileStatus();
  }

  _filePos(f) {
    const el = this._fileEl;
    if (!f.current || f.loading || !el || this._fileSrcKind !== "file") return f.pos;
    return el.currentTime || 0;
  }

  _fileAtEnd(f) {
    const el = this._fileEl;
    if (!f.current || !el) return false;
    return el.ended || (el.currentTime || 0) >= f.current.duration - 0.05;
  }

  /** 재생 위치가 줄 사이 무음이고 다음 줄까지 충분히 남았는가 */
  _fileInGap(f, pos) {
    const clips = f.clips;
    let i = f.cursor;
    while (i < clips.length && clips[i].end <= pos) i++;
    const next = clips[i];
    if (!next) return true;
    if (pos >= next.start) return false;
    return next.start - pos >= FILE_SWAP_GAP_SEC;
  }

  /** 더 긴 새 파일로 갈아탈지 판단 */
  _fileConsiderSwap(f) {
    if (this._file !== f || f.gen !== this._gen || f.loading) return;
    const snap = f.latest;
    if (!snap || snap === f.current) return;
    const cur = f.current;
    if (!cur) {
      this._fileLoad(f, snap, f.pos);
      return;
    }
    const finishing = snap.complete && !cur.complete;
    if (snap.duration <= cur.duration + 1e-3 && !finishing) return;
    const el = this._fileEl;
    const pos = el ? el.currentTime || 0 : f.pos;
    const hidden = pageHidden();
    if (f.waiting || this._fileAtEnd(f)) {
      this._fileLoad(f, snap, Math.min(pos, cur.duration));
      return;
    }
    if (this._state === "paused") {
      // 숨겨진 채 일시정지면 그대로 (잠금 화면의 재생 컨트롤을 지키기 위해)
      if (!hidden) this._fileLoad(f, snap, pos);
      return;
    }
    if (hidden) return; // 화면이 꺼진 동안은 끝에 닿았을 때만 갈아탄다
    const want = finishing
      || cur.duration - pos < FILE_SWAP_REMAIN_SEC
      || snap.duration - cur.duration >= FILE_SWAP_GROW_SEC;
    if (want && this._fileInGap(f, pos)) this._fileLoad(f, snap, pos);
  }

  async _fileLoad(f, snap, pos) {
    const el = this._ensureFileElement();
    const prevUrl = f.url;
    const url = URL.createObjectURL(snap.blob);
    const target = clamp(toFiniteNumber(pos, 0), 0, Math.max(0, snap.duration - 0.01));
    f.loading = true;
    f.url = url;
    f.current = snap;
    f.waiting = false;
    f.broken = false;
    f.pos = target;
    this._fileSrcKind = "file";
    try {
      el.src = url;
      await waitForMedia(el, "loadedmetadata", FILE_LOAD_TIMEOUT_MS);
      if (this._file !== f || f.gen !== this._gen) return;
      if (target > 0) {
        try { el.currentTime = target; } catch (_) { /* 재생 뒤 다시 시도 */ }
      }
    } catch (err) {
      if (this._file !== f || f.gen !== this._gen) return;
      f.loading = false;
      f.broken = true;
      console.warn("[AudioEngine] 음성 파일을 열지 못했습니다:", err);
      this._setState("paused");
      this._emit("playblocked", { reason: String((err && err.message) || err || ""), kind: "error" });
      return;
    } finally {
      if (prevUrl) setTimeout(() => URL.revokeObjectURL(prevUrl), 1000);
    }
    f.loading = false;
    if (this._state !== "paused") {
      const played = await this._filePlayElement(f);
      if (this._file !== f || f.gen !== this._gen) return;
      if (played && target > 0 && Math.abs((el.currentTime || 0) - target) > 0.25) {
        try { el.currentTime = target; } catch (_) { /* 무시 */ }
      }
    }
    this._emitFileStatus();
    this._startTicker();
    this._fileConsiderSwap(f); // 여는 동안 더 새 파일이 나왔을 수 있다
  }

  /** 재생 요소 재생 → Promise<boolean> (막히면 일시정지 + playblocked) */
  _filePlayElement(f) {
    const el = this._fileEl;
    if (!el) return Promise.resolve(false);
    let p;
    try {
      p = el.play();
    } catch (err) {
      this._fileBlocked(f, err);
      return Promise.resolve(false);
    }
    return Promise.resolve(p).then(
      () => true,
      (err) => {
        this._fileBlocked(f, err);
        return false;
      },
    );
  }

  _fileBlocked(f, err) {
    if (this._file !== f || f.gen !== this._gen) return;
    if (err && err.name === "AbortError") return; // 소스 교체로 중단 — 새 파일이 이어서 재생
    console.warn("[AudioEngine] 파일 재생이 막혔습니다:", err);
    this._setState("paused");
    this._emit("playblocked", {
      reason: String((err && err.message) || err || ""),
      kind: err && err.name === "NotAllowedError" ? "autoplay" : "error",
    });
  }

  _resumeFile() {
    const f = this._file;
    if (this._state === "paused") this._setState(f && f.pendingDrain ? "playing" : "idle");
    if (!f) return Promise.resolve();
    let p = Promise.resolve();
    if (f.broken && !f.loading) {
      const snap = f.latest || f.current;
      if (snap) {
        f.current = null; // 다시 연다
        p = this._fileLoad(f, snap, f.pos);
      }
    } else if (f.current && !f.loading && this._fileEl && this._fileEl.paused && !this._fileAtEnd(f)) {
      p = this._filePlayElement(f); // 제스처 안에서 바로 재생
    }
    this._fileConsiderSwap(f);
    this._fileKick();
    this._startTicker();
    return p.then(() => undefined);
  }

  _onFileEnded() {
    const f = this._file;
    if (!f || this._fileSrcKind !== "file" || f.loading || !f.current) return;
    f.pos = f.current.duration;
    if (!f.current.complete) f.waiting = true;
    this._fileKick();
    this._fileConsiderSwap(f);
    this._startTicker();
  }

  _onFilePause() {
    const f = this._file;
    const el = this._fileEl;
    if (!f || !el || this._fileSrcKind !== "file" || f.loading || this._filePriming) return;
    if (this._fileAtEnd(f)) return; // 파일 끝 (다음 파일을 기다림)
    // 운영체제·다른 앱·이어폰 분리 등으로 멈춤
    if (this._state === "playing") this._setState("paused");
  }

  _onFilePlay() {
    const f = this._file;
    if (!f || this._fileSrcKind !== "file" || f.loading || this._filePriming) return;
    if (this._state === "paused") this._setState(f.pendingDrain ? "playing" : "idle");
  }

  _tickFile() {
    const f = this._file;
    if (!f) {
      this._stopTicker();
      return;
    }
    const el = this._fileEl;
    const gen = this._gen;
    if (el && f.current && !f.loading && this._fileSrcKind === "file") {
      f.pos = el.currentTime || 0;
      if (!f.current.complete && this._fileAtEnd(f)) f.waiting = true;
    }
    const pos = f.pos;
    const clips = f.clips;
    while (f.current && f.cursor < clips.length) {
      const c = clips[f.cursor];
      if (pos < c.start) break;
      if (!c.started) {
        c.started = true;
        this._emit("linestart", { id: c.id, speakerIndex: c.speakerIndex, meta: c.meta });
        if (this._gen !== gen || this._file !== f) return;
      }
      if (pos < c.end) break;
      c.ended = true;
      f.cursor += 1;
      this._emit("lineend", { id: c.id, speakerIndex: c.speakerIndex, meta: c.meta });
      if (this._gen !== gen || this._file !== f) return;
    }
    if (f.waiting) this._fileKick();
    this._fileConsiderSwap(f);
    if (f.cursor >= clips.length && f.pending.length === 0 && !f.loading) {
      this._stopTicker();
      if (f.pendingDrain) {
        f.pendingDrain = false;
        if (this._state === "playing") this._setState("idle");
        this._emit("drain", {});
      }
    }
  }

  _fileLevels() {
    const n = this._count;
    const st = this._levelState;
    if (!Array.isArray(st.channels) || st.channels.length !== n) st.channels = new Array(n).fill(0);
    const now = new Array(n).fill(0);
    let master = 0;
    let aux = 0;
    const f = this._file;
    const el = this._fileEl;
    if (f && el && f.current && !f.loading && !el.paused && this._fileSrcKind === "file") {
      const pos = el.currentTime || 0;
      for (let i = f.cursor; i < f.clips.length; i++) {
        const c = f.clips[i];
        if (c.start > pos) break;
        if (pos >= c.end || !c.env) continue;
        const v = c.env[Math.min(c.env.length - 1, Math.floor((pos - c.start) * ENV_RATE))] || 0;
        if (c.speakerIndex >= 0 && c.speakerIndex < n) now[c.speakerIndex] = Math.max(now[c.speakerIndex], v);
        else aux = Math.max(aux, v);
        master = Math.max(master, v);
      }
    }
    const smooth = (prev, next) => Math.max(next, prev * LEVEL_DECAY);
    st.master = smooth(st.master, master);
    st.aux = smooth(st.aux, aux);
    for (let i = 0; i < n; i++) st.channels[i] = smooth(st.channels[i], now[i]);
    return { master: st.master, aux: st.aux, channels: st.channels.slice() };
  }

  /** 파일 세션을 버린다 (보관할 파일은 그 전에 completeFile()) */
  _fileClose() {
    const f = this._file;
    this._file = null;
    const el = this._fileEl;
    if (el && this._fileSrcKind === "file") {
      try { el.pause(); } catch (_) { /* 무시 */ }
      try {
        el.removeAttribute("src");
        el.load();
      } catch (_) { /* 무시 */ }
      this._fileSrcKind = "";
    }
    if (f && f.url) {
      const url = f.url;
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  }

  _emitFileStatus() {
    this._emit("filestatus", this.fileStatus);
  }

  /** file 모드 파일 채널: 2(스테레오, 기본) | 1(모노). 다음 파일 세션부터 적용 */
  setFileOptions({ channels } = {}) {
    if (channels !== undefined) this._fileChannels = Number(channels) === 1 ? 1 : 2;
  }

  /** 이번 실행의 줄을 다 넣었음 → file 모드는 남은 줄을 렌더해 파일을 '전체'로 완성 (다른 모드는 무시) */
  endStream() {
    if (this._outputMode !== "file") return;
    const f = this._file;
    if (!f || f.gen !== this._gen || f.eos) return;
    f.eos = true;
    this._fileKick();
  }

  /** 재생 중인 파일 기준 상태 */
  get fileStatus() {
    const f = this._outputMode === "file" ? this._file : null;
    if (!f) return { active: false, started: false, complete: false, remaining: 0, total: 0, waiting: false };
    const cur = f.current;
    return {
      active: true,
      started: !!cur,
      complete: !!(cur && cur.complete),
      remaining: cur ? Math.max(0, cur.duration - this._filePos(f)) : 0,
      total: cur ? cur.duration : 0,
      waiting: !!f.waiting,
    };
  }

  /** '전체'로 완성된 파일 또는 null */
  completeFile() {
    const f = this._outputMode === "file" ? this._file : null;
    if (!f || !f.latest || !f.latest.complete) return null;
    return {
      blob: f.latest.blob,
      duration: f.latest.duration,
      sampleRate: f.latest.sampleRate,
      channels: f.latest.channels,
      clips: f.clips.map((c) => ({ id: c.id, speakerIndex: c.speakerIndex, meta: c.meta, start: c.start, end: c.end, env: c.env })),
    };
  }

  /** completeFile()로 받아 둔 파일을 처음부터 재생 (합성 없음). mapMeta(meta)로 이벤트에 실을 meta를 바꾼다 */
  playFile(file, { mapMeta } = {}) {
    if (this._outputMode !== "file") throw new Error("파일 재생 모드가 아닙니다.");
    if (!file || !file.blob || !Array.isArray(file.clips)) throw new Error("재생할 파일이 없습니다.");
    this.stop();
    const f = this._newFileSession();
    const channels = file.channels === 1 ? 1 : 2;
    const duration = toFiniteNumber(file.duration, 0);
    f.channels = channels;
    f.clips = file.clips.map((c) => ({
      id: c.id,
      speakerIndex: c.speakerIndex,
      meta: typeof mapMeta === "function" ? mapMeta(c.meta) : c.meta,
      start: c.start,
      end: c.end,
      env: c.env,
      started: false,
      ended: false,
    }));
    const last = f.clips[f.clips.length - 1];
    f.prev = last ? { startTime: last.start, endTime: last.end, speakerIndex: last.speakerIndex } : null;
    // 이어서 더 넣어도 되게 기존 PCM을 조각으로 둔다 (slice는 복사하지 않는다)
    f.parts = [file.blob.slice(44)];
    f.dataBytes = Math.max(0, file.blob.size - 44);
    f.blockStart = duration;
    f.eos = true;
    f.finalRendered = true;
    f.latest = { blob: file.blob, duration, complete: true, sampleRate: FILE_RATE, channels };
    f.pendingDrain = f.clips.length > 0;
    this._setState("playing");
    this._fileConsiderSwap(f);
    this._startTicker();
  }

  // ===================== WAV 내보내기 =====================

  /**
   * 스테레오 16bit 44.1kHz WAV Blob.
   * 클립을 차례로 받으며(getClip이 있으면 i번째 클립을 비동기로 — 지연 합성) 실시간과 같은 규칙으로 시작 시각을 매기고,
   * 약 60초가 모일 때마다 클립 사이 무음 한가운데서 끊어 그 블록만 오프라인 렌더해 PCM 조각으로 쌓는다.
   * 마지막에 WAV 헤더를 앞에 붙인다 → 긴 회차도 메모리는 블록 몇 개 분량만 쓴다.
   */
  async exportWav({ clips = this.timeline, getClip, clipCount, onProgress } = {}) {
    const OfflineCtor = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!OfflineCtor) throw new Error("이 브라우저는 오프라인 오디오 렌더링을 지원하지 않습니다.");
    const lazy = typeof getClip === "function";
    const list = lazy ? null : Array.isArray(clips) ? clips.filter((c) => c && c.audio) : [];
    const total = lazy ? Math.max(0, Math.floor(toFiniteNumber(clipCount, 0))) : list.length;
    if (total === 0) throw new Error("내보낼 오디오가 없습니다.");

    // 채널 구성: setupChannels가 없었다면 클립의 화자 수로 추정 (목록을 미리 알 때만)
    let count = this._count;
    let pans = this._pans.slice();
    let gains = this._gains.slice();
    let mutes = this._mutes.slice();
    if (list) {
      const maxSpk = list.reduce((m, c) => Math.max(m, Number.isInteger(c.speakerIndex) ? c.speakerIndex : -1), -1);
      if (count < maxSpk + 1 && this._timeline.length === 0 && this._scheduled.length === 0 && count <= 1) {
        count = clamp(maxSpk + 1, 1, 8);
        pans = defaultPansFor(count);
        gains = new Array(count).fill(1);
        mutes = new Array(count).fill(false);
      }
    }
    const mix = { count, pans, gains, mutes, aux: { ...this._aux } };
    const overlapSec = this._overlapSec;

    const parts = [];        // 블록별 PCM Blob 조각
    let dataBytes = 0;
    let block = [];          // 현재 블록의 클립 { data, sr, idx, startTime }
    let blockStart = 0;      // 현재 블록 시작(초, 전체 타임라인 기준)
    let prev = null;         // 직전 클립 { startTime, endTime, speakerIndex } — 예약 규칙용
    let maxEnd = 0;          // 지금까지 클립 끝 중 가장 늦은 시각
    let used = 0;

    const flush = async (endTime) => {
      const startFrame = Math.round(blockStart * EXPORT_RATE);
      const endFrame = Math.max(startFrame + 1, Math.round(endTime * EXPORT_RATE));
      const bytes = (endFrame - startFrame) * 4;
      if (dataBytes + bytes > WAV_MAX_DATA_BYTES) {
        throw new Error("내보내기 길이가 WAV 파일 한도(약 6시간 45분)를 넘습니다.");
      }
      const rendered = await this._renderBlock(OfflineCtor, mix, block, startFrame, endFrame - startFrame);
      parts.push(new Blob([pcm16Interleaved(rendered)]));
      dataBytes += bytes;
      block = [];
      blockStart = endFrame / EXPORT_RATE;
    };

    for (let i = 0; i < total; i++) {
      const c = lazy ? await getClip(i) : list[i];
      if (typeof onProgress === "function") {
        try { onProgress({ done: i + 1, total }); } catch (_) { /* 표시 오류 무시 */ }
      }
      if (!c || !c.audio) continue;
      const data = toFloat32(c.audio);
      if (data.length === 0) continue;
      const sr = validateSampleRate(c.sampleRate);
      const idx = this._resolveIndex(c.speakerIndex, count);
      const startTime = prev ? computeNextStart(prev, idx, overlapSec) : EXPORT_LEAD_IN;
      const endTime = startTime + data.length / sr;
      // 블록이 충분히 길고 앞 클립들과 사이에 무음이 있으면 그 한가운데서 끊는다
      if (block.length > 0 && maxEnd - blockStart >= EXPORT_BLOCK_SEC && startTime > maxEnd) {
        await flush((maxEnd + startTime) / 2);
      }
      block.push({ data, sr, idx, startTime });
      used += 1;
      prev = { startTime, endTime, speakerIndex: idx };
      if (endTime > maxEnd) maxEnd = endTime;
    }
    if (used === 0) throw new Error("내보낼 오디오가 없습니다.");
    await flush(maxEnd + EXPORT_TAIL);
    return new Blob([wavHeader(dataBytes, EXPORT_RATE), ...parts], { type: "audio/wav" });
  }

  /** 블록 하나를 오프라인 렌더 (실시간과 동일한 팬/게인/뮤트/컴프레서) */
  async _renderBlock(OfflineCtor, mix, block, startFrame, frames) {
    let offline;
    try {
      offline = new OfflineCtor({ numberOfChannels: 2, length: frames, sampleRate: EXPORT_RATE });
    } catch (_) {
      offline = new OfflineCtor(2, frames, EXPORT_RATE);
    }
    const master = offline.createGain();
    master.gain.value = MASTER_GAIN;
    const comp = offline.createDynamicsCompressor();
    applyCompressorSettings(comp);
    master.connect(comp);
    comp.connect(offline.destination);

    const makeChain = (pan, gain, muted) => {
      const input = offline.createGain();
      input.gain.value = muted ? 0 : gain;
      const { node } = createPanner(offline, pan);
      input.connect(node);
      node.connect(master);
      return input;
    };
    const inputs = [];
    for (let i = 0; i < mix.count; i++) {
      inputs.push(makeChain(toFiniteNumber(mix.pans[i], 0), toFiniteNumber(mix.gains[i], 1), !!mix.mutes[i]));
    }
    const auxInput = makeChain(mix.aux.pan, mix.aux.gain, mix.aux.muted);

    const offset = startFrame / EXPORT_RATE;
    for (const p of block) {
      const src = offline.createBufferSource();
      src.buffer = createMonoBuffer(offline, p.data, p.sr);
      src.connect(p.idx === AUX_INDEX ? auxInput : inputs[p.idx] || auxInput);
      src.start(Math.max(0, p.startTime - offset));
    }
    const rendered = await renderOffline(offline);
    if (!rendered) throw new Error("오디오 렌더링에 실패했습니다.");
    return rendered;
  }
}
