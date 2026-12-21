import { GAS_URL } from "./config.js";
import { GasClient, GasError } from "./gas-client.js";
import { TTSManager } from "./tts-manager.js";
import { AudioEngine } from "./audio-engine.js";
import { drawCover, coverDataUrlAsync } from "./cover-art.js";

/* =========================================================================
 * ON AIR DESK — 앱 오케스트레이션
 *  - 제작(LIVE): gas.start → gas.turn 반복 → TTS 합성 → 오디오 예약 (파이프라이닝 + 백프레셔)
 *  - 재사용(LIVE 연출): start 응답의 기존 대본을 라이브처럼 재생 (Claude 호출 없음)
 *  - 다시 듣기(REPLAY): gas.load → 순차 합성/재생, WAV 내보내기
 * 신뢰할 수 없는 문자열(LLM/시트)은 textContent/createElement로만 DOM에 넣는다.
 * ========================================================================= */

/* ===== 공통 상수 (명세 4.1) ===== */
const LANGUAGE_LABELS = Object.freeze({
  en: "영어", ko: "한국어", ja: "일본어", ar: "아랍어", bg: "불가리아어", cs: "체코어",
  da: "덴마크어", de: "독일어", el: "그리스어", es: "스페인어", et: "에스토니아어",
  fi: "핀란드어", fr: "프랑스어", hi: "힌디어", hr: "크로아티아어", hu: "헝가리어",
  id: "인도네시아어", it: "이탈리아어", lt: "리투아니아어", lv: "라트비아어", nl: "네덜란드어",
  pl: "폴란드어", pt: "포르투갈어", ro: "루마니아어", ru: "러시아어", sk: "슬로바키아어",
  sl: "슬로베니아어", sv: "스웨덴어", tr: "튀르키예어", uk: "우크라이나어", vi: "베트남어",
});

const TONE_LABELS = Object.freeze({
  friendly: "친근한 대화",
  debate: "진지한 토론",
  playful: "유쾌한 수다",
  interview: "심층 인터뷰",
  news: "뉴스 브리핑",
});

const VOICES = Object.freeze(["M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5"]);
const VOICE_LABELS = Object.freeze({
  M1: "남성 1", M2: "남성 2", M3: "남성 3", M4: "남성 4", M5: "남성 5",
  F1: "여성 1", F2: "여성 2", F3: "여성 3", F4: "여성 4", F5: "여성 5",
});

// 진행자 판정용 역할 단어 (서버 resolveHostIndex_와 같은 규칙, 1.4)
const HOST_WORDS = Object.freeze(["mc", "엠씨", "사회자", "앵커", "호스트", "host", "anchor", "메인mc"]);

// 화면에는 수준 라벨만 쓴다 (모델 이름은 표시하지 않음, 1.1)
const LEVELS = Object.freeze(["top", "high", "mid", "low"]);
const LEVEL_LABELS = Object.freeze({ top: "최상", high: "상", mid: "중", low: "하" });

const MIN_SPEAKERS = 2;
const MAX_SPEAKERS = 6;

const DEFAULT_CAST = Object.freeze([
  Object.freeze({ name: "지훈", role: "진행자", persona: "차분하고 재치 있는 메인 진행자", level: "mid", voice: "M1" }),
  Object.freeze({ name: "서연", role: "전문가", persona: "주제를 깊이 연구해 온 전문가", level: "top", voice: "F1" }),
  Object.freeze({ name: "민수", role: "게스트", persona: "호기심 많은 청취자 대표", level: "low", voice: "M2" }),
  Object.freeze({ name: "하은", role: "비평가", persona: "날카로운 질문을 던지는 비평가", level: "high", voice: "F2" }),
  Object.freeze({ name: "도윤", role: "게스트", persona: "현장 경험이 풍부한 실무자", level: "mid", voice: "M3" }),
  Object.freeze({ name: "지아", role: "일반인", persona: "솔직한 생활 밀착형 시선의 청취자", level: "low", voice: "F3" }),
]);
const DEFAULT_COUNT = 3;

// ① 단계 예시 주제 (기본 3인 출연진 시드 회차와 같은 주제)
const TOPIC_EXAMPLES = Object.freeze([
  "잠 잘 자는 법, 수면의 과학",
  "블랙홀은 정말 모든 것을 삼킬까",
  "케이팝이 세계를 사로잡은 비결",
  "구독 서비스, 나도 모르게 새는 돈",
]);

const STEP_HINTS = Object.freeze({
  1: "① 방송 주제를 적거나 예시를 고른 뒤 [다음]을 누르세요.",
  2: "② 출연 인원과 방송 길이(분)를 정한 뒤 [다음]을 누르세요.",
  3: "③ 화자를 눌러 이름·역할·수준·보이스를 정한 뒤 [다음]을 누르세요.",
  4: "④ 내용을 확인하고 ON AIR를 누르세요. 고칠 곳은 [수정]을 누르면 됩니다.",
});

// 주제 추천 (1.8): 비슷한 주제로 이미 만든 방송을 ①에서 먼저 보여 준다
const SUGGEST_HINT = "추천 방송은 저장된 대본과 출연진 그대로 재생됩니다.";
const SUGGEST_DEBOUNCE_MS = 900;   // 주제를 쓰다 멈추면 미리 조회
const SUGGEST_WAIT_MS = 8000;      // [다음]에서 결과를 기다리는 최대 시간
const SUGGEST_CACHE_MAX = 40;
const SUGGEST_SERVER_VERSION = "1.4.0";

// 방송 길이 기준 (config.length가 오기 전 기본값, 1.7)
const DEFAULT_LENGTH = Object.freeze({
  defaultMinutes: 20, minMinutes: 3, maxMinutes: 300, secPerTurn: 17, secPerBreak: 56, adEveryMinutes: 10,
});

const DEFAULT_SETTINGS = Object.freeze({
  language: "ko",
  tone: "friendly",
  defaultMinutes: 20,
  ttsSpeed: 0.95,
  ttsSteps: "auto",
  overlapMs: 120,
  prefillSeconds: 210,
  webSearch: true,
  adsEnabled: true,
  adBreaks: "auto",
  reuseEnabled: true,
  reuseThreshold: 0.85,
  suggestEnabled: true,
  suggestThreshold: 0.8,
});

const STORAGE_KEYS = Object.freeze({
  conn: "onair.conn", cast: "onair.cast", topic: "onair.topic", length: "onair.length", wakeLock: "onair.wakeLock",
});

// 모바일(휴대폰·태블릿) 판정: 메모리·발열·백그라운드 제약에 맞춰 동작을 바꾼다
const IS_MOBILE = (() => {
  try {
    const nav = navigator;
    if (nav.userAgentData && typeof nav.userAgentData.mobile === "boolean" && nav.userAgentData.mobile) return true;
    const ua = nav.userAgent || "";
    if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle|Opera Mini|IEMobile/i.test(ua)) return true;
    // iPadOS 13+는 데스크톱 사파리처럼 보이므로 터치 지점 수로 판별
    return /Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1;
  } catch {
    return false;
  }
})();
const MODEL_SIZE_LABEL = "약 400MB";

const EXPR_LABELS = Object.freeze({ laugh: "웃음", sigh: "한숨", breath: "숨" });

const STATUS_LABELS = Object.freeze({
  planning: "기획 중",
  live: "진행 중",
  complete: "완료",
  stopped: "중단",
  error: "오류",
});

// 백프레셔 / 타이밍 (첫 구간을 넉넉히 받은 뒤에도 그만큼 앞서 가도록 여유를 둔다)
const BUFFER_LIMIT_SEC = 90;
const MAX_UNPLAYED_LINES = 8;
// 화면이 꺼졌거나 탭이 숨겨졌을 때: 타이머가 느려지므로 더 멀리 앞서 만들어 둔다
const HIDDEN_BUFFER_LIMIT_SEC = 180;
const HIDDEN_MAX_UNPLAYED_LINES = 16;
const BACKPRESSURE_POLL_MS = 300;
// 긴 회차(예상 길이가 이 분을 넘으면): 재생이 끝난 줄의 음성을 메모리에서 비운다 — WAV 내보내기 때 다시 합성
const LONG_SHOW_MINUTES_DESKTOP = 40;
const LONG_SHOW_MINUTES_MOBILE = 12;
// 모바일 파일 재생: 예상 길이가 이 분을 넘으면 파일을 모노로 (메모리 절반)
const FILE_STEREO_MAX_MINUTES = 60;
// 재생 중인 파일이 '전체'가 될 때 남은 길이가 이 초 이상이면 안내 토스트
const FILE_COMPLETE_TOAST_MIN_SEC = 30;
// 첫 구간 일괄 생성(prefill) 요청이 일시 오류로 실패했을 때 다시 시도하는 횟수
const PREFILL_RETRIES = 1;
const TURN_RETRIES = 2;
const LOG_LIMIT = 200;
const TOAST_MS = 4200;
const TOPIC_MAX = 500;

// 서버가 명확히 판정한(재시도해도 결과가 같은) 에러 코드
const DEFINITIVE_CODES = new Set([
  "BAD_REQUEST", "UNAUTHORIZED", "LOCKED", "NOT_CONFIGURED", "NOT_FOUND",
  "SEQ_MISMATCH", "EPISODE_CLOSED", "REFUSED",
]);

const CONFIG_GAS_URL = typeof GAS_URL === "string" ? GAS_URL.trim() : "";

/* ===== 상태 ===== */
const dom = {};
let gas = null;
let tts = null;
let audio = null;

let runCounter = 0;
let programCounter = 0;

const state = {
  mode: "standby",            // standby | live | replay
  conn: { gasUrl: "", pin: "" },
  cast: { count: DEFAULT_COUNT, speakers: DEFAULT_CAST.map((s) => ({ ...s })) },
  settings: { ...DEFAULT_SETTINGS },
  settingsFromSheet: false,
  lengthCfg: { ...DEFAULT_LENGTH },
  minutes: DEFAULT_LENGTH.defaultMinutes,   // ② 방송 길이(분)
  minutesSaved: false,                      // 사용자가 정한 길이가 있음 (없으면 운영자 기본값을 따름)
  wizard: { step: 1, open: 0 },             // 현재 단계, ③에서 펼친 화자
  view: "setup",                            // setup(설정 화면) | console(방송 화면)
  connected: false,
  connecting: false,
  entering: false,
  starting: false,
  exporting: false,
  exportStatus: "",
  run: null,                  // 진행 중인 실행(라이브/재사용/다시 듣기)
  program: null,              // 화면에 표시 중인 회차
  idleStatus: "대기",
  stripMode: "display",       // display | voice (다시 듣기: 보이스만 변경)
  stripSource: "user",        // "user" 또는 program.uid
  stripEls: [],
  stripFills: [],
  stripLevels: [],
  // 주제 추천: cache(주제 키 → Promise<추천[]>), declined(추천을 마다한 주제 키), shown(지금 보이는 추천)
  suggest: { cache: new Map(), declined: new Set(), shown: null, waiting: false, loadingId: "", lastId: "", unsupported: false, timer: 0 },
  tts: { initPromise: null, ready: false, failed: false, backend: "", cached: null },
  wake: { enabled: false, sentinel: null, requesting: false },
  hiddenAt: 0,                // 마지막으로 화면이 숨겨진 시각 (performance.now)
  ttsCancelGen: 0,            // 합성 대기 취소 세대 (정지 시 증가)
  fileNoted: false,           // 파일 재생 안내 로그를 남김
  fileRun: null,              // 파일 재생을 마지막으로 시작한 실행 (파일 완성을 받아 보관)
  autoFollow: true,
  programmaticScrollUntil: 0,
  toastTimer: 0,
  lastBufferPaint: 0,
};

/* ===== 유틸 ===== */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

// 실행이 중단되면 일찍 깨어나는 대기
async function abortableSleep(ms, run) {
  const end = performance.now() + ms;
  while (isRunActive(run)) {
    const left = end - performance.now();
    if (left <= 0) return;
    await sleep(Math.min(100, left));
  }
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function toInt(v, def) {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Math.trunc(Number(v));
  return def;
}

function toNumber(v, def) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return def;
}

function toBool(v, def) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["true", "1", "yes", "y", "예", "on"].includes(s)) return true;
    if (["false", "0", "no", "n", "아니오", "off"].includes(s)) return false;
  }
  return def;
}

function str(v, max, def) {
  if (typeof v === "string") return v.slice(0, max);
  if (typeof v === "number" && Number.isFinite(v)) return String(v).slice(0, max);
  return def;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatNumber(n) {
  const v = toNumber(n, 0);
  try {
    return Math.max(0, Math.round(v)).toLocaleString("ko-KR");
  } catch {
    return String(Math.max(0, Math.round(v)));
  }
}

function langLabel(code) {
  return LANGUAGE_LABELS[code] || (code ? String(code) : "—");
}

function prefersReducedMotion() {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function stripTags(text) {
  return String(text || "").replace(/<[^>]*>/g, "");
}

function hasSpeakableText(entry) {
  return stripTags(entry && entry.line ? entry.line.text : "").replace(/\s+/g, "").length > 0;
}

// 재생 길이 추정 (백프레셔용, 대략값)
function estimateSeconds(text, lang) {
  const chars = stripTags(text).replace(/\s+/g, "").length;
  const cps = lang === "ko" || lang === "ja" ? 7 : 15;
  const speed = toNumber(state.settings.ttsSpeed, 1) || 1;
  return chars / cps / speed + 0.4;
}

function isCancelled(err) {
  return !!err && err.name === "CancelledError";
}

function isTransientError(err) {
  if (!(err instanceof GasError)) return true; // 네트워크/예기치 못한 오류
  if (err.code === "CLAUDE_ERROR" || err.code === "BAD_RESPONSE" || err.code === "INTERNAL") return true;
  return !DEFINITIVE_CODES.has(err.code);
}

function describeError(err) {
  if (!err) return "알 수 없는 오류";
  if (err instanceof GasError) {
    switch (err.code) {
      case "UNAUTHORIZED": return "PIN이 올바르지 않습니다.";
      case "LOCKED": return "PIN 실패가 너무 많아 잠겼습니다. 10분 후 다시 시도하세요.";
      case "NOT_CONFIGURED": return `GAS 설정이 완료되지 않았습니다. ${err.message || ""}`.trim();
      case "REFUSED": return "Claude가 이 요청에 대한 응답을 거절했습니다. 주제나 캐릭터를 바꿔 보세요.";
      case "NOT_FOUND": return err.message || "요청한 회차를 찾을 수 없습니다.";
      case "BAD_RESPONSE": return err.message || "GAS 응답 형식이 올바르지 않습니다.";
      default: return `${err.message || "요청 실패"} [${err.code}]`;
    }
  }
  if (isCancelled(err)) return "취소되었습니다.";
  if (err.name === "AbortError") return "요청 시간이 초과되었습니다.";
  return err.message ? String(err.message) : String(err);
}

function readStorage(key) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null || raw === undefined) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 저장 불가(사파리 개인정보 모드 등) — 무시 */
  }
}

function effectiveUrl() {
  return CONFIG_GAS_URL || state.conn.gasUrl || "";
}

function isValidUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/* ===== 로그 / 토스트 / 힌트 ===== */
function addLog(level, message) {
  const lvl = level === "error" || level === "warn" ? level : "info";
  try {
    const fn = lvl === "error" ? console.error : lvl === "warn" ? console.warn : console.info;
    fn("[ON AIR]", message);
  } catch { /* noop */ }
  if (!dom.logPanel) return;
  const entry = el("div", `log-entry log-${lvl}`);
  const d = new Date();
  entry.append(
    el("span", "log-time", `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`),
    el("span", "log-msg", String(message)),
  );
  dom.logPanel.append(entry);
  while (dom.logPanel.childElementCount > LOG_LIMIT) dom.logPanel.firstElementChild.remove();
  dom.logPanel.scrollTop = dom.logPanel.scrollHeight;
}

function showToast(message, type = "info") {
  const t = dom.toast;
  if (!t) return;
  t.textContent = String(message);
  t.dataset.type = type;
  t.classList.toggle("is-error", type === "error");
  t.classList.toggle("is-warn", type === "warn");
  t.hidden = false;
  t.classList.add("is-visible");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    t.classList.remove("is-visible");
    t.hidden = true;
  }, type === "error" ? TOAST_MS + 2000 : TOAST_MS);
}

function reportError(err, prefix) {
  const msg = describeError(err);
  const full = prefix ? `${prefix}: ${msg}` : msg;
  addLog("error", full);
  showToast(full, "error");
}

function setHint(text, warn = false) {
  if (!dom.briefHint) return;
  dom.briefHint.textContent = text;
  dom.briefHint.classList.toggle("is-warn", !!warn);
}

/* ===== 설정 정규화 ===== */
function normalizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS };
  if (!raw || typeof raw !== "object") return s;
  if (typeof raw.language === "string" && raw.language.trim()) s.language = raw.language.trim();
  if (typeof raw.tone === "string" && TONE_LABELS[raw.tone]) s.tone = raw.tone;
  const dm = toInt(raw.defaultMinutes, NaN);
  if (Number.isFinite(dm) && dm >= 1) s.defaultMinutes = dm;
  const sp = toNumber(raw.ttsSpeed, NaN);
  if (Number.isFinite(sp) && sp >= 0.85 && sp <= 1.35) s.ttsSpeed = sp;
  if (raw.ttsSteps === "auto") s.ttsSteps = "auto";
  else {
    const st = toInt(raw.ttsSteps, NaN);
    if ([5, 8, 12].includes(st)) s.ttsSteps = st;
  }
  const ov = toNumber(raw.overlapMs, NaN);
  if (Number.isFinite(ov) && ov >= 0 && ov <= 400) s.overlapMs = ov;
  const pf = toNumber(raw.prefillSeconds, NaN);
  if (Number.isFinite(pf) && pf >= 0 && pf <= 300) s.prefillSeconds = Math.round(pf);
  s.webSearch = toBool(raw.webSearch, DEFAULT_SETTINGS.webSearch);
  s.adsEnabled = toBool(raw.adsEnabled, DEFAULT_SETTINGS.adsEnabled);
  if (raw.adBreaks === "auto") s.adBreaks = "auto";
  else {
    const ab = toInt(raw.adBreaks, NaN);
    if (Number.isFinite(ab) && ab >= 0 && ab <= 99) s.adBreaks = ab;
  }
  s.reuseEnabled = toBool(raw.reuseEnabled, DEFAULT_SETTINGS.reuseEnabled);
  const rt = toNumber(raw.reuseThreshold, NaN);
  if (Number.isFinite(rt) && rt >= 0 && rt <= 1) s.reuseThreshold = rt;
  s.suggestEnabled = toBool(raw.suggestEnabled, DEFAULT_SETTINGS.suggestEnabled);
  const sth = toNumber(raw.suggestThreshold, NaN);
  if (Number.isFinite(sth) && sth >= 0 && sth <= 1) s.suggestThreshold = sth;
  return s;
}

