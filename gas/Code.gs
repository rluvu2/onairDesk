/**
 * ON AIR DESK — Google Apps Script 백엔드 (gas/Code.gs)
 *
 * 역할
 *  - Claude API 프록시 (API 키는 ScriptProperties에만 보관)
 *  - Google Sheets CRUD (Settings / Ads / Episodes / Lines / TokenLog)
 *  - 광고 편성(브레이크·스폿 로테이션), 유사 회차 재사용, 토큰 로깅
 *
 * 전송 규약: 클라이언트는 항상 POST(text/plain) + JSON 바디, PIN은 바디에 포함.
 * 응답은 항상 HTTP 200 JSON: { ok: true, data } | { ok: false, error: { code, message, details? } }
 *
 * GAS V8 호환: 옵셔널 체이닝/널 병합/ES 모듈 사용 금지, 최상위 함수만 사용.
 */

// ───────────────────────────── 상수 ─────────────────────────────

var VERSION = "1.4.2";
var SERVICE_NAME = "onair-desk";

var ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
var ANTHROPIC_VERSION = "2026-10-21";
var FALLBACK_BETA = "server-side-fallback-2026-07-01";
var MAX_TOKENS = 8000;
var RETRY_STATUSES = [429, 500, 502, 503, 504, 529];
var RETRY_DELAYS_MS = [1000, 2500];
// 웹 검색 서버 도구 (기획 단계 리서치, Settings.webSearch)
var WEB_SEARCH_TOOL = { type: "web_search_20260318", name: "web_search", max_uses: 3 };
var DIRECTOR_SEARCH_MAX_TOKENS = 16000;
var PAUSE_TURN_MAX_RESUMES = 3;
// 첫 구간 일괄 생성 (prefill, 1.3)
var PREFILL_MAX_TOKENS = 16000;
var PREFILL_TIME_BUDGET_MS = 150000;
var PREFILL_MAX_LINES = 40;
var PREFILL_CHUNK_MAX_LINES = 20;
var PREFILL_SEC_PER_LINE = 13;

var PIN_FAIL_KEY = "onair_pin_fail_count";
var PIN_LOCK_KEY = "onair_pin_lock_until";
var PIN_FAIL_LIMIT = 30;
var PIN_WINDOW_SEC = 600;

var SHEET_SETTINGS = "Settings";
var SHEET_ADS = "Ads";
var SHEET_EPISODES = "Episodes";
var SHEET_LINES = "Lines";
var SHEET_TOKENLOG = "TokenLog";

var LEVELS = ["top", "high", "mid", "low"];
var LEVEL_NAMES = { top: "Top", high: "High", mid: "Mid", low: "Low" };
var LEVEL_GUIDE = {
  top: "World-class authority in the field: deep, original insight, subtle trade-offs and precise terminology, always explained so that listeners can follow.",
  high: "Seasoned expert or practitioner: accurate terminology, concrete mechanisms and real-world examples.",
  mid: "Well-read generalist: clear, balanced explanations connected to everyday life.",
  low: "Curious layperson: plain everyday words, basic questions and personal experiences; is occasionally slightly wrong and gets corrected; never pretends to be an expert."
};

var VOICES = ["M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5"];
// 출연 인원 (brief, importEpisodes 공통)
var MIN_SPEAKERS = 2;
var MAX_SPEAKERS = 6;
// 방송 길이 (1.7): 사용자가 분 단위로 입력 → 광고 브레이크 수·대화 턴 수로 환산
var SEC_PER_TURN = 17;      // 대화 한 턴 평균 재생 길이(초) — 실측: 한국어 약 120자, 속도 0.95, 문장 쉼·턴 간격 포함
var SEC_PER_BREAK = 56;     // 광고 브레이크 1회 평균 길이(초) — 브레이크 멘트 + 짧은·긴 스폿
var AD_EVERY_MINUTES = 10;  // 광고는 회차마다 1회 이상, 방송 10분마다 1회 이상
var MIN_MINUTES = 3;
var MAX_MINUTES = 300;      // 기술적 한도: 광고 편성 JSON이 시트 셀 한도(5만 자)를 넘지 않게
var DEFAULT_MINUTES = 20;
var MIN_TURNS = 8;
var MAX_OUTLINE = 30;
// 주제 추천 (actionSuggest_): 최대 개수와 기본 기준(Settings.suggestThreshold)
var SUGGEST_MAX = 5;
var SUGGEST_DEFAULT_THRESHOLD = 0.8;
// 이름을 비운 화자에게 디렉터가 지어 주는 이름의 최대 글자 수 (자동 작명이 실패하면 아래 목록에서 고름)
var AUTO_NAME_MAX = 12;
var FALLBACK_NAMES = {
  ko: ["하람", "도윤", "지아", "서진", "나래", "태오", "다온", "이안", "새봄", "윤슬"],
  ja: ["ハルト", "ユイ", "ソウタ", "ミオ", "レン", "アオイ", "ヒナタ", "ツムギ", "カイ", "ミナト"],
  other: ["Alex", "Sam", "Jordan", "Taylor", "Morgan", "Casey", "Riley", "Avery", "Quinn", "Rowan"]
};
var AUTO_VOICE_ORDER = ["F3", "M3", "F4", "M4", "F5", "M5", "F2", "M2", "F1", "M1"];

var DEFAULT_MODELS = {
  top: "claude-fable-5-2",
  high: "claude-opus-5-5",
  mid: "claude-sonnet-5-5",
  low: "claude-haiku-5-5",
  director: "claude-opus-5-5"
};
var DEFAULT_EFFORTS = { top: "medium", high: "medium", mid: "medium", low: "low", director: "low" };
var EFFORTS = ["low", "medium", "high", "xhigh", "max"];
var MODEL_LABELS = {
  "claude-fable-5-2": "Fable 5.2",
  "claude-opus-5-5": "Opus 5.5",
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-haiku-5-5": "Haiku 5.5"
};

// 방송 언어 코드 → 프롬프트용 영어 이름
var LANGUAGES = {
  en: "English", ko: "Korean", ja: "Japanese", ar: "Arabic", bg: "Bulgarian", cs: "Czech",
  da: "Danish", de: "German", el: "Greek", es: "Spanish", et: "Estonian", fi: "Finnish",
  fr: "French", hi: "Hindi", hr: "Croatian", hu: "Hungarian", id: "Indonesian", it: "Italian",
  lt: "Lithuanian", lv: "Latvian", nl: "Dutch", pl: "Polish", pt: "Portuguese", ro: "Romanian",
  ru: "Russian", sk: "Slovak", sl: "Slovenian", sv: "Swedish", tr: "Turkish", uk: "Ukrainian",
  vi: "Vietnamese"
};

var TONES = {
  friendly: "friendly conversation: warm, relaxed and curious",
  debate: "serious debate: respectful but pointed disagreement, arguments and counterarguments",
  playful: "playful chat: light, witty banter and jokes while still informative",
  interview: "in-depth interview: the host probes with follow-up questions, guests explain in depth",
  news: "news briefing: crisp, factual and well structured"
};

// Settings 탭 기본값 (setup()이 없는 키만 추가)
var SETTINGS_DEFAULTS = [
  { key: "language", value: "ko", description: "방송 언어 코드 (en, ko, ja, de, fr, es 등 31종)" },
  { key: "tone", value: "friendly", description: "톤: friendly / debate / playful / interview / news" },
  { key: "defaultMinutes", value: 20, description: "방송 길이 기본값(분, 3~300) — 프론트 입력칸의 처음 값. 프론트가 길이를 보내지 않을 때도 사용" },
  { key: "webSearch", value: true, description: "기획 단계에서 웹 검색으로 주제 사실 확인 → 모든 화자가 참고 (TRUE/FALSE)" },
  { key: "ttsSpeed", value: 0.95, description: "TTS 속도 (0.85~1.35, 기본 0.95; 낮을수록 천천히)" },
  { key: "ttsSteps", value: "auto", description: "TTS 품질 스텝 (auto / 5 / 8 / 12)" },
  { key: "overlapMs", value: 120, description: "화자 교대 겹침 ms (0~400)" },
  { key: "prefillSeconds", value: 210, description: "첫 구간 일괄 생성 길이(초, 0~300; 0이면 끔). 출연진 중 최고 수준 모델이 이만큼을 한 번에 만든 뒤 재생 시작" },
  { key: "adsEnabled", value: true, description: "광고 편성 사용 (TRUE/FALSE)" },
  { key: "adBreaks", value: "auto", description: "광고 브레이크 수 (auto = 10분마다 1회 이상·최소 1회 / 숫자 = 회차당 횟수 / 0 = 광고 없음)" },
  { key: "reuseEnabled", value: true, description: "비슷한 기존 회차 재사용 (TRUE/FALSE)" },
  { key: "reuseThreshold", value: 0.85, description: "주제 유사도 자동 매칭 기준 (0~1, 높을수록 엄격). 이보다 낮은 후보는 판정 호출로 확인" },
  { key: "suggestEnabled", value: true, description: "주제 단계에서 비슷한 완성 회차를 먼저 추천 (TRUE/FALSE)" },
  { key: "suggestThreshold", value: SUGGEST_DEFAULT_THRESHOLD, description: "추천 기준 (0~1, 높을수록 엄격). 대상·관점이 같은 주제만 추천되도록 보수적으로 둔 값" }
];

var SCHEMAS_ = {
  Settings: {
    headers: ["key", "value", "description"],
    textCols: ["key", "description"]
  },
  Ads: {
    headers: ["id", "enabled", "advertiser", "title", "length", "mode", "script", "voice", "weight",
      "startDate", "endDate", "impressions", "lastUsedAt"],
    textCols: ["id", "advertiser", "title", "length", "mode", "script", "voice"]
  },
  Episodes: {
    headers: ["id", "createdAt", "updatedAt", "status", "title", "topic", "language", "tone", "targetTurns",
      "plannedLines", "hostIndex", "speakersJson", "outlineJson", "adPlanJson", "lineCount", "inputTokens",
      "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reuseCount", "researchJson"],
    textCols: ["id", "createdAt", "updatedAt", "status", "title", "topic", "language", "tone",
      "speakersJson", "outlineJson", "adPlanJson", "researchJson"]
  },
  Lines: {
    headers: ["episodeId", "seq", "kind", "speakerIndex", "speakerName", "level", "model", "text",
      "nextSpeaker", "voice", "adSlot", "adId", "createdAt"],
    textCols: ["episodeId", "kind", "speakerName", "level", "model", "text", "voice", "adSlot", "adId", "createdAt"]
  },
  TokenLog: {
    headers: ["timestamp", "episodeId", "kind", "seq", "speakerIndex", "level", "requestedModel", "servedModel",
      "effort", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "stopReason",
      "latencyMs", "fallback", "webSearches"],
    textCols: ["timestamp", "episodeId", "kind", "level", "requestedModel", "servedModel", "effort", "stopReason"]
  }
};

var ADS_NOTES = {
  id: "광고 ID. 비워 두면 자동으로 ad_xxxxxxxx 가 채워집니다.",
  enabled: "TRUE(체크)면 편성 대상. FALSE면 제외. 다음 회차부터 반영됩니다.",
  advertiser: "광고주 이름. 한 광고 브레이크에는 서로 다른 광고주의 짧은 스폿 + 긴 스폿이 나갑니다.",
  title: "운영자 메모용 스폿 이름 (방송에서 읽지 않음).",
  length: "short(짧은, 15~20초) / long(긴, 30초 이상). 별칭: 짧은 / 긴. 비우면 글자 수로 자동 판정.",
  mode: "verbatim(성우가 문구 그대로, 기본) / host(진행자가 문구 그대로) / adlib(진행자가 각색). 별칭: 성우 / 진행자 / 각색.",
  script: "광고 문구. 숫자는 읽는 대로 한글로 쓰기 권장 (예: 열한 시, 이만 오천 원).\n대화형(verbatim 전용): '역할: 대사' 줄이 2개 이상이면 역할별 보이스로 나눠 읽습니다. 괄호로만 된 줄은 지문(읽지 않음).",
  voice: "M1~M5, F1~F5 중 하나. 비우면 진행자 보이스.\n대화형 매핑 예: 딸=F2, 엄마=F4, 내레이션=M3",
  weight: "가중치 (양수, 기본 1). 클수록 자주 나갑니다.",
  startDate: "게재 시작일 (YYYY-MM-DD). 비우면 제한 없음.",
  endDate: "게재 종료일 (YYYY-MM-DD). 비우면 제한 없음.",
  impressions: "송출 횟수 (자동 갱신).",
  lastUsedAt: "마지막 송출 시각 (자동 갱신)."
};

// 실행 단위 캐시 (요청마다 초기화됨)
var RUNTIME_ = { ss: null, tables: {}, props: null };

// ───────────────────────────── 진입점 ─────────────────────────────

/** 브라우저에서 URL을 열면 ping 결과를 보여 준다. */
function doGet(e) {
  return handleRequest_({ action: "ping" });
}

/** 모든 API 요청 (text/plain JSON 바디). */
function doPost(e) {
  var body = null;
  try {
    var raw = (e && e.postData && typeof e.postData.contents === "string") ? e.postData.contents : "";
    body = JSON.parse(raw || "");
  } catch (err) {
    return jsonOut_(errorEnvelope_(appError_("BAD_REQUEST", "요청 본문이 올바른 JSON이 아닙니다.")));
  }
  return handleRequest_(body);
}

function handleRequest_(body) {
  try {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw appError_("BAD_REQUEST", "요청 형식이 올바르지 않습니다.");
    }
    if (isLocked_()) {
      throw appError_("LOCKED", "PIN 실패가 너무 많아 잠시 잠겼습니다. 10분 후 다시 시도하세요.");
    }
    var action = String(body.action || "");
    var handlers = {
      ping: actionPing_,
      config: actionConfig_,
      start: actionStart_,
      prefill: actionPrefill_,
      turn: actionTurn_,
      finish: actionFinish_,
      list: actionList_,
      load: actionLoad_,
      suggest: actionSuggest_,
      importEpisodes: actionImportEpisodes_,
      resume: actionResume_
    };
    if (!Object.prototype.hasOwnProperty.call(handlers, action)) {
      throw appError_("BAD_REQUEST", "알 수 없는 action입니다: " + action.slice(0, 40));
    }
    if (action !== "ping") checkPin_(body.pin);
    var data = handlers[action](body);
    return jsonOut_({ ok: true, data: data });
  } catch (err) {
    return jsonOut_(errorEnvelope_(err));
  }
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function appError_(code, message, details) {
  var e = new Error(message);
  e.appCode = code;
  if (details) e.details = details;
  return e;
}

function errorEnvelope_(err) {
  if (err && err.appCode) {
    var error = { code: err.appCode, message: String(err.message || err.appCode) };
    if (err.details) error.details = err.details;
    return { ok: false, error: error };
  }
  try { console.error(err && err.stack ? err.stack : String(err)); } catch (e) { /* 로그 실패 무시 */ }
  return {
    ok: false,
    error: { code: "INTERNAL", message: "서버 내부 오류: " + String(err && err.message ? err.message : err).slice(0, 300) }
  };
}

// ───────────────────────────── 인증 / 잠금 ─────────────────────────────

function getProp_(key) {
  if (!RUNTIME_.props) {
    try { RUNTIME_.props = PropertiesService.getScriptProperties().getProperties() || {}; } catch (e) { RUNTIME_.props = {}; }
  }
  var v = RUNTIME_.props[key];
  return v === undefined || v === null ? "" : String(v);
}

function isLocked_() {
  try {
    var until = Number(CacheService.getScriptCache().get(PIN_LOCK_KEY));
    return isFinite(until) && until > Date.now();
  } catch (e) {
    return false;
  }
}

function checkPin_(pin) {
  var expected = getProp_("APP_PIN");
  if (!expected) {
    throw appError_("NOT_CONFIGURED", "APP_PIN이 설정되지 않았습니다. Apps Script 프로젝트 설정 → 스크립트 속성에 APP_PIN을 추가하세요.");
  }
  if (typeof pin !== "string" || !safeEqual_(pin, expected)) {
    registerPinFailure_();
    Utilities.sleep(1200);
    throw appError_("UNAUTHORIZED", "PIN이 올바르지 않습니다.");
  }
}

function registerPinFailure_() {
  try {
    var cache = CacheService.getScriptCache();
    var n = (Number(cache.get(PIN_FAIL_KEY)) || 0) + 1;
    cache.put(PIN_FAIL_KEY, String(n), PIN_WINDOW_SEC);
    if (n > PIN_FAIL_LIMIT) {
      cache.put(PIN_LOCK_KEY, String(Date.now() + PIN_WINDOW_SEC * 1000), PIN_WINDOW_SEC);
    }
  } catch (e) { /* 캐시 실패는 무시 */ }
}

/** 타이밍 공격 완화를 위한 상수 시간 비교 */
function safeEqual_(a, b) {
  a = String(a);
  b = String(b);
  var diff = a.length ^ b.length;
  var len = Math.max(a.length, b.length);
  for (var i = 0; i < len; i++) {
    var ca = i < a.length ? a.charCodeAt(i) : 0;
    var cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) {
    throw appError_("INTERNAL", "서버가 혼잡합니다. 잠시 후 다시 시도하세요.");
  }
  try {
    var result = fn();
    SpreadsheetApp.flush();
    return result;
  } finally {
    lock.releaseLock();
  }
}

// ───────────────────────────── 모델 / 설정 ─────────────────────────────

function modelLabel_(model) {
  return MODEL_LABELS[model] || String(model || "");
}

function getModelConfig_(tier) {
  var key = String(tier).toUpperCase();
  var model = getProp_("MODEL_" + key).trim() || DEFAULT_MODELS[tier];
  var effort = getProp_("EFFORT_" + key).trim().toLowerCase();
  if (EFFORTS.indexOf(effort) < 0) effort = DEFAULT_EFFORTS[tier];
  return { model: model, effort: effort, label: modelLabel_(model) };
}

function langName_(code) {
  return LANGUAGES[code] || "Korean";
}

function maxCharsFor_(lang) {
  return (lang === "ko" || lang === "ja") ? 160 : 280;
}

function parseBool_(v, def) {
  if (v === true || v === false) return v;
  if (typeof v === "number") return v !== 0;
  var s = String(v === null || v === undefined ? "" : v).trim().toLowerCase();
  if (!s) return def;
  if (["true", "1", "예", "yes", "y", "on", "참", "o"].indexOf(s) >= 0) return true;
  if (["false", "0", "아니오", "아니요", "no", "n", "off", "거짓", "x"].indexOf(s) >= 0) return false;
  return def;
}

function numOrNull_(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return null;
  var s = String(v).trim().replace(",", ".");
  if (!s) return null;
  var n = Number(s);
  return isFinite(n) ? n : null;
}

