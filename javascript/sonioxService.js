/**
 * @file sonioxService.js
 * @description 管理 Soniox WebSocket 連線與音訊串流。
 *
 * 實作要點：
 * - 驗證是在開連線時以 sub-protocol ["soniox-api-key", key] 傳送，第一則 JSON 不帶 api_key。
 *   （舊做法「第一則訊息帶 api_key」在 2027-01-15 後會被拒。兩邊都帶且 key 不同也會被拒。）
 * - 結果以 token 為單位傳回。is_final=true 表示已確認，false 表示暫定（可能被下一則訊息取代）。
 * - 端點偵測會以 <end> token 的形式傳送。一則訊息可能夾帶多個 <end>，需逐一就地斷句。
 * - 斷線時先接回原本的 stream（enable_reconnect），接不回去才開新的。見 connectSocket。
 */

import { getLang, getSonioxEndpointSettings } from "./config.js";
import { CHANNEL } from "./settingsStore.js";
import { createLogger } from "./logger.js";
import { getSelectedMicId } from "./micSelector.js";
import { hasTabShare, cloneTabStream } from "./tabAudio.js";

const log = createLogger('Soniox');

const DEFAULT_LIFECYCLE_HANDLERS = {
  onStatusChange: () => {},
  onStop: () => {},
  // 麥克風拔掉、分頁的共用結束（引數 'mic' | 'tab'）。要不要停、怎麼告知交給呼叫端（speechCapture）。
  onInputEnded: () => {}
};

// #region [全域狀態變數]
let socket = null;
let isRunning = false;
let watchdogInterval = null;
let reconnectTimer = null;
let lastSpeechTime = 0;

// Soniox token-based 累積緩衝區
let finalizedText = "";        // is_final=true 的 token 串接（僅附加）
let nonFinalizedText = "";     // 每則訊息都會被取代的 interim 部分

// 軟性斷句已經送去翻譯、但仍要留在字幕上的部分。
// 翻譯需要切成小段（避免整段講完才送出），但字幕不需要——切開反而讓觀眾
// 看到話講到一半就被抽掉。因此顯示走累積，翻譯走分段，直到 endpoint 才一起歸零。
let displayCarryText = "";

// 斷句診斷。用來評估能不能改用「token 之間的靜音間隔」取代字數來斷句。
// 只記已確認的 token：暫定 token 每則訊息都會重送，會重複計算。
//
// 存原始時間戳而不是預先算好的間隔，是因為間隔、發聲長度、語速、段落時長全都能從
// 這一份推導出來，反過來不行。軟性斷句要把資料拆成兩半時，也只要用 atChar 篩選，
// 不必分別維護好幾個累計值。
let finalTokens = [];          // { atChar, startMs, endMs, spk }，atChar 是 finalizedText 內的位置，spk 是語者標籤

// 這一段的已確認文字是分幾則 WebSocket 訊息湊齊的。
//
// 用來判斷「按字數軟斷」這條路走不走得通。實測 25 段裡軟斷只觸發 1 次，連累積到
// 65 字（門檻是 60）的段落都仍由 endpoint 切走，懷疑 Soniox 的 is_final 是成批在
// endpoint 附近才確認的——若真是如此，finalizedText 不會慢慢長到門檻，而是一口氣
// 跳過去，且那則訊息帶著 <end> 會提前 return，根本走不到 flushBySoftSplit。
// 長段落若回報 1～2 則，推測即成立。
let finalMsgCount = 0;

let globalStream = null;
let globalOnTranscriptUpdate = null;

// Audio Context 相關變數
// 音訊路徑在開始時建一次，直到停止才拆。斷線重連只重接 socket，
// 這段期間的音訊先存在 pendingAudioChunks，接上後補送，不會掉話。
// 接回原本的 stream 時，斷線前送出但伺服器沒收到的部分另外從 streamResume.sent 補送。
let audioContext = null;
let mediaStreamSource = null;
let highpassNode = null;
let audioWorkletNode = null;
let sinkGainNode = null;

let isConfigured = false;          // config JSON 已送出，可以送音訊
let sentEndpointSettings = null;   // 這條連線送出的端點偵測值（斷句診斷用）
let pendingAudioChunks = [];

// 接回 stream 需要的狀態。一條 stream 一份，開新 stream 時重設（resetStreamResume）。
//   token / url：伺服器第一則 reconnect 訊息給的。token 每次接回都會換新。null 表示接不回去。
//   authKey：開這條 stream 用的 key。臨時 token 過期或用過了，仍能接回自己開的 stream。
//   lastSeq：處理過的最後一則回應的 seq。
//   requestNo / sent：start request 之後送出的訊息從 1 編號；pong 確認前都留著，接回時補送。
//   pings：還沒等到 pong 的 ping，記下送 ping 時已送出幾則訊息。
//   disconnectedAt：這次斷線的時間，接回成功後歸零。
const streamResume = {
  token: null,
  url: null,
  authKey: null,
  lastSeq: 0,
  requestNo: 0,
  sent: [],
  pings: [],
  pingId: 0,
  pingTimer: null,
  attemptTimer: null,
  disconnectedAt: 0,
};

// 每次開始 / 停止都 +1。舊連線、舊計時器、舊音訊回呼都靠這個判斷自己已經過期，
// 不必一個個去拔 handler。
let session = 0;
let sessionLangObj = null;

let retryCount = 0;
let lifecycleHandlers = { ...DEFAULT_LIFECYCLE_HANDLERS };
const MAX_RETRIES = 10;
const RETRY_DELAY_MS = 800;
// 斷線期間最多存多少音訊。一塊約 0.1 秒，200 塊約 20 秒；再多就算接回來也太晚了。
const PENDING_CHUNK_LIMIT = 200;

// Soniox 的 stream reconnect（https://docs.soniox.com/stt/rt/stream-reconnect）。
// 斷線後 stream 會等一個 idle_timeout_ms（預設 20 秒，這裡不改）讓我們接回。
//   RESUME_WINDOW_MS：從斷線算起，超過就不再接回，改開新的 stream。比 20 秒少一點留餘裕。
//   RESUME_ATTEMPT_TIMEOUT_MS：每次接回最多等多久 reconnected（官方建議 idle timeout 的 1/4）。
//   PING_INTERVAL_MS：官方建議每 idle timeout 的 1/4 ping 一次，送音訊時也要。
//   PONG_TIMEOUT_MS：ping 後這麼久沒有 pong，就當成連線已經死了，主動接回。
//   SENT_BUFFER_LIMIT：送出後等 pong 確認的訊息最多留幾則。一塊約 0.1 秒，1200 塊約 2 分鐘；
//     正常情況 pong 每 5 秒會清一次，只有在背景分頁計時器被放慢時才會留比較多。
const RESUME_WINDOW_MS = 18000;
const RESUME_ATTEMPT_TIMEOUT_MS = 5000;
const PING_INTERVAL_MS = 5000;
const PONG_TIMEOUT_MS = 8000;
const SENT_BUFFER_LIMIT = 1200;

// #endregion

// #region [設定與配置]
const SONIOX_WS_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
const SONIOX_MODEL = "stt-rt-v6";
// 因無聲而自動中斷連線的門檻。
// 計算的不是「麥克風無聲」的時間，而是「Soniox 未傳回任何文字」的時間。背景音樂或鍵盤聲
// 不會使其更新，因此閱讀留言、專心玩遊戲等長時間不說話的情況也會持續計時。
// 預期使用暫停（點擊標誌）來處理刻意休息的情況，此處則作為忘記離席時的保險，設定得較長。
const AUTO_STOP_TIMEOUT = 30 * 60 * 1000;
const ENDPOINT_TOKEN = "<end>";
const FINISHED_TOKEN = "<fin>";

// 客戶端斷句參數
//   SOFT_SPLIT_LENGTH：累積文字超過此長度時，在最後一個句末標點處切開送去翻譯（字幕不切）
//   MAX_BUFFER_LENGTH：累積文字超過此長度強制斷句 (極端情境防呆，找不到標點時的最後手段)
//   CONTEXT_MAX_LENGTH：當作前文送出的字數上限
//
// 60 是實測算出來的。字幕欄只有一行，OBS 視窗約 1280px 時一行放得下 109 個英文
// 字元；英譯長度約為日文原文的 1.81 倍，所以原文超過 60 字，英譯就得靠後端的
// 單字數上限壓縮才塞得進去——那正是譯文掉句尾、掉語氣的原因。
// 再往下降沒有意義：實測 55 和 50 的結果與 60 完全相同，因為卡住的是「這段話裡
// 有沒有標點可切」，不是門檻。
const SOFT_SPLIT_LENGTH = 60;

// 送給 Soniox 的 endpoint_sensitivity。暫時蓋過使用者的設定，理由見 buildConfig。
const FIXED_ENDPOINT_SENSITIVITY = -0.2;
const MAX_BUFFER_LENGTH = 250;
const CONTEXT_MAX_LENGTH = 100;
const SENTENCE_END_PATTERN = /[。！？!?]/g;

// 診斷資料最多附上幾組間隔。MAX_BUFFER_LENGTH 是 250 字，極端情況可能累積上百個
// token，全部附上會讓每一行紀錄長到難以閱讀。被截掉的數量仍可由 toks 推算，
// 因此這個上限只影響明細，不影響統計。
const DIAG_GAP_LIMIT = 100;

