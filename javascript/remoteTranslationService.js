/**
 * @file remoteTranslationService.js
 * @description 遠端翻譯通訊模組。以 POST 方式發送翻譯請求至自訂伺服器 (serviceType 'link')。
 * 此檔用途為發送雲端請求，需搭配後端程式碼使用。
 */

import { createLogger } from './logger.js';

const log = createLogger('RemoteTranslation');

// #region [工具函式]

/**
 * 具備超時中斷功能的 fetch 封裝
 * @async
 * @param {string|URL} input - 請求目標
 * @param {RequestInit} init - 請求設定
 * @param {number} ms - 超時毫秒數 (預設 10000ms)
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(input, init = {}, ms = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(input, { ...init, signal: ctrl.signal });
    return res;
  } finally {
    clearTimeout(t);
  }
}
// #endregion

// #region [POST 請求核心邏輯]

// 遇到 429 只重試一次。
//
// 不重試第二次是因為字幕講求即時，太晚出現的字幕不如不要出現。
const RETRY_DELAY_MS = 150;

async function postWithRetryOn429(url, headers, payload) {
  const send = () => fetchWithTimeout(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  }, 10000);

  const response = await send();
  if (response.status !== 429) return response;

  log.warn('遭到節流，稍後重送一次', { sequenceId: payload.sequenceId });
  await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
  return send();
}

/**
 * 發送標準 POST 翻譯請求 (適用於自架後端或 API 轉接層)
 * @async
 * @param {string} text - 待翻譯文字
 * @param {Array<string>} targetLangs - 目標語言代碼陣列
 * @param {string} sourceLang - 來源語言代碼
 * @param {string} serviceUrl - 服務網址 (可含 key://url 形式，API Key 會自動解析)
 * @param {number} sequenceId - 請求序號
 * @param {string|null} previousText - 上文脈絡 (Context)
 * @param {Object|null} diag - 斷句時序診斷。後端只拿它寫紀錄，不會進入提示詞。
 * @param {Object|null} contextInfo - 最近幾句的前文 {contextLines, speaker}。後端 1.0.44 起才看得懂，舊後端會忽略。
 * @returns {Promise<Object|null>} 翻譯結果物件
 */
async function sendTranslation(text, targetLangs, sourceLang, serviceUrl, sequenceId, previousText = null, diag = null, contextInfo = null) {
  if (!text || text.trim() === '' || text.trim() === 'っ' || text.trim() === 'っ。') {
    log.debug('無效文字，跳過翻譯:', text);
    return null;
  }

  if (!serviceUrl) throw new Error('Service URL is empty.');

  let finalUrl = serviceUrl.trim();
  let serviceKey = '';

  /* 技術備註：解析自訂協議格式 (如 key://url)，自動提取 API Key 並存入 localStorage */
  const protocolMatch = finalUrl.match(/^([a-zA-Z0-9-]+):\/\/(.+)$/);
  if (protocolMatch) {
    const scheme = protocolMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      serviceKey = protocolMatch[1];
      finalUrl = protocolMatch[2];
      localStorage.setItem('api-key-value', serviceKey);
    }
  }

  if (!finalUrl.startsWith('http://') && !finalUrl.startsWith('https://')) {
    const isLocal = finalUrl.includes('localhost') || finalUrl.includes('127.0.0.1');
    finalUrl = `${isLocal ? 'http' : 'https'}://${finalUrl}`;
  }

  if (!finalUrl.endsWith('/translate')) {
    finalUrl = finalUrl.replace(/\/+$/, '') + '/translate';
  }

  /* 安全性檢查：確保符合標準 URL 格式 */
  if (!/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?\/translate$/.test(finalUrl)) {
    throw new Error(`Invalid URL format: ${finalUrl}`);
  }

  const headers = { 'Content-Type': 'application/json' };
  if (serviceKey) headers['X-API-Key'] = serviceKey;

  // diag 是純觀測資料。後端以具名解構取出 text／targetLangs／previousText，
  // 因此這個欄位在提示詞的路徑上根本不存在——不計 token，也不影響翻譯結果。
  // 沒有診斷資料時整個欄位省略、不送 null，後端用「有沒有這個鍵」判斷就好。
  const payload = {
    text,
    targetLangs,
    sourceLang,
    sequenceId,
    previousText: previousText || null,
    ...(contextInfo?.contextLines?.length
      ? { contextLines: contextInfo.contextLines, speaker: contextInfo.speaker ?? null }
      : {}),
    ...(diag ? { diag } : {})
  };

  const response = await postWithRetryOn429(finalUrl, headers, payload);

  if (!response.ok) {
    throw new Error(`翻譯請求失敗: ${response.status} - ${await response.text()}`);
  }

  return await response.json();
}
// #endregion

// #region [路由與分流入口]

/**
 * 將翻譯請求分配至對應的伺服器處理器
 * @async
 * @param {string} text - 待翻譯文字
 * @param {Array<string>} targetLangs - 目標語言
 * @param {string} sourceLang  - 來源語言
 * @param {string} serviceUrl  - 翻譯服務網址
 * @param {string} serviceType - 翻譯服務類型
 * @param {number} sequenceId  - 序號
 * @param {string|null} previousText - 上文
 * @param {Object|null} diag - 斷句時序診斷
 * @param {Object|null} contextInfo - 最近幾句的前文
 * @returns {Promise<Object>}
 */
async function processTranslationUrl(text, targetLangs, sourceLang, serviceUrl, serviceType, sequenceId, previousText = null, diag = null, contextInfo = null) {
  if (!serviceUrl) {
    log.error('URL 為空');
    throw new Error('有効な翻訳サービスの URL を入力してください。');
  }

  if (serviceType === 'link') {
    return await sendTranslation(text, targetLangs, sourceLang, serviceUrl, sequenceId, previousText, diag, contextInfo);
  } else {
    log.error('無效的服務類型:', serviceType);
    throw new Error('無效的服務類型');
  }
}
// #endregion

export { sendTranslation, processTranslationUrl };