// 방송 길이(분) → 광고 브레이크 수·대화 턴 수 (서버와 같은 식, 1.4·1.7)
function lengthPlan(minutes) {
  const cfg = state.lengthCfg;
  const s = state.settings;
  let breaks = 0;
  if (s.adsEnabled) {
    breaks = s.adBreaks === "auto"
      ? Math.max(1, Math.ceil(minutes / cfg.adEveryMinutes - 1e-9))
      : Math.max(0, toInt(s.adBreaks, 0));
  }
  const turns = Math.max(8, Math.round((minutes * 60 - breaks * cfg.secPerBreak) / cfg.secPerTurn));
  return { breaks, turns };
}

function adsLabel(s) {
  if (!s.adsEnabled) return "끔";
  if (s.adBreaks === "auto") return `켬 · ${state.lengthCfg.adEveryMinutes}분마다 1회 이상`;
  if (s.adBreaks === 0) return "끔 (0회)";
  return `켬 · 회차당 ${s.adBreaks}회`;
}

function adsShortLabel(s) {
  if (!s.adsEnabled || s.adBreaks === 0) return "광고 끔";
  if (s.adBreaks === "auto") return `광고 ${state.lengthCfg.adEveryMinutes}분마다`;
  return `광고 회차당 ${s.adBreaks}회`;
}

// 초 → "약 3분 30초" (첫 구간 표시용)
function durationLabel(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m === 0) return `약 ${s}초`;
  return s ? `약 ${m}분 ${s}초` : `약 ${m}분`;
}

function prefillLabel(s) {
  return s.prefillSeconds > 0 ? `${durationLabel(s.prefillSeconds)} 먼저 생성` : "끔";
}

// 방송 설정 한 줄 요약 ("한국어 · 친근한 대화 · 광고 10분마다") — 방송 설정 상자·④ 확인 공통
function studioSummaryText(s = state.settings) {
  return `${langLabel(s.language)} · ${TONE_LABELS[s.tone] || s.tone} · ${adsShortLabel(s)}`;
}

function renderStudioInfo() {
  if (!dom.studioInfo) return;
  const s = state.settings;
  const rows = [
    ["언어", langLabel(s.language)],
    ["톤", TONE_LABELS[s.tone] || s.tone],
    ["기본 길이", `${s.defaultMinutes}분`],
    ["첫 구간", prefillLabel(s)],
    ["웹 검색", s.webSearch ? "켬 · 기획 때 자료 조사" : "끔"],
    ["광고", adsLabel(s)],
    ["재사용", s.reuseEnabled ? `켬 · 기준 ${s.reuseThreshold}` : "끔"],
    ["주제 추천", s.suggestEnabled ? `켬 · 기준 ${s.suggestThreshold}` : "끔"],
  ];
  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    const row = el("div", "info-row");
    row.append(el("dt", "", k), el("dd", "", v));
    frag.append(row);
  }
  dom.studioInfo.replaceChildren(frag);
  if (dom.studioSummary) dom.studioSummary.textContent = studioSummaryText(s);
  dom.studioInfo.title = state.settingsFromSheet
    ? "시트 Settings 탭 값 (운영자 설정)"
    : "기본값 — 접속하면 시트 Settings 값으로 갱신됩니다";
}

/* ===== 출연진 ===== */
function normalizeSpeaker(raw, fallback, { keepEmptyName = false } = {}) {
  const fb = fallback || DEFAULT_CAST[0];
  const s = raw && typeof raw === "object" ? raw : {};
  let name = str(s.name, 20, fb.name);
  if (!keepEmptyName && !name.trim()) name = fb.name;
  return {
    name,
    role: str(s.role, 20, fb.role),
    persona: str(s.persona, 200, fb.persona),
    level: LEVELS.includes(s.level) ? s.level : fb.level,
    voice: VOICES.includes(s.voice) ? s.voice : fb.voice,
  };
}

function normalizeEpisodeSpeakers(list) {
  const arr = Array.isArray(list) ? list.slice(0, MAX_SPEAKERS) : [];
  return arr.map((s, i) =>
    normalizeSpeaker(s, {
      name: `화자 ${i + 1}`,
      role: "",
      persona: "",
      level: "mid",
      voice: DEFAULT_CAST[i % DEFAULT_CAST.length].voice,
    }),
  );
}

// 브레이크 진행자 판정 (서버 resolveHostIndex_와 같은 규칙, 1.4) — 역할은 자유 입력이라 넓게 본다
function computeHostIndex(speakers) {
  const list = Array.isArray(speakers) ? speakers : [];
  const roles = list.map((s) => String((s && s.role) || "").trim());
  const compact = roles.map((r) => r.replace(/\s+/g, "").toLowerCase());
  let idx = roles.indexOf("진행자");
  if (idx < 0) idx = compact.findIndex((c) => (c.includes("진행") && !c.includes("공동")) || HOST_WORDS.includes(c));
  if (idx < 0) idx = compact.findIndex((c) => c.includes("진행"));
  return idx < 0 ? 0 : idx;
}

function userSpeakers() {
  return state.cast.speakers.slice(0, state.cast.count);
}

function saveCast() {
  writeStorage(STORAGE_KEYS.cast, { count: state.cast.count, speakers: state.cast.speakers });
}

/* ===== 상태 복원 ===== */
function restoreState() {
  const conn = readStorage(STORAGE_KEYS.conn);
  if (conn && typeof conn === "object") {
    state.conn.gasUrl = typeof conn.gasUrl === "string" ? conn.gasUrl.trim() : "";
    state.conn.pin = typeof conn.pin === "string" ? conn.pin : "";
  }
  const cast = readStorage(STORAGE_KEYS.cast);
  if (cast && typeof cast === "object") {
    const count = toInt(cast.count, DEFAULT_COUNT);
    state.cast.count = count >= MIN_SPEAKERS && count <= MAX_SPEAKERS ? count : DEFAULT_COUNT;
    const list = Array.isArray(cast.speakers) ? cast.speakers : [];
    // 빈 이름은 그대로 둔다(자동 작명). 예전 4명 저장값이면 5·6번은 기본 출연진으로 채워진다.
    state.cast.speakers = DEFAULT_CAST.map((fb, i) => normalizeSpeaker(list[i], fb, { keepEmptyName: !!list[i] }));
  }
  try {
    const topic = localStorage.getItem(STORAGE_KEYS.topic);
    if (typeof topic === "string" && dom.inputTopic) dom.inputTopic.value = topic.slice(0, TOPIC_MAX);
  } catch { /* noop */ }
  const minutes = toInt(readStorage(STORAGE_KEYS.length), NaN);
  if (Number.isFinite(minutes) && minutes >= 1) {
    state.minutes = minutes;
    state.minutesSaved = true;
  }
}

/* ===== 스트립 (출연진 표시 + 재생 모니터, 입력 없음) ===== */
function buildStrip(speaker, index, mode, { planning = false } = {}) {
  const strip = el("div", "strip");
  strip.dataset.index = String(index);
  strip.style.setProperty("--ch-color", `var(--ch-${index})`);

  const head = el("div", "strip-head");
  head.append(el("span", "strip-ch", `CH ${index + 1}`), el("span", "strip-lamp"));

  const rawName = String(speaker.name || "").trim();
  const name = el("div", "strip-name", rawName || (planning ? "이름 짓는 중…" : "자동 작명"));
  if (!rawName) name.classList.add("is-auto");
  const role = el("div", "strip-role", String(speaker.role || "").trim() || "출연자");

  const tier = el("div", "strip-tier");
  tier.append(el("span", "strip-tier-label", "수준"), el("span", "strip-level", LEVEL_LABELS[speaker.level] || "—"));

  const voiceLabel = el("label", "strip-voice-field");
  const voiceSelect = el("select", "strip-voice");
  for (const v of VOICES) {
    const opt = el("option", "", VOICE_LABELS[v]);
    opt.value = v;
    voiceSelect.append(opt);
  }
  voiceSelect.value = VOICES.includes(speaker.voice) ? speaker.voice : "M1";
  voiceSelect.disabled = mode !== "voice";
  voiceSelect.title = mode === "voice"
    ? "보이스 변경 — 아직 합성하지 않은 줄부터 적용됩니다"
    : "보이스는 ③ 화자 단계에서 정합니다";
  voiceLabel.append(el("span", "field-label", "보이스"), voiceSelect);

  const meter = el("div", "strip-meter");
  const fill = el("div", "strip-meter-fill");
  fill.style.setProperty("--level", "0");
  meter.append(fill);

  strip.append(head, name, role, tier, voiceLabel, meter);
  return { strip, fill };
}

function renderStrips(speakers, mode, source, opts = {}) {
  state.stripMode = mode;
  state.stripSource = source;
  const frag = document.createDocumentFragment();
  state.stripEls = [];
  state.stripFills = [];
  state.stripLevels = [];
  speakers.forEach((sp, i) => {
    const { strip, fill } = buildStrip(sp, i, mode, opts);
    state.stripEls.push(strip);
    state.stripFills.push(fill);
    state.stripLevels.push(0);
    frag.append(strip);
  });
  dom.channelStrips.replaceChildren(frag);
}

function refreshStrips() {
  const run = state.run;
  if (run && run.program) {
    // 다시 듣기 재생 중에도 보이스는 바꿀 수 있다 (아직 합성하지 않은 줄부터)
    renderStrips(run.program.speakers, run.kind === "replay" ? "voice" : "display", run.program.uid);
  } else if (run || state.starting) {
    renderStrips(userSpeakers(), "display", "user", { planning: true });
  } else if (state.program) {
    // 방송 화면의 회차를 보여 주는 동안은 그 회차 출연진 (다시 듣기면 보이스만 변경 가능)
    renderStrips(state.program.speakers, state.mode === "replay" ? "voice" : "display", state.program.uid);
  } else {
    renderStrips(userSpeakers(), "display", "user");
  }
}

function stripEl(index) {
  return state.stripEls[index] || null;
}

function clearStripThinking() {
  for (const s of state.stripEls) s.classList.remove("is-thinking");
}

// 다시 듣기: 스트립에서 보이스만 바꿀 수 있다
function onStripChange(e) {
  const target = e.target;
  if (!target || !target.classList || !target.classList.contains("strip-voice")) return;
  if (state.stripMode !== "voice") return;
  const strip = target.closest(".strip");
  const idx = strip ? toInt(strip.dataset.index, -1) : -1;
  const program = state.program;
  if (!program || !program.speakers[idx] || !VOICES.includes(target.value)) return;
  program.speakers[idx].voice = target.value;
  // 다 만들어 둔 음성 파일은 이전 보이스이므로 버린다 (진행 중인 실행의 파일도 보관하지 않음)
  program.file = null;
  if (state.run && state.run.program === program) state.run.voicesChanged = true;
  addLog("info", `${program.speakers[idx].name} 보이스를 ${VOICE_LABELS[target.value]}(으)로 바꿨습니다 (아직 합성하지 않은 줄부터 적용).`);
}

/* ===== 단계 화면: ① 주제 → ② 인원·길이 → ③ 화자 → ④ 확인 ===== */
function isBusy() {
  return !!state.run || state.starting || state.exporting || !!state.suggest.loadingId;
}

function topicText() {
  return String((dom.inputTopic && dom.inputTopic.value) || "").trim();
}

function renderWizard() {
  if (!dom.wizard || !dom.wizardSteps) return;
  const step = state.wizard.step;
  const busy = isBusy();
  const hasTopic = !!topicText();
  for (const panel of dom.wizard.querySelectorAll(".wizard-panel[data-step]")) {
    panel.hidden = toInt(panel.dataset.step, 0) !== step;
  }
  for (const btn of dom.wizardSteps.querySelectorAll(".wizard-step-btn[data-step]")) {
    const n = toInt(btn.dataset.step, 0);
    const li = btn.closest("li");
    if (li) {
      li.classList.toggle("is-current", n === step);
      li.classList.toggle("is-done", n < step);
    }
    if (n === step) btn.setAttribute("aria-current", "step");
    else btn.removeAttribute("aria-current");
    // 주제가 있으면 어느 단계로든 바로 이동 가능, 없으면 ①만
    btn.disabled = busy || (n > 1 && !hasTopic);
  }
}

function focusStep(step) {
  let target = null;
  if (step === 1) target = IS_MOBILE ? null : dom.inputTopic; // 휴대폰은 키보드가 갑자기 올라오지 않게
  else if (step === 2) target = dom.segSpeakers.querySelector("button.is-active") || dom.segSpeakers.querySelector("button");
  else if (step === 3) target = dom.castList.querySelector(".cast-item.is-open .cast-head") || dom.castList.querySelector(".cast-head");
  else target = dom.btnOnAir;
  if (!target) return;
  try {
    target.focus();
  } catch { /* noop */ }
}

function goStep(n, { focus = true } = {}) {
  const target = clamp(toInt(n, 1), 1, 4);
  if (target > 1 && !topicText()) {
    state.wizard.step = 1;
    renderWizard();
    setHint("방송 주제를 먼저 입력하세요.", true);
    if (focus) {
      try { dom.inputTopic.focus(); } catch { /* noop */ }
    }
    return false;
  }
  if (target >= 3) {
    const m = readMinutes();
    if (!m.ok) {
      state.wizard.step = 2;
      renderWizard();
      setHint(m.message, true);
      if (focus) {
        try {
          dom.inputMinutes.focus();
          dom.inputMinutes.select();
        } catch { /* noop */ }
      }
      return false;
    }
    if (target === 3) renderCastList();
    else renderReview();
  }
  state.wizard.step = target;
  renderWizard();
  setHint(STEP_HINTS[target]);
  if (focus) focusStep(target);
  return true;
}

function renderTopicExamples() {
  if (!dom.topicExamples) return;
  const frag = document.createDocumentFragment();
  for (const t of TOPIC_EXAMPLES) {
    const b = el("button", "topic-chip btn-plain", t);
    b.type = "button";
    b.dataset.topic = t;
    frag.append(b);
  }
  dom.topicExamples.replaceChildren(frag);
}

function saveTopic() {
  try {
    localStorage.setItem(STORAGE_KEYS.topic, String(dom.inputTopic.value || "").slice(0, TOPIC_MAX));
  } catch { /* noop */ }
}

function renderSeg() {
  if (!dom.segSpeakers) return;
  for (const b of dom.segSpeakers.querySelectorAll("button[data-count]")) {
    const active = toInt(b.dataset.count, 0) === state.cast.count;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-pressed", String(active));
  }
}

function renderCastPreview() {
  if (!dom.castPreview) return;
  dom.castPreview.textContent = userSpeakers()
    .map((s) => String(s.name || "").trim() || "자동 작명")
    .join(" · ");
}

// ② 방송 길이 입력값 (정수 분, 최소 3분). 화면에는 최대값을 두지 않고 서버 한도만 안내한다.
function readMinutes() {
  const cfg = state.lengthCfg;
  const raw = String((dom.inputMinutes && dom.inputMinutes.value) || "").trim();
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) {
    return { ok: false, message: `방송 길이를 분 단위 숫자로 입력하세요 (${cfg.minMinutes}분 이상).` };
  }
  const v = Math.round(n);
  if (v < cfg.minMinutes) return { ok: false, message: `방송 길이는 ${cfg.minMinutes}분 이상이어야 합니다.` };
  if (v > cfg.maxMinutes) return { ok: false, message: `한 회차는 최대 ${cfg.maxMinutes}분까지 만들 수 있습니다.` };
  return { ok: true, value: v };
}

function renderLengthPreview() {
  if (!dom.lengthPreview) return;
  const m = readMinutes();
  dom.lengthPreview.classList.toggle("is-warn", !m.ok);
  if (!m.ok) {
    dom.lengthPreview.textContent = m.message;
    return;
  }
  const { breaks, turns } = lengthPlan(m.value);
  dom.lengthPreview.textContent = `약 ${m.value}분 · 대화 약 ${turns}턴 · ${breaks > 0 ? `광고 ${breaks}회` : "광고 없음"}`;
}

function onMinutesInput() {
  const m = readMinutes();
  if (m.ok) {
    state.minutes = m.value;
    state.minutesSaved = true;
    writeStorage(STORAGE_KEYS.length, m.value);
    if (state.wizard.step === 2 && dom.briefHint.classList.contains("is-warn")) setHint(STEP_HINTS[2]);
  }
  renderLengthPreview();
}

function setMinutesInput(value) {
  if (!dom.inputMinutes) return;
  dom.inputMinutes.min = String(state.lengthCfg.minMinutes);
  dom.inputMinutes.value = String(value);
  renderLengthPreview();
}

/* ===== ④ 확인: 고른 내용을 한 번 짚어 본다 ===== */
function reviewRow(label, step, ...content) {
  const row = el("div", "review-row");
  const dd = el("dd");
  dd.append(...content);
  if (step) {
    const edit = el("button", "review-edit", "수정");
    edit.type = "button";
    edit.dataset.step = String(step);
    edit.setAttribute("aria-label", `${label} 수정`);
    dd.append(edit);
  }
  row.append(el("dt", "", label), dd);
  return row;
}

function renderReview() {
  if (!dom.reviewList) return;
  const frag = document.createDocumentFragment();
  frag.append(reviewRow("주제", 1, el("span", "review-value", topicText())));

  const m = readMinutes();
  const count = state.cast.count;
  if (m.ok) {
    const { breaks, turns } = lengthPlan(m.value);
    frag.append(reviewRow("인원·길이", 2,
      el("span", "review-value", `${count}명 · 약 ${m.value}분`),
      el("span", "review-sub", `대화 약 ${turns}턴 · ${breaks > 0 ? `광고 ${breaks}회` : "광고 없음"}`)));
  } else {
    frag.append(reviewRow("인원·길이", 2, el("span", "review-value", `${count}명`), el("span", "review-sub is-warn", m.message)));
  }

  const ul = el("ul", "review-cast");
  userSpeakers().forEach((sp, i) => {
    const li = el("li");
    li.style.setProperty("--ch-color", `var(--ch-${i})`);
    const raw = String(sp.name || "").trim();
    const name = el("span", "review-name", raw || "자동 작명");
    if (!raw) name.classList.add("is-auto");
    li.append(el("span", "review-ch", `CH ${i + 1}`), name, el("span", "review-sum", castSummary(sp)));
    ul.append(li);
  });
  frag.append(reviewRow("출연진", 3, ul));
  frag.append(reviewRow("방송 설정", 0, el("span", "review-value", studioSummaryText())));
  dom.reviewList.replaceChildren(frag);
}

/* ===== ③ 화자 목록 (아코디언: 한 번에 하나만 펼침) ===== */
function castSummary(sp) {
  const role = String(sp.role || "").trim() || "역할 자유";
  return `${role} · ${LEVEL_LABELS[sp.level] || "—"} · ${VOICE_LABELS[sp.voice] || sp.voice || "—"}`;
}

function updateCastHead(li, sp) {
  const nameEl = li.querySelector(".cast-name");
  const raw = String(sp.name || "").trim();
  if (nameEl) {
    nameEl.textContent = raw || "자동 작명";
    nameEl.classList.toggle("is-auto", !raw);
  }
  const sum = li.querySelector(".cast-sum");
  if (sum) sum.textContent = castSummary(sp);
}