function clamp_(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function sanitizeSettings_(raw) {
  raw = raw || {};
  var s = {};
  var lang = String(raw.language === undefined ? "" : raw.language).trim().toLowerCase().split(/[-_]/)[0];
  s.language = Object.prototype.hasOwnProperty.call(LANGUAGES, lang) ? lang : "ko";

  var tone = String(raw.tone === undefined ? "" : raw.tone).trim().toLowerCase();
  s.tone = Object.prototype.hasOwnProperty.call(TONES, tone) ? tone : "friendly";

  var dm = numOrNull_(raw.defaultMinutes);
  s.defaultMinutes = dm === null ? DEFAULT_MINUTES : Math.round(clamp_(dm, MIN_MINUTES, MAX_MINUTES));

  var sp = numOrNull_(raw.ttsSpeed);
  s.ttsSpeed = sp === null ? 0.95 : Math.round(clamp_(sp, 0.85, 1.35) * 100) / 100;

  var stRaw = String(raw.ttsSteps === undefined ? "" : raw.ttsSteps).trim().toLowerCase();
  var stNum = numOrNull_(raw.ttsSteps);
  s.ttsSteps = (stNum === 5 || stNum === 8 || stNum === 12) ? stNum : "auto";
  if (stRaw === "auto") s.ttsSteps = "auto";

  var ov = numOrNull_(raw.overlapMs);
  s.overlapMs = ov === null ? 120 : Math.round(clamp_(ov, 0, 400));

  var pf = numOrNull_(raw.prefillSeconds);
  s.prefillSeconds = pf === null ? 210 : Math.round(clamp_(pf, 0, 300));

  s.webSearch = parseBool_(raw.webSearch, true);

  s.adsEnabled = parseBool_(raw.adsEnabled, true);

  var abRaw = String(raw.adBreaks === undefined ? "" : raw.adBreaks).trim().toLowerCase();
  var abNum = numOrNull_(raw.adBreaks);
  if (abRaw === "auto" || abRaw === "자동" || abRaw === "") s.adBreaks = "auto";
  else if (abNum !== null && abNum === Math.floor(abNum) && abNum >= 0 && abNum <= 99) s.adBreaks = abNum;
  else s.adBreaks = "auto";

  s.reuseEnabled = parseBool_(raw.reuseEnabled, true);

  var th = numOrNull_(raw.reuseThreshold);
  s.reuseThreshold = th === null ? 0.85 : Math.round(clamp_(th, 0, 1) * 1000) / 1000;

  s.suggestEnabled = parseBool_(raw.suggestEnabled, true);

  var sth = numOrNull_(raw.suggestThreshold);
  s.suggestThreshold = sth === null ? SUGGEST_DEFAULT_THRESHOLD : Math.round(clamp_(sth, 0, 1) * 1000) / 1000;
  return s;
}

function getSettings_() {
  var t = getTable_(SHEET_SETTINGS);
  var raw = {};
  var last = t.sheet.getLastRow();
  var kc = t.col.key, vc = t.col.value;
  if (last >= 2 && kc !== undefined && vc !== undefined) {
    var values = t.sheet.getRange(2, 1, last - 1, t.headers.length).getValues();
    for (var i = 0; i < values.length; i++) {
      var k = toStr_(values[i][kc]).trim();
      if (k && !Object.prototype.hasOwnProperty.call(raw, k)) raw[k] = values[i][vc];
    }
  }
  return sanitizeSettings_(raw);
}

// ───────────────────────────── Actions ─────────────────────────────

function actionPing_() {
  return {
    service: SERVICE_NAME,
    version: VERSION,
    time: new Date().toISOString(),
    configured: { apiKey: !!getProp_("ANTHROPIC_API_KEY"), pin: !!getProp_("APP_PIN") }
  };
}

function actionConfig_() {
  var settings = getSettings_();
  return {
    models: {
      top: getModelConfig_("top"),
      high: getModelConfig_("high"),
      mid: getModelConfig_("mid"),
      low: getModelConfig_("low"),
      director: getModelConfig_("director")
    },
    settings: settings,
    length: {
      defaultMinutes: settings.defaultMinutes,
      minMinutes: MIN_MINUTES,
      maxMinutes: MAX_MINUTES,
      secPerTurn: SEC_PER_TURN,
      secPerBreak: SEC_PER_BREAK,
      adEveryMinutes: AD_EVERY_MINUTES
    }
  };
}

function actionList_(p) {
  var limit = numOrNull_(p.limit);
  limit = limit === null ? 50 : Math.round(clamp_(limit, 1, 500));
  var all = readAllEpisodes_();
  var list = [];
  for (var i = 0; i < all.length; i++) {
    var ep = all[i];
    if (!ep.id || ep.lineCount <= 0) continue;
    var summary = cloneJson_(ep);
    delete summary.outline;
    delete summary.adPlan;
    delete summary.research;
    list.push(summary);
  }
  list.sort(function (a, b) { return (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0); });
  return { episodes: list.slice(0, limit) };
}

function actionLoad_(p) {
  var id = requireEpisodeId_(p.episodeId);
  var ep = getEpisode_(id);
  var lines = loadLines_(id);
  return { episode: ep, lines: lines };
}

/**
 * 주제 추천 (① 주제 단계): 사용자가 적은 주제와 사실상 같은 주제의 완성 회차를 찾는다.
 * 대상: 상태 complete, 줄 2개 이상, 현재 Settings.language와 같은 언어. 인원·역할·길이는 보지 않는다(들어 보기 추천).
 * 응답에는 제목·주제·길이만 담는다(출연진 정보 없음).
 */
function actionSuggest_(p) {
  var topic = oneLine_(p.topic);
  var len = Array.from(topic).length;
  if (len < 1) throw appError_("BAD_REQUEST", "주제를 입력하세요.");
  if (len > 500) throw appError_("BAD_REQUEST", "주제는 500자 이하로 입력하세요.");
  var limit = numOrNull_(p.limit);
  limit = limit === null ? 3 : Math.round(clamp_(limit, 1, SUGGEST_MAX));
  var settings = getSettings_();
  var out = { enabled: settings.suggestEnabled, threshold: settings.suggestThreshold, matches: [] };
  if (!settings.suggestEnabled) return out;

  var all = readAllEpisodes_();
  var docs = [];
  for (var i = 0; i < all.length; i++) {
    var ep = all[i];
    if (ep.status !== "complete" || ep.lineCount < 2) continue;
    if (ep.language !== settings.language) continue;
    if (!oneLine_(ep.topic)) continue;
    docs.push({ ep: ep, topic: ep.topic, createdMs: Date.parse(ep.createdAt) || 0 });
  }
  out.matches = suggestRank_(topic, docs, settings.suggestThreshold, limit).map(function (r) {
    var e = r.doc.ep;
    return {
      episodeId: e.id,
      title: e.title,
      topic: e.topic,
      minutes: episodeMinutes_(e),
      score: Math.round(r.score * 1000) / 1000
    };
  });
  return out;
}

/** 회차의 대략적인 길이(분): 대화 턴 × SEC_PER_TURN + 브레이크 × SEC_PER_BREAK (1.7과 같은 기준) */
function episodeMinutes_(ep) {
  var breaks = Array.isArray(ep.adPlan) ? ep.adPlan.length : 0;
  var sec = (Number(ep.targetTurns) || 0) * SEC_PER_TURN + breaks * SEC_PER_BREAK;
  return Math.max(1, Math.round(sec / 60));
}

// ───────────────────────────── 시드 회차 일괄 등록 (1.6) ─────────────────────────────

var IMPORT_MAX_EPISODES = 25;
var LEGACY_AD_SLOTS = ["early", "mid", "late"];

// 브레이크 id: 새 회차는 b1, b2, … / 예전 회차는 early·mid·late
function isValidAdSlot_(slot) {
  return typeof slot === "string" && (LEGACY_AD_SLOTS.indexOf(slot) >= 0 || /^b[1-9][0-9]{0,2}$/.test(slot));
}

function actionImportEpisodes_(p) {
  var list = p.episodes;
  if (!Array.isArray(list) || list.length < 1 || list.length > IMPORT_MAX_EPISODES) {
    throw appError_("BAD_REQUEST", "episodes는 1~" + IMPORT_MAX_EPISODES + "개짜리 배열이어야 합니다.");
  }
  var seen = {};
  var items = list.map(function (item, i) {
    var v;
    try {
      v = validateImportItem_(item);
    } catch (err) {
      if (err && err.appCode) throw appError_("BAD_REQUEST", "#" + i + ": " + err.message, { index: i });
      throw err;
    }
    if (seen[v.episode.id]) throw appError_("BAD_REQUEST", "#" + i + ": 요청 안에 같은 id가 두 번 있습니다.", { index: i });
    seen[v.episode.id] = true;
    return v;
  });

  return withLock_(function () {
    var te = getTable_(SHEET_EPISODES);
    var tl = getTable_(SHEET_LINES);
    var existing = {};
    var last = te.sheet.getLastRow();
    if (last >= 2 && te.col.id !== undefined) {
      te.sheet.getRange(2, te.col.id + 1, last - 1, 1).getValues().forEach(function (r) {
        var id = toStr_(r[0]).trim();
        if (id) existing[id] = true;
      });
    }
    var now = isoNow_();
    var epRows = [];
    var lineRows = [];
    var imported = [];
    var skipped = [];
    items.forEach(function (v) {
      if (existing[v.episode.id]) { skipped.push(v.episode.id); return; }
      v.episode.updatedAt = now;
      epRows.push(episodeRowValues_(te, v.episode, null));
      v.lines.forEach(function (ln) {
        lineRows.push(buildRow_(tl, {
          episodeId: v.episode.id,
          seq: ln.seq,
          kind: ln.kind,
          speakerIndex: ln.speakerIndex,
          speakerName: ln.speakerName,
          level: ln.level,
          model: ln.model,
          text: ln.text,
          nextSpeaker: ln.nextSpeaker,
          voice: ln.voice,
          adSlot: ln.adSlot,
          adId: ln.adId,
          createdAt: now
        }, null));
      });
      imported.push(v.episode.id);
    });
    appendRowsBulk_(te, epRows);
    appendRowsBulk_(tl, lineRows);
    return { imported: imported, skipped: skipped };
  });
}

/** 여러 행을 한 번의 setValues로 시트 끝에 추가 (락 안) */
function appendRowsBulk_(t, rows) {
  if (!rows.length) return;
  var start = t.sheet.getLastRow() + 1;
  var need = start + rows.length - 1;
  var max = t.sheet.getMaxRows();
  if (max < need) t.sheet.insertRowsAfter(max, need - max);
  t.sheet.getRange(start, 1, rows.length, t.headers.length).setValues(rows);
}

function validateImportItem_(item) {
  var bad = function (msg) { return appError_("BAD_REQUEST", msg); };
  var len = function (s) { return Array.from(s).length; };
  if (!item || typeof item !== "object" || Array.isArray(item)) throw bad("항목이 객체가 아닙니다.");
  var e = item.episode;
  if (!e || typeof e !== "object" || Array.isArray(e)) throw bad("episode가 없습니다.");

  var id = String(e.id === null || e.id === undefined ? "" : e.id).trim();
  if (!/^ep_[A-Za-z0-9_\-]{1,60}$/.test(id)) throw bad("episode.id 형식이 올바르지 않습니다.");
  if (e.status !== "complete") throw bad("status는 complete여야 합니다.");
  var language = String(e.language || "").trim();
  if (!Object.prototype.hasOwnProperty.call(LANGUAGES, language)) throw bad("language가 올바르지 않습니다.");
  var tone = String(e.tone || "").trim();
  if (!Object.prototype.hasOwnProperty.call(TONES, tone)) throw bad("tone이 올바르지 않습니다.");
  var T = toIntOrNull_(e.targetTurns);
  if (T === null || T < 8 || T > 400) throw bad("targetTurns는 8~400이어야 합니다.");
  var brief = validateBrief_({ topic: e.topic, speakers: e.speakers });
  var n = brief.speakers.length;
  var hostIndex = toIntOrNull_(e.hostIndex);
  if (hostIndex === null || hostIndex < 0 || hostIndex >= n) throw bad("hostIndex가 범위를 벗어났습니다.");
  var title = oneLine_(e.title);
  if (len(title) < 1 || len(title) > 200) throw bad("title은 1~200자여야 합니다.");
  if (!Array.isArray(e.outline) || e.outline.length > 40) throw bad("outline은 40개 이하 문자열 배열이어야 합니다.");
  var outline = e.outline.map(function (x) {
    var s = oneLine_(x);
    if (len(s) > 200) throw bad("outline 항목이 200자를 넘습니다.");
    return s;
  });
  var adPlan = e.adPlan === undefined || e.adPlan === null ? [] : e.adPlan;
  if (!Array.isArray(adPlan) || adPlan.length > 40) throw bad("adPlan은 40개 이하 배열이어야 합니다.");
  var seenSlots = {};
  adPlan.forEach(function (b) {
    if (!b || typeof b !== "object" || !isValidAdSlot_(b.slot) || seenSlots[b.slot]) throw bad("adPlan의 slot이 올바르지 않습니다.");
    seenSlots[b.slot] = true;
  });
  if (JSON.stringify(adPlan).length > 45000) throw bad("adPlan이 너무 큽니다.");
  var research = e.research === undefined || e.research === null ? [] : e.research;
  if (!Array.isArray(research) || research.length > 10) throw bad("research는 10개 이하 문자열 배열이어야 합니다.");
  research = research.map(function (x) {
    var s = oneLine_(x);
    if (len(s) > 300) throw bad("research 항목이 300자를 넘습니다.");
    return s;
  }).filter(function (s) { return !!s; });
  var createdMs = Date.parse(String(e.createdAt || ""));
  var createdAt = isFinite(createdMs) ? new Date(createdMs).toISOString() : isoNow_();
  var tot = (e.totals && typeof e.totals === "object") ? e.totals : {};
  var nonNeg = function (v) { var x = Number(v); return isFinite(x) && x > 0 ? Math.round(x) : 0; };

  var lines = item.lines;
  if (!Array.isArray(lines) || lines.length < 2 || lines.length > 400) throw bad("lines는 2~400줄이어야 합니다.");
  var talk = 0;
  var outLines = lines.map(function (ln, i) {
    var at = "lines[" + i + "]";
    if (!ln || typeof ln !== "object") throw bad(at + "가 객체가 아닙니다.");
    if (toIntOrNull_(ln.seq) !== i) throw bad(at + ".seq가 순서와 다릅니다.");
    var kind = String(ln.kind || "");
    if (kind !== "talk" && kind !== "break" && kind !== "ad") throw bad(at + ".kind가 올바르지 않습니다.");
    var si = toIntOrNull_(ln.speakerIndex);
    if (si === null || si < -1 || si >= n || (kind !== "ad" && si < 0)) throw bad(at + ".speakerIndex가 범위를 벗어났습니다.");
    var text = String(ln.text === null || ln.text === undefined ? "" : ln.text)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
      .trim();
    if (len(text) < 1 || len(text) > 600) throw bad(at + ".text는 1~600자여야 합니다.");
    var ns = toIntOrNull_(ln.nextSpeaker);
    if (ns === null || ns < -1 || ns >= n) throw bad(at + ".nextSpeaker가 범위를 벗어났습니다.");
    var voice = String(ln.voice || "").trim().toUpperCase();
    if (voice && VOICES.indexOf(voice) < 0) throw bad(at + ".voice가 올바르지 않습니다.");
    var adSlot = String(ln.adSlot || "").trim();
    if (adSlot && !isValidAdSlot_(adSlot)) throw bad(at + ".adSlot이 올바르지 않습니다.");
    var level = String(ln.level || "").trim();
    if (level && LEVELS.indexOf(level) < 0) throw bad(at + ".level이 올바르지 않습니다.");
    var adId = oneLine_(ln.adId);
    if (adId.length > 40) throw bad(at + ".adId가 너무 깁니다.");
    var model = oneLine_(ln.model);
    if (model.length > 60) throw bad(at + ".model이 너무 깁니다.");
    var speakerName = oneLine_(ln.speakerName);
    if (len(speakerName) > 60) throw bad(at + ".speakerName이 너무 깁니다.");
    if (kind === "talk") talk++;
    return {
      seq: i, kind: kind, speakerIndex: si, speakerName: speakerName, level: level, model: model,
      text: text, nextSpeaker: ns, voice: voice, adSlot: adSlot, adId: adId
    };
  });
  if (talk !== T) throw bad("talk 줄 수(" + talk + ")가 targetTurns(" + T + ")와 다릅니다.");

  return {
    episode: {
      id: id,
      createdAt: createdAt,
      updatedAt: createdAt,
      status: "complete",
      title: title,
      topic: brief.topic,
      language: language,
      tone: tone,
      targetTurns: T,
      plannedLines: outLines.length,
      hostIndex: hostIndex,
      speakers: brief.speakers,
      outline: outline,
      adPlan: adPlan,
      lineCount: outLines.length,
      totals: {
        inputTokens: nonNeg(tot.inputTokens),
        outputTokens: nonNeg(tot.outputTokens),
        cacheReadTokens: nonNeg(tot.cacheReadTokens),
        cacheWriteTokens: nonNeg(tot.cacheWriteTokens)
      },
      reuseCount: 0,
      research: research
    },
    lines: outLines
  };
}

function actionFinish_(p) {
  var id = requireEpisodeId_(p.episodeId);
  var status = String(p.status || "");
  if (status !== "complete" && status !== "stopped") {
    throw appError_("BAD_REQUEST", "status는 complete 또는 stopped 여야 합니다.");
  }
  var ep = withLock_(function () {
    return updateEpisode_(id, function (e) {
      if (e.status === "complete") return false; // 이미 완료된 회차는 그대로
      if (status === "complete") {
        e.status = e.lineCount >= e.plannedLines ? "complete" : "stopped";
      } else {
        e.status = "stopped";
      }
      e.updatedAt = isoNow_();
      return true;
    });
  });
  return { episode: ep };
}

/** 정지된 회차를 다시 열기 (운영·개발용): stopped → live, 이후 turn으로 이어 만든다 */
function actionResume_(p) {
  var id = requireEpisodeId_(p.episodeId);
  var ep = withLock_(function () {
    return updateEpisode_(id, function (e) {
      if (e.status === "live") return false;
      if (e.status === "complete") throw appError_("EPISODE_CLOSED", "이미 완성된 회차입니다.");
      if (e.status !== "stopped") throw appError_("BAD_REQUEST", "정지된 회차만 다시 열 수 있습니다 (현재 " + e.status + ").");
      e.status = e.lineCount >= e.plannedLines ? "complete" : "live";
      e.updatedAt = isoNow_();
      return true;
    });
  });
  return { episode: ep };
}

// ───────────────────────────── start ─────────────────────────────

function actionStart_(p) {
  // 이름을 비운 화자는 디렉터가 주제에 맞게 지어 준다 (아래 callDirector_)
  var brief = validateBrief_(p.brief, { allowEmptyNames: true });
  var settings = getSettings_();
  var hostIndex = resolveHostIndex_(brief.speakers);
  // 방송 길이(분) → 광고 브레이크 수 → 대화 턴 수 (1.7). 내보낼 광고가 없으면 그 시간도 대화로.
  var minutes = brief.minutes || settings.defaultMinutes;
  var breakCount = adBreakCountFor_(minutes, settings);
  if (breakCount > 0 && !hasEligibleAds_()) breakCount = 0;
  var targetTurns = turnsForMinutes_(minutes, breakCount);

  // 1) 유사 회차 재사용 (1.5) — 사용자가 추천을 마다하고 새로 만들기를 고르면 brief.reuse = false
  var judgeUsage = null, judgeStop = "";
  if (settings.reuseEnabled && brief.reuse !== false) {
    var m = null;
    try {
      m = findReuseMatch_(brief, settings, targetTurns);
    } catch (err) {
      console.warn("재사용 검색 실패: " + (err && err.message ? err.message : err));
      m = null;
    }
    if (m) {
      judgeUsage = m.usage || null;
      judgeStop = m.stopReason || "";
      if (m.cand) {
        var reused = null;
        try {
          reused = performReuse_(m.cand, m.method, judgeUsage, judgeStop, settings);
        } catch (err2) {
          console.warn("재사용 처리 실패, 새로 생성합니다: " + (err2 && err2.message ? err2.message : err2));
          reused = null;
        }
        if (reused) return reused;
      }
    }
  }

  // 2) 새 회차 생성
  var now = isoNow_();
  var ep = {
    id: newEpisodeId_(),
    createdAt: now,
    updatedAt: now,
    status: "planning",
    title: "",
    topic: brief.topic,
    language: settings.language,
    tone: settings.tone,
    targetTurns: targetTurns,
    plannedLines: targetTurns,
    hostIndex: hostIndex,
    speakers: brief.speakers,
    outline: [],
    adPlan: [],
    lineCount: 0,
    totals: zeroTotals_(),
    reuseCount: 0,
    research: []
  };
  if (judgeUsage) addUsage_(ep.totals, judgeUsage);

  withLock_(function () {
    appendEpisode_(ep);
    if (judgeUsage) logTokens_(ep.id, "reuse", "", "", "low", judgeUsage, judgeStop);
  });

  var dir;
  try {
    try {
      dir = callDirector_(ep, settings.webSearch);
    } catch (errSearch) {
      // 웹 검색 기획이 실패하면 검색 없이 한 번 더 (설정 오류는 그대로)
      if (!settings.webSearch || (errSearch && errSearch.appCode === "NOT_CONFIGURED")) throw errSearch;
      console.warn("웹 검색 기획 실패, 검색 없이 다시 기획합니다: " + (errSearch && errSearch.message ? errSearch.message : errSearch));
      dir = callDirector_(ep, false);
    }
  } catch (err3) {
    try {
      withLock_(function () {
        updateEpisode_(ep.id, function (e) { e.status = "error"; e.updatedAt = isoNow_(); return true; });
      });
    } catch (ignore) { /* 상태 기록 실패는 원래 오류를 우선 */ }
    throw err3;
  }

  var hostVoice = brief.speakers[hostIndex].voice;
  var finalEp = withLock_(function () {
    var adPlan = [];
    try {
      adPlan = planAds_(targetTurns, settings, hostVoice, breakCount);
    } catch (errAds) {
      console.warn("광고 편성 실패(광고 없이 진행): " + (errAds && errAds.message ? errAds.message : errAds));
      adPlan = [];
    }
    var updated = updateEpisode_(ep.id, function (e) {
      e.title = dir.title;
      e.outline = dir.outline;
      e.research = dir.facts;
      e.speakers = dir.speakers;
      e.adPlan = adPlan;
      e.plannedLines = computePlannedLines_(e.targetTurns, adPlan);
      e.status = "live";
      e.updatedAt = isoNow_();
      addUsage_(e.totals, dir.usage);
      return true;
    });
    logTokens_(ep.id, "plan", "", "", "director", dir.usage, dir.stopReason);
    return updated;
  });

  return { reused: false, episode: finalEp, usage: dir.usage, totals: finalEp.totals };
}

/**
 * brief 검증. opts.allowEmptyNames(start)면 빈 이름을 허용한다 → 디렉터가 주제에 맞게 작명.
 * importEpisodes처럼 완성 회차를 검증할 때는 이름 1~20자 필수.
 */
function validateBrief_(brief, opts) {
  var allowEmptyNames = !!(opts && opts.allowEmptyNames);
  if (!brief || typeof brief !== "object" || Array.isArray(brief)) {
    throw appError_("BAD_REQUEST", "brief가 필요합니다.");
  }
  var topic = oneLine_(brief.topic);
  var topicLen = Array.from(topic).length;
  if (topicLen < 1) throw appError_("BAD_REQUEST", "주제를 입력하세요.");
  if (topicLen > 500) throw appError_("BAD_REQUEST", "주제는 500자 이하로 입력하세요.");

  var list = brief.speakers;
  if (!Array.isArray(list) || list.length < MIN_SPEAKERS || list.length > MAX_SPEAKERS) {
    throw appError_("BAD_REQUEST", "출연 인원은 " + MIN_SPEAKERS + "~" + MAX_SPEAKERS + "명이어야 합니다.");
  }
  var speakers = list.map(function (s, i) {
    if (!s || typeof s !== "object") throw appError_("BAD_REQUEST", "화자 #" + (i + 1) + " 정보가 올바르지 않습니다.");
    var name = oneLine_(s.name);
    var role = oneLine_(s.role);
    var persona = oneLine_(s.persona);
    var level = String(s.level || "").trim();
    var voice = String(s.voice || "").trim().toUpperCase();
    var nl = Array.from(name).length;
    if (nl > 20 || (nl < 1 && !allowEmptyNames)) {
      throw appError_("BAD_REQUEST", "화자 #" + (i + 1) + " 이름은 " + (allowEmptyNames ? "20자 이하" : "1~20자") + "여야 합니다.");
    }
    if (Array.from(role).length > 20) throw appError_("BAD_REQUEST", "화자 #" + (i + 1) + " 역할은 20자 이하여야 합니다.");
    if (Array.from(persona).length > 200) throw appError_("BAD_REQUEST", "화자 #" + (i + 1) + " 캐릭터는 200자 이하여야 합니다.");
    if (LEVELS.indexOf(level) < 0) throw appError_("BAD_REQUEST", "화자 #" + (i + 1) + " 수준이 올바르지 않습니다.");
    if (VOICES.indexOf(voice) < 0) throw appError_("BAD_REQUEST", "화자 #" + (i + 1) + " 보이스가 올바르지 않습니다.");
    return { name: name, role: role, persona: persona, level: level, voice: voice };
  });
  // 방송 길이(분, 선택): 없으면 Settings.defaultMinutes
  var minutes = null;
  if (brief.minutes !== undefined && brief.minutes !== null && brief.minutes !== "") {
    var mv = Math.round(Number(brief.minutes));
    if (!isFinite(mv) || mv < MIN_MINUTES || mv > MAX_MINUTES) {
      throw appError_("BAD_REQUEST", "방송 길이는 " + MIN_MINUTES + "~" + MAX_MINUTES + "분이어야 합니다.");
    }
    minutes = mv;
  }
  // reuse: false → 비슷한 회차 재사용을 건너뛰고 새로 생성 (추천을 보고 [새로 만들기]를 고른 경우)
  return { topic: topic, speakers: speakers, minutes: minutes, reuse: brief.reuse !== false };
}

/**
 * 브레이크 진행자 (역할은 사용자가 자유롭게 적는다):
 * '진행자' → 진행 역할(진행이 들어가고 '공동'이 없는 것, MC·사회자·앵커·호스트) → 공동 진행('진행'이 들어간 나머지) → 0
 */
function resolveHostIndex_(speakers) {
  var roles = speakers.map(function (s) { return String((s && s.role) || "").trim(); });
  var compact = roles.map(function (r) { return r.replace(/\s+/g, "").toLowerCase(); });
  var HOST_WORDS = ["mc", "엠씨", "사회자", "앵커", "호스트", "host", "anchor", "메인mc"];
  var i;
  for (i = 0; i < roles.length; i++) if (roles[i] === "진행자") return i;
  for (i = 0; i < compact.length; i++) {
    var c = compact[i];
    if ((c.indexOf("진행") >= 0 && c.indexOf("공동") < 0) || HOST_WORDS.indexOf(c) >= 0) return i;
  }
  for (i = 0; i < compact.length; i++) if (compact[i].indexOf("진행") >= 0) return i;
  return 0;
}

/** 광고 브레이크 수 (1.4): auto = 10분마다 1회 이상(최소 1회), 숫자 = 회차당 횟수, 0 = 없음 */
function adBreakCountFor_(minutes, settings) {
  if (!settings.adsEnabled) return 0;
  if (settings.adBreaks === "auto") return Math.max(1, Math.ceil(Number(minutes) / AD_EVERY_MINUTES - 1e-9));
  return Math.max(0, Math.round(Number(settings.adBreaks) || 0));
}

/** 방송 길이(분)와 광고 브레이크 수 → 대화 턴 수 (1.7) */
function turnsForMinutes_(minutes, breakCount) {
  var talkSec = Number(minutes) * 60 - (Number(breakCount) || 0) * SEC_PER_BREAK;
  return Math.max(MIN_TURNS, Math.round(talkSec / SEC_PER_TURN));
}

/** 내보낼 수 있는 광고 스폿이 하나라도 있는지 (읽기 전용 — 락 밖에서 호출 가능) */
function hasEligibleAds_() {
  try {
    var today = todayStr_();
    return readAds_(false).some(function (s) {
      if (!s.enabled || !s.script || !cleanLine_(s.script, 600, "")) return false;
      if (s.startDate && today < s.startDate) return false;
      if (s.endDate && today > s.endDate) return false;
      return true;
    });
  } catch (err) {
    return true; // 확인 실패 → 광고가 있다고 보고 길이를 계산
  }
}

/** 아웃라인 비트 수: 길수록 많이 (1.3) */
function outlineCountFor_(T) {
  return Math.max(4, Math.min(MAX_OUTLINE, Math.round((Number(T) - 4) / 8)));
}

function outlineRange_(T) {
  var n = outlineCountFor_(T);
  return n <= 4 ? "4 to 6" : (n - 1) + " to " + Math.min(MAX_OUTLINE, n + 1);
}

function computePlannedLines_(targetTurns, adPlan) {
  var total = Number(targetTurns) || 0;
  (adPlan || []).forEach(function (b) { total += breakLineCount_(b); });
  return total;
}

function breakLineCount_(brk) {
  var n = 1;
  ((brk && brk.items) || []).forEach(function (it) { n += ((it && it.parts) || []).length; });
  return n;
}

function flattenParts_(brk) {
  var out = [];
  ((brk && brk.items) || []).forEach(function (item, itemIndex) {
    ((item && item.parts) || []).forEach(function (part, partIndex) {
      out.push({ item: item, itemIndex: itemIndex, part: part, partIndex: partIndex });
    });
  });
  return out;
}

// ───────────────────────────── 디렉터 ─────────────────────────────

var DIRECTOR_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    outline: { type: "array", items: { type: "string" } },
    facts: { type: "array", items: { type: "string" } }
  },
  required: ["title", "outline", "facts"],
  additionalProperties: false
};