// AudioWorklet 處理器（Float32 → pcm_s16le，每約 100ms 送一塊）
const WORKLET_PROCESSOR_NAME = 'soniox-pcm-processor';
const WORKLET_MODULE_URL = new URL('./sonioxPcmWorklet.js', import.meta.url).href;
const PCM_TARGET_CHUNK_MS = 100;
// Chrome 153+ 起 AudioContext 可指定 render quantum（預設 128 frames）。拉到 512 之後
// worklet 的 process() 由每秒 125 次降到 31 次，送出的 chunk 大小不變，純粹省 callback。
// 舊版會忽略不認得的成員。（沿用 hamham即時翻譯 的做法）
const RENDER_SIZE_HINT = 512;
// #endregion

// #region [內部工具與輔助函式]

async function fetchSonioxTemporaryToken() {
  try {
    const linkInput = document.getElementById("translation-link");
    if (!linkInput) throw new Error("找不到 translation-link 元素");

    const rawInput = linkInput.value.trim();
    if (!rawInput) return null;

    let serviceUrl = rawInput;
    let serviceApiKey = "";

    const protocolMatch = rawInput.match(/^([a-zA-Z0-9-]+):\/\/(.+)$/);
    if (protocolMatch) {
      const scheme = protocolMatch[1].toLowerCase();
      if (scheme !== "http" && scheme !== "https") {
        serviceApiKey = protocolMatch[1].trim();
        serviceUrl = protocolMatch[2].trim();
      }
    }

    if (!/^https?:\/\//i.test(serviceUrl)) {
      const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(serviceUrl);
      serviceUrl = `${isLocal ? "http" : "https"}://${serviceUrl.replace(/^\/+/, "")}`;
    }

    const serviceBaseUrl = new URL(serviceUrl.replace(/\/+$/, ""));
    const tokenUrl = new URL("/soniox/token", serviceBaseUrl).toString();
    const response = await fetch(tokenUrl, {
      headers: serviceApiKey ? { "x-api-key": serviceApiKey } : {}
    });

    if (!response.ok) throw new Error(`HTTP ${response.status} - ${await response.text()}`);

    const data = await response.json();
    const tempKey = [data.key, data.api_key, data.access_token].find(
      (value) => typeof value === "string" && value.trim()
    );
    if (!tempKey) return null;

    return { value: tempKey.trim() };
  } catch (error) {
    log.error("取得臨時 Token 失敗", error);
    return null;
  }
}

// Soniox context（辨識詞調整）。不依賴語系，整個 session 僅傳送一次。
//   - terms：提高專有名詞、術語辨識準確度的字串陣列
//   - general：傳達直播領域背景的 {key, value} 陣列
// 規格上限約為 10,000 個字元（terms + general + text 合計）。
let sonioxContextCache = null;     // 若已載入則不再 fetch
let sonioxContextLoaded = false;

async function loadSonioxContext() {
  if (sonioxContextLoaded) return sonioxContextCache;
  sonioxContextLoaded = true;
  try {
    const response = await fetch("data/soniox_context.json");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();

    const terms = Array.isArray(data.terms)
      ? data.terms.filter((t) => typeof t === "string" && t.trim())
      : [];
    const general = Array.isArray(data.general)
      ? data.general.filter(
          (g) => g && typeof g.key === "string" && typeof g.value === "string" && g.value.trim()
        )
      : [];

    const context = {};
    if (terms.length) context.terms = terms;
    if (general.length) context.general = general;

    sonioxContextCache = Object.keys(context).length ? context : null;
  } catch (error) {
    log.warn("辨識詞 context 載入失敗，將不送 context", error);
    sonioxContextCache = null;
  }
  return sonioxContextCache;
}

const JP_CHAR_RANGE = "\\u3000-\\u303f\\u3040-\\u309f\\u30a0-\\u30ff\\uff00-\\uff9f\\u4e00-\\u9faf";
const JP_SPACE_PATTERN = new RegExp(`([${JP_CHAR_RANGE}])\\s+([${JP_CHAR_RANGE}])`, "g");

function removeJapaneseSpaces(text) {
  if (!text) return "";
  let current = text;
  let previous;
  do {
    previous = current;
    current = current.replace(JP_SPACE_PATTERN, "$1$2");
  } while (current !== previous);
  return current;
}

function setLifecycleHandlers(handlers = {}) {
  lifecycleHandlers = { ...DEFAULT_LIFECYCLE_HANDLERS, ...handlers };
}

function notifyStatusChange(text, details = null) {
  lifecycleHandlers.onStatusChange(text, details);
}

function notifyStopped(reason, intentional) {
  lifecycleHandlers.onStop({ reason, intentional });
}

// #endregion

// #region [核心服務控制]

function resetTranscriptBuffers() {
  finalizedText = "";
  nonFinalizedText = "";
  displayCarryText = "";
  finalTokens = [];
  segSpeakerTokens = [];
  finalMsgCount = 0;
}

/** 目前應該顯示在字幕上的完整文字（含軟性斷句已送出的部分）。 */
function buildDisplayText() {
  return removeJapaneseSpaces((displayCarryText + finalizedText + nonFinalizedText).trim());
}

/**
 * 送去翻譯時附帶的前文。只在軟性斷句發生過時才有值。
 *
 * displayCarryText 裝的是「同一句話裡已經送出去的前半部」，中間沒有 <end>，
 * 因此必定是同一個人、同一句話、時間上緊鄰——正是我們自己硬切開的地方，
 * 補上前文是修補，不是猜測。
 *
 * 反過來說跨 endpoint 就不帶。endpoint 是 Soniox 判定的真實句子邊界，前一句
 * 很可能是別人的留言（主播會念留言）或旁邊的人講的話，拿來當前文會餵錯資訊。
 * displayCarryText 在 endpoint 時歸零，所以這個規則自動成立，不需要旗標。
 */
function buildContextText() {
  const context = removeJapaneseSpaces(displayCarryText.trim());
  if (!context) return null;
  return context.length > CONTEXT_MAX_LENGTH ? context.slice(-CONTEXT_MAX_LENGTH) : context;
}

/* ---- 音量紀錄（斷句診斷用）----
 *
 * 目的是判斷 endpoint 的機制要不要改：光有 token 間隔分不出「真的停頓」和
 * 「60ms 量化的時間戳看起來像停頓」（拉長音、句尾標點的時間戳較晚），
 * 要看那段間隔裡實際有沒有聲音。
 *
 * 量的是送給 Soniox 的那份聲音（回音消除・降噪・90Hz 高通之後），也就是辨識器實際聽到的。
 * 每 20ms 記一格均方值，位置照「這條連線送出的音訊」排——跟 Soniox 的 start_ms / end_ms
 * 是同一條時間軸（從這條連線收到的第一個樣本算起）。所以：
 *   - 只在真正 send 的時候記（斷線期間存著的那些，補送時才記；超過上限被丟掉的不記）
 *   - 每條新連線從 0 重新開始
 */
const LEVEL_SLOT_MS = 20;
const LEVEL_HISTORY_MS = 60000;    // 最多回看這麼久（一段話不會比這長；soft 斷句也在 60 字內）
const FLOOR_WINDOW_MS = 10000;     // 背景音量從這段話結尾往前看這麼久
const levelSlots = new Float64Array(LEVEL_HISTORY_MS / LEVEL_SLOT_MS);
let levelSlotCount = 0;            // 這條連線已記完的格數（= 時間軸位置 ÷ 20ms）
let levelSlotSamples = 320;        // 一格幾個樣本（16kHz 時 320）
let levelAccSum = 0;
let levelAccN = 0;

function resetLevelTimeline(sampleRate) {
  levelSlotCount = 0;
  levelAccSum = 0;
  levelAccN = 0;
  prevSegmentEndMs = null;
  prevSegmentSpeaker = null;
  levelSlotSamples = Math.max(1, Math.round(sampleRate * LEVEL_SLOT_MS / 1000));
}

/** 送出一塊 pcm_s16le，同時記下它的音量。 */
function sendAudioChunk(ws, buffer) {
  const pcm = new Int16Array(buffer);
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] / 32768;
    levelAccSum += v * v;
    if (++levelAccN === levelSlotSamples) {
      levelSlots[levelSlotCount % levelSlots.length] = levelAccSum / levelAccN;
      levelSlotCount++;
      levelAccSum = 0;
      levelAccN = 0;
    }
  }
  sendRequest(ws, buffer);
}

/**
 * 送出 start request 之後的一則訊息（音訊、結束串流的空字串），編號後留到 pong 確認為止。
 * ping 不經過這裡：它不算在伺服器的 last_request 裡。
 */
function sendRequest(ws, data) {
  ws.send(data);
  streamResume.requestNo++;
  streamResume.sent.push({ n: streamResume.requestNo, data });
  if (streamResume.sent.length > SENT_BUFFER_LIMIT) streamResume.sent.shift();
}

/** 伺服器已經收到第 n 則（含）以前的訊息，不必再留。 */
function dropConfirmedRequests(n) {
  const sent = streamResume.sent;
  let i = 0;
  while (i < sent.length && sent[i].n <= n) i++;
  if (i) sent.splice(0, i);
}

/** 開新 stream 時重設接回用的狀態。authKey 為 null 表示停止。 */
function resetStreamResume(authKey) {
  stopPing();
  clearResumeAttemptTimer();
  Object.assign(streamResume, {
    token: null, url: null, authKey, lastSeq: 0, requestNo: 0, sent: [], disconnectedAt: 0,
  });
}