function buildCastItem(sp, index, open) {
  const li = el("li", "cast-item");
  li.dataset.index = String(index);
  li.style.setProperty("--ch-color", `var(--ch-${index})`);
  li.classList.toggle("is-open", open);

  const bodyId = `castBody${index}`;
  const head = el("button", "cast-head btn-plain");
  head.type = "button";
  head.setAttribute("aria-expanded", String(open));
  head.setAttribute("aria-controls", bodyId);
  head.append(el("span", "cast-ch", `CH ${index + 1}`), el("span", "cast-name"), el("span", "cast-sum"));

  const body = el("div", "cast-body");
  body.id = bodyId;
  body.hidden = !open;

  const nameLabel = el("label", "field");
  const nameInput = el("input", "cast-input-name");
  nameInput.type = "text";
  nameInput.maxLength = 20;
  nameInput.value = sp.name || "";
  nameInput.placeholder = "비우면 주제에 맞게 자동 작명";
  nameInput.autocomplete = "off";
  nameInput.spellcheck = false;
  nameInput.enterKeyHint = "next";
  nameLabel.append(el("span", "field-label", "이름"), nameInput);

  const roleLabel = el("label", "field");
  const roleInput = el("input", "cast-input-role");
  roleInput.type = "text";
  roleInput.maxLength = 20;
  roleInput.value = sp.role || "";
  roleInput.placeholder = "예: 진행자, 의사, 여행 작가";
  roleInput.setAttribute("list", "roleSuggestions");
  roleInput.autocomplete = "off";
  roleInput.enterKeyHint = "next";
  roleLabel.append(el("span", "field-label", "역할"), roleInput);

  const levelField = el("div", "field");
  const seg = el("div", "seg cast-level");
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", `CH ${index + 1} 수준`);
  for (const lv of LEVELS) {
    const b = el("button", "", LEVEL_LABELS[lv]);
    b.type = "button";
    b.dataset.level = lv;
    const active = sp.level === lv;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-pressed", String(active));
    seg.append(b);
  }
  levelField.append(el("span", "field-label", "수준"), seg);

  const voiceLabel = el("label", "field");
  const voiceSelect = el("select", "cast-input-voice");
  for (const v of VOICES) {
    const opt = el("option", "", VOICE_LABELS[v]);
    opt.value = v;
    voiceSelect.append(opt);
  }
  voiceSelect.value = VOICES.includes(sp.voice) ? sp.voice : "M1";
  voiceLabel.append(el("span", "field-label", "보이스"), voiceSelect);

  const details = el("details", "cast-persona");
  const persona = el("textarea", "cast-input-persona");
  persona.rows = 2;
  persona.maxLength = 200;
  persona.value = sp.persona || "";
  persona.placeholder = "예: 차분하고 재치 있는 메인 진행자";
  persona.setAttribute("aria-label", `CH ${index + 1} 캐릭터 설명`);
  details.append(el("summary", "", "캐릭터 설명 (선택)"), persona);

  body.append(nameLabel, roleLabel, levelField, voiceLabel, details);
  li.append(head, body);
  updateCastHead(li, sp);
  return li;
}

function renderCastList() {
  if (!dom.castList) return;
  if (state.wizard.open >= state.cast.count) state.wizard.open = 0;
  const frag = document.createDocumentFragment();
  userSpeakers().forEach((sp, i) => frag.append(buildCastItem(sp, i, i === state.wizard.open)));
  dom.castList.replaceChildren(frag);
}

function setCastOpen(index) {
  state.wizard.open = index;
  for (const li of dom.castList.querySelectorAll(".cast-item")) {
    const open = toInt(li.dataset.index, -1) === index;
    li.classList.toggle("is-open", open);
    const head = li.querySelector(".cast-head");
    if (head) head.setAttribute("aria-expanded", String(open));
    const body = li.querySelector(".cast-body");
    if (body) body.hidden = !open;
  }
}

function castItemOf(target) {
  const li = target && target.closest ? target.closest(".cast-item") : null;
  if (!li) return { li: null, idx: -1, sp: null };
  const idx = toInt(li.dataset.index, -1);
  return { li, idx, sp: state.cast.speakers[idx] || null };
}

// 출연진 값이 바뀌면 머리 요약·채널 스트립·② 미리보기를 바로 갱신하고 저장
function onCastEdited(li, sp) {
  updateCastHead(li, sp);
  saveCast();
  renderCastPreview();
  if (!state.run && !state.starting && state.mode !== "replay") refreshStrips();
}

function onCastInput(e) {
  if (isBusy()) return;
  const t = e.target;
  const { li, sp } = castItemOf(t);
  if (!sp) return;
  if (t.classList.contains("cast-input-name")) sp.name = t.value.slice(0, 20);
  else if (t.classList.contains("cast-input-role")) sp.role = t.value.slice(0, 20);
  else if (t.classList.contains("cast-input-persona")) sp.persona = t.value.slice(0, 200);
  else return;
  onCastEdited(li, sp);
}

function onCastChange(e) {
  if (isBusy()) return;
  const t = e.target;
  if (!t.classList.contains("cast-input-voice")) return;
  const { li, sp } = castItemOf(t);
  if (!sp || !VOICES.includes(t.value)) return;
  sp.voice = t.value;
  onCastEdited(li, sp);
}

function onCastClick(e) {
  if (isBusy()) return;
  const head = e.target.closest(".cast-head");
  if (head) {
    const { idx } = castItemOf(head);
    setCastOpen(state.wizard.open === idx ? -1 : idx);
    return;
  }
  const btn = e.target.closest("button[data-level]");
  if (!btn) return;
  const { li, sp } = castItemOf(btn);
  const level = btn.dataset.level;
  if (!sp || !LEVELS.includes(level)) return;
  sp.level = level;
  for (const b of li.querySelectorAll("button[data-level]")) {
    const active = b.dataset.level === level;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-pressed", String(active));
  }
  onCastEdited(li, sp);
}

// 이름·역할 칸의 Enter는 방송을 시작하지 않고 다음 칸으로 (한글 조합 중 Enter는 그대로 둔다)
function onCastKeydown(e) {
  if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
  const t = e.target;
  if (!t.classList || !(t.classList.contains("cast-input-name") || t.classList.contains("cast-input-role"))) return;
  e.preventDefault();
  const { li } = castItemOf(t);
  if (!li) return;
  const next = t.classList.contains("cast-input-name")
    ? li.querySelector(".cast-input-role")
    : li.querySelector(".cast-level button.is-active") || li.querySelector(".cast-level button");
  if (next) next.focus();
}

/* ===== 헤더 표시 ===== */
function tickClock() {
  if (!dom.clock) return;
  const d = new Date();
  dom.clock.textContent = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  try {
    dom.clock.dateTime = d.toISOString();
  } catch { /* noop */ }
  // 모바일 파일 재생: '화면을 꺼도 약 N분 재생' 안내를 1초마다 갱신 (일시정지 중엔 생략)
  if (state.run && fileMode() && audio.state !== "paused") renderStatus();
}

function setTokenMeter(t) {
  const src = t && typeof t === "object" ? t : {};
  const inT = toNumber(src.inputTokens, 0);
  const outT = toNumber(src.outputTokens, 0);
  const cr = toNumber(src.cacheReadTokens, 0);
  const cw = toNumber(src.cacheWriteTokens, 0);
  if (dom.tokenIn) dom.tokenIn.textContent = formatNumber(inT);
  if (dom.tokenOut) dom.tokenOut.textContent = formatNumber(outT);
  if (dom.tokenCache) {
    dom.tokenCache.textContent = formatNumber(cr);
    dom.tokenCache.title = `캐시 읽기 ${formatNumber(cr)} · 캐시 쓰기 ${formatNumber(cw)}`;
  }
}

function setConnected(ok) {
  state.connected = !!ok;
  if (dom.btnConnect) {
    dom.btnConnect.classList.toggle("is-connected", !!ok);
    dom.btnConnect.title = ok ? "GAS 연결됨 — 접속 설정 열기" : "GAS 접속 설정";
  }
}

function renderModeBadge() {
  const m = state.mode;
  if (!dom.programMode) return;
  dom.programMode.textContent = m === "live" ? "LIVE" : m === "replay" ? "REPLAY" : "STANDBY";
  dom.programMode.classList.toggle("is-live", m === "live");
  dom.programMode.classList.toggle("is-replay", m === "replay");
}

function renderLamps() {
  const live = !!state.run && audio && audio.state !== "paused";
  if (dom.onairLamp) dom.onairLamp.classList.toggle("is-live", live);
}

function setAdLamp(on) {
  if (dom.adLamp) dom.adLamp.classList.toggle("is-live", !!on);
}

function renderStatus() {
  let text;
  if (state.exporting) text = state.exportStatus || "WAV 내보내는 중…";
  else if (state.run) {
    text = state.run.statusText || "진행 중";
    if (audio && audio.state === "paused") text = `일시정지 · ${text}`;
    else {
      const note = fileStatusNote();
      if (note) text = `${note} · ${text}`; // 한 줄 말줄임이라 안내를 앞에
    }
  } else if (state.starting) text = "준비 중…";
  else text = state.idleStatus || "대기";
  if (dom.transportStatus) dom.transportStatus.textContent = text;
}

function updateTransport() {
  const run = state.run;
  const paused = !!audio && audio.state === "paused";
  const busy = state.starting || state.exporting;
  const program = state.program;
  const canReplay = !run && !busy && state.mode === "replay" && !!program && program.entries.length > 0;
  dom.btnPlay.disabled = !((run && paused) || canReplay);
  dom.btnPause.disabled = !(run && run.program && !paused);
  dom.btnStop.disabled = !run;
  dom.btnExport.disabled = !!run || busy || !program || program.entries.length === 0;
}

function applyInputLocks() {
  const busy = isBusy();
  // 방송·다시 듣기 재생 중에는 단계 화면 전체를 잠근다 (fieldset disabled + 단계 버튼)
  if (dom.wizard) dom.wizard.disabled = busy;
  renderWizard();
  if (dom.briefForm) dom.briefForm.setAttribute("aria-busy", String(busy));
}

function updateAll() {
  renderModeBadge();
  renderLamps();
  updateTransport();
  applyInputLocks();
  renderBackButton();
  renderStatus();
  updateMediaSession();
  syncWakeLock();
}

/* ===== 잠금 화면 컨트롤(Media Session) / 화면 켜두기(Wake Lock) ===== */
let mediaArtwork = null;
let mediaSpeaker = "";
let mediaArtSrc = "";

// 잠금 화면에 보일 작은 'ON AIR' 이미지 (외부 파일 없이 캔버스로 한 번만 그림)
function mediaArtworkUrl() {
  if (mediaArtwork !== null) return mediaArtwork;
  mediaArtwork = "";
  try {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 512;
    const g = c.getContext("2d");
    g.fillStyle = "#121314";
    g.fillRect(0, 0, 512, 512);
    g.fillStyle = "#1b1d1f";
    g.fillRect(48, 48, 416, 416);
    g.shadowColor = "rgba(255, 59, 48, 0.85)";
    g.shadowBlur = 48;
    g.fillStyle = "#ff3b30";
    g.fillRect(96, 176, 320, 120);
    g.shadowBlur = 0;
    g.fillStyle = "#fff4ef";
    g.font = "bold 76px sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("ON AIR", 256, 238);
    g.fillStyle = "#ffb000";
    g.font = "bold 34px monospace";
    g.fillText("DESK", 256, 360);
    mediaArtwork = c.toDataURL("image/png");
  } catch {
    mediaArtwork = "";
  }
  return mediaArtwork;
}

function updateMediaSession(speakerLabel) {
  const ms = navigator.mediaSession;
  if (!ms) return;
  if (typeof speakerLabel === "string") mediaSpeaker = speakerLabel;
  try {
    const run = state.run;
    const program = state.program;
    if (!run || !program) {
      mediaSpeaker = "";
      ms.playbackState = "none";
      return;
    }
    if (typeof MediaMetadata === "function") {
      const meta = {
        title: program.episode.title || "ON AIR DESK",
        artist: mediaSpeaker || (run.kind === "replay" ? "다시 듣기" : "ON AIR DESK"),
        album: "ON AIR DESK",
      };
      // 회차 표지(512px, 제목 포함)를 잠금 화면 아트워크로. 아직 못 그렸으면 기본 이미지
      const art = program.coverUrl || mediaArtworkUrl();
      if (art) meta.artwork = [{ src: art, sizes: "512x512", type: "image/png" }];
      const cur = ms.metadata;
      if (!cur || cur.title !== meta.title || cur.artist !== meta.artist || mediaArtSrc !== art) {
        ms.metadata = new MediaMetadata(meta);
        mediaArtSrc = art;
      }
    }
    ms.playbackState = audio && audio.state === "paused" ? "paused" : "playing";
  } catch { /* 미지원 브라우저 */ }
}

function setupMediaSession() {
  const ms = navigator.mediaSession;
  if (!ms || typeof ms.setActionHandler !== "function") return;
  const set = (action, fn) => {
    try { ms.setActionHandler(action, fn); } catch { /* 지원하지 않는 액션 */ }
  };
  set("play", () => resumeOrPlay());
  set("pause", () => pausePlayback());
  set("stop", () => stopRun());
  for (const a of ["seekbackward", "seekforward", "seekto", "previoustrack", "nexttrack"]) set(a, null);
}

function wakeLockSupported() {
  return !!(navigator.wakeLock && typeof navigator.wakeLock.request === "function");
}

function renderWakeLockButton() {
  const b = dom.btnWakeLock;
  if (!b) return;
  b.hidden = !wakeLockSupported();
  b.setAttribute("aria-pressed", state.wake.enabled ? "true" : "false");
  b.title = state.wake.enabled
    ? "재생하는 동안 화면을 켜 둡니다 (누르면 끔)"
    : fileMode()
      ? "꺼짐 — 화면이 꺼지면 새 음성 합성이 멈춥니다 (만들어 둔 부분까지는 재생)"
      : "꺼짐 — 화면이 꺼지면 휴대폰에서는 재생이 멈출 수 있습니다";
}

// 파일 재생은 전체 파일이 재생되기 시작하면 화면을 꺼도 되므로 그 실행 동안은 다시 잡지 않는다
function wakeLockWanted() {
  return state.wake.enabled && !state.wake.blocked && !!state.run && !!audio
    && !state.run.fileCompleteNoted
    && audio.state !== "paused" && document.visibilityState === "visible";
}

// 재생 중(일시정지 아님)이고 화면이 보일 때만 화면 꺼짐을 막는다. 화면이 숨겨지면 브라우저가 자동 해제.
async function syncWakeLock() {
  if (!wakeLockSupported()) return;
  const s = state.wake;
  if (wakeLockWanted()) {
    if (s.sentinel || s.requesting) return;
    s.requesting = true;
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      sentinel.addEventListener("release", () => {
        if (s.sentinel === sentinel) s.sentinel = null;
      });
      s.sentinel = sentinel;
      if (!wakeLockWanted()) {
        s.sentinel = null;
        sentinel.release().catch(() => {});
      }
    } catch (err) {
      s.blocked = true; // 다음에 화면이 다시 보이거나 토글할 때 재시도
      addLog("warn", `화면 켜두기를 사용할 수 없습니다: ${describeError(err)}`);
    } finally {
      s.requesting = false;
    }
  } else if (s.sentinel) {
    const sentinel = s.sentinel;
    s.sentinel = null;
    try { await sentinel.release(); } catch { /* 이미 해제됨 */ }
  }
}

function toggleWakeLock() {
  state.wake.enabled = !state.wake.enabled;
  state.wake.blocked = false;
  writeStorage(STORAGE_KEYS.wakeLock, state.wake.enabled ? "on" : "off");
  renderWakeLockButton();
  syncWakeLock();
  showToast(state.wake.enabled
    ? "재생하는 동안 화면을 켜 둡니다."
    : fileMode()
      ? "화면 켜두기를 껐습니다. 화면이 꺼지면 새 음성 합성이 멈추고, 만들어 둔 부분까지만 재생됩니다."
      : "화면 켜두기를 껐습니다. 휴대폰은 화면이 꺼지면 재생이 멈출 수 있습니다.");
}

function onVisibilityChange() {
  if (document.visibilityState === "hidden") {
    state.hiddenAt = performance.now();
    // 모바일: 숨겨진 동안은 새 합성 작업을 워커로 보내지 않는다 (백그라운드 GPU 작업 실패 방지)
    if (IS_MOBILE && tts) tts.holdDispatch(true);
    return;
  }
  if (IS_MOBILE && tts) tts.holdDispatch(false);
  state.wake.blocked = false;
  // 화면이 다시 켜지면: 운영체제가 멈춘 오디오를 깨우고 화면 켜두기를 다시 요청
  if (state.run && audio) audio.wake();
  syncWakeLock();
  if (state.run) renderStatus();
}

async function resumeOrPlay() {
  if (state.run && audio.state === "paused") {
    try {
      // 재개는 제스처 안에서 바로 (모바일 파일 재생은 await 뒤에 재생하면 막힐 수 있다)
      const resumed = audio.resume();
      await audio.unlock();
      await resumed;
    } catch (err) {
      reportError(err, "재생을 재개하지 못했습니다");
    }
    updateAll();
    return;
  }
  startReplayPlayback();
}

function pausePlayback() {
  if (!state.run) return;
  try {
    audio.pause();
  } catch (err) {
    reportError(err, "일시정지 실패");
  }
  updateAll();
}

function setTurnCounter(current, total) {
  if (dom.turnCounter) dom.turnCounter.textContent = `${Math.max(0, current)} / ${Math.max(0, total)}`;
}

/* ===== 프로그램 영역 ===== */
function setProgramHeader(title, topic) {
  if (dom.programTitle) dom.programTitle.textContent = title || "제목 없음";
  if (dom.programTopic) dom.programTopic.textContent = topic || "";
}

function coverInfo(episode) {
  return {
    id: episode.id,
    title: episode.title,
    topic: episode.topic,
    speakers: episode.speakers,
    hostIndex: episode.hostIndex,
  };
}

// 프로그램 헤더 표지(회차가 정해지면 표시) + 잠금 화면 아트워크(512px)
function setProgramCover(program) {
  const c = dom.programCover;
  if (!program) {
    if (c) c.hidden = true;
    return;
  }
  const info = coverInfo(program.episode);
  if (c) {
    try {
      c.hidden = false;
      const css = c.getBoundingClientRect().width || 88;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      drawCover(c, info, { size: Math.round(css * dpr) });
      c.setAttribute("aria-label", `회차 표지: ${program.episode.title}`);
    } catch {
      c.hidden = true;
    }
  }
  if (!program.coverUrl && navigator.mediaSession) {
    coverDataUrlAsync(info, 512).then(
      (url) => {
        if (!url) return;
        program.coverUrl = url;
        if (state.program === program) updateMediaSession();
      },
      () => {},
    );
  }
}

function renderOutline(outline) {
  const frag = document.createDocumentFragment();
  (Array.isArray(outline) ? outline : []).forEach((item, i) => {
    const li = el("li", "outline-item", typeof item === "string" ? item : String(item ?? ""));
    li.dataset.index = String(i);
    frag.append(li);
  });
  dom.outlineList.replaceChildren(frag);
}

function setCurrentBeat(index) {
  const items = dom.outlineList.querySelectorAll(".outline-item");
  items.forEach((li, i) => {
    const cur = i === index;
    li.classList.toggle("is-current", cur);
    if (cur) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  });
}

function clearProgramView() {
  dom.transcript.replaceChildren();
  dom.outlineList.replaceChildren();
  setTurnCounter(0, 0);
  state.autoFollow = true;
  setAdLamp(false);
}

