/**
 * 구글 시트(Google Apps Script 웹 앱) 연동 및 로컬 히스토리 관리
 */
import { DEFAULT_GOOGLE_SHEETS_URL } from './config.js';

const STORAGE_KEYS = {
  SHEETS_URL: 'electro3_sheets_url',
  AUTO_SAVE: 'electro3_auto_save',
  HISTORY: 'electro3_history_v1',
};

export function getSheetsConfig() {
  const savedUrl = (localStorage.getItem(STORAGE_KEYS.SHEETS_URL) || '').trim();
  const url = savedUrl || DEFAULT_GOOGLE_SHEETS_URL;
  const autoSaveRaw = localStorage.getItem(STORAGE_KEYS.AUTO_SAVE);
  // 기본값: 검사 완료(성공/오류 모두) 시 자동으로 구글 시트 저장
  const autoSave = autoSaveRaw === null ? true : autoSaveRaw === 'true';
  return { url: url.trim(), autoSave };
}

export function saveSheetsConfig({ url, autoSave }) {
  localStorage.setItem(STORAGE_KEYS.SHEETS_URL, (url || '').trim());
  localStorage.setItem(STORAGE_KEYS.AUTO_SAVE, autoSave ? 'true' : 'false');
}

export function formatKstTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/**
 * Google Apps Script 웹 앱으로 측정 결과 전송
 * - text/plain 헤더를 사용하여 CORS preflight를 회피합니다.
 */
export async function sendToGoogleSheets(url, payload) {
  const cleanUrl = (url || '').trim();
  if (!cleanUrl) {
    throw new Error('구글 시트 연동 URL이 설정되지 않았습니다. 우측 상단 [설정]에서 Apps Script URL을 입력해 주세요.');
  }

  try {
    const resp = await fetch(cleanUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
    });

    if (resp.ok) {
      const json = await resp.json().catch(() => ({ status: 'ok' }));
      if (json.status === 'error') {
        throw new Error(json.message || '구글 시트 기록 중 오류가 발생했습니다.');
      }
      return { ok: true, row: json.row ?? null, mode: 'cors' };
    }
    throw new Error(`HTTP ${resp.status}`);
  } catch (err) {
    // 일부 모바일 브라우저/리다이렉트 환경에서 CORS 응답 읽기 실패 시 no-cors 폴백
    if (err instanceof TypeError) {
      await fetch(cleanUrl, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
      });
      return { ok: true, row: null, mode: 'no-cors' };
    }
    throw err;
  }
}

export async function testGoogleSheetsConnection(url) {
  const cleanUrl = (url || '').trim();
  if (!cleanUrl) throw new Error('URL을 입력해 주세요.');
  const resp = await fetch(cleanUrl, { method: 'GET' });
  if (!resp.ok) throw new Error(`연결 실패 (HTTP ${resp.status})`);
  const data = await resp.json().catch(() => ({}));
  return data;
}

// -----------------------------------------------------------------------------
// 로컬 히스토리 (오프라인 백업 & CSV 내보내기)
// -----------------------------------------------------------------------------
export function loadHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.HISTORY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function appendHistory(entry) {
  const list = loadHistory();
  list.unshift(entry);
  const trimmed = list.slice(0, 50);
  localStorage.setItem(STORAGE_KEYS.HISTORY, JSON.stringify(trimmed));
  return trimmed;
}

export function clearHistory() {
  localStorage.removeItem(STORAGE_KEYS.HISTORY);
}

export function exportHistoryToCsv(history) {
  const headers = [
    '측정일시',
    '샘플ID',
    '결과상태',
    '오류코드',
    '오류원인',
    'Ca_레벨',
    'Ca_판정값',
    'Ca_농도',
    'Na_레벨',
    'Na_판정값',
    'Na_농도',
    'Cl_레벨',
    'Cl_판정값',
    'Cl_농도',
    '메모',
    '시트저장',
  ];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = history.map((item) => {
    const ca = item.results?.calcium || {};
    const na = item.results?.sodium || {};
    const cl = item.results?.chloride || {};
    return [
      item.timestamp,
      item.sampleId || '',
      item.status || (item.errorCode ? 'FAIL' : 'PASS'),
      item.errorCode || '',
      item.errorReason || '',
      ca.level ?? '',
      ca.grade || '',
      ca.concentration || '',
      na.level ?? '',
      na.grade || '',
      na.concentration || '',
      cl.level ?? '',
      cl.grade || '',
      cl.concentration || '',
      item.memo || '',
      item.synced ? '완료' : '미저장',
    ]
      .map(esc)
      .join(',');
  });
  return '\uFEFF' + [headers.map(esc).join(','), ...rows].join('\r\n');
}