/** 這條 stream 接不回去了（出錯、放棄）。 */
function clearStreamResumeToken() {
  streamResume.token = null;
  streamResume.url = null;
}

function canResumeStream() {
  if (!streamResume.token || !streamResume.url || !streamResume.authKey) return false;
  const since = streamResume.disconnectedAt;
  return !since || Date.now() - since < RESUME_WINDOW_MS;
}

function clearResumeAttemptTimer() {
  if (streamResume.attemptTimer) {
    clearTimeout(streamResume.attemptTimer);
    streamResume.attemptTimer = null;
  }
}

/**
 * 定期 ping。pong 有兩個用途：確認連線還活著（太久沒回就主動接回），
 * 以及確認伺服器已收到 ping 之前送出的所有訊息（那些就不必再留著補送）。
 * ping 是 JSON 文字訊息，瀏覽器的 WebSocket 也能送。
 */
function startPing(ws, isCurrent) {
  stopPing();
  const sessionId = session;
  streamResume.pingTimer = setInterval(() => {
    if (!isCurrent()) return;
    const oldest = streamResume.pings[0];
    if (oldest && Date.now() - oldest.at > PONG_TIMEOUT_MS) {
      log.warn("Soniox の pong が届かないため、接続し直します");
      dropConnection(sessionId);
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    const id = ++streamResume.pingId;
    streamResume.pings.push({ id, requestNo: streamResume.requestNo, at: Date.now() });
    ws.send(JSON.stringify({ type: "ping", id }));
  }, PING_INTERVAL_MS);
}

function stopPing() {
  if (streamResume.pingTimer) {
    clearInterval(streamResume.pingTimer);
    streamResume.pingTimer = null;
  }
  streamResume.pings = [];
}

function handlePong(id) {
  if (typeof id !== "number") return;
  const pings = streamResume.pings;
  let confirmed = -1;
  while (pings.length && pings[0].id <= id) confirmed = pings.shift().requestNo;
  if (confirmed >= 0) dropConfirmedRequests(confirmed);
}

/** 這條連線目前送到時間軸的哪裡（ms）。 */
function sentAudioMs() {
  return levelSlotCount * LEVEL_SLOT_MS;
}

/**
 * [fromMs, toMs) 之間各格音量的 q 分位數（0 = 最小、0.5 = 中位數、1 = 最大），整數 dBFS。
 * 範圍內沒有資料（已經滾出記錄、或還沒送到）回傳 null。
 */
function levelDb(fromMs, toMs, q) {
  const first = Math.max(0, levelSlotCount - levelSlots.length, Math.floor(fromMs / LEVEL_SLOT_MS));
  const last = Math.min(levelSlotCount, Math.ceil(toMs / LEVEL_SLOT_MS));
  if (last <= first) return null;
  const values = [];
  for (let i = first; i < last; i++) values.push(levelSlots[i % levelSlots.length]);
  values.sort((a, b) => a - b);
  const meanSquare = values[Math.round(q * (values.length - 1))];
  return Math.max(-100, Math.round(10 * Math.log10(meanSquare + 1e-12)));
}

/* ---- 靜音長度（音量斷句的事前評估用）----
 *
 * 想知道「改成安靜滿 N ms 就換行」的話句子會怎麼切，但 token 間隔不能直接當靜音
 * （時間戳是 60ms 量化的，拉長音會被算進間隔裡）。所以在每個間隔裡另外量
 * 「連續安靜最長多久」，事後拿 [SEGMENT] 就能重演任意的 N。
 *
 * 「安靜」的定義跟 vad_test.html 的「比最近 3 秒的講話小 N dB」一樣：講話音量取間隔
 * 開始前 3 秒的第 90 百分位。只記兩個深度，門檻淺的（−10）容易判成安靜、深的（−20）嚴格。
 * 純紀錄，不影響斷句。
 */
const SPEECH_REF_MS = 3000;
const QUIET_DROPS_DB = [10, 20];
let prevSegmentEndMs = null;       // 同一條連線上，上一段最後一個字的結束時間（段與段之間的間隔用）
// 同一條連線上，上一段最後一個字的語者。語者標籤是一條連線內才有意義的編號，重連後不能拿來比。
let prevSegmentSpeaker = null;

/** [fromMs, toMs) 之間，音量連續低於 thDb 最長幾 ms。沒有資料回傳 null。 */
function quietRunMs(fromMs, toMs, thDb) {
  const first = Math.max(0, levelSlotCount - levelSlots.length, Math.floor(fromMs / LEVEL_SLOT_MS));
  const last = Math.min(levelSlotCount, Math.ceil(toMs / LEVEL_SLOT_MS));
  if (last <= first) return null;
  const th = 10 ** (thDb / 10);
  let run = 0, best = 0;
  for (let i = first; i < last; i++) {
    run = levelSlots[i % levelSlots.length] < th ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best * LEVEL_SLOT_MS;
}

/** 一個間隔的 [音量中位數dB, 安靜最長ms（講話−10dB）, 安靜最長ms（講話−20dB）]。 */
function gapLevels(fromMs, toMs) {
  const speechDb = levelDb(fromMs - SPEECH_REF_MS, fromMs, 0.9);
  const quiet = QUIET_DROPS_DB.map(drop => (speechDb == null ? null : quietRunMs(fromMs, toMs, speechDb - drop)));
  return [levelDb(fromMs, toMs, 0.5), ...quiet];
}

/* ---- 跨句前文（依語者）----
 *
 * 仿 hamham即時翻譯 的做法：最近幾句不分語者都當前文（contextLines），兩個人以上時才加語者標籤。
 * 原本前文只在軟性斷句時才帶（buildContextText），跨 endpoint 不帶，怕前一句是念的留言。
 * v3.1.68 先只把「會帶哪幾句」寫進 diag 觀察：單人時不會出現標籤；念留言多半跟著回應，
 * 下一句反而要靠它才看得懂；被 endpoint 切成兩半的句子，後半段要靠前文才翻得對。v3.1.69 起實際送出。
 *
 * 歷史存的是原文（還沒遮蔽）。Ray mode 的遮蔽在 speechCapture 送出前逐句做，
 * 這樣中途切換 Ray mode 也不必清歷史。
 *
 *   SPEAKER_CONTEXT_ENABLED：false 時只算不送（回到 v3.1.68 的行為），出問題時關這裡。
 *   SPK_CTX_MAX_AGE_MS：前一句結束到這一句開始超過這麼久就不帶（音訊時間軸）。
 *   SPK_CTX_MAX_LINES：最多帶幾句。
 *   SPK_CTX_BUDGET_CHARS：合計字數上限。整句取捨不截斷——截掉句首常常剛好切掉主詞。
 *     最近的一句本身超過也照樣帶，它和這句關聯最大。
 *   SPK_CTX_MIN_PURITY：一段裡最多票的語者佔幾成以上，才算知道是誰講的。
 *     不到的照樣當前文，只是不算進語者人數，也就不會因此加標籤。
 */
const SPEAKER_CONTEXT_ENABLED = true;
const SPK_CTX_MAX_AGE_MS = 15000;
const SPK_CTX_MAX_LINES = 3;
const SPK_CTX_BUDGET_CHARS = 150;
const SPK_CTX_HISTORY_KEEP = 10;
const SPK_CTX_MIN_PURITY = 0.8;
// 停止與斷線前的殘留不進歷史：後面不會再有接著的句子，暫定的文字也可能不準。
const SPK_CTX_HISTORY_CUTS = new Set(['endpoint', 'soft', 'maxlen']);
// 去掉空白與標點後還剩幾個字，才當成一句前文。「うん。」這種會佔掉句數，「。」單獨一段更沒有意義。
const SPK_CTX_MIN_CHARS = 2;
const NON_CONTENT_PATTERN = /[\s、。，,.．！？!?…・「」『』（）()〜~ー－-]/g;
// 附和也不當前文：v3.1.68 的紀錄裡「うん。」「うーん。」約佔 1 成，常常佔掉 3 句裡的一句。
// 比對的是去掉空白・標點・長音之後的字，所以「うーん」是「うん」、「ふーん」是「ふん」。
const FILLER_PATTERN = /^(?:う+ん*|ん+|(?:うん)+|はい+|ええ|へえ?|ふん|あ+|お+|ほう|そう)$/;

// 這一段已確認、有字的 token 的語者。finalTokens 只收有時間戳的，投票要連沒有時間戳的一起算。
let segSpeakerTokens = [];     // { atChar, len, spk }，len 是去掉空白標點後的字數
let spkCtxHistory = [];        // { seg, text, chars, speaker, startMs, endMs, at }，舊到新
// 段落流水號。整個頁面只往上加不歸零，所以 cxIds 不會跟別條 stream 的段落搞混。
let segCounter = 0;

function contentLength(text) {
  return Array.from(String(text || '').replace(NON_CONTENT_PATTERN, '')).length;
}

/** 開新 stream（語者編號會重排）、開始・停止、換音源、無聲清字幕時清空。 */
export function resetSpeakerContext() {
  spkCtxHistory = [];
}

/** 以字數投票決定這一段是誰講的（同 hamham 的 sonioxEngine）。沒有任何語者標籤時 speaker 為 null。 */
function voteSegmentSpeaker(spkTokens) {
  const votes = new Map();
  let total = 0;
  let labeled = 0;
  for (const t of spkTokens) {
    total += t.len;
    if (t.spk == null || !t.len) continue;
    const key = String(t.spk);
    votes.set(key, (votes.get(key) || 0) + t.len);
    labeled += t.len;
  }
  let speaker = null;
  let top = 0;
  for (const [key, count] of votes) {
    if (count > top) { speaker = key; top = count; }
  }
  return {
    speaker,
    purity: labeled ? top / labeled : 0,
    coverage: total ? labeled / total : 0,
  };
}

/**
 * 選出這一段要帶的前文，符合條件的話把這一段記進歷史。順序是先選再記，自己不會選到自己。
 * 回傳 fields（併進 diag）與 context（送去翻譯的 contextLines／speaker，沒有前文時為 null）。
 *
 * @param {string} cut
 * @param {string} text - 送出去的這一段（已去掉日文空白）
 * @param {Array<{startMs:number,endMs:number}>} timedTokens - 這一段有時間戳的 token
 * @param {Array<{len:number,spk:any}>} spkTokens - 這一段的語者 token
 */
function evaluateSpeakerContext(cut, text, timedTokens, spkTokens) {
  const seg = ++segCounter;
  const vote = voteSegmentSpeaker(spkTokens);
  const confident = vote.speaker != null && vote.purity >= SPK_CTX_MIN_PURITY ? vote.speaker : null;
  const startMs = timedTokens.length ? timedTokens[0].startMs : null;
  const endMs = timedTokens.length ? timedTokens[timedTokens.length - 1].endMs : null;
  const now = performance.now();

  // 從最近的往回挑。drop 是被排除的句數：[過期, 超過字數, 超過句數]。
  const picked = [];
  const drop = [0, 0, 0];
  let used = 0;
  let budgetClosed = false;
  let wallClock = false;
  for (let i = spkCtxHistory.length - 1; i >= 0; i--) {
    const h = spkCtxHistory[i];
    let age;
    if (startMs != null && h.endMs != null) {
      age = startMs - h.endMs;
    } else {
      // 沒有時間戳時退回頁面時鐘。量的是「記下那句」到現在，比音訊時間軸多算了網路來回。
      age = now - h.at;
      wallClock = true;
    }
    if (age > SPK_CTX_MAX_AGE_MS) { drop[0]++; continue; }
    if (picked.length >= SPK_CTX_MAX_LINES) { drop[2]++; continue; }
    if (budgetClosed || (picked.length > 0 && used + h.chars > SPK_CTX_BUDGET_CHARS)) {
      budgetClosed = true;
      drop[1]++;
      continue;
    }
    picked.unshift({ h, age });
    used += h.chars;
  }

  const speakers = new Set(picked.map(p => p.h.speaker).filter(s => s != null));
  if (confident != null) speakers.add(confident);

  const content = String(text || '').replace(NON_CONTENT_PATTERN, '');
  const keep = SPK_CTX_HISTORY_CUTS.has(cut) && Array.from(content).length >= SPK_CTX_MIN_CHARS
    && !FILLER_PATTERN.test(content);
  if (keep) {
    spkCtxHistory.push({ seg, text, chars: text.length, speaker: confident, startMs, endMs, at: now });
    if (spkCtxHistory.length > SPK_CTX_HISTORY_KEEP) spkCtxHistory.shift();
  }

  const fields = {
    seg,
    cxN: picked.length,
    cxCh: used,
    cxSpk: speakers.size,
    cxLbl: speakers.size >= 2 ? 1 : 0,
    cxAge: picked.map(p => Math.max(0, Math.round(p.age))),
    cxIds: picked.map(p => p.h.seg),
    cxDrop: drop,
    cxKeep: keep ? 1 : 0,
  };
  if (wallClock) fields.cxClk = 'wall';
  if (vote.speaker != null) {
    fields.segSpk = vote.speaker;
    fields.spkPct = Math.round(vote.purity * 100);
    fields.spkCov = Math.round(vote.coverage * 100);
  }

  // 標籤只在兩個人以上時才加；一個人時只送原文，少一個讓模型猜的變數。
  const labeled = fields.cxLbl === 1;
  const context = SPEAKER_CONTEXT_ENABLED && picked.length > 0
    ? {
        contextLines: picked.map(p => ({ text: p.h.text, speaker: labeled ? p.h.speaker : null })),
        speaker: labeled ? confident : null,
      }
    : null;
  if (context) fields.cxSent = 1;
  return { fields, context };
}

/**
 * 把一段話的時序整理成診斷資料，跟著翻譯請求一起送到後端。
 *
 * 只放數字與分類，不放任何文字。後端的 [翻譯完成] 那一行已經有原文了，用
 * sequenceId 就能對上；重複帶一份只會讓紀錄多留一份內容，而前端的 ray mode
 * 遮蔽也管不到後端的紀錄。
 *
 * 一律送原始值、不送算好的比率——語速（chars ÷ voiceMs）和靜音佔比
 * （1 − voiceMs ÷ durMs）事後都推導得出來。現在還不知道哪個指標才是對的，
 * 先把公式寫死在前端的話，換算方式一改就得重新收一次資料。
 *
 * @param {'soft'|'endpoint'|'maxlen'|'reconnect'|'stop'} cut - 這一段是被什麼切出來的
 * @param {number} chars - 送去翻譯的字數
 * @param {number} ctxChars - 附帶前文的字數
 * @param {Array<{atChar:number,startMs:number,endMs:number}>} tokens - 這一段的 token 時間戳
 * @param {number} msgs - 這一段的已確認文字分幾則訊息湊齊。軟性斷句時涵蓋的是整段
 *   發話至今，不只送出去的那一半——殘留會繼續累積，無法依 atChar 切分。
 */
function buildSegmentDiag(cut, chars, ctxChars, tokens, msgs) {
  const diag = { cut, chars, ctx: ctxChars, toks: tokens.length, msgs };
  // 聽的是分頁（連動對象）時標上，音量跟麥克風的不能混在一起比。麥克風時省略。
  if (inputIsTab) diag.src = 'tab';
  // ch2 の窓の記録は1路目と分けて見る。1路目は省略。
  if (CHANNEL === 2) diag.ch = 2;
  // 這條連線實際送給 Soniox 的端點偵測值。使用者沒動過設定時是 config.js 的預設，
  // 動過就是 localStorage 的值——從後端紀錄看不出是哪一種，所以每段都附上。
  if (sentEndpointSettings) {
    diag.lat = sentEndpointSettings.latencyLevel;
    diag.sens = sentEndpointSettings.sensitivity;
    diag.maxDelay = sentEndpointSettings.maxDelayMs;
  }
  if (tokens.length === 0) return diag;

  // 只記非零間隔。連續發話時 start_ms 會緊貼前一個 end_ms，間隔為 0 的佔大多數，
  // 逐一列出只是雜訊；要算分位數時用 toks 減掉 gaps.length 就知道有幾個零。
  const gaps = [];
  let voiceMs = 0;
  for (let i = 0; i < tokens.length; i++) {
    voiceMs += tokens[i].endMs - tokens[i].startMs;
    if (i === 0) continue;
    const gapMs = tokens[i].startMs - tokens[i - 1].endMs;
    if (gapMs > 0 && gaps.length < DIAG_GAP_LIMIT) {
      // 第三欄是這段間隔裡的音量（中位數）。安靜＝真的停頓；跟講話差不多大聲＝時間戳造成的假間隔。
      // 第四、五欄是間隔裡連續安靜最長多久（見「靜音長度」）。
      gaps.push([tokens[i].atChar, gapMs, ...gapLevels(tokens[i - 1].endMs, tokens[i].startMs)]);
    }
  }

  diag.t0 = tokens[0].startMs;                                      // 音訊時間軸上的起點
  diag.durMs = tokens[tokens.length - 1].endMs - tokens[0].startMs; // 這一段橫跨多久

  // ⚠ 這不是「發聲時間」。實測 25 段全部滿足 voiceMs ≈ toks × 60ms——Soniox 給每個
  //   token 的時長是固定的 60ms 量化值，與那個字實際唸多久無關（所有 gap 也都是 60
  //   的倍數）。因此語速要用 chars ÷ durMs 算，用 voiceMs 算出來的是「每個 token 幾
  //   個字」，會得到 40 字/秒 這種人類做不到的數字。
  //   保留這個欄位只為了哪天 Soniox 換了量化單位時看得出來。
  diag.voiceMs = voiceMs;

  // ⚠ 同理，gap 不等於靜音。token 時長被壓成 60ms，那個字實際還在唸的時間會被算進
  //   後面的 gap 裡（唱歌段落的拉長尾音就是這樣變成 1 秒以上的「間隔」）。
  //   比相對大小（分位數）仍然有效，但不能拿絕對毫秒數去對照換氣時間。
  diag.gaps = gaps;                                   // [atChar, gapMs, gapDb, quiet−10dB, quiet−20dB]

  // 語者分離（enable_speaker_diarization）。純紀錄，還不影響斷句與顯示。
  // 只在換人的地方記一筆 [atChar, 語者]，第一筆是這一段開頭的語者——同一個人講完整段
  // 就只有一筆。只看已確認的 token：即時模式的標籤在暫定階段會暫時跳到別人身上。
  const spk = [];
  for (const t of tokens) {
    if (t.spk == null) continue;
    if (spk.length === 0 || spk[spk.length - 1][1] !== t.spk) spk.push([t.atChar, t.spk]);
  }
  if (spk.length > 0) {
    diag.spk = spk;
    // 上一段最後是誰在講。跟 spk 第一筆不同，表示 endpoint 剛好切在換人的地方。
    if (prevSegmentSpeaker != null) diag.spkPre = prevSegmentSpeaker;
    prevSegmentSpeaker = spk[spk.length - 1][1];
  }

  // 跟上一段之間的間隔，格式同 gaps 去掉字位置。換行點在 Soniox 切的地方，段內的 gaps 看不到這一段。
  const lastEnd = tokens[tokens.length - 1].endMs;
  if (prevSegmentEndMs != null && diag.t0 >= prevSegmentEndMs) {
    diag.pre = [diag.t0 - prevSegmentEndMs, ...gapLevels(prevSegmentEndMs, diag.t0)];
  }
  prevSegmentEndMs = lastEnd;

  // 音量（整數 dBFS，見「音量紀錄」）。vol 是講話的大小聲，floor 是背景，兩者的差就是
  // 講話比背景大多少；peak 是最大聲的 20ms，看有沒有爆音。
  diag.vol = levelDb(diag.t0, lastEnd, 0.5);
  diag.peak = levelDb(diag.t0, lastEnd, 1);
  diag.floor = levelDb(lastEnd - FLOOR_WINDOW_MS, lastEnd, 0.1);

  // endpoint 等了多久：最後一個字結束後，Soniox 收到多少音訊才送出 <end>，以及那段的音量。
  // 以 <end> 抵達瀏覽器的時刻計算，所以也包含網路來回的時間（那段期間音訊仍在送）。
  if (cut === 'endpoint') {
    const sentMs = sentAudioMs();
    diag.tailMs = Math.max(0, sentMs - lastEnd);
    diag.tailDb = levelDb(lastEnd, sentMs, 0.5);
  }
  return diag;
}

/** 把診斷資料印成一行。送到後端的是同一份資料，這裡是給本機除錯看的。 */
function logSegmentDiag(reason, diag) {
  const gaps = diag.gaps || [];
  log.debug("斷句診斷", {
    原因: reason,
    字數: diag.chars,
    前文: diag.ctx,
    token數: diag.toks,
    訊息數: diag.msgs ?? '-',
    音訊長: diag.durMs ?? '-',
    發聲長: diag.voiceMs ?? '-',
    語速: diag.durMs > 0 ? `${(diag.chars / diag.durMs * 1000).toFixed(1)}字/秒` : '-',
    最大間隔: gaps.reduce((max, g) => Math.max(max, g[1]), 0),
    間隔數: gaps.length,
    音量: `vol=${diag.vol ?? '-'} peak=${diag.peak ?? '-'} floor=${diag.floor ?? '-'}dB`,
    endpoint待ち: diag.tailMs != null ? `${diag.tailMs}ms/${diag.tailDb ?? '-'}dB` : '-',
    語者: diag.spk
      ? `${diag.spkPre != null ? `(前段${diag.spkPre}) ` : ''}${diag.spk.map(s => `${s[1]}@${s[0]}字`).join(' → ')}`
      : '-',
    段內換人: diag.spk ? diag.spk.length - 1 : '-',
    前段間隔: diag.pre ? `${diag.pre[0]}ms/${diag.pre[1] ?? '-'}dB 安靜${diag.pre[2] ?? '-'}/${diag.pre[3] ?? '-'}ms` : '-',
    前文試算: diag.cxN != null
      ? `${diag.cxN}句/${diag.cxCh}字 語者${diag.cxSpk}${diag.cxLbl ? '(標籤)' : ''}` +
        ` 間隔[${diag.cxAge.join(',')}]ms 排除(過期${diag.cxDrop[0]}/字數${diag.cxDrop[1]}/句數${diag.cxDrop[2]})` +
        ` #${diag.seg}${diag.cxKeep ? '' : '(不記)'}${diag.segSpk != null ? ` 語者${diag.segSpk}:${diag.spkPct}%/${diag.spkCov}%` : ''}` +
        `${diag.cxClk ? ' 頁面時鐘' : ''}`
      : '-',
    明細: gaps.map(g => `${g[0]}字/${g[1]}ms/${g[2] ?? '-'}dB/安靜${g[3] ?? '-'}/${g[4] ?? '-'}ms`).join(' ') || '（無時間戳或全程無停頓）'
  });
}

/**
 * keepNonFinal：只送出已確認的部分，暫定的留著。Soniox 之後會再送一次這些 token
 * （確認或修正後），一起送出的話，下一句開頭會重複上一句的後半段。
 * 只有長度上限這種「之後還會有後續」的切法才需要；endpoint 時暫定部分已經是空的。
 */
function flushSentenceBuffer(onTranscriptUpdate, reason, cut, { keepNonFinal = false } = {}) {
  // merged 是「還沒送去翻譯」的部分，display 是「畫面上該有的全文」。
  const pending = keepNonFinal ? nonFinalizedText : "";
  const merged = removeJapaneseSpaces((keepNonFinal ? finalizedText : finalizedText + nonFinalizedText).trim());
  const display = keepNonFinal
    ? removeJapaneseSpaces((displayCarryText + finalizedText).trim())
    : buildDisplayText();

  if (merged.length === 0) {
    // 軟性斷句剛好切在句尾（Soniox 常把「。」放在最後一個 token），接著來了空的 <end>。
    // 沒有新的要翻譯，但前半部還留在 displayCarryText：不清掉的話，下一句的字幕會
    // 接在上一句後面，前文也會帶著上一句送出去。
    const hadCarry = displayCarryText.trim().length > 0;
    resetTranscriptBuffers();
    nonFinalizedText = pending;
    // 字幕照樣定稿（拿掉 🐹、排自動清除），翻譯不送。
    if (hadCarry && onTranscriptUpdate) {
      onTranscriptUpdate(display, true, true, { translateSource: "" });
    }
    return false;
  }

  const punctuationOnly = merged === '？' || merged === '。' || merged === '、';

  const contextText = buildContextText();
  const diag = buildSegmentDiag(cut, merged.length, contextText?.length ?? 0, finalTokens, finalMsgCount);
  const { fields, context } = evaluateSpeakerContext(cut, merged, finalTokens, segSpeakerTokens);
  Object.assign(diag, fields);
  logSegmentDiag(reason, diag);

  if (onTranscriptUpdate && !punctuationOnly) {
    onTranscriptUpdate(display, true, true, { translateSource: merged, contextText, ...context, diag });
  }

  resetTranscriptBuffers();
  nonFinalizedText = pending;
  return true;
}

/**
 * 長串發話用的軟性斷句。切的是「送去翻譯的單位」，不是字幕。
 *
 * 連續說話的人幾乎不停頓，Soniox 因此長時間不送 <end>。整段講完才送翻譯的話，
 * 外語觀眾會落後數十秒。超過門檻就在最後一個句末標點處切開，先把前半段送出去
 * 翻譯，其餘留在緩衝區繼續累積。
 *
 * 字幕不跟著切——顯示端走 displayCarryText 累積全文，否則觀眾會看到話講到一半
 * 被抽掉。原文有單行顯示，長句本來就不太受影響。
 *
 * 因為只在標點切，不會像 MAX_BUFFER_LENGTH 那樣把詞剖成兩半。門檻以下完全不
 * 動作，所以講話會停頓的人不受影響。
 *
 * 只切已確認（is_final）的部分。暫定文字之後可能被改寫，先送出去會造成重複。
 */
function flushBySoftSplit(onTranscriptUpdate) {
  if (finalizedText.length < SOFT_SPLIT_LENGTH) return false;

  // 取最後一個標點，讓切出來的一段盡量完整。這個檢查每則訊息都會跑，
  // finalizedText 是逐步成長的，因此實際切點大多落在門檻附近。
  SENTENCE_END_PATTERN.lastIndex = 0;
  let cutIndex = -1;
  let match;
  while ((match = SENTENCE_END_PATTERN.exec(finalizedText)) !== null) {
    cutIndex = match.index;
  }
  if (cutIndex < 0) return false;

  const merged = removeJapaneseSpaces(finalizedText.slice(0, cutIndex + 1).trim());
  if (merged.length === 0) return false;

  // 切點之前的 token 屬於送出的這一段，之後的要跟著殘留一起平移。
  const cutAt = cutIndex + 1;
  const sentTokens = finalTokens.filter(t => t.atChar < cutAt);
  finalTokens = finalTokens
    .filter(t => t.atChar >= cutAt)
    .map(t => ({ ...t, atChar: t.atChar - cutAt }));
  const sentSpeakerTokens = segSpeakerTokens.filter(t => t.atChar < cutAt);
  segSpeakerTokens = segSpeakerTokens
    .filter(t => t.atChar >= cutAt)
    .map(t => ({ ...t, atChar: t.atChar - cutAt }));

  finalizedText = finalizedText.slice(cutIndex + 1);

  // 前文是「這一段之前已經送出去的部分」，所以要在併入 merged 之前取。
  const contextText = buildContextText();

  const diag = buildSegmentDiag('soft', merged.length, contextText?.length ?? 0, sentTokens, finalMsgCount);
  const { fields, context } = evaluateSpeakerContext('soft', merged, sentTokens, sentSpeakerTokens);
  Object.assign(diag, fields);
  logSegmentDiag("軟性斷句", diag);

  // 切出來的一段送去翻譯，但畫面保留累積的全文。
  displayCarryText += merged;
  log.debug("軟性斷句", { 送出翻譯: merged, 殘留: finalizedText.length, 前文: contextText?.length ?? 0 });
  if (onTranscriptUpdate) {
    onTranscriptUpdate(buildDisplayText(), true, true, { translateSource: merged, contextText, ...context, diag });
  }
  return true;
}

function emitInterim(onTranscriptUpdate) {
  const display = buildDisplayText();
  if (display.length > 0 && onTranscriptUpdate) {
    onTranscriptUpdate(display, false, false);
  }
}

/**
 * 取消已排程的重新連線。防止停止或暫停後立即執行重新連線，
 * 導致 UI 顯示已停止，但只有連線恢復（＝持續計費）。
 */
function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

/**
 * 拔掉目前的連線，不觸發 onclose。
 * endStream：true（停止時）先送空字串告訴 Soniox 串流結束，再以 1000 關閉，
 *   stream 立刻結束，不會在等待接回的那段時間繼續計費。
 *   false（要接回時）以 4000 關閉：1000 會把 stream 結束掉，就接不回去了。
 */
function closeSocketSilently({ endStream = true } = {}) {
  const wasConfigured = isConfigured;
  isConfigured = false;
  stopPing();
  if (!socket) return;
  const ws = socket;
  socket = null;
  ws.onopen = null;
  ws.onmessage = null;
  ws.onclose = null;
  ws.onerror = null;
  try {
    if (endStream && wasConfigured && ws.readyState === WebSocket.OPEN) ws.send("");
    ws.close(endStream ? 1000 : 4000);
  } catch { /* 已經關了 */ }
}

function stopWatchdog() {
  if (watchdogInterval) { clearInterval(watchdogInterval); watchdogInterval = null; }
}

function startWatchdog(sessionId) {
  stopWatchdog();
  watchdogInterval = setInterval(() => {
    if (sessionId !== session) return;
    if (Date.now() - lastSpeechTime > AUTO_STOP_TIMEOUT) {
      log.warn(`${AUTO_STOP_TIMEOUT / 60000}分間認識結果がなかったため自動切断`);
      notifyStatusChange(`${AUTO_STOP_TIMEOUT / 60000}分以上音声が検出されなかったため、自動的に切断しました。`);
      stopSoniox({ intentional: false, reason: 'auto-timeout' });
    }
  }, 10000);
}

function cleanupAudioResources() {
  stopWatchdog();
  closeSocketSilently();
  resetStreamResume(null);
  pendingAudioChunks = [];

  for (const node of [mediaStreamSource, highpassNode, audioWorkletNode, sinkGainNode]) {
    try { node?.disconnect(); } catch { /* 已經斷開 */ }
  }
  if (audioWorkletNode) audioWorkletNode.port.onmessage = null;
  mediaStreamSource = highpassNode = audioWorkletNode = sinkGainNode = null;

  if (audioContext) {
    audioContext.close().catch(err => { log.error("AudioContext 關閉失敗", err); });
    audioContext = null;
  }

  if (globalStream) {
    globalStream.getTracks().forEach(track => track.stop());
    globalStream = null;
  }
}

/** 現在聽的是分頁的聲音嗎（斷句診斷的 src）。 */
let inputIsTab = false;

/**
 * 開左下角選定的麥克風；裝置不見了（拔掉、改名）就退回既定裝置。權限錯誤直接往上丟。
 * 回音消除・降噪維持開啟：這是麥克風輸入，跟 hamham 的分頁音訊不同。
 * AGC 關閉：主播沒講話時它會把增益拉高，把房間裡另一台電腦外放的留言朗讀（棒読み）
 * 放大到 Soniox 聽得清楚。關掉後遠處的聲音維持原本的小音量（v3.1.44，實測中）。
 * 分頁共用中（左下角的「タブの音声」按鈕）就拿共用的複製（見 tabAudio.js），前處理全關。
 */
const MIC_CONSTRAINTS = {
  autoGainControl:  false,
  echoCancellation: true,
  noiseSuppression: true,
  channelCount: 1,
};

async function openMicStream() {
  if (hasTabShare()) return cloneTabStream();
  const deviceId = getSelectedMicId();
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...MIC_CONSTRAINTS, deviceId: { exact: deviceId } },
        video: false
      });
    } catch (err) {
      if (err?.name !== 'OverconstrainedError' && err?.name !== 'NotFoundError') throw err;
      log.warn("選択したマイクが見つからないため、既定のマイクを使います");
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS, video: false });
}