/** 이름을 비운 화자가 있으면 names(작명 결과)를 요구하는 디렉터 스키마 */
function directorSchema_(needNames) {
  if (!needNames) return DIRECTOR_SCHEMA;
  var s = cloneJson_(DIRECTOR_SCHEMA);
  s.properties.names = { type: "array", items: { type: "string" } };
  s.required = s.required.concat(["names"]);
  return s;
}

/** 디렉터가 지은 이름 정리: 한 줄, 따옴표·괄호·기호 제거, 길이 제한 */
function cleanAutoName_(v) {
  var s = oneLine_(v).replace(emojiRe_(), "");
  s = stripWrappingQuotes_(s).replace(/[()（）\[\]{}<>"'“”‘’「」『』:：#*`~|\\\/]/g, "").replace(/\s+/g, " ").trim();
  var chars = Array.from(s);
  if (chars.length > AUTO_NAME_MAX) s = chars.slice(0, AUTO_NAME_MAX).join("").trim();
  return s;
}

/**
 * 빈 이름 채우기: 디렉터가 준 names를 순서대로 쓰고, 비었거나 다른 화자와 겹치면 언어별 기본 이름 목록에서 고른다.
 * @return Speaker[] (이름이 모두 채워진 사본)
 */
function fillSpeakerNames_(speakers, names, language) {
  var out = speakers.map(function (s) { return { name: s.name, role: s.role, persona: s.persona, level: s.level, voice: s.voice }; });
  var used = {};
  out.forEach(function (s) { if (s.name) used[s.name.toLowerCase()] = true; });
  var pool = FALLBACK_NAMES[language] || FALLBACK_NAMES.other;
  var given = Array.isArray(names) ? names : [];
  var k = 0;
  out.forEach(function (s) {
    if (s.name) return;
    var name = cleanAutoName_(given[k]);
    k++;
    if (!name || used[name.toLowerCase()]) {
      name = "";
      for (var j = 0; j < pool.length; j++) {
        if (!used[pool[j].toLowerCase()]) { name = pool[j]; break; }
      }
      if (!name) name = pool[0] + " " + (Object.keys(used).length + 1);
    }
    used[name.toLowerCase()] = true;
    s.name = name;
  });
  return out;
}

/** 회차 기획. useSearch면 web_search 서버 도구로 주제를 조사하고 리서치 노트(facts)를 만든다. 빈 이름은 주제에 맞게 작명. */
function callDirector_(ep, useSearch) {
  var cfg = getModelConfig_("director");
  var lang = langName_(ep.language);
  var unnamed = [];
  ep.speakers.forEach(function (s, i) { if (!s.name) unnamed.push(i); });
  var system = [
    "You are the showrunner of a podcast. You plan episodes that several cast members will then perform as a natural, unscripted-sounding conversation.",
    "Plan for spoken audio: the episode is voiced by a text-to-speech engine.",
    useSearch
      ? "Before planning, research the topic with the web_search tool: one to three focused searches for reliable, current information. Base the plan and the facts on what you find, and never invent statistics, quotes or sources."
      : "Never invent specific statistics, quotes or sources.",
    "Output language: " + lang + " (" + ep.language + "). Write the title, every outline point and every fact in " + lang + " only."
  ].join("\n");

  var cast = ep.speakers.map(function (s, i) {
    return "#" + i + " " + (s.name || "(no name yet)") + " — " + (s.role || "cast member") + ". " + (s.persona || "") + " Level: " + s.level + ".";
  }).join("\n");
  var script = ep.language === "ko" ? " Write it in Hangul." : ep.language === "ja" ? " Write it in Japanese script (katakana is fine)." : "";

  var user = [
    "Plan a new podcast episode.",
    "Topic: " + ep.topic,
    "Tone: " + ep.tone + " — " + (TONES[ep.tone] || TONES.friendly),
    "Planned conversation turns: " + ep.targetTurns,
    "Cast:",
    cast,
    "",
    "Return JSON with:",
    "- \"title\": a short, catchy episode title (at most 40 characters), without quotes or emoji.",
    "- \"outline\": " + outlineRange_(ep.targetTurns) + " discussion points in order, each a short phrase (at most 60 characters), covering the discussion between the opening and the wrap-up. No numbering, no markdown." +
      (ep.targetTurns > 64 ? " This is a long episode: make every point clearly distinct so the conversation keeps moving to fresh ground instead of circling back." : ""),
    useSearch
      ? "- \"facts\": 5 to 8 short background facts from your research that the cast can rely on during the show, each one sentence of at most 120 characters. Only facts supported by the search results. Write numbers, dates and units the way they are spoken in " + lang + " (Korean examples: \"이천이십육 년\", \"삼십 퍼센트\"). You may name the source organization inside the sentence, but no URLs, parentheses or markdown."
      : "- \"facts\": an empty array.",
    unnamed.length
      ? "- \"names\": exactly " + unnamed.length + " name" + (unnamed.length > 1 ? "s" : "") + ", one for each cast member marked (no name yet), in this order: " +
        unnamed.map(function (i) { return "#" + i; }).join(", ") + ". Give each a natural " + lang + " name that fits this episode's topic and that person's role and character, so the name itself feels at home in the show (it may gently hint at the topic). Easy to say aloud, at most 8 characters, clearly different from the other cast names. A given name or a short nickname only: no titles, honorifics, numbers, emoji or quotes." + script
      : null
  ].filter(function (x) { return x !== null; }).join("\n");

  var res = callClaude_({
    model: cfg.model,
    effort: cfg.effort,
    system: system,
    blocks: [{ type: "text", text: user }],
    schema: directorSchema_(unnamed.length > 0),
    tools: useSearch ? [WEB_SEARCH_TOOL] : null,
    maxTokens: useSearch ? DIRECTOR_SEARCH_MAX_TOKENS : MAX_TOKENS
  });
  var data = res.data || {};
  var title = stripWrappingQuotes_(cleanLine_(data.title, 80, ""));
  if (!title) title = Array.from(ep.topic).slice(0, 40).join("");
  var outline = [];
  if (Array.isArray(data.outline)) {
    outline = data.outline.map(function (x) {
      return cleanLine_(String(x === null || x === undefined ? "" : x).replace(/^\s*(\d+[.)]|[-•·])\s*/, ""), 120, "");
    }).filter(function (x) { return !!x; }).slice(0, MAX_OUTLINE);
  }
  if (!outline.length) outline = [Array.from(ep.topic).slice(0, 120).join("")];
  var facts = [];
  if (useSearch && Array.isArray(data.facts)) {
    facts = data.facts.map(function (x) {
      return cleanLine_(String(x === null || x === undefined ? "" : x).replace(/^\s*(\d+[.)]|[-•·])\s*/, ""), 200, "");
    }).filter(function (x) { return !!x; }).slice(0, 8);
  }
  var speakers = unnamed.length ? fillSpeakerNames_(ep.speakers, data.names, ep.language) : ep.speakers;
  return { title: title, outline: outline, facts: facts, speakers: speakers, usage: res.usage, stopReason: res.stopReason };
}

// ───────────────────────────── 재사용 (1.5) ─────────────────────────────

function findReuseMatch_(brief, settings, targetTurns) {
  var all = readAllEpisodes_();
  var n = brief.speakers.length;
  var key = rolesKey_(brief.speakers);
  var normTopic = normalizeTopic_(brief.topic);
  var cands = [];
  for (var i = 0; i < all.length; i++) {
    var ep = all[i];
    if (ep.status !== "complete" || ep.lineCount <= 0) continue;
    if (ep.language !== settings.language) continue;
    if (!Array.isArray(ep.speakers) || ep.speakers.length !== n) continue;
    if (rolesKey_(ep.speakers) !== key) continue;
    // 비슷한 길이만 (사용자가 고른 길이와 동떨어진 회차는 재사용하지 않음)
    if (targetTurns && Math.abs((Number(ep.targetTurns) || 0) - targetTurns) > Math.max(4, targetTurns * 0.25)) continue;
    cands.push({
      id: ep.id,
      title: ep.title,
      topic: ep.topic,
      createdMs: Date.parse(ep.createdAt) || 0,
      score: dice_(normTopic, normalizeTopic_(ep.topic))
    });
  }
  if (!cands.length) return null;
  cands.sort(function (a, b) { return (b.score - a.score) || (b.createdMs - a.createdMs); });

  if (cands[0].score >= settings.reuseThreshold) {
    return { cand: cands[0], method: "lexical", usage: null, stopReason: "" };
  }
  var top = cands.filter(function (c) { return c.score >= 0.3; }).slice(0, 5);
  if (!top.length) return null;

  var judged;
  try {
    judged = judgeReuse_(brief.topic, top);
  } catch (err) {
    console.warn("재사용 판정 호출 실패: " + (err && err.message ? err.message : err));
    return null;
  }
  return {
    cand: judged.index >= 0 ? top[judged.index] : null,
    method: "judge",
    usage: judged.usage,
    stopReason: judged.stopReason
  };
}