function computeBeat(talkIndex, totalTalk, outlineLen) {
  if (outlineLen <= 0) return -1;
  if (talkIndex <= 0) return 0;
  if (talkIndex >= totalTalk - 3) return outlineLen - 1;
  const span = Math.max(1, totalTalk - 4);
  return clamp(Math.floor(((talkIndex - 1) / span) * outlineLen), 0, outlineLen - 1);
}

function assignBeats(lines, outlineLen) {
  const totalTalk = lines.filter((l) => l.kind === "talk").length;
  let talk = 0;
  let last = outlineLen > 0 ? 0 : -1;
  return lines.map((l) => {
    if (l.kind === "talk") {
      last = computeBeat(talk, totalTalk, outlineLen);
      talk += 1;
    }
    return last;
  });
}

/* ===== 회차/줄 모델 ===== */
function normalizeEpisode(raw) {
  const ep = raw && typeof raw === "object" ? raw : {};
  const speakers = normalizeEpisodeSpeakers(ep.speakers);
  const hostIdx = toInt(ep.hostIndex, computeHostIndex(speakers));
  return {
    id: typeof ep.id === "string" ? ep.id : String(ep.id ?? ""),
    createdAt: ep.createdAt || "",
    status: typeof ep.status === "string" ? ep.status : "",
    title: typeof ep.title === "string" && ep.title.trim() ? ep.title : "제목 없음",
    topic: typeof ep.topic === "string" ? ep.topic : "",
    language: typeof ep.language === "string" && ep.language ? ep.language : state.settings.language,
    tone: typeof ep.tone === "string" ? ep.tone : "",
    targetTurns: toInt(ep.targetTurns, 0),
    plannedLines: toInt(ep.plannedLines, 0),
    adBreaks: Array.isArray(ep.adPlan) ? ep.adPlan.length : 0,
    hostIndex: hostIdx >= 0 && hostIdx < speakers.length ? hostIdx : 0,
    speakers,
    outline: Array.isArray(ep.outline) ? ep.outline.map((o) => String(o ?? "")) : [],
    research: Array.isArray(ep.research) ? ep.research.map((r) => String(r ?? "").trim()).filter(Boolean) : [],
    lineCount: toInt(ep.lineCount, 0),
    totals: ep.totals && typeof ep.totals === "object" ? ep.totals : null,
  };
}

function normalizeLine(raw, fallbackSeq) {
  const l = raw && typeof raw === "object" ? raw : {};
  const kind = ["talk", "break", "ad"].includes(l.kind) ? l.kind : "talk";
  return {
    seq: toInt(l.seq, fallbackSeq),
    kind,
    speakerIndex: toInt(l.speakerIndex, kind === "ad" ? -1 : 0),
    speakerName: typeof l.speakerName === "string" ? l.speakerName : String(l.speakerName ?? ""),
    level: typeof l.level === "string" ? l.level : "",
    model: typeof l.model === "string" ? l.model : "",
    text: typeof l.text === "string" ? l.text : String(l.text ?? ""),
    nextSpeaker: toInt(l.nextSpeaker, -1),
    voice: VOICES.includes(l.voice) ? l.voice : "",
    adSlot: typeof l.adSlot === "string" ? l.adSlot : "",
    adId: typeof l.adId === "string" ? l.adId : "",
  };
}

function createProgram(kind, episodeRaw) {
  const episode = normalizeEpisode(episodeRaw);
  return {
    uid: ++programCounter,
    kind,
    episode,
    speakers: episode.speakers.map((s) => ({ ...s })),
    lang: episode.language,
    hostIndex: episode.hostIndex,
    plannedLines: episode.plannedLines,
    entries: [],
    bySeq: new Map(),
  };
}

function resolveVoice(program, line) {
  if (VOICES.includes(line.voice)) return line.voice;
  const sp = program.speakers;
  const idx = line.speakerIndex;
  if (idx >= 0 && sp[idx] && VOICES.includes(sp[idx].voice)) return sp[idx].voice;
  const host = sp[program.hostIndex];
  if (host && VOICES.includes(host.voice)) return host.voice;
  return sp[0] && VOICES.includes(sp[0].voice) ? sp[0].voice : "M1";
}

function channelFor(program, line) {
  const idx = line.speakerIndex;
  return Number.isInteger(idx) && idx >= 0 && idx < program.speakers.length ? idx : -1;
}

function colorVarFor(line) {
  if (line.kind === "ad") return "var(--ch-ad)";
  const idx = line.speakerIndex;
  return idx >= 0 && idx < MAX_SPEAKERS ? `var(--ch-${idx})` : "var(--ch-ad)";
}

function fillLineText(p, text) {
  p.replaceChildren();
  const src = String(text || "");
  const re = /<(laugh|sigh|breath)>/gi;
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) p.append(document.createTextNode(src.slice(last, m.index)));
    p.append(el("span", "tag-expr", EXPR_LABELS[m[1].toLowerCase()] || m[1]));
    last = re.lastIndex;
  }
  if (last < src.length) p.append(document.createTextNode(src.slice(last)));
}

// 줄 메타: 화자 수준 라벨(모델 이름 아님). 광고는 성우 원고 / 진행자 낭독
function lineLevelText(line) {
  if (line.kind === "ad") return line.speakerIndex < 0 ? "광고 원고" : "진행자 낭독";
  return LEVEL_LABELS[line.level] || "";
}

function createLineElement(program, line) {
  const div = el("div", "line");
  if (line.kind === "ad") div.classList.add("is-ad");
  if (line.kind === "break") div.classList.add("is-break");
  div.dataset.seq = String(line.seq);
  div.dataset.speaker = String(line.speakerIndex);
  div.style.setProperty("--ch-color", colorVarFor(line));

  const meta = el("div", "line-meta");
  meta.append(el("span", "line-seq", `#${pad2(line.seq + 1)}`));
  let name = line.speakerName;
  if (!name && line.speakerIndex >= 0 && program.speakers[line.speakerIndex]) name = program.speakers[line.speakerIndex].name;
  meta.append(el("span", "line-speaker", name || (line.kind === "ad" ? "광고" : "—")));
  const levelText = lineLevelText(line);
  if (levelText) meta.append(el("span", "line-level", levelText));
  if (line.kind === "ad") meta.append(el("span", "line-badge", "광고"));
  else if (line.kind === "break") meta.append(el("span", "line-badge", "BREAK"));

  const p = el("p", "line-text");
  fillLineText(p, line.text);
  div.append(meta, p);
  return div;
}

const ENTRY_STATUS_CLASSES = ["is-pending", "is-ready", "is-playing", "is-done", "is-error"];

function setEntryStatus(entry, status) {
  entry.status = status;
  if (!entry.el) return;
  entry.el.classList.remove(...ENTRY_STATUS_CLASSES);
  if (status && status !== "idle") entry.el.classList.add(`is-${status}`);
}

function appendEntry(program, line) {
  const node = createLineElement(program, line);
  const entry = {
    seq: line.seq,
    line,
    el: node,
    status: "idle",
    audio: null,
    sampleRate: 0,
    duration: 0,
    voiceUsed: "",
    synthPromise: null,
    synthVoice: "",
    runToken: 0,
    beat: -1,
  };
  program.entries.push(entry);
  program.bySeq.set(line.seq, entry);
  dom.transcript.append(node);
  return entry;
}

/* ===== 자동 스크롤 ===== */
function playingElement() {
  return dom.transcript.querySelector(".line.is-playing");
}

function isElementVisibleIn(container, node) {
  if (!node) return false;
  const c = container.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  return r.bottom > c.top && r.top < c.bottom;
}

function onTranscriptScroll() {
  if (performance.now() < state.programmaticScrollUntil) return;
  const t = dom.transcript;
  const nearBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 48;
  // 사용자가 위로 스크롤하면 추적을 멈추고, 다시 재생 줄/바닥으로 돌아오면 재개
  state.autoFollow = nearBottom || isElementVisibleIn(t, playingElement());
}