/* 麥克風被拔掉、分頁的共用結束時：交給呼叫端停止。不自動換到別的麥克風——
   換過去的可能是房間裡的麥克風，字幕會開始翻譯不該翻的聲音。 */
function watchMicEnded(stream, sessionId) {
  inputIsTab = hasTabShare();
  stream.getAudioTracks()[0]?.addEventListener('ended', () => {
    if (sessionId !== session || stream !== globalStream) return;
    log.warn(inputIsTab ? "タブの共有が終了しました" : "マイクが切断されました");
    lifecycleHandlers.onInputEnded(inputIsTab ? 'tab' : 'mic');
  });
}

/**
 * 辨識中換麥克風（左下角選了別的）。只換音訊來源接到高通濾波器上，
 * AudioContext、worklet、Soniox 連線都不動，所以不會斷線也不會重新計費。
 * 一支麥克風都開不了才停止。
 */
export async function switchSonioxMic() {
  if (!isRunning || !audioContext || !highpassNode) return;
  const sessionId = session;

  let stream;
  try {
    stream = await openMicStream();
  } catch (err) {
    log.error("マイクを開き直せませんでした", err);
    if (sessionId !== session) return;
    notifyStatusChange("マイクが切断されました。接続を確認して、もう一度「開始」を押してください。");
    stopSoniox({ intentional: false, reason: 'mic-lost' });
    return;
  }
  if (sessionId !== session || !audioContext) {
    stream.getTracks().forEach(t => t.stop());
    return;
  }

  const oldSource = mediaStreamSource;
  const oldStream = globalStream;
  mediaStreamSource = audioContext.createMediaStreamSource(stream);
  mediaStreamSource.connect(highpassNode);
  globalStream = stream;
  watchMicEnded(stream, sessionId);
  // 換了音源，前面講話的未必是同一群人。
  resetSpeakerContext();

  try { oldSource?.disconnect(); } catch { /* 已經斷開 */ }
  oldStream?.getTracks().forEach(t => t.stop());
  log.info("マイクを切り替えました:", stream.getAudioTracks()[0]?.label);
}