function judgeReuse_(topic, cands) {
  var cfg = getModelConfig_("low");
  var k = cands.length;
  var enumVals = [-1];
  for (var i = 0; i < k; i++) enumVals.push(i);
  var schema = {
    type: "object",
    properties: { match: { type: "integer", enum: enumVals } },
    required: ["match"],
    additionalProperties: false
  };
  var system = [
    "You compare podcast episode topics.",
    "Decide whether a NEW topic is essentially the same podcast topic (same subject and same angle) as one of the EXISTING episode topics.",
    "Different wording, word order or a slightly different scope still count as the same topic; a different subject, a clearly different angle or a different focus does not.",
    "Answer with the index of the matching existing topic, or -1 if none is essentially the same."
  ].join("\n");
  var user = "NEW topic: \"\"\"" + tripleSafe_(topic) + "\"\"\"\n\nEXISTING topics:\n" +
    cands.map(function (c, idx) {
      return idx + ". \"\"\"" + tripleSafe_(c.topic) + "\"\"\" (title: " + oneLine_(c.title) + ")";
    }).join("\n") +
    "\n\nReturn JSON {\"match\": index or -1}.";
  var res = callClaude_({
    model: cfg.model,
    effort: "low",
    system: system,
    blocks: [{ type: "text", text: user }],
    schema: schema,
    maxTokens: 2000
  });
  var idx = toIntOrNull_(res.data ? res.data.match : null);
  if (idx === null || idx < 0 || idx >= k) idx = -1;
  res.usage.effort = "low";
  return { index: idx, usage: res.usage, stopReason: res.stopReason };
}

function performReuse_(cand, method, judgeUsage, judgeStop, settings) {
  var orig = getEpisode_(cand.id);
  var lines = loadLines_(cand.id);
  if (!lines.length) return null;

  var out = withLock_(function () {
    var refreshed;
    try {
      refreshed = refreshAdsForReuse_(orig, lines, settings);
    } catch (err) {
      console.warn("재사용 광고 갱신 실패(저장된 광고 유지): " + (err && err.message ? err.message : err));
      refreshed = { lines: renumberLines_(lines), adPlan: orig.adPlan };
    }
    var reuseCount = (orig.reuseCount || 0) + 1;
    try {
      var updated = updateEpisode_(orig.id, function (e) { e.reuseCount = (e.reuseCount || 0) + 1; return true; });
      reuseCount = updated.reuseCount;
    } catch (err2) {
      console.warn("reuseCount 갱신 실패: " + (err2 && err2.message ? err2.message : err2));
    }
    logTokens_(orig.id, "reuse", "", "", judgeUsage ? "low" : "", judgeUsage, judgeStop);
    return { refreshed: refreshed, reuseCount: reuseCount };
  });

  var ep = cloneJson_(orig);
  ep.adPlan = out.refreshed.adPlan;
  ep.plannedLines = out.refreshed.lines.length;
  ep.lineCount = out.refreshed.lines.length;
  ep.reuseCount = out.reuseCount;

  return {
    reused: true,
    episode: ep,
    lines: out.refreshed.lines,
    match: {
      episodeId: orig.id,
      title: orig.title,
      score: Math.round(cand.score * 1000) / 1000,
      method: method
    },
    usage: judgeUsage || null,
    totals: ep.totals
  };
}

/** 재사용 회차의 광고 줄을 현재 적격 스폿으로 교체 (시트 Lines에는 쓰지 않음; 락 안에서 호출) */
function refreshAdsForReuse_(ep, lines, settings) {
  var slots = [];
  lines.forEach(function (l) {
    if (l.adSlot && (l.kind === "ad" || l.kind === "break") && slots.indexOf(l.adSlot) < 0) slots.push(l.adSlot);
  });
  if (!slots.length) return { lines: renumberLines_(lines), adPlan: ep.adPlan };

  var state = buildAdState_(settings.language);
  if (!state.spots.length) return { lines: renumberLines_(lines), adPlan: ep.adPlan };

  var hostVoice = (ep.speakers[ep.hostIndex] || ep.speakers[0]).voice;
  var origLead = {};
  (ep.adPlan || []).forEach(function (b) { if (b && b.slot) origLead[b.slot] = b.leadIn; });
  var pods = {};
  var usedSpots = [];
  slots.forEach(function (slot) {
    var pod = pickPod_(state, hostVoice, true, origLead[slot] || "");
    if (pod) {
      pods[slot] = pod;
      usedSpots = usedSpots.concat(pod.spots);
    }
  });
  if (!usedSpots.length) return { lines: renumberLines_(lines), adPlan: ep.adPlan };

  var hasAdLines = {};
  lines.forEach(function (l) { if (l.kind === "ad" && l.adSlot) hasAdLines[l.adSlot] = true; });

  var out = [];
  var emitted = {};
  var emitPod = function (slot) {
    if (emitted[slot]) return;
    emitted[slot] = true;
    var pod = pods[slot];
    pod.items.forEach(function (item) {
      item.parts.forEach(function (part) {
        out.push(buildScriptedAdLine_(ep, item, part, slot));
      });
    });
  };
  lines.forEach(function (l) {
    var slot = l.adSlot;
    if (l.kind === "ad" && slot && pods[slot]) {
      emitPod(slot);
      return; // 기존 광고 줄은 교체
    }
    out.push(cloneJson_(l));
    if (l.kind === "break" && slot && pods[slot] && hasAdLines[slot]) emitPod(slot);
  });

  // 사용한 스폿 송출 기록 (스폿당 1회)
  var t = getTable_(SHEET_ADS);
  var seen = {};
  usedSpots.forEach(function (s) {
    if (seen[s.row]) return;
    seen[s.row] = true;
    bumpAdAtRow_(t, s.row);
  });

  var adPlan = cloneJson_(ep.adPlan || []);
  adPlan.forEach(function (b) {
    if (b && pods[b.slot] && emitted[b.slot]) b.items = pods[b.slot].items;
  });
  return { lines: renumberLines_(out), adPlan: adPlan };
}

function renumberLines_(lines) {
  var out = lines.map(function (l) { return cloneJson_(l); });
  for (var i = 0; i < out.length; i++) {
    out[i].seq = i;
    out[i].nextSpeaker = i + 1 < out.length ? out[i + 1].speakerIndex : -1;
  }
  return out;
}

function rolesKey_(speakers) {
  return (speakers || []).map(function (s) { return String((s && s.role) || "").trim(); }).sort().join("\u0001");
}

function nonAlnumRe_() {
  try {
    return new RegExp("[^\\p{L}\\p{N}]+", "gu");
  } catch (e) {
    return /[^0-9a-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u0590-\u06FF\u0900-\u097F\u0E00-\u0E7F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]+/g;
  }
}

function normalizeTopic_(s) {
  var t = String(s === null || s === undefined ? "" : s);
  try { t = t.normalize("NFKC"); } catch (e) { /* 정규화 미지원 시 원문 사용 */ }
  return t.toLowerCase().replace(nonAlnumRe_(), "");
}

function bigrams_(s) {
  var ch = Array.from(s);
  if (!ch.length) return [];
  if (ch.length === 1) return [ch[0]];
  var out = [];
  for (var i = 0; i < ch.length - 1; i++) out.push(ch[i] + ch[i + 1]);
  return out;
}

/** 음절 바이그램 Dice 계수 (0~1) */
function dice_(a, b) {
  var A = bigrams_(a), B = bigrams_(b);
  if (!A.length || !B.length) return 0;
  var cnt = Object.create(null);
  A.forEach(function (g) { cnt[g] = (cnt[g] || 0) + 1; });
  var inter = 0;
  B.forEach(function (g) { if (cnt[g] > 0) { cnt[g]--; inter++; } });
  return (2 * inter) / (A.length + B.length);
}

// ───────────────────────────── 주제 추천 유사도 ─────────────────────────────
// 틀이 같은 주제("트로트가/케이팝이 세계를 사로잡은 비결", "번개는/지도는 어떻게 만들어질까")를
// 같은 주제로 오인하지 않도록 보수적으로 잰다.
// - 단어마다 끝의 조사·어미 하나를 떼고(남는 말이 2자 이상일 때), 군말("대해서", "정말" 등)은 뺀다.
// - 특징: 단어 안의 음절 바이그램(한 글자 단어는 그 글자). 단어 경계를 넘는 바이그램은 쓰지 않는다.
//   라틴 문자 등은 단어 자체.
// - 단어 하나의 비중 = 그 단어 특징 가중치의 평균 → 긴 틀 문구("만들어질까")가 짧은 대상("번개")을 누르지 않는다.
// - 가중치 = IDF^3 (후보 주제 전체 기준) → 여러 주제에 흔한 말은 가볍고 드문 말(대상)은 무겁다.
// - 점수 = 질의 포괄도^0.75 × 후보 포괄도^0.25 (포괄도 = 공유 비중 ÷ 자기 비중)
//   → 질의의 대상이 후보에 없으면 크게 깎이고, 후보가 질의보다 훨씬 넓거나 다른 내용을 담아도 깎인다.
// - 공유 특징 중 드문 것(소수의 주제에만 있는 것)이 하나도 없으면 추천하지 않는다. 같은 문장(정규화 후)은 1점.

var SUGGEST_IDF_POWER = 3;
var SUGGEST_KO_ENDINGS_ = ["에서는", "으로는", "이라는", "에게는", "에서", "으로", "에게", "에는", "에도", "로는", "까지", "부터",
  "처럼", "보다", "이란", "라는", "은", "는", "이", "가", "을", "를", "의", "에", "엔", "로", "와", "과", "도", "만", "요"];
// 주제의 대상·관점과 상관없는 군말 (조사·어미를 뗀 뒤 비교)
var SUGGEST_KO_FILLERS_ = {
  "대해서": 1, "대하여": 1, "대해": 1, "대한": 1, "관한": 1, "관해서": 1, "관하여": 1, "관해": 1,
  "말해줘": 1, "알려줘": 1, "설명해줘": 1, "이야기": 1, "얘기": 1, "알아보기": 1, "알아보자": 1,
  "정말": 1, "진짜": 1, "과연": 1, "우리": 1
};
var SUGGEST_STOPWORDS_ = {
  the: 1, an: 1, of: 1, to: 1, in: 1, on: 1, at: 1, and: 1, or: 1, is: 1, are: 1, be: 1, for: 1, with: 1,
  how: 1, why: 1, what: 1, do: 1, does: 1, can: 1, it: 1, its: 1, we: 1, you: 1, our: 1, your: 1, about: 1, really: 1
};

function stripKoEnding_(chars) {
  var w = chars.join("");
  for (var i = 0; i < SUGGEST_KO_ENDINGS_.length; i++) {
    var e = SUGGEST_KO_ENDINGS_[i];
    if (chars.length - e.length >= 2 && w.slice(-e.length) === e) return chars.slice(0, chars.length - e.length);
  }
  return chars;
}

/** 주제 → 단어별 특징 묶음 [[특징, …], …] (한 주제 안에서 같은 특징은 처음 나온 단어에만) */
function suggestWords_(text) {
  var t = String(text === null || text === undefined ? "" : text);
  try { t = t.normalize("NFKC"); } catch (e) { /* 정규화 미지원 시 원문 사용 */ }
  var words = t.toLowerCase().split(nonAlnumRe_());
  var seen = Object.create(null);
  var out = [];
  for (var i = 0; i < words.length; i++) {
    var w = words[i];
    if (!w) continue;
    var ch = Array.from(w);
    var feats = [];
    if (/[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/.test(w)) {
      if (/[\uAC00-\uD7AF]$/.test(w)) ch = stripKoEnding_(ch);
      if (SUGGEST_KO_FILLERS_[ch.join("")]) continue;
      if (ch.length === 1) feats.push(ch[0]);
      for (var j = 0; j + 1 < ch.length; j++) feats.push(ch[j] + ch[j + 1]);
    } else if (ch.length >= 2 && !SUGGEST_STOPWORDS_[w]) {
      feats.push("w:" + w);
    }
    var uniq = [];
    for (var k = 0; k < feats.length; k++) {
      if (!seen[feats[k]]) { seen[feats[k]] = true; uniq.push(feats[k]); }
    }
    if (uniq.length) out.push(uniq);
  }
  return out;
}

/**
 * docs: [{ topic, createdMs, ... }] → [{ doc, score }] (점수 높은 순, 동점은 최신 회차 먼저, 같은 주제 문장은 하나만)
 */
function suggestRank_(query, docs, threshold, limit) {
  var qWords = suggestWords_(query);
  if (!qWords.length || !docs || !docs.length) return [];
  var dWords = docs.map(function (d) { return suggestWords_(d.topic); });
  var df = Object.create(null);
  dWords.forEach(function (ws) {
    ws.forEach(function (fs) { fs.forEach(function (f) { df[f] = (df[f] || 0) + 1; }); });
  });
  var N = docs.length;
  var rareDf = Math.max(2, Math.ceil(N * 0.02));
  function weight(f) {
    return Math.pow(Math.log((N + 1) / ((df[f] || 0) + 1)) + 1, SUGGEST_IDF_POWER);
  }
  // 특징 → 비중 (단어 하나의 비중 = 그 단어 특징 가중치의 평균)
  function shares(ws) {
    var m = Object.create(null), sum = 0;
    ws.forEach(function (fs) {
      fs.forEach(function (f) {
        var v = weight(f) / fs.length;
        m[f] = (m[f] || 0) + v;
        sum += v;
      });
    });
    return { m: m, sum: sum };
  }
  var q = shares(qWords);
  var qNorm = normalizeTopic_(query);

  var scored = [];
  for (var i = 0; i < docs.length; i++) {
    var score = 0;
    if (normalizeTopic_(docs[i].topic) === qNorm) {
      score = 1;
    } else {
      var d = shares(dWords[i]);
      var sq = 0, sd = 0, rare = false;
      for (var f in d.m) {
        if (q.m[f] === undefined) continue;
        sq += q.m[f];
        sd += d.m[f];
        if ((df[f] || 0) <= rareDf) rare = true;
      }
      if (sq > 0 && rare && d.sum > 0) score = Math.pow(sq / q.sum, 0.75) * Math.pow(sd / d.sum, 0.25);
    }
    if (score > 0 && score >= threshold - 1e-9) scored.push({ doc: docs[i], score: score });
  }
  scored.sort(function (a, b) { return (b.score - a.score) || ((b.doc.createdMs || 0) - (a.doc.createdMs || 0)); });
  var out = [];
  var seenTopic = Object.create(null);
  for (var k = 0; k < scored.length && out.length < limit; k++) {
    var key = normalizeTopic_(scored[k].doc.topic);
    if (seenTopic[key]) continue;
    seenTopic[key] = true;
    out.push(scored[k]);
  }
  return out;
}

// ───────────────────────────── turn ─────────────────────────────

function actionTurn_(p) {
  var episodeId = requireEpisodeId_(p.episodeId);
  var seq = toIntOrNull_(p.seq);
  if (seq === null || seq < 0) throw appError_("BAD_REQUEST", "seq는 0 이상의 정수여야 합니다.");

  var ep = getEpisode_(episodeId);
  if (seq < ep.lineCount) return replayTurn_(ep, seq);
  if (seq > ep.lineCount) {
    throw appError_("SEQ_MISMATCH", "요청 순번이 맞지 않습니다.", { expected: ep.lineCount });
  }
  assertGeneratable_(ep, seq);
  var lines = loadLines_(episodeId);
  if (lines.length !== ep.lineCount) {
    throw appError_("INTERNAL", "회차 데이터가 일치하지 않습니다 (저장된 줄 " + lines.length + " / 기록 " + ep.lineCount + ").");
  }
  var g = generateLine_(ep, lines, seq);
  if (g.replay) return replayTurn_(getEpisode_(episodeId), seq);
  return g.result;
}

function assertGeneratable_(ep, seq) {
  if (ep.status !== "live" || seq >= ep.plannedLines) {
    throw appError_("EPISODE_CLOSED", "이미 종료된 회차입니다.");
  }
  if (!Array.isArray(ep.speakers) || ep.speakers.length < 2) {
    throw appError_("INTERNAL", "회차 출연진 정보가 손상되었습니다.");
  }
}

/**
 * 다음 한 줄 생성 + 저장 (turn 규칙). lines = 지금까지 저장된 전체 줄 (seq == lines.length).
 * → { replay: true } (다른 요청이 같은 줄을 먼저 저장함) 또는 { replay: false, ep, line, result }
 */
function generateLine_(ep, lines, seq) {
  var episodeId = ep.id;
  var T = ep.targetTurns;
  var h = ep.hostIndex;
  var host = ep.speakers[h];
  var talkCount = countTalk_(lines);
  var item = nextItem_(ep, lines);
  var line, usage = null, stopReason = "", logKind = "", phase, beatIndex, suggested = null, firstPartAdId = "";
  var logLevel = "";

  if (item.type === "talk") {
    var t = talkCount;
    var sp = resolveTalkSpeaker_(ep, lines, null);
    var speaker = ep.speakers[sp];
    phase = phaseFor_(t, T);
    beatIndex = beatFor_(t, T, ep.outline.length);
    var comeback = lines.length > 0 && lines[lines.length - 1].kind === "ad";
    var guide = talkGuide_(phase);
    if (comeback) {
      guide = guide + " You are back from the sponsor break. Welcome listeners back in a few words (Korean example: \"광고 듣고 왔습니다\"; vary it), then pick the conversation up exactly where it left off and keep the current phase going. If a question was left hanging right before the break, briefly restate it and hand it back to the person it was asked to (set next_speaker to them) instead of moving on to a new point.";
    }
    var cfg = getModelConfig_(speaker.level);
    var res = callClaude_({
      model: cfg.model,
      effort: cfg.effort,
      system: buildSystemBrief_(ep),
      blocks: buildTranscriptBlocks_(ep, lines).concat([{
        type: "text",
        text: buildInstruction_(ep, t + 1, phase, beatText_(ep, beatIndex), sp, guide)
      }]),
      schema: turnSchema_(ep.speakers.length)
    });
    var text = cleanLine_(res.data ? res.data.text : "", 400, speaker.name);
    if (!text) throw appError_("CLAUDE_ERROR", "모델이 빈 대사를 반환했습니다. 다시 시도하세요.");
    suggested = toIntOrNull_(res.data ? res.data.next_speaker : null);
    usage = res.usage;
    stopReason = res.stopReason;
    logKind = "turn";
    logLevel = speaker.level;
    line = {
      seq: seq, kind: "talk", speakerIndex: sp, speakerName: speaker.name, level: speaker.level,
      model: cfg.model, text: text, nextSpeaker: -1, voice: "", adSlot: "", adId: ""
    };
  } else if (item.type === "break") {
    phase = "break";
    beatIndex = beatFor_(Math.max(0, talkCount - 1), T, ep.outline.length);
    var bguide = item.brk.leadIn === "wrap"
      ? "Sponsor time is next, and your own host-read sponsor message right after this line opens the break by itself. React to or briefly wrap the last point in one short sentence. Do NOT announce a break and do not mention ads or the sponsor."
      : "Time for a sponsor break. React to or briefly wrap the last point in a few words, then announce the break the way real podcast hosts do (Korean example: \"잠시 광고 듣고 오겠습니다~\"; vary the wording). 1–2 sentences. Do not mention the sponsor or read the ad.";
    var hcfg = getModelConfig_(host.level);
    var bres = callClaude_({
      model: hcfg.model,
      effort: hcfg.effort,
      system: buildSystemBrief_(ep),
      blocks: buildTranscriptBlocks_(ep, lines).concat([{
        type: "text",
        text: buildInstruction_(ep, Math.max(1, talkCount), phase, beatText_(ep, beatIndex), h, bguide)
      }]),
      schema: turnSchema_(ep.speakers.length)
    });
    var btext = cleanLine_(bres.data ? bres.data.text : "", 400, host.name);
    if (!btext) throw appError_("CLAUDE_ERROR", "모델이 빈 브레이크 멘트를 반환했습니다. 다시 시도하세요.");
    usage = bres.usage;
    stopReason = bres.stopReason;
    logKind = "break";
    logLevel = host.level;
    line = {
      seq: seq, kind: "break", speakerIndex: h, speakerName: host.name, level: host.level,
      model: hcfg.model, text: btext, nextSpeaker: -1, voice: "", adSlot: item.brk.slot, adId: ""
    };
  } else {
    // 광고 줄
    phase = "ad";
    beatIndex = beatFor_(Math.max(0, talkCount - 1), T, ep.outline.length);
    var fp = item.part;
    if (!fp) throw appError_("INTERNAL", "광고 편성 정보가 손상되었습니다.");
    var adItem = fp.item;
    if (fp.partIndex === 0) firstPartAdId = String(adItem.adId || "");
    if (adItem.mode === "adlib") {
      var aguide = "Host-read sponsor message for " + oneLine_(adItem.advertiser) +
        ". Read it in your own voice like a real podcast host-read ad, based only on this copy: \"\"\"" +
        tripleSafe_(fp.part.text) + "\"\"\". Keep facts, prices and offers exactly as written; invent nothing. " +
        (fp.itemIndex === 0
          ? "Open with a short natural lead-in into the sponsor message (Korean example: \"잠깐, 광고 하나 전하고 갈게요\"; vary it)."
          : "No break announcement (already done).") +
        " At most 4 sentences.";
      var acfg = getModelConfig_(host.level);
      var ares = callClaude_({
        model: acfg.model,
        effort: acfg.effort,
        system: buildSystemBrief_(ep),
        blocks: buildTranscriptBlocks_(ep, lines).concat([{
          type: "text",
          text: buildInstruction_(ep, Math.max(1, talkCount), phase, beatText_(ep, beatIndex), h, aguide)
        }]),
        schema: turnSchema_(ep.speakers.length)
      });
      var atext = cleanLine_(ares.data ? ares.data.text : "", 400, host.name);
      if (!atext) atext = cleanLine_(fp.part.text, 600, "");
      if (!atext) throw appError_("CLAUDE_ERROR", "모델이 빈 광고 문구를 반환했습니다. 다시 시도하세요.");
      usage = ares.usage;
      stopReason = ares.stopReason;
      logKind = "ad";
      logLevel = host.level;
      line = {
        seq: seq, kind: "ad", speakerIndex: h, speakerName: host.name, level: host.level,
        model: acfg.model, text: atext, nextSpeaker: -1, voice: "", adSlot: item.brk.slot, adId: String(adItem.adId || "")
      };
    } else {
      line = buildScriptedAdLine_(ep, adItem, fp.part, item.brk.slot);
      line.seq = seq;
    }
  }

  var linesAfter = lines.concat([line]);
  line.nextSpeaker = predictNextSpeaker_(ep, linesAfter, suggested);
  var done = line.kind === "talk" && countTalk_(linesAfter) >= T;
  if (done) line.nextSpeaker = -1;

  var commit = withLock_(function () {
    var t = getTable_(SHEET_EPISODES);
    var rowNum = findRowById_(t, "id", episodeId);
    if (!rowNum) throw appError_("NOT_FOUND", "회차를 찾을 수 없습니다.");
    var base = t.sheet.getRange(rowNum, 1, 1, t.headers.length).getValues()[0];
    var cur = episodeFromRow_(rowToObj_(t, base));

    // 생성 비용은 결과 사용 여부와 관계없이 기록
    if (usage) {
      addUsage_(cur.totals, usage);
      logTokens_(episodeId, logKind, seq, line.speakerIndex, logLevel, usage, stopReason);
    }

    if (cur.lineCount !== seq || cur.status !== "live") {
      if (usage) {
        cur.updatedAt = isoNow_();
        t.sheet.getRange(rowNum, 1, 1, t.headers.length).setValues([episodeRowValues_(t, cur, base)]);
      }
      if (cur.lineCount > seq) return { replay: true };
      if (cur.status !== "live") throw appError_("EPISODE_CLOSED", "이미 종료된 회차입니다.");
      throw appError_("SEQ_MISMATCH", "요청 순번이 맞지 않습니다.", { expected: cur.lineCount });
    }

    appendLine_(episodeId, line);
    if (firstPartAdId) bumpAdById_(firstPartAdId);

    cur.lineCount = seq + 1;
    cur.updatedAt = isoNow_();
    if (done) cur.status = "complete";
    t.sheet.getRange(rowNum, 1, 1, t.headers.length).setValues([episodeRowValues_(t, cur, base)]);
    return { replay: false, ep: cur };
  });

  if (commit.replay) return { replay: true };

  return {
    replay: false,
    ep: commit.ep,
    line: line,
    result: {
      line: line,
      done: done,
      nextSpeaker: line.nextSpeaker,
      phase: phase,
      beatIndex: beatIndex,
      plannedLines: commit.ep.plannedLines,
      usage: usage,
      totals: commit.ep.totals
    }
  };
}

/** 이미 저장된 줄을 그대로 반환 (멱등 재시도) */
function replayTurn_(ep, seq) {
  var lines = loadLines_(ep.id);
  var line = null, talkBefore = 0;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].seq === seq) { line = lines[i]; break; }
    if (lines[i].kind === "talk") talkBefore++;
  }
  if (!line) throw appError_("INTERNAL", "저장된 줄을 찾을 수 없습니다 (seq " + seq + ").");
  var m = lineMeta_(ep, line, talkBefore);
  return {
    line: line,
    done: m.done,
    nextSpeaker: line.nextSpeaker,
    phase: m.phase,
    beatIndex: m.beatIndex,
    plannedLines: ep.plannedLines,
    usage: null,
    totals: ep.totals
  };
}