function scrollToNode(node) {
  if (!state.autoFollow || !node) return;
  // 대본 박스 안에서만 스크롤한다 (scrollIntoView는 페이지 전체까지 움직여 헤더·램프가 화면 밖으로 밀려난다)
  const t = dom.transcript;
  if (!t || !t.contains(node)) return;
  const pad = 8;
  const c = t.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  let delta = 0;
  if (r.top < c.top + pad || r.height > c.height - 2 * pad) delta = r.top - c.top - pad; // 위로 벗어남 / 박스보다 큰 줄 → 줄 머리에 맞춤
  else if (r.bottom > c.bottom - pad) delta = r.bottom - c.bottom + pad; // 아래로 벗어남
  if (Math.abs(delta) < 1) return;
  state.programmaticScrollUntil = performance.now() + 900;
  const top = t.scrollTop + delta;
  if (typeof t.scrollTo === "function") {
    t.scrollTo({ top, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  } else {
    t.scrollTop = top;
  }
}

function followNewest(node) {
  if (!playingElement()) scrollToNode(node);
}

/* ===== TTS ===== */
function startPreload() {
  if (!tts) return null;
  if (state.tts.initPromise) return state.tts.initPromise;
  state.tts.failed = false;
  if (!state.tts.ready && dom.engineStatus) dom.engineStatus.textContent = "음성 모델 준비 중…";
  if (dom.btnLoadModel) dom.btnLoadModel.hidden = true;
  if (!state.tts.ready && IS_MOBILE && state.tts.cached === false) {
    showToast(`음성 모델(${MODEL_SIZE_LABEL})을 내려받습니다. Wi-Fi 연결을 권장합니다.`, "warn");
  }
  let p;
  try {
    // 모바일: 모델을 하나씩 올려 메모리 최고점을 낮추고(아이폰 탭 종료 방지), 합성 스텝을 가볍게
    p = Promise.resolve(tts.init({ backend: "auto", lowMemory: IS_MOBILE, mobile: IS_MOBILE }));
  } catch (err) {
    p = Promise.reject(err);
  }
  state.tts.initPromise = p;
  p.then(
    (info) => onTTSReady(info),
    (err) => {
      state.tts.failed = true;
      state.tts.initPromise = null;
      if (dom.engineStatus) dom.engineStatus.textContent = "음성 엔진 오류";
      if (dom.engineBadge) dom.engineBadge.textContent = "—";
      showModelButton("음성 모델 다시 불러오기");
      reportError(err, "음성 엔진 초기화 실패");
    },
  );
  return p;
}

function showModelButton(label) {
  if (!dom.btnLoadModel) return;
  dom.btnLoadModel.textContent = label;
  dom.btnLoadModel.hidden = false;
}

// 모바일·데이터 절약 모드: 자동으로 받지 않고 버튼으로 시작 (이미 받아 둔 모델이면 필요할 때 바로 불러옴)
async function prepareManualModelLoad(saveData) {
  let info = { complete: false };
  try {
    info = await tts.checkModelCache();
  } catch { /* 확인 실패 → 미설치로 취급 */ }
  if (state.tts.initPromise || state.tts.ready) return;
  state.tts.cached = !!info.complete;
  if (info.complete) {
    if (dom.engineStatus) dom.engineStatus.textContent = "음성 모델 저장됨 · 재생할 때 불러옵니다";
    showModelButton("음성 모델 불러오기");
  } else {
    if (dom.engineStatus) {
      dom.engineStatus.textContent = saveData
        ? `데이터 절약 모드 · 음성 모델 ${MODEL_SIZE_LABEL} 미설치`
        : `음성 모델 미설치 · ${MODEL_SIZE_LABEL}, Wi-Fi 권장`;
    }
    showModelButton(`음성 모델 받기 (${MODEL_SIZE_LABEL})`);
  }
}

async function ensureTTSReady() {
  if (!tts) throw new Error("이 브라우저에서는 음성 엔진을 사용할 수 없습니다.");
  const p = startPreload();
  if (!p) throw new Error("음성 엔진을 초기화할 수 없습니다.");
  await p;
}

function onTTSReady(info) {
  const backend = info && info.backend ? info.backend : tts && tts.backend;
  const sr = (info && info.sampleRate) || (tts && tts.sampleRate) || 44100;
  if (state.tts.ready && state.tts.backend === backend) return;
  state.tts.ready = true;
  state.tts.backend = backend || "";
  if (dom.engineBadge) dom.engineBadge.textContent = backend === "webgpu" ? "WebGPU" : backend === "wasm" ? "WASM" : "—";
  if (dom.engineStatus) dom.engineStatus.textContent = `준비됨 · ${(sr / 1000).toFixed(1)}kHz`;
  if (dom.engineProgressFill) dom.engineProgressFill.style.width = "100%";
  addLog("info", `음성 엔진 준비 완료 (${backend === "webgpu" ? "WebGPU" : "WASM"})`);
}

function onTTSProgress(e) {
  if (state.tts.ready) return; // 준비 후 보이스 지연 로딩 진행률은 표시하지 않음
  const d = e.detail || {};
  let pct = toNumber(d.percent, NaN);
  if (!Number.isFinite(pct)) {
    const total = toNumber(d.overallTotal, 0);
    pct = total > 0 ? (toNumber(d.overallLoaded, 0) / total) * 100 : 0;
  }
  pct = clamp(pct, 0, 100);
  if (dom.engineProgressFill) dom.engineProgressFill.style.width = `${pct.toFixed(1)}%`;
  if (dom.engineProgress) dom.engineProgress.setAttribute("aria-valuenow", String(Math.round(pct)));
  if (dom.engineStatus) {
    dom.engineStatus.textContent = d.stage === "compile"
      ? "모델 준비 중…"
      : `모델 다운로드 ${Math.floor(pct)}%`;
  }
}

function cancelTTSPending() {
  state.ttsCancelGen += 1; // 화면 복귀를 기다리는 재시도도 취소
  try {
    if (tts) tts.cancelPending();
  } catch { /* noop */ }
}

function cancelledError() {
  const err = new Error("합성이 취소되었습니다.");
  err.name = "CancelledError";
  return err;
}

// 화면이 다시 보일 때까지 대기
function waitUntilVisible() {
  return new Promise((resolve) => {
    if (document.visibilityState !== "hidden") {
      resolve();
      return;
    }
    const on = () => {
      if (document.visibilityState === "hidden") return;
      document.removeEventListener("visibilitychange", on);
      resolve();
    };
    document.addEventListener("visibilitychange", on);
  });
}

// 줄 오디오 확보: 같은 보이스로 합성된 결과가 있으면 재사용
function ensureAudio(program, entry) {
  const voice = resolveVoice(program, entry.line);
  if (entry.audio && entry.voiceUsed === voice) {
    return Promise.resolve({ audio: entry.audio, sampleRate: entry.sampleRate, duration: entry.duration });
  }
  if (entry.synthPromise && entry.synthVoice === voice) return entry.synthPromise;
  const text = entry.line.text;
  const lang = program.lang || state.settings.language;
  const p = (async () => {
    await ensureTTSReady();
    const opts = { voice, lang, speed: state.settings.ttsSpeed, steps: state.settings.ttsSteps };
    const startedAt = performance.now();
    let res;
    try {
      res = await tts.synthesize(text, opts);
    } catch (err) {
      // 모바일: 화면이 숨겨진 동안(또는 작업 중 숨겨졌다가) 실패한 합성은 화면이 다시 보일 때 한 번 더
      const hiddenDuring = document.visibilityState === "hidden" || state.hiddenAt >= startedAt;
      if (!IS_MOBILE || isCancelled(err) || !hiddenDuring) throw err;
      const gen = state.ttsCancelGen;
      await waitUntilVisible();
      if (gen !== state.ttsCancelGen) throw cancelledError();
      res = await tts.synthesize(text, opts);
    }
    if (!res || !(res.audio instanceof Float32Array) || res.audio.length === 0) {
      throw new Error("합성 결과가 비어 있습니다.");
    }
    const sampleRate = toNumber(res.sampleRate, 44100) || 44100;
    const duration = toNumber(res.duration, res.audio.length / sampleRate);
    entry.audio = res.audio;
    entry.sampleRate = sampleRate;
    entry.duration = duration;
    entry.voiceUsed = voice;
    return { audio: res.audio, sampleRate, duration };
  })();
  entry.synthPromise = p;
  entry.synthVoice = voice;
  const clear = () => {
    if (entry.synthPromise === p) entry.synthPromise = null;
  };
  p.then(clear, clear);
  return p;
}

function hasFreshAudio(program, entry) {
  return !!entry.audio && entry.voiceUsed === resolveVoice(program, entry.line);
}

/* ===== 모바일 파일 재생 (화면 꺼짐 재생, 4.8) ===== */
function fileMode() {
  return !!audio && audio.outputMode === "file";
}

// 실행 시작 시: 예상 길이(계획 줄 수 × 대화 한 턴 길이)가 길면 파일을 모노로 (메모리 절반)
function prepareFileOutput(run) {
  const program = run && run.program;
  if (!fileMode() || !program) return;
  state.fileRun = run; // 파일 완성은 실행이 끝난 직후에 올 수도 있어 따로 기억
  const lines = toInt(program.plannedLines, 0) || program.entries.length;
  const minutes = (lines * state.lengthCfg.secPerTurn) / 60;
  audio.setFileOptions({ channels: minutes > FILE_STEREO_MAX_MINUTES ? 1 : 2 });
  if (!state.fileNoted) {
    state.fileNoted = true;
    addLog("info", "휴대폰에서는 만든 음성을 파일로 이어 붙여 재생합니다 — 만들어 둔 만큼은 화면을 꺼도 재생됩니다.");
  }
}

// 보관한 파일이 지금 보이스 구성과 같은지 비교하는 키
function voiceKeyOf(program) {
  return program.speakers.map((s) => s.voice).join(",");
}

function validStoredFile(program) {
  const f = program && program.file;
  return f && f.blob && f.voiceKey === voiceKeyOf(program) ? f : null;
}

// 상태 표시 앞 안내: 재생 중인 파일의 남은 길이 = 화면을 꺼도 들을 수 있는 길이
function fileStatusNote() {
  if (!fileMode() || !state.run) return "";
  const st = audio.fileStatus;
  if (!st || !st.active || !st.started) return "";
  if (st.complete) return "화면을 꺼도 끝까지 재생";
  const min = Math.floor(st.remaining / 60);
  return min >= 1 ? `화면을 꺼도 약 ${min}분 재생` : "화면을 켜 두세요";
}

// 파일 상태(재생 시작·교체·완성) → 다 만든 파일 보관, 완성 안내, 화면 켜둠 해제
function onFileStatus(e) {
  const run = state.fileRun;
  if (!run || !run.program) return;
  const program = run.program;
  if (!run.fileStored && !run.aborted && !run.voicesChanged && !run.synthFailed) {
    const file = audio.completeFile();
    const speakable = program.entries.filter((en) => hasSpeakableText(en)).length;
    if (file && file.clips.length === speakable && file.clips.every((c) => c.meta && c.meta.runToken === run.token)) {
      program.file = { ...file, voiceKey: voiceKeyOf(program) };
      run.fileStored = true;
      addLog("info", `전체 음성 파일 완성 (약 ${Math.max(1, Math.round(file.duration / 60))}분 · ${(file.blob.size / 1048576).toFixed(1)}MB) — 다시 재생·내보내기에 그대로 씁니다.`);
    }
  }
  if (state.run !== run) return;
  const st = (e && e.detail) || audio.fileStatus;
  if (st && st.complete && !run.fileCompleteNoted) {
    run.fileCompleteNoted = true;
    if (st.remaining >= FILE_COMPLETE_TOAST_MIN_SEC) {
      showToast("전체 음성이 준비됐어요. 이제 화면을 꺼도 끝까지 재생됩니다.");
      addLog("info", "전체 음성 파일로 재생 중 — 이제 화면을 꺼도 끝까지 재생됩니다.");
    }
    syncWakeLock(); // 화면 켜둠 해제 (이 실행 동안 다시 잡지 않음)
  }
  renderStatus();
}

function onPlayBlocked(e) {
  const d = (e && e.detail) || {};
  const reason = d.reason ? ` (${d.reason})` : "";
  addLog("warn", d.kind === "error" ? `음성 파일 재생 오류${reason}` : `재생이 막혔습니다${reason}`);
  showToast("재생이 멈췄습니다. 재생 버튼을 눌러 주세요.", "warn");
  updateAll();
}

/* ===== 실행(run) 관리 ===== */
function createRun(kind) {
  return {
    token: ++runCounter,
    kind,
    program: null,
    episodeId: "",
    aborted: false,
    chain: Promise.resolve(),
    placeholder: null,
    finishSent: false,
    generationDone: false,
    synthErrors: 0,
    synthFailed: false,       // 합성·예약에 실패한 줄이 있음 (그 실행의 파일은 보관하지 않음)
    statusText: "",
    lastEnqueueAt: 0,
    lastDrainAt: 0,
    voicesChanged: false,     // 실행 중 보이스를 바꿈 (파일 재생: 보관하지 않음)
    fileStored: false,        // 다 만든 파일을 program.file로 보관함
    fileCompleteNoted: false, // 재생 중인 파일이 '전체'가 됨 (안내·화면 켜둠 해제 완료)
  };
}

function isRunActive(run) {
  return !!run && !run.aborted && state.run === run;
}

function showPlaceholder(run, speakerIndex, seq, label = "") {
  clearPlaceholder(run);
  const program = run.program;
  const sp = program && speakerIndex >= 0 ? program.speakers[speakerIndex] : null;
  const div = el("div", "line is-thinking");
  div.dataset.speaker = String(sp ? speakerIndex : -1);
  if (Number.isInteger(seq)) div.dataset.seq = String(seq);
  div.style.setProperty("--ch-color", sp ? `var(--ch-${speakerIndex})` : "var(--ch-ad)");
  if (!sp) div.classList.add("is-ad");
  const meta = el("div", "line-meta");
  if (Number.isInteger(seq)) meta.append(el("span", "line-seq", `#${pad2(seq + 1)}`));
  meta.append(el("span", "line-speaker", sp ? sp.name : "광고"));
  const p = el("p", "line-text", label || (sp ? `${sp.name} · 생각 중` : "광고 준비 중"));
  div.append(meta, p);
  dom.transcript.append(div);
  run.placeholder = div;
  if (sp && state.stripSource === program.uid) {
    const s = stripEl(speakerIndex);
    if (s) s.classList.add("is-thinking");
  }
  followNewest(div);
}

function clearPlaceholder(run) {
  if (run && run.placeholder) {
    run.placeholder.remove();
    run.placeholder = null;
  }
  clearStripThinking();
}

function audioLooksIdle() {
  const pc = audio.pendingCount;
  const bs = audio.bufferedSeconds;
  return (typeof pc !== "number" || pc <= 0) && (typeof bs !== "number" || bs <= 0.05);
}

// 이벤트 누락 대비: 오디오가 완전히 비었는데 '재생 대기'로 남은 줄 정리
function reconcileIdle(run) {
  if (!run.program || run.lastEnqueueAt === 0) return;
  if (audio.state === "paused" || !audioLooksIdle()) return;
  if (performance.now() - run.lastEnqueueAt < 1500) return;
  let changed = false;
  for (const e of run.program.entries) {
    if (e.runToken === run.token && e.status === "ready") {
      setEntryStatus(e, "done");
      changed = true;
    }
  }
  if (changed) syncPlayingIndicators();
}

async function waitForBufferRoom(run) {
  // 모바일 파일 재생: 백프레셔 없이 최대한 앞서 만든다 (파일을 빨리 완성해 화면을 꺼도 끝까지 재생되게)
  if (fileMode()) return isRunActive(run);
  while (isRunActive(run)) {
    const program = run.program;
    let unplayed = 0;
    let pendingSec = 0;
    for (const e of program.entries) {
      if (e.runToken !== run.token) continue;
      if (e.status === "pending") {
        unplayed += 1;
        pendingSec += estimateSeconds(e.line.text, program.lang);
      } else if (e.status === "ready") {
        unplayed += 1;
      }
    }
    const buffered = toNumber(audio.bufferedSeconds, 0);
    // 화면이 꺼졌거나 다른 앱으로 전환된 동안은 타이머가 느려지므로 더 멀리 앞서 만들어 둔다
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const limitSec = hidden ? HIDDEN_BUFFER_LIMIT_SEC : BUFFER_LIMIT_SEC;
    const limitLines = hidden ? HIDDEN_MAX_UNPLAYED_LINES : MAX_UNPLAYED_LINES;
    if (buffered + pendingSec <= limitSec && unplayed < limitLines) return true;
    reconcileIdle(run);
    await sleep(BACKPRESSURE_POLL_MS);
  }
  return false;
}

function scheduleEntry(run, entry) {
  const program = run.program;
  entry.runToken = run.token;
  if (!hasSpeakableText(entry)) {
    setEntryStatus(entry, "done");
    return;
  }
  setEntryStatus(entry, "pending");
  // 합성 요청은 즉시 큐에 넣고(FIFO), 예약은 체인으로 줄 순서를 보장
  const settled = ensureAudio(program, entry).then(
    (r) => ({ ok: true, r }),
    (err) => ({ ok: false, err }),
  );
  run.chain = run.chain
    .then(async () => {
      const res = await settled;
      if (!isRunActive(run)) {
        if (entry.status === "pending") setEntryStatus(entry, "idle");
        return;
      }
      if (!res.ok) {
        if (isCancelled(res.err)) {
          setEntryStatus(entry, "idle");
          return;
        }
        setEntryStatus(entry, "error");
        run.synthErrors += 1;
        run.synthFailed = true;
        addLog("error", `#${pad2(entry.seq + 1)} 음성 합성 실패: ${describeError(res.err)}`);
        if (run.synthErrors >= 3) {
          showToast("음성 합성이 연속으로 실패해 진행을 중단합니다. 페이지를 새로고침한 뒤 다시 시도해 보세요.", "error");
          stopRun();
        }
        return;
      }
      run.synthErrors = 0;
      try {
        audio.enqueue({
          id: `${program.uid}-${entry.seq}-${run.token}`,
          speakerIndex: channelFor(program, entry.line),
          audio: res.r.audio,
          sampleRate: res.r.sampleRate,
          meta: { programUid: program.uid, runToken: run.token, seq: entry.seq, kind: entry.line.kind },
        });
        run.lastEnqueueAt = performance.now();
        setEntryStatus(entry, "ready");
        // 파일 재생: 엔진이 렌더할 때까지 들고 있다가 놓으므로 줄 음성은 바로 비운다
        if (fileMode()) releaseEntryAudio(entry);
      } catch (err) {
        setEntryStatus(entry, "error");
        run.synthFailed = true;
        addLog("error", `#${pad2(entry.seq + 1)} 재생 예약 실패: ${describeError(err)}`);
      }
    })
    .catch((err) => addLog("error", `재생 파이프라인 오류: ${describeError(err)}`));
}

async function waitForPlaybackEnd(run) {
  try {
    await run.chain;
  } catch { /* 체인 내부에서 처리됨 */ }
  // 이번 실행의 줄을 다 넣었음 → 파일 재생은 남은 줄을 렌더해 파일을 '전체'로 완성
  if (isRunActive(run)) {
    try {
      audio.endStream();
    } catch (err) {
      addLog("warn", `음성 파일 마무리 오류: ${describeError(err)}`);
    }
  }
  let idleSince = 0;
  while (isRunActive(run)) {
    const mine = run.program ? run.program.entries.filter((e) => e.runToken === run.token) : [];
    const pending = mine.some((e) => e.status === "pending");
    const outstanding = mine.filter((e) => e.status === "ready" || e.status === "playing");
    if (!pending && outstanding.length === 0) return true;
    if (!pending && run.lastDrainAt > run.lastEnqueueAt && audio.state !== "paused") {
      outstanding.forEach((e) => setEntryStatus(e, "done"));
      syncPlayingIndicators();
      return true;
    }
    if (!pending && audio.state !== "paused" && audioLooksIdle()) {
      if (!idleSince) idleSince = performance.now();
      const maxDur = outstanding.reduce((m, e) => Math.max(m, e.duration || 0), 0);
      if (audio.state === "idle" || performance.now() - idleSince > (maxDur + 1.5) * 1000) {
        outstanding.forEach((e) => setEntryStatus(e, "done"));
        syncPlayingIndicators();
        return true;
      }
    } else {
      idleSince = 0;
    }
    await sleep(250);
  }
  return false;
}

function finishEpisode(run, status) {
  if (!run || run.kind !== "live" || !run.episodeId || run.finishSent) return Promise.resolve();
  run.finishSent = true;
  return gas.finish(run.episodeId, status).then(
    () => addLog("info", `회차 상태를 '${STATUS_LABELS[status] || status}'(으)로 저장했습니다.`),
    (err) => addLog("warn", `회차 종료 기록 실패: ${describeError(err)}`),
  );
}

function endRun(run) {
  if (!run || state.run !== run) return;
  state.run = null;
  clearPlaceholder(run);
  setAdLamp(false);
  if (run.kind === "live" || run.kind === "reuse") state.mode = "standby";
  try {
    audio.idleOutput(); // 예약된 소리가 없으면 출력 요소를 쉬게 함(모바일)
  } catch { /* noop */ }
  refreshStrips();
  syncPlayingIndicators();
  updateAll();
  if (!state.run && !state.starting) setHint(STEP_HINTS[state.wizard.step]);
  // 회차 없이 끝남(시작 실패·기획 중 정지) → 설정 화면으로 (단계는 그대로)
  if (!run.program && state.view === "console") {
    setView("setup", { focus: !(dom.connectDialog && dom.connectDialog.open) });
  }
}

function stopRun() {
  const run = state.run;
  if (!run) return;
  run.aborted = true;
  cancelTTSPending();
  try {
    audio.stop();
  } catch (err) {
    addLog("warn", `오디오 정지 중 오류: ${describeError(err)}`);
  }
  clearPlaceholder(run);
  if (run.program) {
    for (const e of run.program.entries) {
      if (e.runToken === run.token && ["pending", "ready", "playing"].includes(e.status)) setEntryStatus(e, "idle");
    }
  }
  setAdLamp(false);
  if (run.kind === "live" && run.episodeId) {
    // 생성이 끝난 뒤의 정지는 회차를 '완료'로 유지
    finishEpisode(run, run.generationDone ? "complete" : "stopped");
  }
  state.idleStatus = run.kind === "replay" ? "다시 듣기 정지됨" : "방송 정지됨";
  addLog("info", run.kind === "replay" ? "다시 듣기를 정지했습니다." : "방송을 정지했습니다.");
  endRun(run);
}

function syncPlayingIndicators() {
  const program = state.program;
  const speaking = new Set();
  let adLive = false;
  if (program) {
    for (const e of program.entries) {
      if (e.status !== "playing") continue;
      if (e.line.kind === "ad") adLive = true;
      const idx = channelFor(program, e.line);
      if (idx >= 0) speaking.add(idx);
    }
  }
  const stripsShowProgram = program && state.stripSource === program.uid;
  state.stripEls.forEach((s, i) => s.classList.toggle("is-speaking", !!stripsShowProgram && speaking.has(i)));
  setAdLamp(adLive && !!state.run);
}

/* ===== 오디오 엔진 이벤트 ===== */
function entryFromEvent(ev) {
  const d = (ev && ev.detail) || {};
  const meta = d.meta || {};
  const program = state.program;
  if (!program || meta.programUid !== program.uid) return null;
  return program.bySeq.get(meta.seq) || null;
}

function onLineStart(ev) {
  const entry = entryFromEvent(ev);
  if (!entry) return;
  if (entry.status !== "error") setEntryStatus(entry, "playing");
  const program = state.program;
  if (program.kind === "replay") {
    const pos = program.entries.indexOf(entry);
    setTurnCounter(pos + 1, program.entries.length);
    if (entry.beat >= 0) setCurrentBeat(entry.beat);
  }
  syncPlayingIndicators();
  renderLamps();
  scrollToNode(entry.el);
  // 잠금 화면에 지금 말하는 사람 표시
  const line = entry.line;
  let who = line.speakerName;
  if (!who && line.speakerIndex >= 0 && program.speakers[line.speakerIndex]) who = program.speakers[line.speakerIndex].name;
  updateMediaSession(line.kind === "ad" ? `광고 · ${who || "스폰서"}` : who || "");
}

function onLineEnd(ev) {
  const entry = entryFromEvent(ev);
  if (!entry) return;
  if (entry.status === "playing" || entry.status === "ready") setEntryStatus(entry, "done");
  syncPlayingIndicators();
  const program = state.program;
  // (모바일 파일 재생은 엔진에 넘길 때 이미 비웠다)
  if (program && isLongShow(program) && !fileMode()) {
    releaseEntryAudio(entry);
    const id = ev && ev.detail && ev.detail.id;
    if (id) audio.releaseClip(id);
    if (!program.longNoted) {
      program.longNoted = true;
      addLog("info", "긴 회차라 재생이 끝난 줄의 음성은 메모리에서 비웁니다 (WAV 내보내기 때 다시 합성합니다).");
    }
  }
}

// 예상 길이(계획 줄 수 × 대화 한 턴 길이)가 데스크톱 40분·모바일 12분을 넘는 회차
function isLongShow(program) {
  const lines = toInt(program.plannedLines, 0) || program.entries.length;
  const limitMin = IS_MOBILE ? LONG_SHOW_MINUTES_MOBILE : LONG_SHOW_MINUTES_DESKTOP;
  return lines * state.lengthCfg.secPerTurn > limitMin * 60;
}

function releaseEntryAudio(entry) {
  entry.audio = null;
  entry.voiceUsed = "";
}

function onDrain() {
  if (state.run) state.run.lastDrainAt = performance.now();
  syncPlayingIndicators();
}

function onAudioStateChange() {
  renderLamps();
  updateTransport();
  renderStatus();
}

/* ===== VU / 버퍼 미터 ===== */
function vuLoop(now) {
  try {
    if (audio) {
      const levels = audio.getLevels();
      const ch = levels && Array.isArray(levels.channels) ? levels.channels : [];
      const fills = state.stripFills;
      for (let i = 0; i < fills.length; i++) {
        const v = clamp(toNumber(ch[i], 0), 0, 1);
        if (Math.abs(v - (state.stripLevels[i] || 0)) > 0.01 || (v === 0 && state.stripLevels[i] !== 0)) {
          fills[i].style.setProperty("--level", v.toFixed(3));
          state.stripLevels[i] = v;
        }
      }
      if (!state.lastBufferPaint || now - state.lastBufferPaint > 200) {
        state.lastBufferPaint = now;
        const buffered = toNumber(audio.bufferedSeconds, 0);
        if (dom.bufferMeterFill) dom.bufferMeterFill.style.width = `${clamp((buffered / BUFFER_LIMIT_SEC) * 100, 0, 100).toFixed(1)}%`;
        if (dom.bufferMeter) dom.bufferMeter.title = `버퍼 ${buffered.toFixed(1)}초`;
      }
    }
  } catch { /* 시각화 오류는 무시 */ }
  requestAnimationFrame(vuLoop);
}

/* ===== 제작(ON AIR) ===== */
function collectBriefSpeakers() {
  const list = userSpeakers().map((s) => ({
    name: String(s.name || "").trim().slice(0, 20),
    role: String(s.role || "").trim().slice(0, 20),
    persona: String(s.persona || "").trim().slice(0, 200),
    level: LEVELS.includes(s.level) ? s.level : "mid",
    voice: VOICES.includes(s.voice) ? s.voice : "M1",
  }));
  // 이름이 빈 화자는 디렉터가 주제·역할·캐릭터에 맞게 지어 준다 (1.3)
  return list;
}

async function startProduction() {
  if (isBusy()) return;
  const topic = topicText();
  if (!topic) {
    goStep(1);
    showToast("방송 주제를 입력하세요.", "warn");
    return;
  }
  if (topic.length > TOPIC_MAX) {
    goStep(1);
    setHint(`주제는 ${TOPIC_MAX}자 이내로 입력하세요.`, true);
    return;
  }
  const len = readMinutes();
  if (!len.ok) {
    goStep(2);
    showToast(len.message, "warn");
    return;
  }
  const minutes = len.value;
  if (!gas.isConfigured) {
    setHint("접속 PIN이 필요합니다.", true);
    openConnectDialog("먼저 PIN을 입력하고 입장하세요.");
    return;
  }
  // 다시 듣기 화면이었다면 대기 상태로 돌아온 뒤 시작
  if (state.mode === "replay") state.mode = "standby";
  const speakers = collectBriefSpeakers();
  if (!speakers) return;

  state.starting = true;
  updateAll();
  try {
    await audio.unlock();
  } catch (err) {
    state.starting = false;
    updateAll();
    reportError(err, "오디오를 시작할 수 없습니다");
    return;
  }
  startPreload();

  const run = createRun("live");
  run.statusText = "회차 기획 중…";
  state.run = run;
  state.starting = false;
  state.mode = "live";
  state.program = null;
  setView("console");

  try {
    audio.reset();
    audio.setupChannels(speakers.length);
    audio.setOverlap(state.settings.overlapMs);
  } catch (err) {
    addLog("warn", `오디오 채널 설정 오류: ${describeError(err)}`);
  }

  setTokenMeter(null);
  clearProgramView();
  setProgramHeader("회차 기획 중…", topic);
  setProgramCover(null);
  refreshStrips();
  const host = stripEl(computeHostIndex(speakers));
  if (host) host.classList.add("is-thinking");
  setHint("방송 중입니다. 정지하려면 트랜스포트의 정지 버튼을 누르세요.");
  updateAll();
  addLog("info", `ON AIR 요청 — 주제: ${topic.slice(0, 60)}${topic.length > 60 ? "…" : ""} · 약 ${minutes}분`);
  run.briefSpeakers = speakers;
  const brief = { topic, speakers, minutes };
  // 추천을 보고 [새로 만들기]를 고른 주제는 서버 재사용도 하지 않는다 (1.8)
  if (state.suggest.declined.has(topicKey(topic))) {
    brief.reuse = false;
    addLog("info", "추천 대신 새로 만들기를 고른 주제라 기존 대본을 재사용하지 않습니다.");
  }

  let data;
  try {
    data = await gas.start(brief);
  } catch (err) {
    clearStripThinking();
    if (state.run === run) {
      state.idleStatus = "시작 실패";
      if (err instanceof GasError && (err.code === "UNAUTHORIZED" || err.code === "LOCKED")) {
        addLog("error", `방송을 시작하지 못했습니다: ${describeError(err)}`);
        openConnectDialog(enterErrorMessage(err));
      } else {
        reportError(err, "방송을 시작하지 못했습니다");
      }
      endRun(run);
    }
    return;
  }
  clearStripThinking();

  if (run.aborted) {
    // 기획 중 정지됨: 새로 만든 회차는 중단 처리
    if (data && !data.reused && data.episode && data.episode.id) {
      run.episodeId = String(data.episode.id);
      finishEpisode(run, "stopped");
    }
    return;
  }
  if (!data || !data.episode) {
    reportError(new GasError("BAD_RESPONSE", "start 응답에 회차 정보가 없습니다."), "방송을 시작하지 못했습니다");
    endRun(run);
    return;
  }

  try {
    if (data.reused === true) await runReuse(run, data);
    else await runLive(run, data);
  } catch (err) {
    reportError(err, "방송 처리 중 오류");
    if (state.run === run) {
      run.aborted = true;
      cancelTTSPending();
      try { audio.stop(); } catch { /* noop */ }
      finishEpisode(run, run.generationDone ? "complete" : "stopped");
      endRun(run);
    }
  } finally {
    if (!state.run && !state.starting) setHint(STEP_HINTS[state.wizard.step]);
  }
}

async function runLive(run, data) {
  const program = createProgram("live", data.episode);
  run.program = program;
  run.episodeId = program.episode.id;
  state.program = program;
  if (!program.plannedLines) program.plannedLines = program.episode.targetTurns;
  if (!run.episodeId) throw new GasError("BAD_RESPONSE", "회차 ID가 없습니다.");
  prepareFileOutput(run);

  setProgramHeader(program.episode.title, program.episode.topic);
  setProgramCover(program);
  renderOutline(program.episode.outline);
  if (program.episode.outline.length) setCurrentBeat(0);
  refreshStrips();
  setTokenMeter(data.totals || null);
  logUsage(data.usage, "기획");
  logResearch(program.episode, data.usage);
  logAutoNames(run.briefSpeakers, program.speakers);
  setTurnCounter(0, program.plannedLines);
  run.statusText = "방송 중";
  updateAll();
  const ep = program.episode;
  const cfg = state.lengthCfg;
  const estMin = Math.max(1, Math.round((ep.targetTurns * cfg.secPerTurn + ep.adBreaks * cfg.secPerBreak) / 60));
  addLog("info", `「${ep.title}」 방송 시작 — 약 ${estMin}분 · 대화 ${ep.targetTurns}턴 · ${ep.adBreaks > 0 ? `광고 ${ep.adBreaks}회` : "광고 없음"} (계획 ${program.plannedLines}줄)`);

  let failed = null;
  try {
    // 1) 첫 구간(약 3~4분 분량)을 한 번에 받아 버퍼를 넉넉히 쌓은 뒤 출발
    let start = { nextSeq: 0, expected: program.hostIndex, done: false };
    if (toNumber(state.settings.prefillSeconds, 0) > 0) {
      const pre = await runPrefill(run);
      if (!isRunActive(run)) return;
      if (pre) start = pre;
    }
    // 2) 이후는 한 줄씩 생성 (백프레셔로 재생보다 앞서 감)
    if (start.done) run.generationDone = true;
    else await liveGenerationLoop(run, start.nextSeq, start.expected);
  } catch (err) {
    failed = err;
  }
  clearPlaceholder(run);
  if (!isRunActive(run)) return;

  if (failed) {
    reportError(failed, "대사 생성이 중단되었습니다");
    run.statusText = "생성 중단 · 남은 대사 재생 중";
  } else {
    run.statusText = "대본 완성 · 남은 대사 재생 중";
  }
  renderStatus();

  await waitForPlaybackEnd(run);
  if (!isRunActive(run)) return;
  await finishEpisode(run, run.generationDone ? "complete" : "stopped");
  if (!isRunActive(run)) return;
  state.idleStatus = run.generationDone ? "방송 완료 · WAV 내보내기 가능" : "방송 중단됨";
  if (run.generationDone) showToast("방송이 끝났습니다. WAV로 내보낼 수 있습니다.");
  addLog("info", run.generationDone ? "방송 완료" : "방송이 중단된 상태로 종료되었습니다.");
  endRun(run);
}

async function callTurnWithRetry(run, seq) {
  let attempt = 0;
  for (;;) {
    try {
      return await gas.turn(run.episodeId, seq);
    } catch (err) {
      if (!isRunActive(run)) throw err;
      if (attempt >= TURN_RETRIES || !isTransientError(err)) throw err;
      attempt += 1;
      addLog("warn", `대사 생성 재시도 (${attempt}/${TURN_RETRIES}): ${describeError(err)}`);
      await abortableSleep(1500 * attempt, run);
      if (!isRunActive(run)) throw err;
    }
  }
}

function logUsage(usage, label) {
  if (!usage || typeof usage !== "object") return;
  if (usage.fallback) addLog("warn", `${label}: 서버 측 대체 모델이 응답했습니다.`);
}

// 이름을 비워 둔 화자에게 디렉터가 지어 준 이름 기록
function logAutoNames(briefSpeakers, speakers) {
  if (!Array.isArray(briefSpeakers) || !Array.isArray(speakers)) return;
  const named = [];
  briefSpeakers.forEach((b, i) => {
    if (!String((b && b.name) || "").trim() && speakers[i] && speakers[i].name) named.push(`CH${i + 1} ${speakers[i].name}`);
  });
  if (named.length) addLog("info", `자동 작명: ${named.join(", ")}`);
}

// 기획 단계 웹 검색 결과(배경 자료) 기록
function logResearch(episode, usage) {
  const facts = episode && Array.isArray(episode.research) ? episode.research : [];
  const searches = usage && typeof usage === "object" ? toInt(usage.webSearches, 0) : 0;
  if (!facts.length) {
    if (state.settings.webSearch) addLog("info", "기획: 웹 검색 자료 없이 진행합니다.");
    return;
  }
  addLog("info", `기획: 웹 검색 ${searches || "?"}회로 배경 자료 ${facts.length}개를 모았습니다.`);
  facts.forEach((f, i) => addLog("info", `  자료 ${i + 1}. ${f}`));
}

// 첫 구간 일괄 생성(prefill) 줄들을 화면/재생 큐에 올린다
function acceptPrefillLines(run, data) {
  const program = run.program;
  const raw = Array.isArray(data.lines) ? data.lines : [];
  const beats = Array.isArray(data.beats) ? data.beats : [];
  const items = raw
    .map((l, i) => ({ line: normalizeLine(l, i), beat: toInt(beats[i], -1) }))
    .sort((a, b) => a.line.seq - b.line.seq);
  let first = null;
  let last = null;
  for (const it of items) {
    if (program.bySeq.has(it.line.seq)) {
      last = it;
      continue;
    }
    const entry = appendEntry(program, it.line);
    entry.beat = it.beat;
    if (!first) first = entry;
    last = it;
    scheduleEntry(run, entry);
  }
  if (first) followNewest(first.el); // 재생은 첫 줄부터 → 화면도 첫 줄에 맞춤
  if (last) {
    if (last.beat >= 0) setCurrentBeat(last.beat);
    setTurnCounter(last.line.seq + 1, program.plannedLines);
  }
  return last ? last.line : null;
}

/**
 * 첫 구간 일괄 생성: 방송 시작 전에 약 3~4분 분량을 한 번에 받아 둔다.
 * 반환: { nextSeq, expected, done } (그 뒤는 한 줄씩 생성) 또는 null(처음부터 한 줄씩 생성).
 */
async function runPrefill(run) {
  const program = run.program;
  const target = toNumber(state.settings.prefillSeconds, 0);
  const host = program.speakers[program.hostIndex];
  const label = `${host ? host.name : "진행자"} · 첫 구간 준비 중 (${durationLabel(target)} 분량)`;
  const t0 = performance.now();
  const tick = () => {
    if (!isRunActive(run)) return;
    run.statusText = `첫 구간 준비 중 · ${Math.round((performance.now() - t0) / 1000)}초`;
    renderStatus();
  };
  showPlaceholder(run, program.hostIndex, 0, label);
  tick();
  const timer = setInterval(tick, 1000);
  addLog("info", `첫 구간 ${durationLabel(target)} 분량을 먼저 만듭니다 (출연진 중 가장 높은 수준으로 한 번에 작성).`);

  let data = null;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        data = await gas.prefill(run.episodeId, 0);
        break;
      } catch (err) {
        if (!isRunActive(run)) return null;
        // 빠른 일시 오류(네트워크·비정상 응답)만 다시 시도. 서버는 멱등이라 저장된 줄은 그대로 돌려준다.
        const quickTransient = err instanceof GasError && (err.code === "NETWORK" || err.code === "BAD_RESPONSE");
        if (attempt < PREFILL_RETRIES && quickTransient) {
          addLog("warn", `첫 구간 요청 재시도: ${describeError(err)}`);
          await abortableSleep(1500, run);
          if (!isRunActive(run)) return null;
          continue;
        }
        addLog("warn", `첫 구간 일괄 생성 실패 → 한 줄씩 생성으로 진행합니다: ${describeError(err)}`);
        return null;
      }
    }
  } finally {
    clearInterval(timer);
    if (isRunActive(run)) clearPlaceholder(run);
  }
  if (!isRunActive(run)) return null;
  if (!data || typeof data !== "object") return null;

  if (data.totals) setTokenMeter(data.totals);
  logUsage(data.usage, "첫 구간");
  const planned = toInt(data.plannedLines, 0);
  if (planned > 0) program.plannedLines = planned;

  const lastLine = acceptPrefillLines(run, data);
  if (!lastLine) return null; // 받은 줄이 없으면 처음부터 한 줄씩

  const secs = Math.round((performance.now() - t0) / 1000);
  const count = Array.isArray(data.lines) ? data.lines.length : 0;
  const chunk = data.chunk && typeof data.chunk === "object" ? data.chunk : null;
  const chunkLines = chunk ? toInt(chunk.lines, 0) : 0;
  const how = chunk
    ? `최고 수준${LEVEL_LABELS[chunk.level] ? `(${LEVEL_LABELS[chunk.level]})` : ""}이 한 번에 ${chunkLines}줄${count > chunkLines ? ` + 이어서 ${count - chunkLines}줄` : ""}`
    : "한 줄씩 생성";
  addLog("info", `첫 구간 준비 완료: ${count}줄 · ${durationLabel(toNumber(data.seconds, 0))} 분량 (${how}, ${secs}초 소요)`);
  if (data.reason === "error" && data.error) {
    addLog("warn", `첫 구간 생성 중 오류로 여기서 멈췄습니다 — 다음 줄부터 이어서 생성합니다: ${data.error.message || data.error.code || ""}`);
  }
  run.statusText = "방송 중";
  renderStatus();
  return { nextSeq: lastLine.seq + 1, expected: toInt(data.nextSpeaker, -1), done: data.done === true };
}

