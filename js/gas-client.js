// GAS 통신 모듈 — Google Apps Script 웹 앱과의 모든 요청을 담당합니다.
//
// 전송 규약(명세 3.2 / 4.4):
//  - 항상 POST, Content-Type: text/plain;charset=utf-8 (프리플라이트 없는 단순 요청으로 CORS 우회)
//  - body = JSON 문자열 { action, pin, ...params }
//  - PIN은 절대 URL(쿼리스트링)에 넣지 않고 바디에만 넣습니다. (GAS는 커스텀 헤더를 읽을 수 없음)
//  - 응답: { ok: true, data } 또는 { ok: false, error: { code, message, details? } }
//  - 재시도: 네트워크 오류 / 타임아웃 / BAD_RESPONSE 만, 백오프 800ms × 시도 횟수
//  - `start`는 회차 중복 생성을 막기 위해 절대 재시도하지 않습니다.
//  - `ok:false` 응답은 재시도하지 않고 즉시 GasError로 던집니다.

/** 재시도 대상이 되는 클라이언트 측 오류 코드 */
const RETRYABLE_CODES = new Set(["NETWORK", "TIMEOUT", "BAD_RESPONSE"]);

/** 재시도하면 안 되는 액션 (부작용이 있는 생성 요청) */
const NO_RETRY_ACTIONS = new Set(["start"]);

/** PIN 없이 호출 가능한 액션 */
const PUBLIC_ACTIONS = new Set(["ping"]);

const BAD_RESPONSE_MESSAGE =
  "GAS 응답이 JSON이 아닙니다. 웹 앱 배포의 액세스 권한을 '모든 사용자'로 설정했는지 확인하세요.";

/**
 * GAS 통신 오류. code는 서버 에러 코드(BAD_REQUEST, UNAUTHORIZED, …) 또는
 * 클라이언트 측 코드(NETWORK, TIMEOUT, BAD_RESPONSE, ABORTED, NOT_CONFIGURED)입니다.
 */
export class GasError extends Error {
  constructor(code, message, details) {
    super(typeof message === "string" && message ? message : String(code || "INTERNAL"));
    this.name = "GasError";
    this.code = typeof code === "string" && code ? code : "INTERNAL";
    this.details = details === undefined ? undefined : details;
  }

  /** 네트워크/타임아웃/비정상 응답처럼 일시적인 오류인지 여부 */
  get isTransient() {
    return RETRYABLE_CODES.has(this.code);
  }
}

/** 문자열 정규화(앞뒤 공백 제거, 문자열이 아니면 빈 문자열) */
function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** 외부 signal로 중단 가능한 대기 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new GasError("ABORTED", "요청이 취소되었습니다."));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new GasError("ABORTED", "요청이 취소되었습니다."));
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** URL이 http(s) 형식인지 확인 */
function isValidHttpUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

export class GasClient {
  constructor({ url = "", pin = "" } = {}) {
    this.url = normalizeString(url);
    this.pin = normalizeString(pin);
  }

  /** 접속 정보 갱신. undefined인 항목은 기존 값을 유지합니다. */
  configure({ url, pin } = {}) {
    if (url !== undefined) this.url = normalizeString(url);
    if (pin !== undefined) this.pin = normalizeString(pin);
  }

  /** URL과 PIN이 모두 설정되어 있는지 */
  get isConfigured() {
    return Boolean(this.url) && Boolean(this.pin);
  }