/** 저장된 줄의 phase / beatIndex / done (talkBefore = 그 줄 앞의 대화 줄 수) */
function lineMeta_(ep, line, talkBefore) {
  var T = ep.targetTurns;
  var B = (ep.outline || []).length;
  if (line.kind === "talk") {
    return { phase: phaseFor_(talkBefore, T), beatIndex: beatFor_(talkBefore, T, B), done: talkBefore + 1 >= T };
  }
  return { phase: line.kind === "break" ? "break" : "ad", beatIndex: beatFor_(Math.max(0, talkBefore - 1), T, B), done: false };
}

// ───────────────────────────── 첫 구간 일괄 생성 (prefill, 1.3) ─────────────────────────────

function actionPrefill_(p) {
  var startedAt = Date.now();
  var episodeId = requireEpisodeId_(p.episodeId);
  var seq = toIntOrNull_(p.seq);
  if (seq === null || seq < 0) throw appError_("BAD_REQUEST", "seq는 0 이상의 정수여야 합니다.");
  var settings = getSettings_();
  var target = settings.prefillSeconds;

  var ep = getEpisode_(episodeId);
  if (seq > ep.lineCount) {
    throw appError_("SEQ_MISMATCH", "요청 순번이 맞지 않습니다.", { expected: ep.lineCount });
  }
  var lines = loadLines_(episodeId);
  if (lines.length !== ep.lineCount) {
    throw appError_("INTERNAL", "회차 데이터가 일치하지 않습니다 (저장된 줄 " + lines.length + " / 기록 " + ep.lineCount + ").");
  }

  var out = [], beats = [], est = 0, last = null;
  // lines[from..] 를 응답에 담는다
  var take = function (from) {
    var talkBefore = countTalk_(lines.slice(0, from));
    for (var i = from; i < lines.length; i++) {
      var l = lines[i];
      var m = lineMeta_(ep, l, talkBefore);
      if (l.kind === "talk") talkBefore++;
      out.push(l);
      beats.push(m.beatIndex);
      est += estimateLineSeconds_(l.text, ep.language, settings.ttsSpeed);
      last = { phase: m.phase, beatIndex: m.beatIndex, done: m.done, nextSpeaker: l.nextSpeaker };
    }
  };
  take(seq);
  if (!out.length) assertGeneratable_(ep, seq);

  var usage = null, chunk = null, reason = "", errInfo = null;

  // 1) 첫 구간: 출연진 중 최고 수준 모델 한 번의 호출
  if (!out.length && seq === 0 && target > 0) {
    var ch = null;
    try {
      ch = generateChunk_(ep, target);
    } catch (errChunk) {
      console.warn("첫 구간 호출 실패, 한 줄씩 생성합니다: " + (errChunk && errChunk.message ? errChunk.message : errChunk));
      ch = null;
    }
    if (ch) {
      usage = mergeUsage_(usage, ch.usage);
      if (ch.conflict) {
        ep = getEpisode_(episodeId);
        lines = loadLines_(episodeId);
        take(seq);
      } else if (ch.lines.length) {
        ep = ch.ep;
        lines = ch.lines.slice();
        take(seq);
        chunk = { model: ch.model, level: ch.level, lines: ch.lines.length };
      } else {
        ep = ch.ep || ep;
      }
    }
  }

  // 2) 목표 길이에 못 미치면 turn 규칙으로 이어서
  for (;;) {
    if (last && last.done) { reason = "done"; break; }
    if (est >= target) { reason = "target"; break; }
    if (out.length >= PREFILL_MAX_LINES) { reason = "target"; break; }
    if (Date.now() - startedAt > PREFILL_TIME_BUDGET_MS) { reason = "time"; break; }
    if (ep.status !== "live" || lines.length >= ep.plannedLines) { reason = ep.status === "complete" ? "done" : "closed"; break; }
    var nseq = lines.length;
    var g;
    try {
      g = generateLine_(ep, lines, nseq);
    } catch (err) {
      if (!out.length) throw err;
      reason = "error";
      errInfo = { code: (err && err.appCode) || "INTERNAL", message: String((err && err.message) || err).slice(0, 300) };
      break;
    }
    if (g.replay) {
      ep = getEpisode_(episodeId);
      lines = loadLines_(episodeId);
      if (lines.length <= nseq) { reason = "closed"; break; }
      take(nseq);
      continue;
    }
    usage = mergeUsage_(usage, g.result.usage);
    ep = g.ep;
    lines.push(g.line);
    take(nseq);
  }

  return {
    lines: out,
    beats: beats,
    done: !!(last && last.done),
    nextSpeaker: last ? last.nextSpeaker : ep.hostIndex,
    phase: last ? last.phase : "opening",
    beatIndex: last ? last.beatIndex : 0,
    plannedLines: ep.plannedLines,
    seconds: Math.round(est),
    targetSeconds: target,
    reason: reason,
    error: errInfo,
    chunk: chunk,
    usage: usage,
    totals: ep.totals
  };
}

/** 재생 길이 추정(초) — 프론트 백프레셔와 같은 식 */
function estimateLineSeconds_(text, lang, speed) {
  var chars = String(text || "").replace(/<[^>]*>/g, "").replace(/\s+/g, "").length;
  var cps = (lang === "ko" || lang === "ja") ? 7 : 15;
  var sp = Number(speed) > 0 ? Number(speed) : 1;
  return chars / cps / sp + 0.4;
}

/** 여러 호출의 usage 합계 */
function mergeUsage_(acc, u) {
  if (!u) return acc;
  if (!acc) {
    acc = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, latencyMs: 0, webSearches: 0, fallback: false, servedModel: "" };
  }
  acc.calls += 1;
  acc.inputTokens += Number(u.inputTokens) || 0;
  acc.outputTokens += Number(u.outputTokens) || 0;
  acc.cacheReadTokens += Number(u.cacheReadTokens) || 0;
  acc.cacheWriteTokens += Number(u.cacheWriteTokens) || 0;
  acc.latencyMs += Number(u.latencyMs) || 0;
  acc.webSearches += Number(u.webSearches) || 0;
  if (u.fallback) { acc.fallback = true; acc.servedModel = u.servedModel || acc.servedModel; }
  return acc;
}

/** 출연진 중 가장 높은 수준 (LEVELS는 top → low 순) */
function maxLevel_(speakers) {
  var best = LEVELS.length - 1;
  (speakers || []).forEach(function (s) {
    var i = LEVELS.indexOf(s && s.level);
    if (i >= 0 && i < best) best = i;
  });
  return LEVELS[best];
}

function chunkSchema_(n) {
  var e = [];
  for (var i = 0; i < n; i++) e.push(i);
  return {
    type: "object",
    properties: {
      lines: {
        type: "array",
        items: {
          type: "object",
          properties: { speaker: { type: "integer", enum: e }, text: { type: "string" } },
          required: ["speaker", "text"],
          additionalProperties: false
        }
      },
      next_speaker: { type: "integer", enum: e.slice() }
    },
    required: ["lines", "next_speaker"],
    additionalProperties: false
  };
}

function buildChunkInstruction_(ep, K, lastBeat, breakFollows) {
  var host = ep.speakers[ep.hostIndex];
  var lang = langName_(ep.language);
  var beat = beatText_(ep, lastBeat);
  var out = [];
  out.push("For this request only, you write the opening segment of the show for the whole cast: conversation lines 1 to " + K + " (" + ep.targetTurns + " conversation turns are planned in total).");
  out.push("Each line is spoken by one cast member. Write every line in that speaker's own voice, character and level exactly as the cast list and level guide describe (a low-level speaker asks basic questions and may be slightly wrong and get corrected; a top-level speaker gives deep, original insight).");
  out.push("- Line 1: #" + ep.hostIndex + " " + host.name + " opens the show: greet the listeners, introduce the topic, briefly introduce the cast by name, then ask someone the first question.");
  if (K > 1) {
    out.push("- Lines 2 to " + K + ": a natural conversation that follows the outline from the beginning and gets as far as outline point " + (lastBeat + 1) + " (" + oneLine_(beat) + "). React to the previous line and address people by name now and then.");
    out.push("- Never give the same speaker two lines in a row. Share the lines fairly; the host moderates but does not dominate.");
  }
  out.push(breakFollows
    ? "- Do not wrap up: right after line " + K + " the host takes a short sponsor break, and the conversation continues afterwards."
    : "- Do not wrap up or close the show; the conversation continues after line " + K + ".");
  out.push("- Every line follows the writing rules (1 to 3 sentences, at most " + maxCharsFor_(ep.language) + " characters; line 1 may use up to 4 sentences).");
  out.push("Output JSON only: \"lines\" = exactly " + K + " items in order, each { \"speaker\": cast number, \"text\": the spoken line }; \"next_speaker\" = the cast number of who should speak right after line " + K + " (not the speaker of line " + K + ").");
  out.push("Output language: " + lang + ".");
  return out.join("\n");
}

/**
 * 첫 구간 한 번 호출 + 저장. → null(만들 줄 없음) /
 * { conflict: true, usage } / { conflict: false, lines, ep, usage, model, level }
 */
function generateChunk_(ep, targetSec) {
  var n = ep.speakers.length;
  var T = ep.targetTurns;
  var h = ep.hostIndex;
  var firstBreak = Infinity;
  (ep.adPlan || []).forEach(function (b) {
    var at = Number(b && b.afterTalk);
    if (isFinite(at) && at >= 0 && breakLineCount_(b) > 1 && at < firstBreak) firstBreak = at;
  });
  var K = Math.min(Math.ceil(targetSec / PREFILL_SEC_PER_LINE), firstBreak, T - 3, PREFILL_CHUNK_MAX_LINES);
  if (!(K >= 1)) return null;

  var level = maxLevel_(ep.speakers);
  var cfg = getModelConfig_(level);
  var lastBeat = beatFor_(K - 1, T, (ep.outline || []).length);
  var res = callClaude_({
    model: cfg.model,
    effort: cfg.effort,
    system: buildSystemBrief_(ep),
    blocks: buildTranscriptBlocks_(ep, []).concat([{ type: "text", text: buildChunkInstruction_(ep, K, lastBeat, firstBreak === K) }]),
    schema: chunkSchema_(n),
    maxTokens: PREFILL_MAX_TOKENS
  });

  // 결과 정리: K개까지, 첫 줄은 진행자, 같은 화자 연속이면 앞 줄에 이어 붙임
  var raw = (res.data && Array.isArray(res.data.lines)) ? res.data.lines : [];
  var items = [];
  for (var i = 0; i < raw.length && items.length < K; i++) {
    var it = raw[i] || {};
    var sp = toIntOrNull_(it.speaker);
    if (sp === null || sp < 0 || sp >= n) continue;
    if (!items.length) sp = h;
    var text = cleanLine_(it.text, 400, ep.speakers[sp].name);
    if (!text) continue;
    var prev = items[items.length - 1];
    if (prev && prev.sp === sp) {
      var joined = prev.text + " " + text;
      if (Array.from(joined).length <= 400) prev.text = joined;
      continue;
    }
    items.push({ sp: sp, text: text });
  }
  var lines = items.map(function (x, k) {
    var s = ep.speakers[x.sp];
    return {
      seq: k, kind: "talk", speakerIndex: x.sp, speakerName: s.name, level: s.level,
      model: cfg.model, text: x.text, nextSpeaker: -1, voice: "", adSlot: "", adId: ""
    };
  });
  for (var j = 0; j < lines.length - 1; j++) lines[j].nextSpeaker = lines[j + 1].speakerIndex;
  if (lines.length) {
    lines[lines.length - 1].nextSpeaker = predictNextSpeaker_(ep, lines, toIntOrNull_(res.data ? res.data.next_speaker : null));
  }
  var usage = res.usage;

  var commit = withLock_(function () {
    var t = getTable_(SHEET_EPISODES);
    var rowNum = findRowById_(t, "id", ep.id);
    if (!rowNum) throw appError_("NOT_FOUND", "회차를 찾을 수 없습니다.");
    var base = t.sheet.getRange(rowNum, 1, 1, t.headers.length).getValues()[0];
    var cur = episodeFromRow_(rowToObj_(t, base));
    addUsage_(cur.totals, usage);
    logTokens_(ep.id, "prefill", 0, -1, level, usage, res.stopReason);
    var ok = lines.length > 0 && cur.lineCount === 0 && cur.status === "live";
    if (ok) {
      var tl = getTable_(SHEET_LINES);
      var now = isoNow_();
      appendRowsBulk_(tl, lines.map(function (ln) {
        return buildRow_(tl, {
          episodeId: ep.id, seq: ln.seq, kind: ln.kind, speakerIndex: ln.speakerIndex, speakerName: ln.speakerName,
          level: ln.level, model: ln.model, text: ln.text, nextSpeaker: ln.nextSpeaker, voice: ln.voice,
          adSlot: ln.adSlot, adId: ln.adId, createdAt: now
        }, null);
      }));
      cur.lineCount = lines.length;
    }
    cur.updatedAt = isoNow_();
    t.sheet.getRange(rowNum, 1, 1, t.headers.length).setValues([episodeRowValues_(t, cur, base)]);
    return { ok: ok, ep: cur };
  });

  if (!commit.ok && lines.length) return { conflict: true, usage: usage };
  return { conflict: false, lines: commit.ok ? lines : [], ep: commit.ep, usage: usage, model: cfg.model, level: level };
}

function countTalk_(lines) {
  var n = 0;
  for (var i = 0; i < lines.length; i++) if (lines[i].kind === "talk") n++;
  return n;
}