async function liveGenerationLoop(run, startSeq = 0, startExpected = null) {
  const program = run.program;
  let seq = Math.max(0, toInt(startSeq, 0));
  let expected = Number.isInteger(startExpected) ? startExpected : program.hostIndex;
  let mismatches = 0;

  while (isRunActive(run)) {
    if (!(await waitForBufferRoom(run))) return;
    run.statusText = "방송 중 · 다음 대사 생성";
    renderStatus();
    showPlaceholder(run, expected, seq);

    let data;
    try {
      data = await callTurnWithRetry(run, seq);
    } catch (err) {
      clearPlaceholder(run);
      if (!isRunActive(run)) return;
      if (err instanceof GasError && err.code === "SEQ_MISMATCH") {
        const exp = toInt(err.details && err.details.expected, NaN);
        if (Number.isInteger(exp) && exp >= 0 && exp !== seq && mismatches < 5) {
          mismatches += 1;
          addLog("warn", `줄 번호 보정: ${seq} → ${exp}`);
          seq = exp;
          continue;
        }
      }
      if (err instanceof GasError && err.code === "EPISODE_CLOSED") {
        addLog("warn", "서버에서 회차가 이미 종료되었습니다.");
        return;
      }
      throw err;
    }
    clearPlaceholder(run);
    if (!isRunActive(run)) return;
    mismatches = 0;

    if (!data || !data.line || typeof data.line !== "object") {
      throw new GasError("BAD_RESPONSE", "turn 응답 형식이 올바르지 않습니다.");
    }
    const line = normalizeLine(data.line, seq);
    if (data.totals) setTokenMeter(data.totals);
    logUsage(data.usage, `#${pad2(line.seq + 1)}`);
    const planned = toInt(data.plannedLines, 0);
    if (planned > 0) program.plannedLines = planned;

    if (!program.bySeq.has(line.seq)) {
      const entry = appendEntry(program, line);
      entry.beat = Number.isInteger(data.beatIndex) ? data.beatIndex : -1;
      if (entry.beat >= 0) setCurrentBeat(entry.beat);
      setTurnCounter(line.seq + 1, program.plannedLines);
      followNewest(entry.el);
      scheduleEntry(run, entry);
    }

    seq = line.seq + 1;
    expected = toInt(data.nextSpeaker, -1);
    run.statusText = "방송 중";
    renderStatus();

    if (data.done === true) {
      run.generationDone = true;
      return;
    }
    if (program.plannedLines > 0 && seq >= program.plannedLines) {
      addLog("warn", "계획된 줄 수에 도달했지만 서버가 완료를 알리지 않았습니다.");
      return;
    }
  }
}

/* ===== 재사용(1.5): 모의 라이브 ===== */
async function runReuse(run, data) {
  run.kind = "reuse";
  const program = createProgram("reuse", data.episode);
  const rawLines = Array.isArray(data.lines) ? data.lines : [];
  const lines = rawLines.map((l, i) => normalizeLine(l, i)).sort((a, b) => a.seq - b.seq);
  if (!lines.length) throw new GasError("BAD_RESPONSE", "재사용할 대본이 비어 있습니다.");
  program.plannedLines = lines.length;
  run.program = program;
  state.program = program;

  try {
    audio.setupChannels(program.speakers.length);
    audio.setOverlap(state.settings.overlapMs);
    prepareFileOutput(run);
  } catch (err) {
    addLog("warn", `오디오 채널 설정 오류: ${describeError(err)}`);
  }

  const usage = data.usage && typeof data.usage === "object" ? data.usage : null;
  setTokenMeter(usage);
  setProgramHeader(program.episode.title, program.episode.topic);
  setProgramCover(program);
  renderOutline(program.episode.outline);
  refreshStrips();
  setTurnCounter(0, lines.length);
  run.statusText = "재사용 대본";
  updateAll();

  const match = data.match && typeof data.match === "object" ? data.match : {};
  const score = toNumber(match.score, NaN);
  const method = match.method === "judge" ? "판정" : "어휘 유사도";
  showToast(`비슷한 기존 회차 「${program.episode.title}」을 재사용합니다 (새 생성 없음)`);
  addLog(
    "info",
    `비슷한 기존 회차 「${program.episode.title}」을 재사용합니다 (새 생성 없음) — ${method}${Number.isFinite(score) ? ` ${score.toFixed(2)}` : ""}`,
  );

  const beats = assignBeats(lines, program.episode.outline.length);

  // 라이브와 같은 연출: 첫 구간(약 3~4분 분량)은 '첫 구간 준비 중' 뒤에 한 번에 등장 (짧게만 기다림)
  let i = 0;
  const target = toNumber(state.settings.prefillSeconds, 0);
  if (target > 0) {
    let acc = 0;
    let n = 0;
    while (n < lines.length && n < 40 && acc < target) {
      acc += estimateSeconds(lines[n].text, program.lang);
      n += 1;
    }
    if (n > 0) {
      const host = program.speakers[program.hostIndex];
      showPlaceholder(run, program.hostIndex, 0, `${host ? host.name : "진행자"} · 첫 구간 준비 중 (${durationLabel(target)} 분량)`);
      await abortableSleep(Math.min(3000, 800 + n * 150), run);
      clearPlaceholder(run);
      if (!isRunActive(run)) return;
      let first = null;
      for (; i < n; i++) {
        const line = lines[i];
        if (program.bySeq.has(line.seq)) continue;
        const entry = appendEntry(program, line);
        entry.beat = beats[i];
        if (!first) first = entry;
        scheduleEntry(run, entry);
      }
      if (first) followNewest(first.el);
      if (beats[n - 1] >= 0) setCurrentBeat(beats[n - 1]);
      setTurnCounter(n, lines.length);
    }
  }

  for (; i < lines.length; i++) {
    if (!(await waitForBufferRoom(run))) break;
    const line = lines[i];
    const expected = line.kind === "ad" && line.speakerIndex < 0 ? -1 : line.speakerIndex;
    showPlaceholder(run, expected, line.seq);
    const chars = stripTags(line.text).length;
    await abortableSleep(Math.min(1200, 400 + chars * 4), run);
    clearPlaceholder(run);
    if (!isRunActive(run)) break;
    if (program.bySeq.has(line.seq)) continue;
    const entry = appendEntry(program, line);
    entry.beat = beats[i];
    if (entry.beat >= 0) setCurrentBeat(entry.beat);
    setTurnCounter(i + 1, lines.length);
    followNewest(entry.el);
    scheduleEntry(run, entry);
  }
  if (!isRunActive(run)) return;

  run.statusText = "재사용 대본 · 남은 대사 재생 중";
  renderStatus();
  await waitForPlaybackEnd(run);
  if (!isRunActive(run)) return;
  state.idleStatus = "재사용 대본 재생 완료 · WAV 내보내기 가능";
  showToast("재사용 대본 재생이 끝났습니다.");
  addLog("info", "재사용 대본 재생 완료");
  endRun(run);
}

/* ===== 다시 듣기 ===== */
function enterReplay(episodeRaw, rawLines) {
  const program = createProgram("replay", episodeRaw);
  const seen = new Set();
  const lines = (Array.isArray(rawLines) ? rawLines : [])
    .map((l, i) => normalizeLine(l, i))
    .sort((a, b) => a.seq - b.seq)
    .filter((l) => (seen.has(l.seq) ? false : (seen.add(l.seq), true)));
  program.plannedLines = lines.length;

  state.program = program;
  state.mode = "replay";
  setView("console");
  clearProgramView();
  setProgramHeader(program.episode.title, program.episode.topic);
  setProgramCover(program);
  renderOutline(program.episode.outline);
  const beats = assignBeats(lines, program.episode.outline.length);
  lines.forEach((line, i) => {
    const entry = appendEntry(program, line);
    entry.beat = beats[i];
  });
  setTurnCounter(0, lines.length);
  setTokenMeter(program.episode.totals);
  state.idleStatus = lines.length ? `다시 듣기 준비 · ${lines.length}줄 · 재생 버튼을 누르세요` : "대본이 비어 있습니다";
  refreshStrips();
  updateAll();
  dom.transcript.scrollTop = 0;
  addLog("info", `「${program.episode.title}」 불러옴 (${lines.length}줄)`);
}

function exitReplay() {
  if (state.mode !== "replay" || state.run) return;
  state.mode = "standby";
  state.idleStatus = "대기";
  refreshStrips();
  updateAll();
}