  /**
   * GAS 액션 호출.
   * @param {string} action
   * @param {object} params
   * @param {{ timeoutMs?: number, retries?: number, signal?: AbortSignal }} options
   * @returns {Promise<any>} 성공 시 data
   * @throws {GasError}
   */
  async request(action, params = {}, { timeoutMs = 90000, retries = 2, signal } = {}) {
    if (typeof action !== "string" || !action) {
      throw new GasError("BAD_REQUEST", "요청 액션이 지정되지 않았습니다.");
    }
    if (!this.url) {
      throw new GasError("NOT_CONFIGURED", "GAS 웹 앱 URL이 설정되지 않았습니다. 접속 설정에서 URL을 입력하세요.");
    }
    if (!isValidHttpUrl(this.url)) {
      throw new GasError("BAD_REQUEST", "GAS 웹 앱 URL 형식이 올바르지 않습니다.");
    }
    if (!PUBLIC_ACTIONS.has(action) && !this.pin) {
      throw new GasError("UNAUTHORIZED", "PIN이 설정되지 않았습니다. 접속 설정에서 PIN을 입력하세요.");
    }

    const safeParams = params && typeof params === "object" ? params : {};
    // action/pin은 params로 덮어쓸 수 없도록 마지막에 지정
    const payload = { ...safeParams, action, pin: this.pin };
    let body;
    try {
      body = JSON.stringify(payload);
    } catch (err) {
      throw new GasError("BAD_REQUEST", "요청 데이터를 JSON으로 변환할 수 없습니다.", {
        reason: err && err.message ? err.message : String(err),
      });
    }

    const maxRetries = NO_RETRY_ACTIONS.has(action)
      ? 0
      : Math.max(0, Math.floor(Number.isFinite(retries) ? retries : 0));
    const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 90000;

    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        // 백오프: 800ms × 시도 횟수
        await sleep(800 * attempt, signal);
      }
      try {
        return await this._send(body, timeout, signal);
      } catch (err) {
        const gasErr = err instanceof GasError
          ? err
          : new GasError("INTERNAL", err && err.message ? err.message : String(err));
        lastError = gasErr;
        // 서버 에러(ok:false)나 사용자 취소는 즉시 중단
        if (!RETRYABLE_CODES.has(gasErr.code) || attempt >= maxRetries) {
          throw gasErr;
        }
      }
    }
    // 이론상 도달하지 않지만 방어적으로 처리
    throw lastError || new GasError("INTERNAL", "알 수 없는 오류가 발생했습니다.");
  }

  /** 단일 HTTP 시도 (타임아웃 포함) */
  async _send(body, timeoutMs, externalSignal) {
    if (externalSignal && externalSignal.aborted) {
      throw new GasError("ABORTED", "요청이 취소되었습니다.");
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) externalSignal.addEventListener("abort", onExternalAbort, { once: true });

    let response;
    let text;
    try {
      response = await fetch(this.url, {
        method: "POST",
        redirect: "follow",
        cache: "no-store",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body,
        signal: controller.signal,
      });
      text = await response.text();
    } catch (err) {
      if (timedOut) {
        throw new GasError(
          "TIMEOUT",
          `GAS 응답 시간이 초과되었습니다 (${Math.round(timeoutMs / 1000)}초).`,
          { timeoutMs },
        );
      }
      if (externalSignal && externalSignal.aborted) {
        throw new GasError("ABORTED", "요청이 취소되었습니다.");
      }
      throw new GasError(
        "NETWORK",
        "GAS 서버에 연결할 수 없습니다. 네트워크 상태와 웹 앱 URL을 확인하세요.",
        { reason: err && err.message ? err.message : String(err) },
      );
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    }

    return this._parse(response, text);
  }

  /** 응답 본문 해석 → data 반환 또는 GasError throw */
  _parse(response, text) {
    const status = response ? response.status : 0;
    let json;
    try {
      // BOM 제거 후 파싱
      const cleaned = typeof text === "string" ? text.replace(/^\uFEFF/, "").trim() : "";
      if (!cleaned) throw new Error("empty body");
      json = JSON.parse(cleaned);
    } catch {
      throw new GasError("BAD_RESPONSE", BAD_RESPONSE_MESSAGE, { status });
    }

    if (!json || typeof json !== "object" || typeof json.ok !== "boolean") {
      throw new GasError("BAD_RESPONSE", BAD_RESPONSE_MESSAGE, { status });
    }

    if (json.ok) {
      return json.data === undefined || json.data === null ? {} : json.data;
    }

    const error = json.error && typeof json.error === "object" ? json.error : {};
    const code = typeof error.code === "string" && error.code ? error.code : "INTERNAL";
    const message = typeof error.message === "string" && error.message
      ? error.message
      : "서버에서 오류가 발생했습니다.";
    throw new GasError(code, message, error.details);
  }

  // ───────────── 액션 편의 메서드 ─────────────

  /** 상태 확인 (PIN 불필요) */
  ping() {
    return this.request("ping", {}, { timeoutMs: 30000 });
  }

  /** 모델 라벨 + 스튜디오 설정 */
  config() {
    return this.request("config", {}, { timeoutMs: 30000 });
  }

  /** 회차 시작 — 중복 생성 방지를 위해 재시도하지 않음 */
  start(brief) {
    return this.request("start", { brief }, { timeoutMs: 120000, retries: 0 });
  }

  /**
   * 첫 구간 일괄 생성 (회차당 1회, 약 3~4분 분량).
   * 서버 측 멱등(이미 저장된 줄은 그대로 반환)이지만, 한 번에 오래 걸리는 요청이라
   * 여기서는 재시도하지 않고 호출한 쪽(app.js)이 재시도/폴백을 결정합니다.
   */
  prefill(episodeId, seq = 0, { signal } = {}) {
    return this.request("prefill", { episodeId, seq }, { timeoutMs: 240000, retries: 0, signal });
  }

  /** 다음 줄 생성 (서버 측 멱등: 같은 seq 재요청 시 저장된 줄 반환) */
  turn(episodeId, seq) {
    return this.request("turn", { episodeId, seq }, { timeoutMs: 120000 });
  }

  /** 회차 종료 (status: "complete" | "stopped") */
  finish(episodeId, status) {
    return this.request("finish", { episodeId, status }, { timeoutMs: 45000 });
  }

  /** 저장된 회차 목록 (최신순) */
  list(limit = 50) {
    const n = Math.min(500, Math.max(1, Math.floor(Number(limit) || 50)));
    return this.request("list", { limit: n }, { timeoutMs: 45000 });
  }

  /** 회차 + 전체 대본 로드 */
  load(episodeId) {
    return this.request("load", { episodeId }, { timeoutMs: 60000 });
  }

  /** 주제 추천: 비슷한 주제로 만든 완성 회차 (제목·주제·길이만, 출연진 없음) */
  suggest(topic, limit = 3) {
    const n = Math.min(5, Math.max(1, Math.floor(Number(limit) || 3)));
    return this.request("suggest", { topic: String(topic || ""), limit: n }, { timeoutMs: 20000, retries: 1 });
  }
}