/** 다음에 만들 줄의 종류 결정 (브레이크 멘트 / 광고 / 대화) */
function nextItem_(ep, lines) {
  var talkCount = countTalk_(lines);
  var plan = ep.adPlan || [];
  for (var i = 0; i < plan.length; i++) {
    var brk = plan[i];
    if (!brk || Number(brk.afterTalk) !== talkCount) continue;
    var total = breakLineCount_(brk);
    if (total <= 1) continue;
    var stored = 0;
    for (var j = 0; j < lines.length; j++) if (lines[j].adSlot === brk.slot) stored++;
    if (stored < total) {
      if (stored === 0) return { type: "break", brk: brk };
      return { type: "ad", brk: brk, k: stored, part: flattenParts_(brk)[stored - 1] };
    }
  }
  return { type: "talk", talkIndex: talkCount };
}

/** 다음 줄에 실제로 말할 화자 (-1 = 광고 채널 또는 종료) */
function predictNextSpeaker_(ep, linesAfter, suggested) {
  if (linesAfter.length >= ep.plannedLines) return -1;
  if (countTalk_(linesAfter) >= ep.targetTurns) return -1;
  var item = nextItem_(ep, linesAfter);
  if (item.type === "break") return ep.hostIndex;
  if (item.type === "ad") {
    return (item.part && item.part.item && item.part.item.mode === "verbatim") ? -1 : ep.hostIndex;
  }
  return resolveTalkSpeaker_(ep, linesAfter, suggested);
}

/** 대화 화자 결정 + 공정성 보정 */
function resolveTalkSpeaker_(ep, lines, suggested) {
  var n = ep.speakers.length;
  var T = ep.targetTurns;
  var h = ep.hostIndex;
  var talks = lines.filter(function (l) { return l.kind === "talk"; });
  var t = talks.length;
  if (t === 0 || t === T - 1) return h;
  if (lines.length && lines[lines.length - 1].kind === "ad") return h;

  var last = talks[t - 1].speakerIndex;
  var cand = (suggested !== null && suggested !== undefined) ? suggested : talks[t - 1].nextSpeaker;

  var lastSpoke = [];
  var i;
  for (i = 0; i < n; i++) lastSpoke.push(-1);
  talks.forEach(function (l, idx) {
    if (l.speakerIndex >= 0 && l.speakerIndex < n) lastSpoke[l.speakerIndex] = idx;
  });

  var valid = typeof cand === "number" && cand === Math.floor(cand) && cand >= 0 && cand < n;
  if (!valid || cand === last) {
    var best = -1;
    for (i = 0; i < n; i++) {
      if (i === last) continue;
      if (best < 0 || lastSpoke[i] < lastSpoke[best]) best = i;
    }
    cand = best >= 0 ? best : (last + 1) % n;
  }

  // 오래 침묵한 화자 보정
  var silent = -1, silentLen = -1;
  for (i = 0; i < n; i++) {
    if (i === last) continue;
    var sil = lastSpoke[i] < 0 ? t : (t - 1 - lastSpoke[i]);
    if (sil > silentLen) { silentLen = sil; silent = i; }
  }
  if (silent >= 0 && silentLen >= 2 * n && cand !== silent) {
    var candSil = lastSpoke[cand] < 0 ? t : (t - 1 - lastSpoke[cand]);
    if (candSil < silentLen) cand = silent;
  }

  // 클로징(진행자) 직전 대화 턴은 진행자가 아닌 사람이 맡는다 → 진행자 연속 발언 방지 (3인 이상)
  if (t === T - 2 && cand === h && n >= 3) {
    var alt = -1;
    for (i = 0; i < n; i++) {
      if (i === h || i === last) continue;
      if (alt < 0 || lastSpoke[i] < lastSpoke[alt]) alt = i;
    }
    if (alt >= 0) cand = alt;
  }
  return cand;
}

function phaseFor_(t, T) {
  if (t === 0) return "opening";
  if (t === T - 1) return "closing";
  if (t >= T - 3) return "wrapup";
  return "discussion";
}

function beatFor_(t, T, B) {
  if (!B || B <= 0) return 0;
  if (t <= 0) return 0;
  if (t >= T - 3) return B - 1;
  var D = Math.max(1, T - 4);
  var idx = Math.floor(((t - 1) * B) / D);
  return Math.max(0, Math.min(B - 1, idx));
}

function beatText_(ep, beatIndex) {
  var o = ep.outline || [];
  return o[beatIndex] ? String(o[beatIndex]) : ep.topic;
}

function talkGuide_(phase) {
  if (phase === "opening") {
    return "Open the show: greet the listeners, introduce today's topic, briefly introduce each cast member by name, then ask someone a first question.";
  }
  if (phase === "wrapup") {
    return "We are wrapping up: give your key takeaway in one or two sentences.";
  }
  if (phase === "closing") {
    return "Close the show: sum up the key points, thank the cast and the listeners, and say goodbye. Do not ask any new question.";
  }
  return "React to the previous line, then move the current outline point forward.";
}

/** verbatim / host 광고 줄 생성 (Claude 호출 없음) */
function buildScriptedAdLine_(ep, item, part, slot) {
  var h = ep.hostIndex;
  var host = ep.speakers[h] || ep.speakers[0];
  var advertiser = String(item.advertiser || "스폰서");
  var text = cleanLine_(part.text, 600, "");
  if (!text) text = cleanLine_(advertiser, 600, "") || "광고";
  if (item.mode === "verbatim") {
    var role = String(part.role || "").trim();
    return {
      seq: 0, kind: "ad", speakerIndex: -1,
      speakerName: role ? advertiser + " · " + role : advertiser,
      level: "", model: "", text: text, nextSpeaker: -1,
      voice: VOICES.indexOf(part.voice) >= 0 ? part.voice : host.voice,
      adSlot: slot, adId: String(item.adId || "")
    };
  }
  // host (및 재사용 시 adlib → host 대체)
  return {
    seq: 0, kind: "ad", speakerIndex: h, speakerName: host.name,
    level: host.level, model: "", text: text, nextSpeaker: -1,
    voice: "", adSlot: slot, adId: String(item.adId || "")
  };
}

// ───────────────────────────── 프롬프트 ─────────────────────────────

function turnSchema_(n) {
  var en = [];
  for (var i = 0; i < n; i++) en.push(i);
  return {
    type: "object",
    properties: {
      text: { type: "string" },
      next_speaker: { type: "integer", enum: en }
    },
    required: ["text", "next_speaker"],
    additionalProperties: false
  };
}

/** 회차 브리프 — 회차 내내 바이트 단위로 동일해야 한다 (타임스탬프 등 금지) */
function buildSystemBrief_(ep) {
  var lang = langName_(ep.language);
  var maxChars = maxCharsFor_(ep.language);
  var host = ep.speakers[ep.hostIndex] || ep.speakers[0];
  var out = [];
  out.push("You are one of the writers voicing a live podcast episode, one spoken line at a time. Each cast member is written separately; unless the final instruction says otherwise, you write only the single next line, for the cast member named in the final instruction. Every line is read aloud by a text-to-speech engine.");
  out.push("");
  out.push("# SHOW");
  out.push("Title: " + oneLine_(ep.title));
  out.push("Topic: " + oneLine_(ep.topic));
  out.push("Output language: " + lang + " (" + ep.language + "). Write every line in " + lang + " only, even though these instructions are in English.");
  out.push("Tone: " + ep.tone + " — " + (TONES[ep.tone] || TONES.friendly));
  out.push("Planned conversation turns: " + ep.targetTurns + " (short sponsor breaks are inserted separately).");
  out.push("Outline (discussion points, in order):");
  (ep.outline || []).forEach(function (o, i) { out.push((i + 1) + ". " + oneLine_(o)); });
  var research = Array.isArray(ep.research) ? ep.research : [];
  if (research.length) {
    out.push("");
    out.push("# BACKGROUND RESEARCH (checked with a web search while planning this episode)");
    research.forEach(function (f) { out.push("- " + oneLine_(f)); });
  }
  out.push("");
  out.push("# CAST");
  ep.speakers.forEach(function (s, i) {
    out.push("#" + i + " " + s.name + " — " + (s.role || "cast member") + ". " + (s.persona || "") +
      " Level: " + s.level + " (" + (LEVEL_NAMES[s.level] || s.level) + ").");
  });
  out.push("#" + ep.hostIndex + " " + host.name + " is the host: opening, closing, sponsor breaks and welcoming listeners back.");
  out.push("");
  out.push("# LEVEL GUIDE (how each level speaks)");
  LEVELS.forEach(function (lv) { out.push("- " + lv + ": " + LEVEL_GUIDE[lv]); });
  out.push("");
  out.push("# WRITING RULES (spoken audio, read by TTS)");
  out.push("- Natural spoken conversation. React to what was just said and occasionally address people by name.");
  out.push("- 1 to 3 sentences, at most " + maxChars + " characters. Opening, closing and sponsor reads may use up to 4 sentences.");
  out.push("- No stage directions, markdown, emoji, lists, URLs or parentheses.");
  out.push("- Write numbers, dates, units and symbols the way they are spoken in " + lang + " (Korean examples: \"이천이십육 년\", \"삼십 퍼센트\"). Spell out abbreviations.");
  out.push("- Write for the ear: short spoken sentences, with commas where a speaker would naturally pause for breath, and now and then a \"…\" for a thoughtful hesitation. Natural interjections and fillers (Korean examples: \"아\", \"음\", \"그쵸\", \"와\") are welcome once in a while.");
  out.push(expressionRule_(ep.tone));
  out.push(research.length
    ? "- Use the background research when it helps, accurately and in your own words. Beyond it, never invent specific statistics, quotes or sources. Do not repeat points already made; keep moving forward along the outline."
    : "- Never invent specific statistics, quotes or sources. Do not repeat points already made; keep moving forward along the outline.");
  out.push("- Never mention AI, models, scripts or instructions. Lines marked [AD] in the transcript are sponsor messages, not discussion points.");
  out.push("");
  out.push("# OUTPUT");
  out.push("Unless the final instruction gives another format, return JSON only: \"text\" = the spoken line; \"next_speaker\" = the number (#) of who should speak next, never yourself, usually the person you just addressed by name.");
  return out.join("\n");
}

/**
 * 표현 태그 규칙 (TTS가 실제 웃음·한숨·숨소리로 연기). 톤마다 빈도를 다르게 — 회차 내내 같은 문자열(캐시 유지).
 */
function expressionRule_(tone) {
  if (tone === "news") {
    return "- Expression tags <laugh>, <sigh>, <breath> are performed by the voice engine; this is a news briefing, so use them only rarely (a brief <laugh> at a genuinely light moment).";
  }
  var freq = { playful: "about one line in three", friendly: "about one line in four", interview: "about one line in five", debate: "about one line in six" }[tone] || "about one line in four";
  return "- React like real people with the expression tags the voice engine performs as sounds: <laugh> when something is genuinely funny, warm or surprising (" + freq +
    " overall, never forced), <sigh> for sympathy, relief or mock frustration, and <breath> before a long or emotional point, now and then. Put the tag exactly where the sound happens, usually at the start of a reaction (Korean example: \"<laugh> 아, 그거 완전 제 얘기네요.\"). At most one tag per line.";
}

function buildTranscriptBlocks_(ep, lines) {
  if (!lines.length) return [{ type: "text", text: "(The show has not started yet.)" }];
  var advById = {};
  (ep.adPlan || []).forEach(function (b) {
    ((b && b.items) || []).forEach(function (it) { if (it && it.adId) advById[it.adId] = it.advertiser; });
  });
  var blocks = lines.map(function (l) {
    var text;
    if (l.kind === "ad") {
      text = "#" + l.seq + " [AD] " + (advById[l.adId] || l.speakerName || "Sponsor") + ": " + l.text;
    } else {
      text = "#" + l.seq + " " + l.speakerName + ": " + l.text;
    }
    return { type: "text", text: text };
  });
  blocks[blocks.length - 1].cache_control = { type: "ephemeral" };
  return blocks;
}

function buildInstruction_(ep, turnNo, phase, beat, speakerIndex, guide) {
  var s = ep.speakers[speakerIndex];
  return "Turn " + turnNo + " of " + ep.targetTurns + ". Phase: " + phase + ". Current outline point: " + oneLine_(beat) +
    ". You are #" + speakerIndex + " " + s.name + " (" + (s.role || "cast member") + ", level " + s.level + "). " +
    guide + " Write only " + s.name + "'s next turn. Output language: " + langName_(ep.language) + ".";
}

// ───────────────────────────── Claude API ─────────────────────────────

/**
 * opts: { model, effort, system, blocks, schema, maxTokens?, tools? }
 * tools(서버 도구, 예: web_search)가 있으면 stop_reason "pause_turn"을 이어서 요청한다.
 * → { data, usage, stopReason }
 */
function callClaude_(opts) {
  var apiKey = getProp_("ANTHROPIC_API_KEY");
  if (!apiKey) {
    throw appError_("NOT_CONFIGURED", "ANTHROPIC_API_KEY가 설정되지 않았습니다. 스크립트 속성에 추가하세요.");
  }
  var model = String(opts.model);
  var isHaiku = model.indexOf("claude-haiku") === 0;
  var messages = [{ role: "user", content: opts.blocks }];
  var body = {
    model: model,
    max_tokens: opts.maxTokens || MAX_TOKENS,
    system: [{ type: "text", text: opts.system, cache_control: { type: "ephemeral" } }],
    messages: messages,
    output_config: { effort: opts.effort, format: { type: "json_schema", schema: opts.schema } }
  };
  if (opts.tools && opts.tools.length) body.tools = opts.tools;
  var headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  if (!isHaiku) {
    headers["anthropic-beta"] = FALLBACK_BETA;
    body.fallbacks = "default";
  }

  var started = Date.now();
  var acc = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearches: 0 };
  var fallback = false;
  var json = null, stop = "";
  for (var round = 0; ; round++) {
    json = postClaude_(body, headers);
    var u = json.usage || {};
    acc.input += Number(u.input_tokens) || 0;
    acc.output += Number(u.output_tokens) || 0;
    acc.cacheRead += Number(u.cache_read_input_tokens) || 0;
    acc.cacheWrite += Number(u.cache_creation_input_tokens) || 0;
    var stu = u.server_tool_use || {};
    acc.webSearches += Number(stu.web_search_requests) || 0;
    var iterText = "";
    try { iterText = JSON.stringify(u.iterations || []); } catch (e2) { iterText = ""; }
    if (iterText.indexOf("fallback_message") >= 0) fallback = true;
    (Array.isArray(json.content) ? json.content : []).forEach(function (b) { if (b && b.type === "fallback") fallback = true; });
    stop = String(json.stop_reason || "");
    if (stop === "pause_turn" && round < PAUSE_TURN_MAX_RESUMES) {
      // 서버 도구 루프가 멈춤 → 응답을 그대로 assistant 메시지로 붙여 이어서 요청
      messages.push({ role: "assistant", content: json.content || [] });
      if (json.container && json.container.id) body.container = json.container.id;
      continue;
    }
    break;
  }
  var latencyMs = Date.now() - started;

  if (stop === "refusal") {
    throw appError_("REFUSED", "모델이 이 요청에 대한 응답을 거절했습니다. 주제나 캐릭터 설정을 바꿔 보세요.");
  }
  if (stop === "max_tokens") {
    throw appError_("CLAUDE_ERROR", "모델 응답이 최대 토큰 한도에서 잘렸습니다.");
  }
  if (stop === "pause_turn") {
    throw appError_("CLAUDE_ERROR", "웹 검색 처리가 너무 길어져 중단되었습니다.");
  }

  var content = Array.isArray(json.content) ? json.content : [];
  var data = parseJsonLoose_(finalText_(content));
  if (!data || typeof data !== "object") data = parseJsonLoose_(allText_(content));
  if (!data || typeof data !== "object") {
    throw appError_("CLAUDE_ERROR", "모델 응답 JSON을 해석할 수 없습니다.");
  }

  var usage = {
    model: model,
    servedModel: String(json.model || model),
    effort: opts.effort,
    inputTokens: acc.input,
    outputTokens: acc.output,
    cacheReadTokens: acc.cacheRead,
    cacheWriteTokens: acc.cacheWrite,
    latencyMs: latencyMs,
    fallback: fallback,
    webSearches: acc.webSearches
  };
  return { data: data, usage: usage, stopReason: stop };
}

/** 마지막 도구 결과/대체 모델 경계 뒤의 text 블록들 (구조화 출력 JSON) */
function finalText_(content) {
  var lastBoundary = -1;
  for (var i = 0; i < content.length; i++) {
    var t = content[i] && content[i].type;
    if (t && t !== "text" && t !== "thinking" && t !== "redacted_thinking") lastBoundary = i;
  }
  var s = "";
  for (var j = lastBoundary + 1; j < content.length; j++) {
    if (content[j] && content[j].type === "text" && typeof content[j].text === "string") s += content[j].text;
  }
  return s;
}

function allText_(content) {
  var s = "";
  content.forEach(function (b) { if (b && b.type === "text" && typeof b.text === "string") s += b.text; });
  return s;
}

/** Messages API 1회 요청 (일시 오류 재시도) → 파싱된 응답 JSON */
function postClaude_(body, headers) {
  var params = {
    method: "post",
    contentType: "application/json",
    headers: headers,
    payload: JSON.stringify(body),
    muteHttpExceptions: true
  };
  var resp = null, code = 0, text = "", lastErr = null;
  for (var attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      resp = UrlFetchApp.fetch(ANTHROPIC_URL, params);
      code = resp.getResponseCode();
      text = resp.getContentText();
      lastErr = null;
    } catch (err) {
      resp = null;
      code = 0;
      text = "";
      lastErr = err;
    }
    var retryable = code === 0 || RETRY_STATUSES.indexOf(code) >= 0;
    if (!retryable || attempt === RETRY_DELAYS_MS.length) break;
    var wait = RETRY_DELAYS_MS[attempt];
    var ra = resp ? headerValue_(resp, "retry-after") : "";
    if (ra) {
      var sec = parseFloat(ra);
      if (isFinite(sec) && sec >= 0) wait = Math.max(250, Math.min(5000, sec * 1000));
    }
    Utilities.sleep(wait);
  }

  if (code === 0) {
    throw appError_("CLAUDE_ERROR", "Claude API에 연결할 수 없습니다: " + String(lastErr && lastErr.message ? lastErr.message : lastErr).slice(0, 200));
  }
  var json = null;
  try { json = JSON.parse(text); } catch (e) { json = null; }
  if (code < 200 || code >= 300) {
    var apiMsg = (json && json.error && json.error.message) ? json.error.message : String(text || "").slice(0, 300);
    var apiType = (json && json.error && json.error.type) ? json.error.type : "";
    throw appError_("CLAUDE_ERROR", "Claude API 오류 (HTTP " + code + "): " + apiMsg, { status: code, type: apiType });
  }
  if (!json || typeof json !== "object") {
    throw appError_("CLAUDE_ERROR", "Claude API 응답을 해석할 수 없습니다.");
  }
  return json;
}

function headerValue_(resp, name) {
  try {
    var h = resp.getAllHeaders() || {};
    var lower = String(name).toLowerCase();
    for (var k in h) {
      if (Object.prototype.hasOwnProperty.call(h, k) && String(k).toLowerCase() === lower) {
        var v = h[k];
        return Array.isArray(v) ? String(v[0]) : String(v);
      }
    }
  } catch (e) { /* 헤더 접근 실패 무시 */ }
  return "";
}

function parseJsonLoose_(s) {
  s = String(s || "").trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch (e) { /* 아래에서 재시도 */ }
  var a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch (e2) { /* 실패 */ }
  }
  return null;
}

// ───────────────────────────── 광고 (1.4) ─────────────────────────────

function todayStr_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
}