async function startReplayPlayback() {
  const program = state.program;
  if (!program || state.mode !== "replay" || state.run || state.starting || state.exporting) return;
  if (!program.entries.length) return;
  try {
    await audio.unlock();
  } catch (err) {
    reportError(err, "오디오를 시작할 수 없습니다");
    return;
  }
  // 모바일: 다 만들어 둔 파일이 있고 보이스가 그대로면 합성 없이 그 파일을 처음부터
  const stored = fileMode() ? validStoredFile(program) : null;
  if (!stored) startPreload();

  const run = createRun("replay");
  run.program = program;
  run.statusText = "다시 듣기 재생 중";
  state.run = run;
  if (stored) {
    await playStoredFile(run, program, stored);
    return;
  }
  try {
    audio.reset();
    audio.setupChannels(program.speakers.length);
    audio.setOverlap(state.settings.overlapMs);
    prepareFileOutput(run);
  } catch (err) {
    addLog("warn", `오디오 채널 설정 오류: ${describeError(err)}`);
  }
  for (const e of program.entries) setEntryStatus(e, "idle");
  state.autoFollow = true;
  refreshStrips();
  updateAll();
  addLog("info", `다시 듣기 시작 — 「${program.episode.title}」`);

  try {
    for (const entry of program.entries) {
      if (!(await waitForBufferRoom(run))) break;
      scheduleEntry(run, entry);
    }
    if (!isRunActive(run)) return;
    run.statusText = "다시 듣기 · 남은 대사 재생 중";
    renderStatus();
    await waitForPlaybackEnd(run);
    if (!isRunActive(run)) return;
    state.idleStatus = "다시 듣기 완료 · WAV 내보내기 가능";
    addLog("info", "다시 듣기 완료");
    endRun(run);
  } catch (err) {
    reportError(err, "다시 듣기 중 오류");
    if (state.run === run) stopRun();
  }
}

// 보관한 전체 파일을 처음부터 재생 (합성 없음)
async function playStoredFile(run, program, file) {
  run.fileStored = true;
  run.fileCompleteNoted = true; // 처음부터 전체 파일 — 완성 안내 없이 화면 켜둠도 잡지 않음
  try {
    audio.reset();
    audio.setupChannels(program.speakers.length);
  } catch (err) {
    addLog("warn", `오디오 채널 설정 오류: ${describeError(err)}`);
  }
  const inFile = new Set(file.clips.map((c) => c.meta && c.meta.seq));
  for (const e of program.entries) {
    e.runToken = run.token;
    setEntryStatus(e, inFile.has(e.seq) ? "ready" : "idle");
  }
  state.autoFollow = true;
  refreshStrips();
  updateAll();
  addLog("info", `다시 듣기 시작 — 「${program.episode.title}」 (만들어 둔 음성 파일, 합성 없음)`);
  try {
    audio.playFile(file, { mapMeta: (meta) => ({ ...meta, runToken: run.token }) });
    run.statusText = "다시 듣기 재생 중";
    renderStatus();
    await waitForPlaybackEnd(run);
    if (!isRunActive(run)) return;
    state.idleStatus = "다시 듣기 완료 · WAV 내보내기 가능";
    addLog("info", "다시 듣기 완료");
    endRun(run);
  } catch (err) {
    reportError(err, "다시 듣기 중 오류");
    if (state.run === run) stopRun();
  }
}

/* ===== 주제 추천 (1.8): 비슷한 주제로 이미 만든 방송을 먼저 ===== */
// 서버 normalizeTopic_와 같은 정규화 (캐시·거절 목록의 키)
function topicKey(text) {
  let t = String(text || "");
  try {
    t = t.normalize("NFKC");
  } catch { /* noop */ }
  return t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function suggestAvailable() {
  return !!gas && gas.isConfigured && state.settings.suggestEnabled !== false && !state.suggest.unsupported;
}

function resetSuggestions() {
  clearTimeout(state.suggest.timer);
  state.suggest.cache.clear();
  state.suggest.shown = null;
  state.suggest.unsupported = false;
  renderTopicMatches();
}

function normalizeMatches(data) {
  const list = data && Array.isArray(data.matches) ? data.matches : [];
  return list
    .filter((m) => m && typeof m === "object" && typeof m.episodeId === "string" && m.episodeId)
    .slice(0, 3)
    .map((m) => ({
      episodeId: m.episodeId,
      title: String(m.title || "").trim() || "제목 없음",
      topic: String(m.topic || "").trim(),
      minutes: Math.max(0, toInt(m.minutes, 0)),
      score: toNumber(m.score, 0),
    }));
}

// 주제별 추천 결과 Promise<추천[]> (같은 주제는 한 번만 조회, 실패는 캐시하지 않음)
function fetchSuggestions(topic) {
  const key = topicKey(topic);
  if (!key || !suggestAvailable()) return Promise.resolve([]);
  const cache = state.suggest.cache;
  if (cache.has(key)) return cache.get(key);
  const p = gas.suggest(String(topic).slice(0, TOPIC_MAX), 3).then(
    (data) => normalizeMatches(data),
    (err) => {
      cache.delete(key);
      if (err instanceof GasError && err.code === "BAD_REQUEST" && /action/i.test(err.message || "")) {
        state.suggest.unsupported = true; // 이전 버전 서버
        addLog("info", `주제 추천은 서버 v${SUGGEST_SERVER_VERSION}부터 됩니다. 추천 없이 진행합니다.`);
      } else {
        addLog("warn", `비슷한 방송 확인 실패: ${describeError(err)}`);
      }
      return [];
    },
  );
  cache.set(key, p);
  if (cache.size > SUGGEST_CACHE_MAX) cache.delete(cache.keys().next().value);
  return p;
}

// 주제를 쓰다 멈추면 미리 조회해 둔다 ([다음]에서 기다리지 않게)
function scheduleSuggestPrefetch({ now = false } = {}) {
  clearTimeout(state.suggest.timer);
  const topic = topicText();
  if (Array.from(topic).length < 2 || !suggestAvailable()) return;
  if (state.suggest.declined.has(topicKey(topic))) return;
  if (now) {
    fetchSuggestions(topic);
    return;
  }
  state.suggest.timer = setTimeout(() => {
    if (topicText() === topic) fetchSuggestions(topic);
  }, SUGGEST_DEBOUNCE_MS);
}

// 주제가 바뀌면 보이던 추천은 숨기고(다른 주제의 추천이므로) 새로 미리 조회
function onTopicEdited({ prefetchNow = false } = {}) {
  const shown = state.suggest.shown;
  if (shown && shown.key !== topicKey(topicText())) {
    state.suggest.shown = null;
    renderTopicMatches();
  }
  scheduleSuggestPrefetch({ now: prefetchNow });
}

function matchesVisible() {
  const shown = state.suggest.shown;
  return !!shown && shown.matches.length > 0 && shown.key === topicKey(topicText());
}

function renderTopicMatches() {
  if (!dom.topicMatches || !dom.topicMatchList) return;
  const visible = matchesVisible();
  dom.topicMatches.hidden = !visible;
  if (visible) {
    const frag = document.createDocumentFragment();
    for (const m of state.suggest.shown.matches) {
      const loading = state.suggest.loadingId === m.episodeId;
      const li = el("li", "topic-match");
      li.classList.toggle("is-loading", loading);
      const btn = el("button", "topic-match-play btn-plain");
      btn.type = "button";
      btn.dataset.id = m.episodeId;
      const length = m.minutes > 0 ? `약 ${m.minutes}분` : "";
      btn.append(
        el("span", "topic-match-title", m.title),
        el("span", "topic-match-topic", m.topic),
        el("span", "topic-match-meta", loading ? "불러오는 중…" : [length, "바로 듣기"].filter(Boolean).join(" · ")),
      );
      btn.setAttribute("aria-label", `${m.title} — ${m.topic}${length ? `, ${length}` : ""}. 바로 듣기`);
      li.append(btn);
      frag.append(li);
    }
    dom.topicMatchList.replaceChildren(frag);
  } else {
    dom.topicMatchList.replaceChildren();
  }
  dom.topicMatchList.setAttribute("aria-busy", String(!!state.suggest.loadingId));
  dom.btnTopicNext.textContent = state.suggest.waiting ? "확인 중…" : visible ? "새로 만들기" : "다음";
  dom.btnTopicNext.disabled = state.suggest.waiting;
}

function focusMatch(id = "") {
  const list = dom.topicMatchList;
  if (!list) return;
  const target = (id && list.querySelector(`.topic-match-play[data-id="${CSS.escape(id)}"]`)) || list.querySelector(".topic-match-play");
  if (!target) return;
  try {
    target.focus();
  } catch { /* noop */ }
}

// ① [다음]: 비슷한 방송이 있으면 먼저 보여 주고, 없으면 ②로. 추천이 보이는 동안은 [새로 만들기]
async function onTopicNext() {
  if (isBusy() || state.suggest.waiting) return;
  const topic = topicText();
  if (!topic) {
    goStep(2); // 주제 없음 경고·포커스
    return;
  }
  const key = topicKey(topic);
  if (matchesVisible()) {
    state.suggest.declined.add(key);
    state.suggest.shown = null;
    renderTopicMatches();
    addLog("info", "추천 대신 새 방송을 만듭니다.");
    goStep(2);
    return;
  }
  if (!key || state.suggest.declined.has(key) || !suggestAvailable()) {
    goStep(2);
    return;
  }
  clearTimeout(state.suggest.timer);
  state.suggest.waiting = true;
  renderTopicMatches();
  setHint("비슷한 주제로 만든 방송이 있는지 확인하고 있어요…");
  let matches;
  try {
    matches = await Promise.race([fetchSuggestions(topic), sleep(SUGGEST_WAIT_MS).then(() => null)]);
  } finally {
    state.suggest.waiting = false;
  }
  // 기다리는 사이 주제가 바뀌었거나 다른 작업이 시작됨
  if (topicKey(topicText()) !== key || isBusy() || state.wizard.step !== 1 || state.view !== "setup") {
    renderTopicMatches();
    if (!isBusy() && state.wizard.step === 1) setHint(STEP_HINTS[1]);
    return;
  }
  if (matches === null) {
    addLog("warn", "비슷한 방송 확인이 늦어져 건너뜁니다.");
    matches = [];
  }
  if (matches.length) {
    state.suggest.shown = { key, matches };
    renderTopicMatches();
    setHint(SUGGEST_HINT);
    addLog("info", `비슷한 주제로 만든 방송 ${matches.length}편을 찾았습니다.`);
    focusMatch();
  } else {
    renderTopicMatches();
    goStep(2);
  }
}

// 추천 항목 → 그 회차를 바로 재생 (방송 화면, REPLAY)
async function playSuggestion(id) {
  if (!id || isBusy()) return;
  const shown = state.suggest.shown;
  const match = shown ? shown.matches.find((m) => m.episodeId === id) : null;
  if (!match) return;
  if (!gas.isConfigured) {
    openConnectDialog("먼저 PIN을 입력하고 입장하세요.");
    return;
  }
  // 클릭(사용자 제스처) 안에서 오디오를 깨워 둔다 — 모바일 자동 재생 제한
  const unlocking = audio.unlock().then(() => null, (err) => err);
  startPreload();
  state.suggest.loadingId = id;
  state.suggest.lastId = id;
  renderTopicMatches();
  updateAll();
  setHint(`「${match.title}」 불러오는 중…`);
  let data = null;
  try {
    data = await gas.load(id);
    if (!data || !data.episode) throw new GasError("BAD_RESPONSE", "load 응답에 회차 정보가 없습니다.");
  } catch (err) {
    reportError(err, "방송을 불러오지 못했습니다");
    data = null;
  } finally {
    state.suggest.loadingId = "";
    renderTopicMatches();
    updateAll();
  }
  if (!data) {
    setHint(SUGGEST_HINT);
    focusMatch(id);
    return;
  }
  if (isBusy()) return;
  enterReplay(data.episode, data.lines);
  const unlockErr = await unlocking;
  if (unlockErr) {
    reportError(unlockErr, "오디오를 시작할 수 없습니다 — 재생 버튼을 눌러 주세요");
    return;
  }
  startReplayPlayback();
}

/* ===== 화면 전환: 설정 화면(setup) ↔ 방송 화면(console) ===== */
function setView(view, { focus = true } = {}) {
  const v = view === "console" ? "console" : "setup";
  const changed = state.view !== v;
  state.view = v;
  if (dom.desk) dom.desk.dataset.view = v;
  renderBackButton();
  if (changed) {
    try {
      window.scrollTo(0, 0);
    } catch { /* noop */ }
  }
  if (!focus) return;
  requestAnimationFrame(() => {
    try {
      if (v === "console") dom.programTitle.focus({ preventScroll: true });
      else if (state.wizard.step === 1 && matchesVisible()) focusMatch(state.suggest.lastId);
      else focusStep(state.wizard.step);
    } catch { /* noop */ }
  });
}

// 방송 화면의 [새 방송]/[돌아가기]: 방송·재생·내보내기가 끝난 대기 상태에서만
function renderBackButton() {
  const b = dom.btnBackSetup;
  if (!b) return;
  b.hidden = state.view !== "console" || isBusy();
  b.textContent = state.mode === "replay" ? "돌아가기" : "새 방송";
}

function backToSetup() {
  if (isBusy()) return;
  const wasReplay = state.mode === "replay";
  if (wasReplay) exitReplay();
  else state.suggest.shown = null; // 새 방송: 추천 목록 없이 ①부터
  goStep(1, { focus: false });
  renderTopicMatches();
  setHint(wasReplay && matchesVisible() ? SUGGEST_HINT : STEP_HINTS[1]);
  setView("setup");
}

/* ===== WAV 내보내기 ===== */
function exportFileName(program) {
  const base = String(program.episode.title || "onair")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "")
    .replace(/\s+/g, "_")
    .slice(0, 60) || "onair";
  let d = new Date(program.episode.createdAt || Date.now());
  if (Number.isNaN(d.getTime())) d = new Date();
  return `${base}_${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}.wav`;
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function exportProgram() {
  const program = state.program;
  if (!program || state.run || state.exporting || state.starting || !program.entries.length) return;
  // 모바일: 다 만들어 둔 파일이 있고 보이스가 그대로면 그 파일을 그대로 저장 (22.05kHz)
  const stored = fileMode() ? validStoredFile(program) : null;
  if (stored) {
    const name = exportFileName(program);
    downloadBlob(stored.blob, name);
    showToast(`WAV 파일을 저장했습니다: ${name}`);
    addLog("info", `WAV 내보내기 완료 (만들어 둔 음성 파일 · ${(stored.blob.size / 1048576).toFixed(1)}MB · ${(stored.sampleRate / 1000).toFixed(2)}kHz)`);
    return;
  }
  try {
    await audio.unlock();
  } catch { /* 내보내기는 OfflineAudioContext로 동작 */ }
  state.exporting = true;
  state.exportStatus = "WAV 내보내기 준비 중…";
  updateAll();
  try {
    startPreload();
    const list = program.entries.filter((e) => hasSpeakableText(e));
    if (!list.length) throw new Error("내보낼 음성이 없습니다.");
    const long = isLongShow(program);
    audio.setupChannels(program.speakers.length);
    audio.setOverlap(state.settings.overlapMs);
    let exported = 0;
    // 줄을 차례로 넘긴다: 음성이 없으면 그때 합성, 긴 회차면 넘긴 뒤 다시 비운다 (엔진은 약 1분 블록씩 렌더)
    const blob = await audio.exportWav({
      clipCount: list.length,
      getClip: async (i) => {
        const entry = list[i];
        state.exportStatus = `WAV 만드는 중 ${i + 1} / ${list.length}`;
        renderStatus();
        let res;
        try {
          res = await ensureAudio(program, entry);
        } catch (err) {
          if (isCancelled(err)) throw err;
          addLog("warn", `#${pad2(entry.seq + 1)} 합성 실패로 내보내기에서 제외: ${describeError(err)}`);
          return null;
        }
        if (entry.status === "error") setEntryStatus(entry, "idle");
        exported += 1;
        const clip = { speakerIndex: channelFor(program, entry.line), audio: res.audio, sampleRate: res.sampleRate };
        if (long) releaseEntryAudio(entry);
        return clip;
      },
    });
    if (!(blob instanceof Blob)) throw new Error("WAV 생성 결과가 올바르지 않습니다.");
    const name = exportFileName(program);
    downloadBlob(blob, name);
    showToast(`WAV 파일을 저장했습니다: ${name}`);
    addLog("info", `WAV 내보내기 완료 (${exported}줄, ${(blob.size / 1048576).toFixed(1)}MB)`);
  } catch (err) {
    reportError(err, "WAV 내보내기 실패");
  } finally {
    state.exporting = false;
    state.exportStatus = "";
    updateAll();
  }
}

/* ===== 접속 (PIN + 입장) ===== */
const MIN_SERVER_VERSION = "1.3.0";

function compareVersion(a, b) {
  const pa = String(a || "").split(".").map((x) => toInt(x, 0));
  const pb = String(b || "").split(".").map((x) => toInt(x, 0));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

// 서버 상태 점검: 키/PIN 미설정, 이전 버전 서버(새 기능이 거절·무시됨) 안내
function checkServer(ping) {
  if (!ping || typeof ping !== "object") return;
  const configured = ping.configured || {};
  if (configured.apiKey === false) addLog("warn", "GAS에 ANTHROPIC_API_KEY가 설정되지 않았습니다.");
  if (configured.pin === false) addLog("warn", "GAS에 APP_PIN이 설정되지 않았습니다.");
  if (ping.version && compareVersion(ping.version, MIN_SERVER_VERSION) < 0) {
    const msg = `서버(GAS)가 이전 버전(v${ping.version})입니다. Code.gs를 다시 붙여넣고 새 버전으로 배포해야 방송 길이·5~6명 출연·자동 작명이 적용됩니다.`;
    addLog("warn", msg);
    showToast(msg, "warn");
  }
  // 주제 추천(suggest)은 v1.4.0부터 — 이전 서버면 추천 없이 진행
  state.suggest.unsupported = !!ping.version && compareVersion(ping.version, SUGGEST_SERVER_VERSION) < 0;
  if (state.suggest.unsupported) addLog("info", `주제 추천은 서버 v${SUGGEST_SERVER_VERSION}부터 됩니다. 추천 없이 진행합니다.`);
}

function enterErrorMessage(err) {
  if (err instanceof GasError && err.code === "UNAUTHORIZED") return "PIN이 올바르지 않습니다.";
  if (err instanceof GasError && err.code === "LOCKED") return "시도가 너무 많아 잠시 잠겼습니다. 10분 뒤 다시 시도하세요.";
  return describeError(err);
}

async function connect() {
  if (!gas.isConfigured) {
    setConnected(false);
    return false;
  }
  if (state.connecting) return false;
  state.connecting = true;
  try {
    const ping = await gas.ping();
    checkServer(ping);
    const cfg = await gas.config();
    applyConfig(cfg);
    setConnected(true);
    addLog("info", `스튜디오 연결됨${ping && ping.version ? ` (v${ping.version})` : ""}`);
    if (!isBusy()) setHint(STEP_HINTS[state.wizard.step]);
    scheduleSuggestPrefetch();
    return true;
  } catch (err) {
    setConnected(false);
    if (err instanceof GasError && (err.code === "UNAUTHORIZED" || err.code === "LOCKED")) {
      openConnectDialog(enterErrorMessage(err));
    } else {
      reportError(err, "스튜디오 연결 실패");
      setHint("연결을 확인하세요. 오른쪽 위 [접속]에서 PIN을 다시 입력할 수 있습니다.", true);
      if (err instanceof GasError && err.code === "BAD_RESPONSE") openConnectDialog(describeError(err));
    }
    return false;
  } finally {
    state.connecting = false;
  }
}

// config.length (1.7): 없거나 잘못된 값은 기본값
function normalizeLengthCfg(raw, settings) {
  const r = raw && typeof raw === "object" ? raw : {};
  const pick = (v, def, min, max) => {
    const n = toNumber(v, NaN);
    return Number.isFinite(n) && n >= min && n <= max ? n : def;
  };
  const minMinutes = Math.round(pick(r.minMinutes, DEFAULT_LENGTH.minMinutes, 1, 600));
  const maxMinutes = Math.round(pick(r.maxMinutes, DEFAULT_LENGTH.maxMinutes, minMinutes, 100000));
  const fallbackDefault = toInt(settings && settings.defaultMinutes, DEFAULT_LENGTH.defaultMinutes);
  return {
    defaultMinutes: Math.round(clamp(pick(r.defaultMinutes, fallbackDefault, 1, 100000), minMinutes, maxMinutes)),
    minMinutes,
    maxMinutes,
    secPerTurn: pick(r.secPerTurn, DEFAULT_LENGTH.secPerTurn, 1, 600),
    secPerBreak: pick(r.secPerBreak, DEFAULT_LENGTH.secPerBreak, 0, 3600),
    adEveryMinutes: pick(r.adEveryMinutes, DEFAULT_LENGTH.adEveryMinutes, 1, 1000),
  };
}

function applyConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return;
  if (cfg.settings) {
    state.settings = normalizeSettings(cfg.settings);
    state.settingsFromSheet = true;
  }
  state.lengthCfg = normalizeLengthCfg(cfg.length, state.settings);
  // 사용자가 길이를 정한 적이 없으면 운영자 기본값(Settings.defaultMinutes)을 입력칸의 처음 값으로
  if (!state.minutesSaved) state.minutes = state.lengthCfg.defaultMinutes;
  if (dom.inputMinutes) {
    dom.inputMinutes.min = String(state.lengthCfg.minMinutes);
    if (!state.minutesSaved || !String(dom.inputMinutes.value || "").trim()) dom.inputMinutes.value = String(state.minutes);
  }
  renderLengthPreview();
  renderStudioInfo();
  try {
    if (!state.run && audio) audio.setOverlap(state.settings.overlapMs);
  } catch { /* noop */ }
}

function openConnectDialog(message = "") {
  const dlg = dom.connectDialog;
  if (!dlg) return;
  dom.connUrlField.hidden = !!CONFIG_GAS_URL;
  dom.connGasUrl.value = state.conn.gasUrl || "";
  dom.connPin.value = state.conn.pin || "";
  dom.connectionResult.textContent = message || "";
  if (!dlg.open) {
    try {
      dlg.showModal();
    } catch {
      dlg.setAttribute("open", "");
    }
  }
  setTimeout(() => {
    const target = !CONFIG_GAS_URL && !dom.connGasUrl.value ? dom.connGasUrl : dom.connPin;
    try {
      target.focus();
      if (target === dom.connPin && dom.connPin.value) dom.connPin.select();
    } catch { /* noop */ }
  }, 30);
}

function closeConnectDialog() {
  const dlg = dom.connectDialog;
  if (!dlg) return;
  try {
    dlg.close();
  } catch {
    dlg.removeAttribute("open");
  }
}

function readConnectInputs() {
  const url = CONFIG_GAS_URL || String(dom.connGasUrl.value || "").trim();
  const pin = String(dom.connPin.value || "").trim();
  return { url, pin };
}

// [입장]: PIN으로 config를 불러와 검증 겸 스튜디오 설정 반영
async function enterStudio() {
  if (state.entering) return;
  const { url, pin } = readConnectInputs();
  if (!CONFIG_GAS_URL && !isValidUrl(url)) {
    dom.connectionResult.textContent = "올바른 웹 앱 URL(https://…/exec)을 입력하세요.";
    dom.connGasUrl.focus();
    return;
  }
  if (!pin) {
    dom.connectionResult.textContent = "PIN을 입력하세요.";
    dom.connPin.focus();
    return;
  }
  state.entering = true;
  dom.btnEnter.disabled = true;
  dom.connectionResult.textContent = "확인 중…";
  try {
    const client = new GasClient({ url, pin });
    const cfg = await client.config();
    state.conn = { gasUrl: CONFIG_GAS_URL ? state.conn.gasUrl : url, pin };
    writeStorage(STORAGE_KEYS.conn, state.conn);
    gas.configure({ url: effectiveUrl(), pin });
    applyConfig(cfg);
    setConnected(true);
    resetSuggestions();
    closeConnectDialog();
    showToast("입장했습니다");
    addLog("info", "스튜디오에 입장했습니다.");
    if (!isBusy()) setHint(STEP_HINTS[state.wizard.step]);
    client.ping().then((ping) => {
      checkServer(ping);
      scheduleSuggestPrefetch();
    }, () => {});
  } catch (err) {
    dom.connectionResult.textContent = enterErrorMessage(err);
    setTimeout(() => {
      try {
        dom.connPin.focus();
        dom.connPin.select();
      } catch { /* noop */ }
    }, 0);
  } finally {
    state.entering = false;
    dom.btnEnter.disabled = false;
  }
}

/* ===== 이벤트 연결 ===== */
function wireEvents() {
  dom.briefForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (isBusy()) return;
    // 길이 칸 등에서 Enter로 제출되면 다음 단계로(①은 주제 추천 확인), ④에서만 방송 시작
    if (state.wizard.step === 1) onTopicNext();
    else if (state.wizard.step < 4) goStep(state.wizard.step + 1);
    else startProduction();
  });

  // ① 주제
  dom.inputTopic.addEventListener("input", () => {
    saveTopic();
    renderWizard();
    onTopicEdited();
    if (state.wizard.step === 1 && topicText() && dom.briefHint.classList.contains("is-warn")) setHint(STEP_HINTS[1]);
  });
  dom.inputTopic.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      onTopicNext();
    }
  });
  dom.topicExamples.addEventListener("click", (e) => {
    const chip = e.target.closest("button[data-topic]");
    if (!chip || isBusy()) return;
    dom.inputTopic.value = chip.dataset.topic;
    saveTopic();
    renderWizard();
    onTopicEdited({ prefetchNow: true });
    setHint(STEP_HINTS[1]);
  });
  dom.btnTopicNext.addEventListener("click", () => onTopicNext());
  dom.topicMatchList.addEventListener("click", (e) => {
    const btn = e.target.closest(".topic-match-play[data-id]");
    if (btn && !btn.disabled) playSuggestion(btn.dataset.id);
  });

  // ② 인원·길이
  dom.segSpeakers.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-count]");
    if (!btn || btn.disabled || isBusy()) return;
    const count = toInt(btn.dataset.count, 0);
    if (count < MIN_SPEAKERS || count > MAX_SPEAKERS) return;
    if (state.mode === "replay") exitReplay();
    state.cast.count = count;
    saveCast();
    renderSeg();
    renderCastPreview();
    refreshStrips();
  });
  dom.inputMinutes.addEventListener("input", onMinutesInput);
  dom.btnCountPrev.addEventListener("click", () => goStep(1));
  dom.btnCountNext.addEventListener("click", () => goStep(3));

  // ③ 화자
  dom.castList.addEventListener("input", onCastInput);
  dom.castList.addEventListener("change", onCastChange);
  dom.castList.addEventListener("click", onCastClick);
  dom.castList.addEventListener("keydown", onCastKeydown);
  dom.btnCastPrev.addEventListener("click", () => goStep(2));
  dom.btnCastNext.addEventListener("click", () => goStep(4));

  // ④ 확인
  dom.btnReviewPrev.addEventListener("click", () => goStep(3));
  dom.reviewList.addEventListener("click", (e) => {
    const btn = e.target.closest(".review-edit[data-step]");
    if (btn && !isBusy()) goStep(toInt(btn.dataset.step, 1));
  });

  // 방송 화면 → 설정 화면
  dom.btnBackSetup.addEventListener("click", () => backToSetup());

  // 단계 표시: 지난 단계로 돌아가거나, 주제가 있으면 앞 단계로 바로 이동
  dom.wizardSteps.addEventListener("click", (e) => {
    const btn = e.target.closest(".wizard-step-btn[data-step]");
    if (!btn || btn.disabled || isBusy()) return;
    goStep(toInt(btn.dataset.step, 1));
  });

  // 다시 듣기: 스트립에서 보이스만 변경
  dom.channelStrips.addEventListener("change", onStripChange);

  dom.btnPlay.addEventListener("click", () => resumeOrPlay());
  dom.btnPause.addEventListener("click", () => pausePlayback());
  dom.btnStop.addEventListener("click", () => stopRun());
  if (dom.btnWakeLock) dom.btnWakeLock.addEventListener("click", () => toggleWakeLock());
  if (dom.btnLoadModel) dom.btnLoadModel.addEventListener("click", () => startPreload());
  document.addEventListener("visibilitychange", onVisibilityChange);
  dom.btnExport.addEventListener("click", () => exportProgram());

  dom.transcript.addEventListener("scroll", onTranscriptScroll, { passive: true });

  // 접속: PIN + [입장]
  dom.btnConnect.addEventListener("click", () => openConnectDialog());
  if (dom.btnInstall) dom.btnInstall.addEventListener("click", () => installApp());
  dom.connectForm.addEventListener("submit", (e) => {
    e.preventDefault();
    enterStudio();
  });

  // 엔진 표시를 눌러도 모델 로딩 시작 (모바일·데이터 절약 모드)
  for (const node of [dom.engineStatus, dom.engineBadge, dom.engineProgress]) {
    if (node) node.addEventListener("click", () => startPreload());
  }

  audio.addEventListener("linestart", onLineStart);
  audio.addEventListener("lineend", onLineEnd);
  audio.addEventListener("drain", onDrain);
  audio.addEventListener("statechange", onAudioStateChange);
  audio.addEventListener("filestatus", onFileStatus);
  audio.addEventListener("playblocked", onPlayBlocked);
  audio.addEventListener("outputchange", (e) => {
    const reason = e.detail && e.detail.reason ? ` (${e.detail.reason})` : "";
    addLog("warn", `모바일 오디오 출력 경로를 쓸 수 없어 기본 출력으로 재생합니다${reason}`);
  });

  if (tts) {
    tts.addEventListener("progress", onTTSProgress);
    tts.addEventListener("ready", (e) => onTTSReady(e.detail || {}));
    tts.addEventListener("error", (e) => {
      const msg = (e.detail && e.detail.message) || "알 수 없는 오류";
      addLog("error", `음성 엔진: ${msg}`);
    });
  }

  window.addEventListener("beforeunload", (e) => {
    if (state.run && state.run.kind !== "replay") {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  // 방송 중 페이지를 떠나면 회차를 중단 상태로 기록 (best effort)
  window.addEventListener("pagehide", () => {
    const run = state.run;
    if (!run || run.kind !== "live" || !run.episodeId || run.finishSent) return;
    try {
      const body = JSON.stringify({
        action: "finish",
        pin: state.conn.pin,
        episodeId: run.episodeId,
        status: run.generationDone ? "complete" : "stopped",
      });
      if (navigator.sendBeacon && navigator.sendBeacon(effectiveUrl(), new Blob([body], { type: "text/plain;charset=utf-8" }))) {
        run.finishSent = true;
      }
    } catch { /* noop */ }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dom.connectDialog && dom.connectDialog.open && !dom.connectDialog.matches(":modal")) {
      closeConnectDialog();
    }
  });
}

/* ===== 앱 설치(PWA) ===== */
// iPhone·iPad: 설치 API가 없어 '홈 화면에 추가' 방법을 안내한다
const IS_IOS = (() => {
  try {
    const ua = navigator.userAgent || "";
    return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1);
  } catch {
    return false;
  }
})();
const IOS_INSTALL_HINT = "공유 버튼(네모에 위쪽 화살표) → '홈 화면에 추가'를 누르세요.";
const install = { prompt: null, installed: false };