// renderSizeHint 是 Chrome 153+ 才有的成員，萬一實作對數值另有限制而丟例外，逐級退回原本的行為。
function createAudioContext() {
  const attempts = [
    { sampleRate: 16000, renderSizeHint: RENDER_SIZE_HINT },
    { sampleRate: 16000 },
    { renderSizeHint: RENDER_SIZE_HINT },
    {},
  ];
  let lastError = null;
  for (const options of attempts) {
    try {
      return new AudioContext(options);
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

/**
 * 麥克風 → 90Hz 高通 → PCM worklet。worklet 的輸出接到音量 0 的 GainNode 再進 destination，
 * 讓整條路徑一定會被拉動（沒有接到 destination 的節點，瀏覽器可以不處理）。
 *
 * 音訊塊送不出去時（連線中、斷線重連中）先存起來，config 送出後補送。
 */
async function buildAudioPipeline(stream, sessionId) {
  audioContext = createAudioContext();
  if (audioContext.state === 'suspended') await audioContext.resume();
  await audioContext.audioWorklet.addModule(WORKLET_MODULE_URL);
  if (sessionId !== session) return;

  const sampleRate = audioContext.sampleRate;
  // renderQuantumSize 在 Chrome 153 之前是 undefined，當成預設的 128。
  const renderQuantum = Number(audioContext.renderQuantumSize) || 128;
  // buffer 對齊 render quantum 的整數倍；quantum 為 128 時就是原本的 256 對齊。
  const alignment = Math.max(256, renderQuantum);
  const bufferSize = Math.max(
    alignment,
    Math.round((sampleRate * PCM_TARGET_CHUNK_MS) / 1000 / alignment) * alignment,
  );

  mediaStreamSource = audioContext.createMediaStreamSource(stream);

  // 唯一的前處理：90Hz 高通，濾掉低頻隆隆聲與 DC offset。
  highpassNode = audioContext.createBiquadFilter();
  highpassNode.type = "highpass";
  highpassNode.frequency.value = 90;
  highpassNode.Q.value = 0.707;

  audioWorkletNode = new AudioWorkletNode(audioContext, WORKLET_PROCESSOR_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    processorOptions: { bufferSize }
  });
  audioWorkletNode.port.onmessage = (event) => {
    if (sessionId !== session) return;
    if (socket?.readyState === WebSocket.OPEN && isConfigured) {
      sendAudioChunk(socket, event.data);
    } else if (pendingAudioChunks.length < PENDING_CHUNK_LIMIT) {
      pendingAudioChunks.push(event.data);
    }
  };

  sinkGainNode = audioContext.createGain();
  sinkGainNode.gain.value = 0;

  mediaStreamSource.connect(highpassNode);
  highpassNode.connect(audioWorkletNode);
  audioWorkletNode.connect(sinkGainNode);
  sinkGainNode.connect(audioContext.destination);

  log.debug("Soniox 音訊路徑", { sampleRate, renderQuantum, bufferSize });
}

function buildConfig(sampleRate) {
  // sensitivity 暫時寫死，不看使用者的設定（滑桿和 localStorage 的值先留著不動）。
  // 2026-11-07～11-13 的後端紀錄（9260 段）：撞到 max delay 上限的只有 4%，
  // 大多是 Soniox 在 tail 約 600ms 就用語意判定講完，切出「ありがとう。｜ございます。」這種段。
  // 先試 -0.2，看 [SEGMENT] 的 tail、段長和撞上限比例怎麼變，再決定要不要調、要不要收掉滑桿。
  const endpoint = { ...getSonioxEndpointSettings(), sensitivity: FIXED_ENDPOINT_SENSITIVITY };
  sentEndpointSettings = endpoint;
  const langObj = sessionLangObj;

  const config = {
    model: SONIOX_MODEL,
    audio_format: "pcm_s16le",
    sample_rate: sampleRate,
    num_channels: 1,
    language_hints: langObj.deepgramCode === "en" ? ["en", "ja"] : [langObj.deepgramCode, "zh", "en"],
    language_hints_strict: true,
    enable_endpoint_detection: true,
    endpoint_latency_adjustment_level: endpoint.latencyLevel,
    endpoint_sensitivity: endpoint.sensitivity,
    max_endpoint_delay_ms: endpoint.maxDelayMs,
    // 斷線時可以接回同一條 stream（見 connectSocket）。
    enable_reconnect: true,
    // 每個 token 多帶一個 speaker 欄位，文字本身不變。目前只用在斷句診斷（見 buildSegmentDiag）。
    enable_speaker_diarization: true
  };

  // 實際送出的端點偵測值。這三項來自 localStorage，未必等於 config.js 的預設，
  // 因此把真正生效的數字留在紀錄裡，調參數時才不必猜。
  log.info("Soniox 設定", {
    latencyLevel: endpoint.latencyLevel,
    sensitivity: endpoint.sensitivity,
    maxDelayMs: endpoint.maxDelayMs,
    softSplit: SOFT_SPLIT_LENGTH
  });

  // 辨識詞調整（context）不依賴語系。若為空則不傳送。
  if (sonioxContextCache) config.context = sonioxContextCache;
  return config;
}

/**
 * 接上 Soniox。開始時與每次斷線後都走這裡；音訊路徑不動。
 *
 * 斷線後先試著接回原本的 stream（canResumeStream）：同一條 stream、同一份字幕，
 * 不必重送設定，臨時 token 過期或用過了也接得回去。接不回去（超過等待時間、被拒）
 * 才開一條新的 stream，這時 authInfo 省略就重新取臨時 token。
 */
async function connectSocket(sessionId, authInfo = null) {
  if (sessionId !== session) return;
  closeSocketSilently({ endStream: false });

  if (canResumeStream()) {
    resumeStream(sessionId);
    return;
  }
  if (streamResume.token) abandonStream("接回等待時間已過");

  const auth = authInfo ?? await fetchSonioxTemporaryToken();
  if (sessionId !== session) return;
  if (!auth?.value) {
    log.warn("重連時取得臨時 Token 失敗");
    scheduleReconnect(sessionId);
    return;
  }

  const ws = new WebSocket(SONIOX_WS_URL, ["soniox-api-key", auth.value]);
  socket = ws;
  const isCurrent = () => sessionId === session && socket === ws;

  ws.onopen = () => {
    if (!isCurrent()) return;
    try {
      resetStreamResume(auth.value);
      ws.send(JSON.stringify(buildConfig(audioContext?.sampleRate || 16000)));
      isConfigured = true;
      // 新 stream 的時間軸從 0 開始，音量紀錄也跟著重來（要在補送之前）。
      resetLevelTimeline(audioContext?.sampleRate || 16000);
      // 語者編號和時間軸都換了一套，舊的歷史對不上。接回同一條 stream 時不會走到這裡。
      resetSpeakerContext();
      notifyStatusChange("Soniox に接続しました。");

      // 連線前（與斷線期間）存下的音訊補送
      if (pendingAudioChunks.length > 0) {
        log.debug(`補送 ${pendingAudioChunks.length} 塊音訊`);
        for (const chunk of pendingAudioChunks) sendAudioChunk(ws, chunk);
        pendingAudioChunks = [];
      }
      startPing(ws, isCurrent);
    } catch (err) {
      log.error("送出設定失敗", err);
      notifyStatusChange("Soniox の設定送信に失敗しました。");
    }
  };

  attachSocketHandlers(ws, sessionId, isCurrent);
}

/**
 * 接回斷線前的 stream。新連線的第一則訊息必須是 reconnect，連 ping 都不能先送。
 * 伺服器回 reconnected 之後（見 handleResumed）才補送音訊。
 */
function resumeStream(sessionId) {
  const ws = new WebSocket(streamResume.url, ["soniox-api-key", streamResume.authKey]);
  socket = ws;
  const isCurrent = () => sessionId === session && socket === ws;

  ws.onopen = () => {
    if (!isCurrent()) return;
    ws.send(JSON.stringify({
      type: "reconnect",
      reconnect_token: streamResume.token,
      last_seq: streamResume.lastSeq,
    }));
  };

  // 這一次嘗試只給一段時間。沒等到 reconnected 就丟掉這條連線，用同一個 token 再試；
  // 沒到達伺服器的嘗試不會用掉 token。
  streamResume.attemptTimer = setTimeout(() => {
    streamResume.attemptTimer = null;
    if (!isCurrent() || isConfigured) return;
    log.warn("接回 stream 逾時，再試一次");
    dropConnection(sessionId);
  }, RESUME_ATTEMPT_TIMEOUT_MS);

  attachSocketHandlers(ws, sessionId, isCurrent);
}

/** 伺服器同意接回：換上新的 token，補送它沒收到的音訊和斷線期間存下的音訊。 */
function handleResumed(ws, received, isCurrent) {
  clearResumeAttemptTimer();
  if (typeof received.reconnect_token === "string") streamResume.token = received.reconnect_token;

  const lastRequest = Number(received.last_request) || 0;
  dropConfirmedRequests(lastRequest);
  // 補送的訊息在伺服器那邊會接著 last_request 編號。留著的訊息曾因 SENT_BUFFER_LIMIT
  // 被丟掉一段時兩邊會對不上，所以照伺服器的算法重新編號，下次接回才補得對。
  const resend = streamResume.sent.length;
  streamResume.sent.forEach((entry, i) => {
    entry.n = lastRequest + 1 + i;
    ws.send(entry.data);
  });
  streamResume.requestNo = lastRequest + resend;

  isConfigured = true;
  const waitedMs = streamResume.disconnectedAt ? Date.now() - streamResume.disconnectedAt : 0;
  streamResume.disconnectedAt = 0;
  retryCount = 0;

  const pending = pendingAudioChunks.length;
  for (const chunk of pendingAudioChunks) sendAudioChunk(ws, chunk);
  pendingAudioChunks = [];

  log.info("Soniox stream を接続し直しました", { 中断ms: waitedMs, 再送: resend, 補送: pending, last_seq: streamResume.lastSeq });
  notifyStatusChange("Soniox に接続しました。");
  startPing(ws, isCurrent);
}

/** onmessage / onclose / onerror 是新開的 stream 與接回的連線共用的。 */
function attachSocketHandlers(ws, sessionId, isCurrent) {
  ws.onmessage = (message) => {
    if (!isCurrent()) return;
    handleSocketMessage(ws, message, isCurrent);
  };

  ws.onclose = () => {
    if (!isCurrent()) return;
    handleConnectionLost(sessionId);
  };

  ws.onerror = (e) => {
    if (!isCurrent()) return;
    log.error("Socket 錯誤", e);
    notifyStatusChange("Soniox の接続エラーです。バックエンドまたはネットワークを確認してください。");
  };
}

/**
 * 連線層的訊息（reconnect、reconnected、pong、seq）在這裡處理，辨識結果再交給 handleSonioxMessage。
 */
function handleSocketMessage(ws, message, isCurrent) {
  if (typeof message.data !== "string") return;
  let received;
  try {
    received = JSON.parse(message.data);
  } catch (e) {
    log.error("解析訊息失敗", e);
    return;
  }

  switch (received.type) {
    case "reconnect":
      // 新 stream 的第一則訊息。有它才接得回去。
      streamResume.token = received.reconnect_token || null;
      streamResume.url = received.reconnect_url || null;
      return;
    case "reconnected":
      handleResumed(ws, received, isCurrent);
      return;
    case "pong":
      handlePong(received.id);
      return;
  }

  if (received.error_code || received.error_message) {
    // 錯誤之後這條 stream 不會再有結果（接回被拒也一樣）。斷線時改開新的 stream。
    clearStreamResumeToken();
  }

  if (typeof received.seq === "number") {
    // 接回後伺服器會重送 last_seq 之後的回應。保險起見，已經處理過的就跳過。
    if (received.seq <= streamResume.lastSeq) return;
    streamResume.lastSeq = received.seq;
  }

  handleSonioxMessage(received, globalOnTranscriptUpdate);
}

/**
 * 連線斷了（關閉、或 pong 遲遲不來）。接得回去就先不動字幕；
 * 接不回去時，斷線前還沒送出的部分當成一句送出（見 abandonStream）。
 */
function handleConnectionLost(sessionId) {
  socket = null;
  isConfigured = false;
  stopPing();
  clearResumeAttemptTimer();
  if (!streamResume.disconnectedAt) streamResume.disconnectedAt = Date.now();

  if (canResumeStream()) {
    log.warn("Soniox 斷線，準備接回原本的 stream...");
  } else {
    log.warn("Soniox 意外斷線，準備重連...");
    abandonStream("無法接回");
  }
  scheduleReconnect(sessionId);
}

/** 主動丟掉目前的連線（pong 逾時、接回逾時）。關閉碼不用 1000，那會把 stream 結束掉。 */
function dropConnection(sessionId) {
  closeSocketSilently({ endStream: false });
  handleConnectionLost(sessionId);
}

/**
 * 放棄斷線前的 stream，下一次連線會開新的。
 * 還沒送出的部分這條 stream 不會再有後續了，當成一句送出（暫定部分一起）。
 * 不送的話，新 stream 的第一則訊息會把暫定部分蓋掉，那半句就消失了。
 */
function abandonStream(reason) {
  if (streamResume.token) log.info("放棄接回 stream:", reason);
  clearStreamResumeToken();
  flushSentenceBuffer(globalOnTranscriptUpdate, "🔌 斷線前殘留", 'reconnect');
}

function scheduleReconnect(sessionId) {
  if (sessionId !== session) return;

  if (retryCount >= MAX_RETRIES) {
    notifyStatusChange("再接続に失敗しました。もう一度「開始」を押してください。");
    stopSoniox({ intentional: false, reason: 'retry-exhausted' });
    return;
  }

  retryCount++;
  notifyStatusChange(`接続が切断されました。再接続しています...`);
  clearReconnectTimer();
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSocket(sessionId);
  }, RETRY_DELAY_MS);
}