function pad2_(n) {
  n = String(n);
  return n.length < 2 ? "0" + n : n;
}

function adDateStr_(v) {
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return "";
    return Utilities.formatDate(v, Session.getScriptTimeZone(), "yyyy-MM-dd");
  }
  var s = String(v === null || v === undefined ? "" : v).trim();
  if (!s) return "";
  var m = s.match(/^(\d{4})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})/);
  if (!m) return "";
  return m[1] + "-" + pad2_(m[2]) + "-" + pad2_(m[3]);
}

function toMs_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? 0 : v.getTime();
  var s = String(v === null || v === undefined ? "" : v).trim();
  if (!s) return 0;
  var t = Date.parse(s);
  return isFinite(t) ? t : 0;
}

function parseAdLength_(v) {
  var s = String(v === null || v === undefined ? "" : v).trim().toLowerCase();
  if (!s) return "";
  if (s.indexOf("short") === 0 || s.indexOf("짧") === 0) return "short";
  if (s.indexOf("long") === 0 || s.indexOf("긴") === 0 || s.indexOf("길") === 0) return "long";
  return "";
}

function parseAdMode_(v) {
  var s = String(v === null || v === undefined ? "" : v).trim().toLowerCase();
  if (s === "host" || s === "진행자" || s.indexOf("진행자") === 0) return "host";
  if (s === "adlib" || s === "ad-lib" || s === "각색" || s.indexOf("각색") === 0) return "adlib";
  return "verbatim";
}

function autoLength_(script, language) {
  var count = Array.from(String(script || "").replace(/\s+/g, "")).length;
  var limit = (language === "ko" || language === "ja") ? 150 : 300;
  return count >= limit ? "long" : "short";
}

function newAdId_() {
  return "ad_" + Utilities.getUuid().replace(/-/g, "").slice(0, 8);
}

/** Ads 탭 읽기 (헤더 이름 기준). fillIds면 빈 id를 자동 채움(락 안에서만 호출). */
function readAds_(fillIds) {
  var t = getTable_(SHEET_ADS);
  var last = t.sheet.getLastRow();
  if (last < 2) return [];
  var values = t.sheet.getRange(2, 1, last - 1, t.headers.length).getValues();
  var get = function (row, name) {
    var c = t.col[name];
    return c === undefined ? "" : row[c];
  };
  var spots = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var id = toStr_(get(row, "id")).trim();
    var advertiser = toStr_(get(row, "advertiser")).trim();
    var title = toStr_(get(row, "title")).trim();
    var script = toStr_(get(row, "script")).replace(/\r\n?/g, "\n").trim();
    if (!id && !advertiser && !title && !script) continue; // 빈 행
    if (!id && fillIds && t.col.id !== undefined) {
      id = newAdId_();
      t.sheet.getRange(i + 2, t.col.id + 1).setValue(id);
    }
    var w = numOrNull_(get(row, "weight"));
    spots.push({
      id: id,
      row: i + 2,
      rowIndex: i,
      enabled: parseBool_(get(row, "enabled"), false),
      advertiser: advertiser,
      advKey: advertiser.toLowerCase(),
      title: title,
      lengthRaw: get(row, "length"),
      mode: parseAdMode_(get(row, "mode")),
      script: script,
      voiceRaw: toStr_(get(row, "voice")),
      weight: (w !== null && w > 0) ? w : 1,
      startDate: adDateStr_(get(row, "startDate")),
      endDate: adDateStr_(get(row, "endDate")),
      impressions: Number(get(row, "impressions")) || 0,
      lastUsedAt: toMs_(get(row, "lastUsedAt"))
    });
  }
  return spots;
}

/** 적격 스폿 + 편성 시뮬레이션 상태 */
function buildAdState_(language) {
  var today = todayStr_();
  var spots = readAds_(true).filter(function (s) {
    if (!s.enabled || !s.script) return false;
    if (!cleanLine_(s.script, 600, "")) return false;
    if (s.startDate && today < s.startDate) return false;
    if (s.endDate && today > s.endDate) return false;
    return true;
  });
  spots.forEach(function (s) {
    s.length = parseAdLength_(s.lengthRaw) || autoLength_(s.script, language);
    s.simLastUsed = s.lastUsedAt;
  });
  return { spots: spots, used: {}, clock: Date.now() };
}

/**
 * 회차 광고 편성 (락 안에서 호출). count = 브레이크 수(생략하면 턴 수로 추정한 길이로 계산).
 * k번째 브레이크는 대화 round(T·k/(B+1))턴 뒤 → 대화 구간을 고르게 나눠 광고 간격이 10분을 넘지 않게.
 */
function planAds_(T, settings, hostVoice, count) {
  if (!settings.adsEnabled) return [];
  if (count === undefined || count === null) count = adBreakCountFor_(Math.round((T * SEC_PER_TURN) / 60), settings);
  if (!count || count <= 0) return [];

  var slots = [];
  var prev = 0;
  for (var k = 1; k <= count; k++) {
    var at = Math.max(2, Math.min(T - 3, Math.round((T * k) / (count + 1))));
    if (at <= prev) continue; // 위치가 같거나 앞서면 그 브레이크는 생략
    slots.push({ slot: "b" + (slots.length + 1), afterTalk: at });
    prev = at;
  }
  if (!slots.length) return [];

  var state = buildAdState_(settings.language);
  if (!state.spots.length) return [];

  var plan = [];
  slots.forEach(function (s) {
    var pod = pickPod_(state, hostVoice, false);
    if (!pod) return;
    plan.push({ slot: s.slot, afterTalk: s.afterTalk, leadIn: pod.leadIn, items: pod.items });
  });
  return plan;
}

function isHostRead_(mode) {
  return mode === "host" || mode === "adlib";
}

function adPool_(state, length) {
  var all = state.spots.filter(function (s) { return s.length === length; });
  var unused = all.filter(function (s) { return !state.used[s.rowIndex]; });
  return unused.length ? unused : all;
}

function pickFromAdvertiserLRU_(state, pool, length) {
  var info = {};
  var order = [];
  pool.forEach(function (s) {
    if (!info[s.advKey]) {
      info[s.advKey] = { key: s.advKey, firstRow: s.rowIndex, last: 0 };
      order.push(info[s.advKey]);
    } else if (s.rowIndex < info[s.advKey].firstRow) {
      info[s.advKey].firstRow = s.rowIndex;
    }
  });
  state.spots.forEach(function (s) {
    if (s.length === length && info[s.advKey] && s.simLastUsed > info[s.advKey].last) info[s.advKey].last = s.simLastUsed;
  });
  order.sort(function (a, b) { return (a.last - b.last) || (a.firstRow - b.firstRow); });
  var adv = order[0].key;
  return pickSpotLRU_(state, pool.filter(function (s) { return s.advKey === adv; }));
}

/** 가중 LRU: (지금 − lastUsedAt) × weight 최대, 미사용 최우선 */
function pickSpotLRU_(state, list) {
  var now = state.clock + 1;
  var sorted = list.slice().sort(function (a, b) {
    var au = a.simLastUsed <= 0, bu = b.simLastUsed <= 0;
    if (au !== bu) return au ? -1 : 1;
    if (!au) {
      var sa = (now - a.simLastUsed) * a.weight;
      var sb = (now - b.simLastUsed) * b.weight;
      if (sa !== sb) return sb - sa;
    }
    if (a.weight !== b.weight) return b.weight - a.weight;
    return a.rowIndex - b.rowIndex;
  });
  return sorted[0] || null;
}

/**
 * 브레이크 1회분 팟 선택 (짧은 + 긴, 서로 다른 광고주).
 * leadPref(재사용 시): 저장된 브레이크 멘트 유형을 유지하도록
 *   "wrap"이면 진행자 낭독 스폿으로 여는 팟을, "announce"면 진행자 낭독이 없는 팟을 우선 고른다.
 */
function pickPod_(state, hostVoice, convertAdlib, leadPref) {
  var shortPool = adPool_(state, "short");
  var longPool = adPool_(state, "long");
  var nonHost = function (pool) {
    var f = pool.filter(function (s) { return !isHostRead_(s.mode); });
    return f.length ? f : pool;
  };
  var hostOnly = function (pool) {
    return pool.filter(function (s) { return isHostRead_(s.mode); });
  };
  var notAdv = function (pool, adv) {
    return pool.filter(function (s) { return s.advKey !== adv; });
  };
  var shortSpot = null, longSpot = null;

  if (leadPref === "wrap" && (hostOnly(longPool).length || hostOnly(shortPool).length)) {
    if (hostOnly(longPool).length) {
      longSpot = pickFromAdvertiserLRU_(state, hostOnly(longPool), "long");
      var s1 = notAdv(nonHost(shortPool), longSpot.advKey);
      if (shortPool.length) shortSpot = pickFromAdvertiserLRU_(state, s1.length ? s1 : nonHost(shortPool), "short");
    } else {
      shortSpot = pickFromAdvertiserLRU_(state, hostOnly(shortPool), "short");
      var l1 = notAdv(nonHost(longPool), shortSpot.advKey);
      if (longPool.length) longSpot = pickFromAdvertiserLRU_(state, l1.length ? l1 : nonHost(longPool), "long");
    }
  } else {
    if (leadPref === "announce") {
      shortPool = nonHost(shortPool);
      longPool = nonHost(longPool);
    }
    if (shortPool.length) shortSpot = pickFromAdvertiserLRU_(state, shortPool, "short");
    if (longPool.length) {
      var other = shortSpot ? notAdv(longPool, shortSpot.advKey) : longPool;
      longSpot = pickFromAdvertiserLRU_(state, other.length ? other : longPool, "long");
    }
  }
  var picked = [];
  if (shortSpot) picked.push(shortSpot);
  if (longSpot) picked.push(longSpot);
  if (!picked.length) return null;

  // 진행자 낭독 스폿이 있으면 먼저
  if (picked.length === 2 && !isHostRead_(picked[0].mode) && isHostRead_(picked[1].mode)) picked.reverse();

  picked.forEach(function (s) {
    state.clock += 1;
    s.simLastUsed = state.clock;
    state.used[s.rowIndex] = true;
  });

  var items = picked.map(function (s) { return buildAdItem_(s, hostVoice, convertAdlib); });
  return {
    items: items,
    leadIn: isHostRead_(items[0].mode) ? "wrap" : "announce",
    spots: picked
  };
}

function buildAdItem_(spot, hostVoice, convertAdlib) {
  var mode = spot.mode;
  if (convertAdlib && mode === "adlib") mode = "host";
  var parts;
  if (mode === "verbatim") {
    parts = parseVerbatimParts_(spot.script, spot.voiceRaw, hostVoice);
  } else {
    parts = [{ role: "", voice: "", text: spot.script.split("\n").map(function (x) { return x.trim(); }).filter(Boolean).join(" ") }];
  }
  return {
    adId: spot.id,
    advertiser: spot.advertiser || "스폰서",
    title: spot.title,
    length: spot.length,
    mode: mode,
    parts: parts
  };
}

function isValidRole_(role) {
  var len = Array.from(role).length;
  if (len < 1 || len > 16) return false;
  if (/[0-9０-９.,!?'"“”‘’。、，！？\/]/.test(role)) return false;
  return true;
}

function parseVoiceMap_(raw) {
  var map = {};
  var def = "";
  String(raw || "").split(/[,;\n\r]+/).forEach(function (entry) {
    var e = entry.trim();
    if (!e) return;
    var m = e.match(/^(.+?)\s*[=:：]\s*([A-Za-z]\d)\s*$/);
    if (m) {
      var v = m[2].toUpperCase();
      if (VOICES.indexOf(v) >= 0) map[m[1].trim()] = v;
      return;
    }
    var single = e.toUpperCase();
    if (VOICES.indexOf(single) >= 0 && !def) def = single;
  });
  return { map: map, def: def };
}

function lookupRoleVoice_(map, role) {
  if (Object.prototype.hasOwnProperty.call(map, role)) return map[role];
  var lower = role.toLowerCase();
  for (var k in map) {
    if (Object.prototype.hasOwnProperty.call(map, k) && k.toLowerCase() === lower) return map[k];
  }
  return "";
}

/** verbatim 스폿을 parts로 분할 (대화형이면 역할 줄마다 1개) */
function parseVerbatimParts_(script, voiceRaw, hostVoice) {
  var vm = parseVoiceMap_(voiceRaw);
  var defVoice = vm.def || hostVoice;
  var rows = String(script || "").split(/\r\n|\r|\n/);
  var segs = [];
  var cur = null;
  var roleLines = 0;
  rows.forEach(function (raw) {
    var t = raw.trim();
    if (!t) return;
    if (/^[(（\[][^)）\]]*[)）\]]$/.test(t)) return; // 지문
    var m = t.match(/^([^:：]{1,16})[:：]\s*(.*)$/);
    if (m && isValidRole_(m[1].trim())) {
      roleLines++;
      cur = { role: m[1].trim(), text: m[2].trim() };
      segs.push(cur);
    } else if (cur) {
      cur.text = cur.text ? cur.text + " " + t : t;
    } else {
      cur = { role: "", text: t };
      segs.push(cur);
    }
  });

  if (roleLines < 2) {
    var whole = rows.map(function (x) { return x.trim(); }).filter(Boolean).join(" ");
    return [{ role: "", voice: defVoice, text: whole }];
  }

  // 보이스 배정
  var used = {};
  var assigned = {};
  if (vm.def) used[vm.def] = true;
  segs.forEach(function (s) {
    if (!s.role) { used[defVoice] = true; return; }
    var v = lookupRoleVoice_(vm.map, s.role);
    if (v) { assigned[s.role] = v; used[v] = true; }
  });
  var cycle = 0;
  segs.forEach(function (s) {
    if (!s.role || assigned[s.role]) return;
    var pick = "";
    for (var i = 0; i < AUTO_VOICE_ORDER.length; i++) {
      if (!used[AUTO_VOICE_ORDER[i]]) { pick = AUTO_VOICE_ORDER[i]; break; }
    }
    if (!pick) { pick = AUTO_VOICE_ORDER[cycle % AUTO_VOICE_ORDER.length]; cycle++; }
    assigned[s.role] = pick;
    used[pick] = true;
  });

  var parts = segs.filter(function (s) { return !!cleanLine_(s.text, 600, ""); }).map(function (s) {
    return { role: s.role, voice: s.role ? assigned[s.role] : defVoice, text: s.text };
  });
  if (!parts.length) {
    return [{ role: "", voice: defVoice, text: rows.map(function (x) { return x.trim(); }).filter(Boolean).join(" ") }];
  }
  return parts;
}

/** 스폿 첫 줄 송출 시 impressions +1, lastUsedAt 갱신 (id로 행 검색; 락 안) */
function bumpAdById_(adId) {
  try {
    var t = getTable_(SHEET_ADS);
    var row = findRowById_(t, "id", adId);
    if (!row) return;
    bumpAdAtRow_(t, row);
  } catch (err) {
    console.warn("광고 송출 기록 실패: " + (err && err.message ? err.message : err));
  }
}

function bumpAdAtRow_(t, row) {
  if (t.col.impressions !== undefined) {
    var cell = t.sheet.getRange(row, t.col.impressions + 1);
    cell.setValue((Number(cell.getValue()) || 0) + 1);
  }
  if (t.col.lastUsedAt !== undefined) {
    t.sheet.getRange(row, t.col.lastUsedAt + 1).setValue(new Date());
  }
}

// ───────────────────────────── 시트 ─────────────────────────────

function getSpreadsheet_() {
  if (RUNTIME_.ss) return RUNTIME_.ss;
  var id = getProp_("SPREADSHEET_ID").trim();
  var ss = null;
  try {
    ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
  } catch (err) {
    throw appError_("NOT_CONFIGURED", "스프레드시트를 열 수 없습니다. SPREADSHEET_ID 또는 시트 바인딩을 확인하세요.");
  }
  if (!ss) {
    throw appError_("NOT_CONFIGURED", "연결된 스프레드시트가 없습니다. 독립형 스크립트라면 SPREADSHEET_ID를 설정하세요.");
  }
  RUNTIME_.ss = ss;
  return ss;
}

/** 시트 확보 + 헤더 점검(없는 열은 오른쪽에 추가) → { sheet, headers, col } */
function getTable_(name) {
  if (RUNTIME_.tables[name]) return RUNTIME_.tables[name];
  var schema = SCHEMAS_[name];
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(name);
  var created = false;
  if (!sheet) {
    sheet = ss.insertSheet(name);
    created = true;
  }
  var lastCol = sheet.getLastColumn();
  var headers = lastCol > 0
    ? sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h === null || h === undefined ? "" : h).trim(); })
    : [];
  while (headers.length && !headers[headers.length - 1]) headers.pop();

  var missing = schema.headers.filter(function (h) { return headers.indexOf(h) < 0; });
  if (missing.length) {
    var need = headers.length + missing.length;
    var maxCols = sheet.getMaxColumns();
    if (maxCols < need) sheet.insertColumnsAfter(maxCols, need - maxCols);
    sheet.getRange(1, headers.length + 1, 1, missing.length).setValues([missing]).setFontWeight("bold");
    headers = headers.concat(missing);
  }

  var col = {};
  headers.forEach(function (h, i) { if (h && col[h] === undefined) col[h] = i; });
  var t = { name: name, sheet: sheet, headers: headers, col: col };
  RUNTIME_.tables[name] = t;

  if (created) {
    sheet.setFrozenRows(1);
    var maxRows = sheet.getMaxRows();
    schema.textCols.forEach(function (c) {
      if (col[c] !== undefined) sheet.getRange(1, col[c] + 1, maxRows, 1).setNumberFormat("@");
    });
    if (name === SHEET_SETTINGS) ensureSettingsDefaults_(t);
    if (name === SHEET_ADS) applyAdsNotes_(t);
  }
  return t;
}

function rowToObj_(t, row) {
  var o = {};
  for (var i = 0; i < t.headers.length; i++) {
    var h = t.headers[i];
    if (h && !Object.prototype.hasOwnProperty.call(o, h)) o[h] = row[i];
  }
  return o;
}

function buildRow_(t, rec, base) {
  var len = t.headers.length;
  var row = [];
  for (var i = 0; i < len; i++) {
    var h = t.headers[i];
    var v;
    if (h && Object.prototype.hasOwnProperty.call(rec, h)) v = rec[h];
    else v = (base && i < base.length) ? base[i] : "";
    row.push(safeCell_(v));
  }
  return row;
}

/** 수식 주입 방지: = + - @ 로 시작하는 문자열 앞에 ' */
function safeCell_(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "string" && /^[=+\-@]/.test(v)) return "'" + v;
  return v;
}