function isStandaloneApp() {
  try {
    if (navigator.standalone === true) return true;
    return !!(window.matchMedia
      && window.matchMedia("(display-mode: standalone), (display-mode: fullscreen), (display-mode: minimal-ui)").matches);
  } catch {
    return false;
  }
}

function renderInstallButton() {
  const btn = dom.btnInstall;
  if (!btn) return;
  const canPrompt = !!install.prompt;
  btn.hidden = install.installed || isStandaloneApp() || !(canPrompt || IS_IOS);
  btn.title = canPrompt ? "ON AIR DESK를 앱으로 설치합니다" : "홈 화면에 추가하는 방법";
}

async function installApp() {
  const promptEvent = install.prompt;
  if (!promptEvent) {
    if (IS_IOS) showToast(IOS_INSTALL_HINT);
    return;
  }
  install.prompt = null; // 설치 창 이벤트는 한 번만 쓸 수 있다
  renderInstallButton();
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    addLog("info", choice && choice.outcome === "accepted" ? "앱 설치를 시작했습니다." : "앱 설치를 취소했습니다.");
  } catch (err) {
    addLog("warn", `앱 설치 창을 열지 못했습니다: ${describeError(err)}`);
  }
}

// 설치 창 이벤트는 부팅 전에 올 수도 있으므로 모듈 최상위에서 바로 받는다 (버튼 표시는 DOM 준비 뒤)
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault(); // 브라우저 미니 배너 대신 헤더의 [앱 설치]
  install.prompt = e;
  renderInstallButton();
});
window.addEventListener("appinstalled", () => {
  install.prompt = null;
  install.installed = true;
  renderInstallButton();
  const msg = "앱으로 설치했습니다. 홈 화면에서 ON AIR DESK를 실행하세요.";
  addLog("info", msg);
  showToast(msg);
});
try {
  const mq = window.matchMedia ? window.matchMedia("(display-mode: standalone)") : null;
  if (mq && typeof mq.addEventListener === "function") mq.addEventListener("change", () => renderInstallButton());
} catch { /* noop */ }

/** 서비스 워커(앱 화면 파일 캐시, 네트워크 우선) — 페이지 load 뒤 등록. 실패해도 앱 동작에는 영향 없음 */
function registerServiceWorker() {
  try {
    if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  } catch {
    return;
  }
  const register = () => {
    navigator.serviceWorker.register(new URL("../sw.js", import.meta.url).href).catch((err) => {
      console.warn("[ON AIR] 서비스 워커 등록 실패:", err);
    });
  };
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}

/* ===== 부팅 ===== */
function cacheDom() {
  const ids = [
    "onairLamp", "clock", "engineBadge", "engineStatus", "engineProgress", "engineProgressFill",
    "tokenIn", "tokenOut", "tokenCache", "btnConnect",
    "briefForm",
    "wizardSteps", "wizard", "inputTopic", "topicExamples", "topicMatches", "topicMatchList", "btnTopicNext",
    "segSpeakers", "castPreview", "inputMinutes", "lengthPreview", "btnCountPrev", "btnCountNext",
    "castList", "btnCastPrev", "btnCastNext", "reviewList", "btnReviewPrev", "btnOnAir",
    "studioInfo", "studioSummary", "briefHint",
    "btnBackSetup", "programMode", "adLamp", "programTitle", "programTopic", "outlineList", "channelStrips",
    "btnPlay", "btnPause", "btnStop", "btnExport", "transportStatus", "turnCounter", "bufferMeter", "bufferMeterFill",
    "transcript", "logPanel",
    "connectDialog", "connectForm", "connUrlField", "connGasUrl", "connPin", "btnEnter", "connectionResult", "toast",
  ];
  const missing = [];
  for (const id of ids) {
    dom[id] = document.getElementById(id);
    if (!dom[id]) missing.push(id);
  }
  dom.desk = document.querySelector(".desk[data-view]");
  if (!dom.desk) missing.push(".desk[data-view]");
  // 없어도 동작하는 요소 (모바일 모델 버튼, 화면 켜둠, 회차 표지, 앱 설치)
  for (const id of ["btnLoadModel", "btnWakeLock", "programCover", "btnInstall"]) dom[id] = document.getElementById(id);
  return missing;
}

function boot() {
  const missing = cacheDom();
  if (missing.length) {
    console.error("[ON AIR] 필수 DOM 요소가 없습니다:", missing.join(", "));
    return;
  }

  restoreState();
  if (CONFIG_GAS_URL) dom.connUrlField.hidden = true;

  gas = new GasClient({ url: effectiveUrl(), pin: state.conn.pin });
  audio = new AudioEngine();
  // 모바일: 만든 음성을 파일로 이어 붙여 일반 미디어 재생 → 화면이 꺼지거나 다른 앱으로 가도 계속 재생
  try {
    audio.setOutputMode(IS_MOBILE ? "file" : "direct");
  } catch { /* noop */ }
  try {
    tts = new TTSManager();
  } catch (err) {
    tts = null;
    addLog("error", `음성 엔진을 만들 수 없습니다: ${describeError(err)}`);
    if (dom.engineStatus) dom.engineStatus.textContent = "음성 엔진 사용 불가";
  }
  const wakePref = readStorage(STORAGE_KEYS.wakeLock);
  state.wake.enabled = wakePref === "on" || (wakePref !== "off" && IS_MOBILE);

  wireEvents();

  if (dom.engineBadge) dom.engineBadge.textContent = "—";
  if (dom.engineProgressFill) dom.engineProgressFill.style.width = "0%";
  if (dom.toast) dom.toast.hidden = true;
  setTokenMeter(null);
  renderTopicExamples();
  renderSeg();
  renderCastPreview();
  setMinutesInput(state.minutes);
  renderCastList();
  refreshStrips();
  renderStudioInfo();
  renderWakeLockButton();
  renderInstallButton();
  setupMediaSession();
  setTurnCounter(0, 0);
  setAdLamp(false);
  setView("setup", { focus: false });
  renderTopicMatches();
  updateAll();
  setHint(STEP_HINTS[1]);

  tickClock();
  setInterval(tickClock, 1000);
  requestAnimationFrame(vuLoop);

  // 음성 모델: 데스크톱은 자동 프리로딩. 모바일·데이터 절약 모드는 버튼으로(받아 둔 모델이면 재생할 때 바로 불러옴)
  const saveData = !!(navigator.connection && navigator.connection.saveData);
  if (tts) {
    if (saveData || IS_MOBILE) prepareManualModelLoad(saveData);
    else startPreload();
  }
  try {
    if (navigator.storage && typeof navigator.storage.persist === "function") {
      navigator.storage.persist().then(
        (granted) => { if (!granted) addLog("info", "영구 저장소 권한이 없어 모델 캐시가 정리될 수 있습니다."); },
        () => {},
      );
    }
  } catch { /* noop */ }

  if (gas.isConfigured) connect();
  else {
    setHint("접속 PIN을 입력하세요.", true);
    openConnectDialog();
  }
  registerServiceWorker();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true });
} else {
  boot();
}