/** 辨識結果（已解析的 JSON）。連線層的訊息已在 handleSocketMessage 過濾掉。 */
function handleSonioxMessage(received, onTranscriptUpdate) {
  try {
    // 偵測錯誤回應
    if (received.error_code || received.error_message) {
      log.error("Soniox 錯誤", received);
      notifyStatusChange(`Soniox エラー: ${received.error_message || received.error_code}`);
      return;
    }

    const tokens = Array.isArray(received.tokens) ? received.tokens : [];
    if (tokens.length === 0) return;

    // 有結果回來，代表這條連線是活的：重連次數歸零。
    // 不歸零的話，配信中累計斷線 10 次就會放棄。
    // 不在 onopen 歸零：設定被拒時 server 會開了又立刻關，那樣會無限重連。
    retryCount = 0;

    let flushedByEndpoint = false;
    let newNonFinalText = "";
    let addedFinalThisRound = "";
    // 這則訊息是否已計入 finalMsgCount。endpoint 是在迴圈中途就地結算的，
    // 因此必須在加入 token 的當下計數，不能等迴圈跑完。
    let countedThisMessage = false;

    for (const token of tokens) {
      const tokenText = typeof token.text === "string" ? token.text : "";
      if (!tokenText) continue;

      // 處理特殊 token
      // 一則訊息可能夾帶多個 <end>（兩人同時說話、搭腔時很常見）。
      // 若只設旗標、等迴圈跑完才結算一次，後一句會被併進前一句，
      // 兩位講者的話因此擠成同一行字幕，也會被當成同一句送去翻譯；
      // 改成遇到就地結算。
      if (tokenText === ENDPOINT_TOKEN) {
        nonFinalizedText = newNonFinalText;
        newNonFinalText = "";
        flushSentenceBuffer(onTranscriptUpdate, "⚡ endpoint", 'endpoint');
        flushedByEndpoint = true;
        continue;
      }
      if (tokenText === FINISHED_TOKEN) {
        // 串流結束標記，忽略
        continue;
      }

      if (token.is_final) {
        // 診斷用。時間戳走的是音訊時間軸，不是封包抵達時間，因此不受網路抖動影響。
        // 沒帶時間戳的 token 就不記：寧可少一筆，也不要拿錯的時間去算間隔。
        if (typeof token.start_ms === "number" && typeof token.end_ms === "number") {
          finalTokens.push({
            atChar: finalizedText.length,
            startMs: token.start_ms,
            endMs: token.end_ms,
            spk: token.speaker ?? null
          });
        }
        // 語者投票用。時間戳缺了也要算，所以跟 finalTokens 分開記。
        segSpeakerTokens.push({
          atChar: finalizedText.length,
          len: contentLength(tokenText),
          spk: token.speaker ?? null
        });
        if (!countedThisMessage) {
          finalMsgCount++;
          countedThisMessage = true;
        }

        finalizedText += tokenText;
        addedFinalThisRound += tokenText;
      } else {
        newNonFinalText += tokenText;
      }
    }

    // 每則訊息都會取代 non-final 部分（Soniox 規格）。
    // 若上面已就地結算過，這裡放的是最後一個 <end> 之後的殘留。
    nonFinalizedText = newNonFinalText;

    const hasActivity = addedFinalThisRound.length > 0 || newNonFinalText.length > 0;
    if (hasActivity) lastSpeechTime = Date.now();

    // 切句完全交給 Soniox endpoint
    if (flushedByEndpoint) {
      // <end> 之後還有殘留的 interim（下一句已經開始講）就先顯示出來
      if (nonFinalizedText) emitInterim(onTranscriptUpdate);
      return;
    }

    // 長串發話的軟性斷句。細節見 flushBySoftSplit。
    flushBySoftSplit(onTranscriptUpdate);

    // 長度防呆：累積過長強制斷句 (Soniox 不送 endpoint 且找不到標點的極端情境)
    // 只看已確認的長度：暫定部分不會送出，算進去的話可能每則訊息都觸發卻送不出東西。
    if (finalizedText.length >= MAX_BUFFER_LENGTH) {
      flushSentenceBuffer(onTranscriptUpdate, "⚡ 最大長度強制斷", 'maxlen', { keepNonFinal: true });
      if (nonFinalizedText) emitInterim(onTranscriptUpdate);
      return;
    }

    // 一般的 interim 顯示
    emitInterim(onTranscriptUpdate);
  } catch (e) {
    log.error("處理辨識結果失敗", e);
  }
}