function toStr_(v) {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return isNaN(v.getTime()) ? "" : v.toISOString();
  var s = String(v);
  if (/^'[=+\-@]/.test(s)) s = s.slice(1);
  return s;
}

function toIntOrNull_(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  var n = Number(v);
  if (!isFinite(n)) return null;
  return Math.round(n) === n ? n : Math.floor(n);
}

function toIntDef_(v, def) {
  var n = toIntOrNull_(v);
  return n === null ? def : n;
}

function parseJsonCell_(v, def) {
  var s = toStr_(v).trim();
  if (!s) return def;
  try {
    var o = JSON.parse(s);
    return o === null || o === undefined ? def : o;
  } catch (e) {
    return def;
  }
}

function zeroTotals_() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

function addUsage_(totals, usage) {
  if (!usage) return;
  totals.inputTokens += Number(usage.inputTokens) || 0;
  totals.outputTokens += Number(usage.outputTokens) || 0;
  totals.cacheReadTokens += Number(usage.cacheReadTokens) || 0;
  totals.cacheWriteTokens += Number(usage.cacheWriteTokens) || 0;
}

function sanitizeStoredSpeakers_(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.filter(function (s) { return s && typeof s === "object"; }).map(function (s) {
    var level = LEVELS.indexOf(s.level) >= 0 ? s.level : "mid";
    var voice = VOICES.indexOf(String(s.voice || "").toUpperCase()) >= 0 ? String(s.voice).toUpperCase() : "M1";
    return {
      name: oneLine_(s.name) || "화자",
      role: oneLine_(s.role),
      persona: oneLine_(s.persona),
      level: level,
      voice: voice
    };
  });
}

function episodeFromRow_(o) {
  var speakers = sanitizeStoredSpeakers_(parseJsonCell_(o.speakersJson, []));
  var outline = parseJsonCell_(o.outlineJson, []);
  var adPlan = parseJsonCell_(o.adPlanJson, []);
  var research = parseJsonCell_(o.researchJson, []);
  var hostIndex = toIntDef_(o.hostIndex, 0);
  if (hostIndex < 0 || hostIndex >= speakers.length) hostIndex = 0;
  var targetTurns = toIntDef_(o.targetTurns, 28);
  return {
    id: toStr_(o.id).trim(),
    createdAt: toStr_(o.createdAt),
    updatedAt: toStr_(o.updatedAt),
    status: toStr_(o.status).trim() || "planning",
    title: toStr_(o.title),
    topic: toStr_(o.topic),
    language: toStr_(o.language).trim() || "ko",
    tone: toStr_(o.tone).trim() || "friendly",
    targetTurns: targetTurns,
    plannedLines: toIntDef_(o.plannedLines, targetTurns),
    hostIndex: hostIndex,
    speakers: speakers,
    outline: Array.isArray(outline) ? outline.map(function (x) { return String(x); }) : [],
    adPlan: Array.isArray(adPlan) ? adPlan : [],
    lineCount: toIntDef_(o.lineCount, 0),
    totals: {
      inputTokens: Number(o.inputTokens) || 0,
      outputTokens: Number(o.outputTokens) || 0,
      cacheReadTokens: Number(o.cacheReadTokens) || 0,
      cacheWriteTokens: Number(o.cacheWriteTokens) || 0
    },
    reuseCount: toIntDef_(o.reuseCount, 0),
    research: Array.isArray(research) ? research.map(function (x) { return String(x); }) : []
  };
}

function episodeRowValues_(t, ep, base) {
  var rec = {
    id: ep.id,
    createdAt: ep.createdAt,
    updatedAt: ep.updatedAt,
    status: ep.status,
    title: ep.title,
    topic: ep.topic,
    language: ep.language,
    tone: ep.tone,
    targetTurns: ep.targetTurns,
    plannedLines: ep.plannedLines,
    hostIndex: ep.hostIndex,
    speakersJson: JSON.stringify(ep.speakers || []),
    outlineJson: JSON.stringify(ep.outline || []),
    adPlanJson: JSON.stringify(ep.adPlan || []),
    lineCount: ep.lineCount,
    inputTokens: ep.totals.inputTokens,
    outputTokens: ep.totals.outputTokens,
    cacheReadTokens: ep.totals.cacheReadTokens,
    cacheWriteTokens: ep.totals.cacheWriteTokens,
    reuseCount: ep.reuseCount || 0,
    researchJson: JSON.stringify(ep.research || [])
  };
  return buildRow_(t, rec, base);
}

function appendEpisode_(ep) {
  var t = getTable_(SHEET_EPISODES);
  t.sheet.appendRow(episodeRowValues_(t, ep, null));
}

function findRowById_(t, colName, id) {
  var c = t.col[colName];
  if (c === undefined) return 0;
  var last = t.sheet.getLastRow();
  if (last < 2) return 0;
  var cell = t.sheet.getRange(2, c + 1, last - 1, 1)
    .createTextFinder(String(id))
    .matchEntireCell(true)
    .matchCase(true)
    .findNext();
  return cell ? cell.getRow() : 0;
}

function getEpisode_(id) {
  var t = getTable_(SHEET_EPISODES);
  var row = findRowById_(t, "id", id);
  if (!row) throw appError_("NOT_FOUND", "회차를 찾을 수 없습니다.");
  var values = t.sheet.getRange(row, 1, 1, t.headers.length).getValues()[0];
  return episodeFromRow_(rowToObj_(t, values));
}

/** 회차 행 갱신 (락 안에서 호출). mutator가 false를 반환하면 쓰지 않음. */
function updateEpisode_(id, mutator) {
  var t = getTable_(SHEET_EPISODES);
  var row = findRowById_(t, "id", id);
  if (!row) throw appError_("NOT_FOUND", "회차를 찾을 수 없습니다.");
  var base = t.sheet.getRange(row, 1, 1, t.headers.length).getValues()[0];
  var ep = episodeFromRow_(rowToObj_(t, base));
  var changed = mutator(ep);
  if (changed === false) return ep;
  t.sheet.getRange(row, 1, 1, t.headers.length).setValues([episodeRowValues_(t, ep, base)]);
  return ep;
}

function readAllEpisodes_() {
  var t = getTable_(SHEET_EPISODES);
  var last = t.sheet.getLastRow();
  if (last < 2) return [];
  var values = t.sheet.getRange(2, 1, last - 1, t.headers.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var ep = episodeFromRow_(rowToObj_(t, values[i]));
    if (ep.id) out.push(ep);
  }
  return out;
}

function lineFromRow_(o) {
  var kind = toStr_(o.kind).trim();
  if (kind !== "talk" && kind !== "break" && kind !== "ad") kind = "talk";
  return {
    seq: toIntDef_(o.seq, 0),
    kind: kind,
    speakerIndex: toIntDef_(o.speakerIndex, -1),
    speakerName: toStr_(o.speakerName),
    level: toStr_(o.level),
    model: toStr_(o.model),
    text: toStr_(o.text),
    nextSpeaker: toIntDef_(o.nextSpeaker, -1),
    voice: toStr_(o.voice).trim(),
    adSlot: toStr_(o.adSlot).trim(),
    adId: toStr_(o.adId).trim()
  };
}

/** 회차 줄 로딩: episodeId 열 findAll → 해당 행 범위만 읽기 */
function loadLines_(episodeId) {
  var t = getTable_(SHEET_LINES);
  var c = t.col.episodeId;
  if (c === undefined) return [];
  var last = t.sheet.getLastRow();
  if (last < 2) return [];
  var found = t.sheet.getRange(2, c + 1, last - 1, 1)
    .createTextFinder(String(episodeId))
    .matchEntireCell(true)
    .matchCase(true)
    .findAll();
  if (!found || !found.length) return [];
  var minRow = Infinity, maxRow = 0;
  found.forEach(function (r) {
    var rn = r.getRow();
    if (rn < minRow) minRow = rn;
    if (rn > maxRow) maxRow = rn;
  });
  var values = t.sheet.getRange(minRow, 1, maxRow - minRow + 1, t.headers.length).getValues();
  var lines = [];
  var seen = {};
  for (var i = 0; i < values.length; i++) {
    if (toStr_(values[i][c]).trim() !== episodeId) continue;
    var line = lineFromRow_(rowToObj_(t, values[i]));
    if (seen[line.seq]) continue;
    seen[line.seq] = true;
    lines.push(line);
  }
  lines.sort(function (a, b) { return a.seq - b.seq; });
  return lines;
}

function appendLine_(episodeId, line) {
  var t = getTable_(SHEET_LINES);
  var rec = {
    episodeId: episodeId,
    seq: line.seq,
    kind: line.kind,
    speakerIndex: line.speakerIndex,
    speakerName: line.speakerName,
    level: line.level,
    model: line.model,
    text: line.text,
    nextSpeaker: line.nextSpeaker,
    voice: line.voice,
    adSlot: line.adSlot,
    adId: line.adId,
    createdAt: isoNow_()
  };
  t.sheet.appendRow(buildRow_(t, rec, null));
}

function logTokens_(episodeId, kind, seq, speakerIndex, level, usage, stopReason) {
  try {
    var t = getTable_(SHEET_TOKENLOG);
    var u = usage || null;
    var rec = {
      timestamp: isoNow_(),
      episodeId: episodeId,
      kind: kind,
      seq: seq,
      speakerIndex: speakerIndex,
      level: level || "",
      requestedModel: u ? u.model : "",
      servedModel: u ? u.servedModel : "",
      effort: u ? u.effort : "",
      inputTokens: u ? u.inputTokens : 0,
      outputTokens: u ? u.outputTokens : 0,
      cacheReadTokens: u ? u.cacheReadTokens : 0,
      cacheWriteTokens: u ? u.cacheWriteTokens : 0,
      stopReason: stopReason || "",
      latencyMs: u ? u.latencyMs : 0,
      fallback: u ? !!u.fallback : false,
      webSearches: u ? (Number(u.webSearches) || 0) : 0
    };
    t.sheet.appendRow(buildRow_(t, rec, null));
  } catch (err) {
    console.warn("TokenLog 기록 실패: " + (err && err.message ? err.message : err));
  }
}

function ensureSettingsDefaults_(t) {
  var last = t.sheet.getLastRow();
  var existing = {};
  if (last >= 2 && t.col.key !== undefined) {
    var keys = t.sheet.getRange(2, t.col.key + 1, last - 1, 1).getValues();
    keys.forEach(function (r) { existing[toStr_(r[0]).trim()] = true; });
  }
  var added = [];
  SETTINGS_DEFAULTS.forEach(function (d) {
    if (existing[d.key]) return;
    t.sheet.appendRow(buildRow_(t, { key: d.key, value: d.value, description: d.description }, null));
    added.push(d.key);
  });
  return added;
}

function applyAdsNotes_(t) {
  Object.keys(ADS_NOTES).forEach(function (h) {
    if (t.col[h] !== undefined) t.sheet.getRange(1, t.col[h] + 1).setNote(ADS_NOTES[h]);
  });
}

// ───────────────────────────── 문자열 유틸 ─────────────────────────────

function isoNow_() {
  return new Date().toISOString();
}

function newEpisodeId_() {
  return "ep_" + Date.now().toString(36) + "_" + Utilities.getUuid().replace(/-/g, "").slice(0, 6);
}

function requireEpisodeId_(v) {
  var id = String(v === null || v === undefined ? "" : v).trim();
  if (!/^[A-Za-z0-9_\-]{1,64}$/.test(id)) throw appError_("BAD_REQUEST", "episodeId가 올바르지 않습니다.");
  return id;
}

function oneLine_(v) {
  return String(v === null || v === undefined ? "" : v)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function tripleSafe_(v) {
  return oneLine_(v).replace(/"""/g, "\"");
}

function cloneJson_(o) {
  return JSON.parse(JSON.stringify(o));
}

function escapeRegExp_(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function emojiRe_() {
  try {
    return new RegExp("[\\p{Extended_Pictographic}\\u200D\\uFE0F]", "gu");
  } catch (e) {
    return /[\u2600-\u27BF\u200D\uFE0F]|[\uD83C-\uDBFF][\uDC00-\uDFFF]/g;
  }
}

function stripWrappingQuotes_(s) {
  var pairs = [["\"", "\""], ["“", "”"], ["'", "'"], ["‘", "’"], ["「", "」"], ["『", "』"]];
  for (var i = 0; i < pairs.length; i++) {
    var a = pairs[i][0], b = pairs[i][1];
    if (s.length >= 2 && s.indexOf(a) === 0 && s.lastIndexOf(b) === s.length - b.length) {
      return s.slice(a.length, s.length - b.length).trim();
    }
  }
  return s;
}

/**
 * 대사 후처리: 이름 접두·마크다운·괄호 지문·허용 외 태그·URL·이모지 제거, 공백 정리, 길이 제한
 */
function cleanLine_(text, maxLen, speakerName) {
  var s = String(text === null || text === undefined ? "" : text).replace(/\r\n?/g, "\n");
  s = s.replace(/^\s*#\d+\s*[^:：\n]{0,24}[:：]\s*/, "");
  if (speakerName) {
    s = s.replace(new RegExp("^\\s*" + escapeRegExp_(speakerName) + "\\s*[:：]\\s*"), "");
  }
  s = s.replace(/https?:\/\/\S+/gi, " ");
  s = s.replace(/[*#`]/g, "");
  s = s.replace(/\([^()]*\)/g, " ").replace(/（[^（）]*）/g, " ").replace(/\[[^\[\]]*\]/g, " ");
  s = s.replace(/[()（）\[\]]/g, " ");
  // 허용 태그는 보호 후 나머지 꺾쇠 제거
  s = s.replace(/<[^<>]*>/g, function (tag) {
    var m = tag.match(/^<\s*(laugh|sigh|breath)\s*\/?\s*>$/i);
    return m ? " \u0001" + m[1].toLowerCase() + "\u0002 " : " ";
  });
  s = s.replace(/[<>]/g, " ");
  s = s.replace(/\u0001(laugh|sigh|breath)\u0002/g, "<$1>");
  s = s.replace(emojiRe_(), "");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/\s+([.,!?。、，！？…])/g, "$1");
  s = stripWrappingQuotes_(s);

  var chars = Array.from(s);
  if (chars.length > maxLen) {
    var cut = chars.slice(0, maxLen).join("");
    var endAt = -1;
    [".", "!", "?", "。", "！", "？", "…"].forEach(function (p) {
      var k = cut.lastIndexOf(p);
      if (k > endAt) endAt = k;
    });
    if (endAt >= cut.length * 0.5) cut = cut.slice(0, endAt + 1);
    s = cut.replace(/<[^>]*$/, "").trim();
  }
  return s;
}

// ───────────────────────────── 편의 함수 (편집기에서 실행) ─────────────────────────────

/**
 * 시트/헤더/Settings 기본값/Ads 예시를 만들고 설정 점검 결과를 로그로 출력한다.
 * 운영자 값은 보존한다 (없는 키·열만 추가).
 */
function setup() {
  var report = withLock_(function () {
    var r = [];
    var ss = getSpreadsheet_();
    r.push("스프레드시트: " + ss.getName() + " (" + ss.getId() + ")");

    [SHEET_SETTINGS, SHEET_ADS, SHEET_EPISODES, SHEET_LINES, SHEET_TOKENLOG].forEach(function (name) {
      var t = getTable_(name);
      t.sheet.getRange(1, 1, 1, t.headers.length).setFontWeight("bold");
      if (t.sheet.getFrozenRows() < 1) t.sheet.setFrozenRows(1);
      r.push("시트 확인: " + name + " (열 " + t.headers.length + "개)");
    });

    var st = getTable_(SHEET_SETTINGS);
    var added = ensureSettingsDefaults_(st);
    r.push("Settings 기본값 추가: " + (added.length ? added.join(", ") : "없음 (기존 값 보존)"));

    var at = getTable_(SHEET_ADS);
    applyAdsNotes_(at);
    var hasData = false;
    if (at.sheet.getLastRow() >= 2) {
      var vals = at.sheet.getRange(2, 1, at.sheet.getLastRow() - 1, at.headers.length).getValues();
      hasData = vals.some(function (row) {
        return row.some(function (v, i) { return at.headers[i] !== "enabled" && String(v === null || v === undefined ? "" : v).trim() !== ""; });
      });
    }
    if (!hasData) {
      var examples = [
        {
          id: "ad_example1", enabled: false, advertiser: "온에어 커피", title: "예시 - 짧은 성우 광고",
          length: "short", mode: "verbatim",
          script: "하루를 깨우는 한 잔, 온에어 커피. 매일 아침 갓 볶은 원두로 내린 커피를 가까운 매장에서 만나 보세요. 이번 주에는 아메리카노가 삼천 원입니다. 온에어 커피.",
          voice: "F3", weight: 1, startDate: "", endDate: "", impressions: 0, lastUsedAt: ""
        },
        {
          id: "ad_example2", enabled: false, advertiser: "데스크 북스", title: "예시 - 긴 진행자 낭독 광고",
          length: "long", mode: "host",
          script: "이번 회차는 데스크 북스와 함께합니다. 데스크 북스는 매달 전문가가 고른 책 한 권을 집 앞까지 보내 드리는 도서 구독 서비스인데요. 저도 요즘 출퇴근길에 한 권씩 꺼내 읽고 있습니다. 첫 달은 만 원으로 시작할 수 있고, 언제든 해지할 수 있어요. 데스크 북스, 읽는 습관을 선물합니다.",
          voice: "", weight: 1, startDate: "", endDate: "", impressions: 0, lastUsedAt: ""
        }
      ];
      var startRow = 2;
      var rows = examples.map(function (ex) { return buildRow_(at, ex, null); });
      at.sheet.getRange(startRow, 1, rows.length, at.headers.length).setValues(rows);
      r.push("Ads 예시 행 2개 추가 (enabled=FALSE)");
    } else {
      r.push("Ads: 기존 광고 행 보존");
    }
    if (at.col.enabled !== undefined) {
      var lastAds = Math.max(at.sheet.getLastRow(), 51);
      if (at.sheet.getMaxRows() < lastAds) at.sheet.insertRowsAfter(at.sheet.getMaxRows(), lastAds - at.sheet.getMaxRows());
      at.sheet.getRange(2, at.col.enabled + 1, lastAds - 1, 1).insertCheckboxes();
    }
    return r;
  });

  report.push("ANTHROPIC_API_KEY: " + (getProp_("ANTHROPIC_API_KEY") ? "설정됨" : "없음 ← 스크립트 속성에 추가하세요"));
  var pin = getProp_("APP_PIN");
  report.push("APP_PIN: " + (pin ? (pin.length >= 8 ? "설정됨" : "설정됨 (8자 이상 권장)") : "없음 ← 스크립트 속성에 추가하세요"));
  ["top", "high", "mid", "low", "director"].forEach(function (tier) {
    var m = getModelConfig_(tier);
    report.push("모델 " + tier + ": " + m.model + " (effort " + m.effort + ")");
  });
  try {
    report.push("Settings: " + JSON.stringify(getSettings_()));
    var st2 = getSettings_();
    var state = withLock_(function () { return buildAdState_(st2.language); });
    report.push("현재 적격 광고 스폿: " + state.spots.length + "개");
  } catch (err) {
    report.push("설정 점검 실패: " + (err && err.message ? err.message : err));
  }
  report.forEach(function (line) { Logger.log(line); });
  return report.join("\n");
}

/** 설정된 키로 MODEL_LOW 짧은 호출을 보내 결과를 로그로 출력한다. */
function testClaude() {
  var cfg = getModelConfig_("low");
  try {
    var res = callClaude_({
      model: cfg.model,
      effort: "low",
      system: "You are a connectivity test for a podcast studio backend. Answer in Korean.",
      blocks: [{ type: "text", text: "Say a one-sentence Korean greeting for podcast listeners in the field \"text\"." }],
      schema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false
      },
      maxTokens: 1000
    });
    Logger.log("성공: " + cfg.model + " → " + (res.data ? res.data.text : ""));
    Logger.log("usage: " + JSON.stringify(res.usage) + " / stop_reason: " + res.stopReason);
    return res.data;
  } catch (err) {
    Logger.log("실패 [" + (err && err.appCode ? err.appCode : "ERROR") + "]: " + (err && err.message ? err.message : err));
    if (err && err.details) Logger.log("details: " + JSON.stringify(err.details));
    return null;
  }
}