/**
 * 啟動 Soniox 語音辨識服務
 * 回傳 false 時呼叫端會改用 Web Speech API。
 */
export async function startSoniox(langId, onTranscriptUpdate, handlers = {}) {
  setLifecycleHandlers(handlers);
  globalOnTranscriptUpdate = onTranscriptUpdate;
  if (isRunning) return true;

  session += 1;
  const sessionId = session;

  notifyStatusChange('接続しています。しばらくお待ちください...');
  const langObj = getLang(langId);
  if (!langObj) {
    log.error("找不到語系定義:", langId);
    return false;
  }

  const authInfo = await fetchSonioxTemporaryToken();
  if (sessionId !== session) return false;
  if (!authInfo?.value) {
    notifyStatusChange("Soniox の一時トークンを取得できませんでした。Web Speech API に切り替えます...");
    return false;
  }

  await loadSonioxContext();
  if (sessionId !== session) return false;

  sessionLangObj = langObj;
  retryCount = 0;
  pendingAudioChunks = [];
  resetTranscriptBuffers();
  resetSpeakerContext();

  try {
    globalStream = await openMicStream();
    if (sessionId !== session) { cleanupAudioResources(); return false; }
    await buildAudioPipeline(globalStream, sessionId);
    if (sessionId !== session) { cleanupAudioResources(); return false; }
    watchMicEnded(globalStream, sessionId);
  } catch (error) {
    log.error("啟動失敗", error);
    stopSoniox({ intentional: false, reason: 'startup-error' });
    return false;
  }

  isRunning = true;
  lastSpeechTime = Date.now();
  startWatchdog(sessionId);
  connectSocket(sessionId, authInfo);
  return true;
}

export function stopSoniox(options = {}) {
  const intentional = options.intentional !== false;
  const reason = options.reason || (intentional ? 'manual-stop' : 'service-stop');

  // 先讓所有舊的回呼失效，下面的清理途中就不會有重連或音訊插進來。
  session += 1;

  const hadSession =
    isRunning ||
    !!socket ||
    !!globalStream ||
    !!audioContext ||
    !!mediaStreamSource ||
    !!audioWorkletNode;

  // 停止前 flush 殘留文字。跟 endpoint 走同一條路：軟性斷句送出過的前半部要留在字幕上，
  // 也要當成前文附上，不然停止的那一刻畫面會縮成只剩後半段。
  flushSentenceBuffer(globalOnTranscriptUpdate, "停止前殘留", 'stop');
  resetSpeakerContext();

  isRunning = false;
  retryCount = 0;
  clearReconnectTimer();
  resetTranscriptBuffers();
  lastSpeechTime = 0;
  globalOnTranscriptUpdate = null;
  sessionLangObj = null;

  cleanupAudioResources();

  log.info("Soniox 服務已停止");

  if (intentional) {
    notifyStatusChange('');
  }

  if (hadSession) {
    notifyStopped(reason, intentional);
  }
}
// #endregion
