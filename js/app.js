/**
 * Cym-Electro3 전해질 3항목(Ca, Na, Cl) 소변검사 웹앱 메인 컨트롤러
 * - 브라우저 내장 OpenCV.js + jsQR 로 서버 없이 100% 로컬 분석
 * - 사다리꼴 가이드 전체화면 카메라 촬영 지원
 * - 검사 완료 시 정상 결과 및 오류 원인 무음 자동 구글 시트 저장
 * - 새로고침 시 마지막 검사 결과 화면 그대로 복원
 */
import { CATEGORIES, ERROR_MESSAGES } from './config.js?v=20261224e';
import { detectBlackBox } from './black_box.js?v=20261224e';
import { analyzeStrip } from './strip.js?v=20261224e';
import { parseTrainingCsv, estimateLevels } from './estimate.js?v=20261224e';
import {
  getSheetsConfig,
  saveSheetsConfig,
  formatKstTimestamp,
  sendToGoogleSheets,
  testGoogleSheetsConnection,
  loadHistory,
  appendHistory,
} from './sheets.js?v=20261224e';

const DISPLAY_ORDER = ['calcium', 'sodium', 'chloride'];
const MAX_INPUT_DIM = 2400; // 초대형 모바일 사진 OOM 방지 (일반 사진은 원본 유지)
const LAST_SCREEN_KEY = 'electro3_last_screen_v1';

const state = {
  ready: false,
  cv: null,
  templateGray: null,
  trainingData: null,
  currentRecord: null,
  currentScreen: null,
  cameraStream: null,
  capturing: false,
  waitTimerRaf: null,
  waitTimerAutoTimeout: null,
  waitTimerActive: false,
};

const $ = (id) => document.getElementById(id);

function setEngineStatus(text, ready = false, isError = false) {
  const badge = $('engineStatus');
  badge.textContent = text;
  badge.className = `status-pill ${ready ? 'ready' : isError ? 'error' : 'loading'}`;
  $('cameraBtn').disabled = !ready;
  $('galleryBtn').disabled = !ready;
}

function showToast(message, type = 'info') {
  const toast = $('toast');
  toast.textContent = message;
  toast.className = `toast show ${type}`;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    toast.className = 'toast';
  }, 3200);
}

function matBgrToDataUrl(cv, bgrMat, quality = 0.88, maxDim = 0) {
  const rgba = new cv.Mat();
  try {
    cv.cvtColor(bgrMat, rgba, cv.COLOR_BGR2RGBA);
    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = rgba.cols;
    srcCanvas.height = rgba.rows;
    const srcCtx = srcCanvas.getContext('2d');
    const imgData = new ImageData(new Uint8ClampedArray(rgba.data), rgba.cols, rgba.rows);
    srcCtx.putImageData(imgData, 0, 0);

    if (maxDim && Math.max(rgba.cols, rgba.rows) > maxDim) {
      const scale = maxDim / Math.max(rgba.cols, rgba.rows);
      const dstCanvas = document.createElement('canvas');
      dstCanvas.width = Math.round(rgba.cols * scale);
      dstCanvas.height = Math.round(rgba.rows * scale);
      dstCanvas.getContext('2d').drawImage(srcCanvas, 0, 0, dstCanvas.width, dstCanvas.height);
      return dstCanvas.toDataURL('image/jpeg', quality);
    }

    return srcCanvas.toDataURL('image/jpeg', quality);
  } finally {
    rgba.delete();
  }
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`이미지 로드 실패: ${src}`));
    img.src = src;
  });
}

function imageToBgrMat(cv, img, maxDim = MAX_INPUT_DIM) {
  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;

  if (maxDim && Math.max(w, h) > maxDim) {
    const scale = maxDim / Math.max(w, h);
    w = Math.round(w * scale);
    h = Math.round(h * scale);
  }

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);

  const imgData = ctx.getImageData(0, 0, w, h);
  const rgba = cv.matFromImageData(imgData);
  const bgr = new cv.Mat();
  try {
    cv.cvtColor(rgba, bgr, cv.COLOR_RGBA2BGR);
    return bgr;
  } finally {
    rgba.delete();
  }
}

function waitForOpenCv() {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('OpenCV.js 로딩 시간 초과 (네트워크 상태를 확인해 주세요)')),
      60000
    );
    let settled = false;

    const finish = (cvObj) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      // 중요: OpenCV.js 4.8의 Module 객체는 초기화 완료 후에도 .then 메서드를 유지하므로
      // resolve(cvObj)로 직접 넘기면 JS Promise 언래핑 무한 루프(페이지 멈춤)가 발생합니다.
      // state.cv에 직접 보관하고 원시값(true)만 resolve 합니다.
      state.cv = cvObj;
      resolve(true);
    };

    const check = () => {
      if (settled) return;
      const raw = window.cv;
      if (!raw) {
        setTimeout(check, 100);
        return;
      }

      if (typeof raw.Mat === 'function') {
        finish(raw);
        return;
      }

      if (raw instanceof Promise) {
        raw.then((resolvedCv) => finish(resolvedCv)).catch(reject);
        return;
      }

      const prev = raw.onRuntimeInitialized;
      raw.onRuntimeInitialized = () => {
        if (typeof prev === 'function') prev();
        finish(raw);
      };

      const poll = () => {
        if (settled) return;
        if (typeof raw.Mat === 'function') {
          finish(raw);
        } else {
          setTimeout(poll, 100);
        }
      };
      setTimeout(poll, 100);
    };

    check();
  });
}

async function initEngine() {
  try {
    setEngineStatus('분석 엔진(OpenCV) 로딩 중...');
    await waitForOpenCv();
    const cv = state.cv;

    setEngineStatus('템플릿 및 학습 데이터 로딩 중...');
    const [templateImg, csvResp] = await Promise.all([
      loadImageElement('./assets/roi_template.jpg'),
      fetch('./assets/220620_SU_training_data.csv'),
    ]);

    if (!csvResp.ok) {
      throw new Error(`학습 데이터 CSV 로드 실패 (HTTP ${csvResp.status})`);
    }
    const csvText = await csvResp.text();
    state.trainingData = parseTrainingCsv(csvText);

    const tmplBgr = imageToBgrMat(cv, templateImg, 0);
    const tmplGray = new cv.Mat();
    cv.cvtColor(tmplBgr, tmplGray, cv.COLOR_BGR2GRAY);
    tmplBgr.delete();
    state.templateGray = tmplGray;

    state.ready = true;
    setEngineStatus('분석 준비 완료 (로컬 내장 엔진 · v27b)', true);
  } catch (err) {
    console.error(err);
    setEngineStatus('엔진 초기화 실패', false, true);
    showToast(err.message || '엔진 로딩 실패', 'error');
  }
}

/**
 * 전체 3항목 분석 파이프라인 실행 (BlackBox -> Strip -> Estimate)
 */
export function runPipelineOnImage(img) {
  const { cv, templateGray, trainingData } = state;
  if (!state.ready || !cv) {
    return { success: false, error: 'UNKNOWN', message: '분석 엔진이 아직 준비되지 않았습니다.' };
  }

  const inputBgr = imageToBgrMat(cv, img, MAX_INPUT_DIM);
  let bboxRes = null;
  let maskMat = null;

  try {
    bboxRes = detectBlackBox(cv, window.jsQR, inputBgr, templateGray, 0.01);
    if (!bboxRes.success) {
      return { success: false, error: bboxRes.error || 'QR_BBOX', detail: bboxRes.detail || '' };
    }

    const stripRes = analyzeStrip(cv, bboxRes.bbox, bboxRes.roi);
    if (!stripRes.success) {
      return { success: false, error: stripRes.error || 'STRIP' };
    }

    const estRes = estimateLevels(
      cv,
      stripRes.colors,
      stripRes.outFloat,
      stripRes.outH,
      stripRes.outW,
      stripRes.masks,
      trainingData,
      CATEGORIES
    );

    if (!estRes.success) {
      return { success: false, error: estRes.error || 'REF', detail: estRes.detail || '' };
    }

    maskMat = estRes.maskMat;
    // 새로고침 복원을 위해 localStorage에 무리 없이 들어가도록 적정 크기/품질로 인코딩
    const maskDataUrl = matBgrToDataUrl(cv, maskMat, 0.88, 1200);
    const cropDataUrl = matBgrToDataUrl(cv, bboxRes.crop, 0.82, 1000);

    return {
      success: true,
      qr: bboxRes.qr,
      levels: estRes.levels,
      results: estRes.results,
      colors: estRes.colors,
      knnDist: estRes.knnDist,
      maskDataUrl,
      cropDataUrl,
    };
  } catch (err) {
    console.error(err);
    return { success: false, error: 'UNKNOWN', message: String(err) };
  } finally {
    inputBgr.delete();
    if (bboxRes?.roi) bboxRes.roi.delete();
    if (bboxRes?.bbox) bboxRes.bbox.delete();
    if (bboxRes?.crop) bboxRes.crop.delete();
    if (maskMat) maskMat.delete();
  }
}

function renderResultCards(results) {
  const container = $('resultCards');
  container.innerHTML = '';

  for (const cat of DISPLAY_ORDER) {
    const item = results[cat];
    if (!item) continue;

    const r = Math.round(item.rgb.R);
    const g = Math.round(item.rgb.G);
    const b = Math.round(item.rgb.B);

    const card = document.createElement('div');
    card.className = `result-card severity-${item.severity}`;
    card.innerHTML = `
      <div class="card-left">
        <div class="swatch" style="background: rgb(${r}, ${g}, ${b});" title="보정 RGB(${r}, ${g}, ${b})"></div>
        <div class="item-titles">
          <div class="item-name">
            <span class="symbol">${item.symbol}</span>
            <span>${item.nameKo}</span>
            <span class="en">${item.nameEn}</span>
          </div>
          <div class="item-rgb">RGB (${r}, ${g}, ${b}) · 정상 ${item.normalRange || '-'}</div>
        </div>
      </div>
      <div class="card-right">
        <span class="grade-badge severity-${item.severity}">${item.grade}</span>
        <div class="conc-value">${item.representativeConc || item.concentration}</div>
        <div class="level-tag">${item.range ? `${item.range} · ` : ''}레벨 ${item.level}</div>
      </div>
    `;
    container.appendChild(card);
  }
}

function setActivePreviewTab(target) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === target);
  });
  $('maskPreviewWrap').classList.toggle('hidden', target !== 'mask');
  $('cropPreviewWrap').classList.toggle('hidden', target !== 'crop');

  if (state.currentScreen && state.currentScreen.type === 'result') {
    state.currentScreen.activeTab = target;
    persistLastScreen(state.currentScreen);
  }
}

// =============================================================================
// 새로고침 시 마지막 검사 화면 그대로 유지 (localStorage 저장/복원)
// =============================================================================
function persistLastScreen(screenData) {
  state.currentScreen = screenData;
  try {
    localStorage.setItem(LAST_SCREEN_KEY, JSON.stringify(screenData));
  } catch {
    // 용량 초과 시 크롭 이미지를 제외하고 결과 카드 + 마스크 이미지라도 유지
    try {
      const lite = { ...screenData, cropDataUrl: '' };
      localStorage.setItem(LAST_SCREEN_KEY, JSON.stringify(lite));
    } catch {
      try {
        const minimal = { ...screenData, cropDataUrl: '', maskDataUrl: '' };
        localStorage.setItem(LAST_SCREEN_KEY, JSON.stringify(minimal));
      } catch {
        // 저장 불가 환경 무시
      }
    }
  }
}

function renderResultScreen(screenData) {
  const { record, maskDataUrl, cropDataUrl, activeTab = 'mask' } = screenData;
  state.currentRecord = record;

  if (record.sampleId !== undefined) $('sampleIdInput').value = record.sampleId || '';
  if (record.memo !== undefined) $('memoInput').value = record.memo || '';

  $('errorSection').classList.add('hidden');
  $('resultTime').textContent = record.timestamp || '';
  renderResultCards(record.results || {});

  if (maskDataUrl) {
    $('maskPreview').src = maskDataUrl;
    $('downloadMaskBtn').href = maskDataUrl;
    $('downloadMaskBtn').download = `electro3_mask_${(record.timestamp || '').replace(/[: ]/g, '_')}.jpg`;
    $('downloadMaskBtn').classList.remove('hidden');
  } else {
    $('downloadMaskBtn').classList.add('hidden');
  }

  if (cropDataUrl) {
    $('cropPreview').src = cropDataUrl;
  }

  setActivePreviewTab(activeTab);
  $('resultSection').classList.remove('hidden');

  // 자동 저장 완료 문구는 표시하지 않고, 미저장 상태(수동 모드/전송 실패)일 때만 버튼 표시
  const sheetsCfg = getSheetsConfig();
  const btn = $('saveSheetsBtn');
  if (record.synced || (sheetsCfg.autoSave && sheetsCfg.url)) {
    btn.classList.add('hidden');
  } else {
    btn.classList.remove('hidden');
    btn.disabled = false;
    btn.textContent = '구글 시트에 저장';
  }
}

function renderErrorScreen(screenData) {
  const { record, errorCode, errorReason, userMemo } = screenData;
  state.currentRecord = record;

  if (record.sampleId !== undefined) $('sampleIdInput').value = record.sampleId || '';
  if (userMemo !== undefined) $('memoInput').value = userMemo || '';

  $('resultSection').classList.add('hidden');
  $('errorCode').textContent = `오류 코드: ${errorCode || 'UNKNOWN'}`;
  $('errorText').textContent = errorReason || ERROR_MESSAGES.UNKNOWN;
  $('errorSyncBadge').classList.add('hidden');
  $('errorSection').classList.remove('hidden');
}

function restoreLastScreen() {
  try {
    const raw = localStorage.getItem(LAST_SCREEN_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved || !saved.type) return;
    state.currentScreen = saved;
    if (saved.type === 'result' && saved.record) {
      renderResultScreen(saved);
    }
  } catch (err) {
    console.warn('이전 결과 화면 복원 실패:', err);
  }
}

function upsertHistoryRecord(record) {
  const history = loadHistory();
  const idx = history.findIndex((h) => h.timestamp === record.timestamp);
  if (idx >= 0) {
    history[idx] = record;
    localStorage.setItem('electro3_history_v1', JSON.stringify(history));
  } else {
    appendHistory(record);
  }
}

async function autoSyncErrorRecord(errorRecord) {
  const badge = $('errorSyncBadge');
  const { url, autoSave } = getSheetsConfig();

  upsertHistoryRecord(errorRecord);

  if (!autoSave || !url) {
    badge.classList.add('hidden');
    return;
  }

  try {
    await sendToGoogleSheets(url, errorRecord);
    errorRecord.synced = true;
    upsertHistoryRecord(errorRecord);
    if (state.currentScreen && state.currentScreen.type === 'error') {
      state.currentScreen.record = errorRecord;
      persistLastScreen(state.currentScreen);
    }
    // 자동 저장 성공 시 별도 '저장 완료' 문구/토스트 표시하지 않음
    badge.classList.add('hidden');
  } catch (err) {
    console.error(err);
    badge.className = 'sync-pill error';
    badge.textContent = '시트 저장 실패';
    badge.classList.remove('hidden');
  }
}

async function analyzeImageElement(img) {
  $('errorSection').classList.add('hidden');
  $('resultSection').classList.add('hidden');
  $('loadingOverlay').classList.remove('hidden');

  const timestamp = formatKstTimestamp();
  const sampleId = $('sampleIdInput').value.trim();
  const userMemo = $('memoInput').value.trim();

  try {
    // UI 로딩 오버레이가 먼저 그려지도록 한 프레임 양보
    await new Promise((r) => setTimeout(r, 60));
    const output = runPipelineOnImage(img);

    if (!output.success) {
      const errorCode = output.error || 'UNKNOWN';
      const baseReason = ERROR_MESSAGES[errorCode] || output.message || ERROR_MESSAGES.UNKNOWN;
      const errorReason = output.detail ? `${baseReason} (${output.detail})` : baseReason;
      const combinedMemo = userMemo
        ? `${userMemo} | [오류:${errorCode}] ${errorReason}`
        : `[오류:${errorCode}] ${errorReason}`;

      const errorRecord = {
        timestamp,
        sampleId,
        memo: combinedMemo,
        status: 'FAIL',
        errorCode,
        errorReason,
        results: {},
        synced: false,
      };

      const screenData = {
        type: 'error',
        errorCode,
        errorReason,
        userMemo,
        record: errorRecord,
      };
      state.currentScreen = screenData;
      renderErrorScreen(screenData);

      await autoSyncErrorRecord(errorRecord);
      return;
    }

    const record = {
      timestamp,
      sampleId,
      memo: userMemo,
      status: 'PASS',
      errorCode: '',
      errorReason: '',
      qr: output.qr,
      levels: output.levels,
      results: output.results,
      synced: false,
    };

    const screenData = {
      type: 'result',
      record,
      maskDataUrl: output.maskDataUrl,
      cropDataUrl: output.cropDataUrl,
      activeTab: 'mask',
    };
    persistLastScreen(screenData);
    renderResultScreen(screenData);

    // 검사 완료 즉시 구글 시트 무음 자동 저장
    const sheetsCfg = getSheetsConfig();
    if (sheetsCfg.autoSave && sheetsCfg.url) {
      await handleSaveToSheets(true);
    } else {
      upsertHistoryRecord(record);
    }
  } catch (err) {
    console.error(err);
    const errorReason = err.message || ERROR_MESSAGES.UNKNOWN;
    const errorRecord = {
      timestamp,
      sampleId,
      memo: userMemo ? `${userMemo} | [오류:UNKNOWN] ${errorReason}` : `[오류:UNKNOWN] ${errorReason}`,
      status: 'FAIL',
      errorCode: 'UNKNOWN',
      errorReason,
      results: {},
      synced: false,
    };
    const screenData = {
      type: 'error',
      errorCode: 'UNKNOWN',
      errorReason,
      userMemo,
      record: errorRecord,
    };
    state.currentScreen = screenData;
    renderErrorScreen(screenData);
    await autoSyncErrorRecord(errorRecord);
  } finally {
    $('loadingOverlay').classList.add('hidden');
  }
}

async function handleFileSelected(file) {
  if (!file) return;
  if (!state.ready) {
    showToast('엔진이 아직 로딩 중입니다. 잠시만 기다려 주세요.', 'error');
    return;
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(objectUrl);
    await analyzeImageElement(img);
  } finally {
    URL.revokeObjectURL(objectUrl);
    $('cameraInput').value = '';
    $('galleryInput').value = '';
  }
}

async function handleSaveToSheets(isAuto = false) {
  const record = state.currentRecord;
  if (!record) return;

  record.sampleId = $('sampleIdInput').value.trim();
  if (record.status !== 'FAIL') {
    record.memo = $('memoInput').value.trim();
  }

  const { url } = getSheetsConfig();
  if (!url) {
    if (!isAuto) {
      showToast('먼저 우측 상단 [설정]에서 구글 시트 웹 앱 URL을 입력해 주세요.', 'error');
      openSettingsModal();
    }
    return;
  }

  const btn = $('saveSheetsBtn');
  if (!isAuto) {
    btn.classList.remove('hidden');
    btn.disabled = true;
    btn.textContent = '구글 시트에 저장 중...';
  }

  try {
    await sendToGoogleSheets(url, record);
    record.synced = true;
    upsertHistoryRecord(record);

    if (state.currentScreen && state.currentScreen.type === 'result') {
      state.currentScreen.record = record;
      persistLastScreen(state.currentScreen);
    }

    if (isAuto) {
      // 자동 저장 완료 시 '구글시트 자동저장완료 (N행)' 문구 및 토스트 미표시
      btn.classList.add('hidden');
    } else {
      btn.classList.add('hidden');
      showToast('구글 시트에 저장되었습니다.', 'success');
    }
  } catch (err) {
    console.error(err);
    upsertHistoryRecord(record);
    btn.classList.remove('hidden');
    btn.disabled = false;
    btn.textContent = '구글 시트에 저장 재시도';
    showToast(err.message || '구글 시트 저장 실패', 'error');
  }
}

// =============================================================================
// 60초 반응 대기 원형 카운트다운 타이머 (촬영 전 단계)
// =============================================================================
const WAIT_DURATION_SEC = 60;
const TIMER_RING_RADIUS = 96;
const TIMER_RING_CIRCUMFERENCE = 2 * Math.PI * TIMER_RING_RADIUS;

function stopWaitTimer() {
  state.waitTimerActive = false;
  if (state.waitTimerRaf) {
    cancelAnimationFrame(state.waitTimerRaf);
    state.waitTimerRaf = null;
  }
  if (state.waitTimerAutoTimeout) {
    clearTimeout(state.waitTimerAutoTimeout);
    state.waitTimerAutoTimeout = null;
  }
}

function closeWaitTimer() {
  stopWaitTimer();
  const modal = $('waitTimerModal');
  if (modal) modal.classList.add('hidden');
  document.body.style.overflow = '';
}

function updateTimerVisual(remainingMs) {
  const totalMs = WAIT_DURATION_SEC * 1000;
  const clampedMs = Math.max(0, Math.min(totalMs, remainingMs));
  const elapsedMs = totalMs - clampedMs;
  // 0~0.999s -> 60, 1.0~1.999s -> 59, ..., 59.0~59.999s -> 1, 60.0s -> 0
  const displaySec = clampedMs <= 0 ? 0 : Math.max(0, WAIT_DURATION_SEC - Math.floor(elapsedMs / 1000));

  const secEl = $('timerSecondsText');
  if (secEl) secEl.textContent = String(displaySec);

  const circle = $('timerProgressCircle');
  if (circle) {
    circle.style.strokeDasharray = `${TIMER_RING_CIRCUMFERENCE}`;
    // 60초 시작 시 전체 원(offset=0), 시간이 줄어들수록 시계방향으로 원이 조금씩 줄어들고 0초에 완전히 사라짐
    const fractionGone = elapsedMs / totalMs;
    const offset = TIMER_RING_CIRCUMFERENCE * fractionGone;
    circle.style.strokeDashoffset = `${offset}`;
    circle.style.opacity = clampedMs <= 0 ? '0' : '1';
  }
}

function openWaitTimer() {
  if (!state.ready) {
    showToast('엔진이 아직 로딩 중입니다. 잠시만 기다려 주세요.', 'error');
    return;
  }

  stopWaitTimer();
  const modal = $('waitTimerModal');
  const actionBtn = $('timerActionBtn');
  if (!modal) {
    openLiveCamera();
    return;
  }

  if (actionBtn) {
    actionBtn.disabled = true;
    actionBtn.classList.remove('ready-shoot');
    actionBtn.textContent = '60초 반응 대기 중';
  }

  updateTimerVisual(WAIT_DURATION_SEC * 1000);
  modal.classList.remove('hidden');
  document.body.style.overflow = 'hidden';

  state.waitTimerActive = true;
  const startTime = performance.now();
  const totalMs = WAIT_DURATION_SEC * 1000;

  const tick = (now) => {
    if (!state.waitTimerActive) return;
    const elapsed = now - startTime;
    const remaining = Math.max(0, totalMs - elapsed);
    updateTimerVisual(remaining);

    if (remaining <= 0) {
      stopWaitTimer();
      if (actionBtn) {
        actionBtn.disabled = false;
        actionBtn.classList.add('ready-shoot');
        actionBtn.textContent = '📷 촬영 시작하기';
      }
      // 0초(원 완전 소멸) 확인 후 자동으로 촬영 화면 진입
      state.waitTimerAutoTimeout = setTimeout(() => {
        state.waitTimerAutoTimeout = null;
        if (!modal.classList.contains('hidden')) {
          closeWaitTimer();
          openLiveCamera();
        }
      }, 350);
      return;
    }

    state.waitTimerRaf = requestAnimationFrame(tick);
  };

  state.waitTimerRaf = requestAnimationFrame(tick);
}

function skipWaitTimerAndShoot() {
  closeWaitTimer();
  openLiveCamera();
}

// =============================================================================
// 전체화면 가이드 촬영 카메라 (getUserMedia + 사다리꼴 가이드)
// =============================================================================
const GUIDE_ASPECT_H_OVER_TOPW = 1.783; // 기준 이미지 실측 세로/상단가로 비율
const GUIDE_TAPER_BOTW_OVER_TOPW = 0.822; // 기준 이미지 실측 하단/상단 테이퍼 비율

function updateCameraGuideGeometry() {
  const modal = $('cameraModal');
  if (!modal || modal.classList.contains('hidden')) return;

  const stage = modal.querySelector('.camera-stage');
  const svg = $('cameraMaskSvg');
  const path = $('cameraMaskPath');
  const poly = $('cameraMaskPoly');
  const guideText = modal.querySelector('.camera-guide-text');
  const controls = modal.querySelector('.camera-controls');
  if (!stage || !svg || !path || !poly) return;

  const W = stage.clientWidth;
  const H = stage.clientHeight;
  if (W <= 0 || H <= 0) return;

  // 상단 안내문구(약 21.5%)와 하단 셔터 버튼(약 120px) 사이에 정확한 종횡비로 사다리꼴 배치
  const topReserve = Math.max(122, H * 0.22);
  const bottomReserve = Math.max(118, H * 0.195);
  const maxBoxH = Math.max(200, H - topReserve - bottomReserve);
  const maxTopW = W * 0.72;

  let boxH = maxBoxH;
  let topW = boxH / GUIDE_ASPECT_H_OVER_TOPW;
  if (topW > maxTopW) {
    topW = maxTopW;
    boxH = topW * GUIDE_ASPECT_H_OVER_TOPW;
  }
  const botW = topW * GUIDE_TAPER_BOTW_OVER_TOPW;

  const cx = W / 2;
  const topY = topReserve + (maxBoxH - boxH) / 2;
  const botY = topY + boxH;

  const tlX = cx - topW / 2;
  const trX = cx + topW / 2;
  const blX = cx - botW / 2;
  const brX = cx + botW / 2;

  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  path.setAttribute(
    'd',
    `M0 0 H${W} V${H} H0 Z M${tlX.toFixed(1)} ${topY.toFixed(1)} H${trX.toFixed(1)} L${brX.toFixed(1)} ${botY.toFixed(1)} H${blX.toFixed(1)} Z`
  );
  poly.setAttribute(
    'points',
    `${tlX.toFixed(1)},${topY.toFixed(1)} ${trX.toFixed(1)},${topY.toFixed(1)} ${brX.toFixed(1)},${botY.toFixed(1)} ${blX.toFixed(1)},${botY.toFixed(1)}`
  );
  poly.setAttribute('stroke-width', '5.5');

  // 안내 문구를 흰선 바로 위(약 22px 간격)에 정렬
  if (guideText) {
    const textH = guideText.offsetHeight || 50;
    guideText.style.top = `${Math.max(48, topY - textH - 20)}px`;
  }
  // 셔터 버튼을 하단 검은 영역 정중앙에 정렬
  if (controls) {
    const bottomSpace = H - botY;
    const btnH = 78;
    const bottomOffset = Math.max(18, (bottomSpace - btnH) / 2);
    controls.style.bottom = `${bottomOffset}px`;
  }
}

function stopCameraStream() {
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  const video = $('cameraVideo');
  if (video) video.srcObject = null;
}

function closeLiveCamera() {
  stopCameraStream();
  $('cameraModal').classList.add('hidden');
  document.body.style.overflow = '';
  state.capturing = false;
}

async function openLiveCamera() {
  if (!state.ready) {
    showToast('엔진이 아직 로딩 중입니다. 잠시만 기다려 주세요.', 'error');
    return;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('실시간 가이드 카메라는 HTTPS 환경에서 지원되어 기본 카메라로 전환합니다.', 'info');
    $('cameraInput').click();
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 2560 },
        height: { ideal: 1440 },
      },
      audio: false,
    });

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack && typeof videoTrack.applyConstraints === 'function') {
      try {
        const caps = videoTrack.getCapabilities ? videoTrack.getCapabilities() : {};
        if (caps.focusMode && caps.focusMode.includes('continuous')) {
          await videoTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
        }
      } catch {
        // 일부 브라우저 미지원 시 무시
      }
    }

    state.cameraStream = stream;
    const video = $('cameraVideo');
    video.srcObject = stream;
    $('cameraModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    requestAnimationFrame(() => updateCameraGuideGeometry());
    await video.play();
  } catch (err) {
    console.warn('실시간 카메라 열기 실패, 기본 카메라로 폴백:', err);
    stopCameraStream();
    showToast('카메라 권한이 없거나 실시간 카메라를 열 수 없어 기본 카메라로 전환합니다.', 'info');
    $('cameraInput').click();
  }
}

async function captureFromLiveCamera() {
  if (state.capturing || !state.cameraStream) return;
  state.capturing = true;

  const flash = $('cameraFlash');
  flash.classList.add('active');
  setTimeout(() => flash.classList.remove('active'), 160);

  const video = $('cameraVideo');
  const videoTrack = state.cameraStream.getVideoTracks()[0];

  try {
    let img = null;

    if (typeof window.ImageCapture === 'function' && videoTrack) {
      try {
        const ic = new window.ImageCapture(videoTrack);
        const blob = await ic.takePhoto();
        const url = URL.createObjectURL(blob);
        try {
          img = await loadImageElement(url);
        } finally {
          URL.revokeObjectURL(url);
        }
      } catch {
        img = null;
      }
    }

    if (!img) {
      const w = video.videoWidth || 1280;
      const h = video.videoHeight || 720;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.95);
      img = await loadImageElement(dataUrl);
    }

    closeLiveCamera();
    await analyzeImageElement(img);
  } catch (err) {
    console.error(err);
    closeLiveCamera();
    showToast('사진 캡처 중 오류가 발생했습니다. 다시 시도해 주세요.', 'error');
  }
}

function openSettingsModal() {
  const cfg = getSheetsConfig();
  $('sheetsUrlInput').value = cfg.url;
  $('autoSaveToggle').checked = cfg.autoSave;
  $('settingsModal').classList.remove('hidden');
}

function closeSettingsModal() {
  $('settingsModal').classList.add('hidden');
}

function bindEvents() {
  const on = (id, event, handler) => {
    const el = $(id);
    if (el) el.addEventListener(event, handler);
  };

  on('cameraBtn', 'click', openWaitTimer);
  on('closeTimerBtn', 'click', closeWaitTimer);
  on('skipTimerBtn', 'click', skipWaitTimerAndShoot);
  on('timerActionBtn', 'click', skipWaitTimerAndShoot);
  on('closeCameraBtn', 'click', closeLiveCamera);
  on('shutterBtn', 'click', captureFromLiveCamera);

  on('galleryBtn', 'click', () => $('galleryInput')?.click());
  on('cameraInput', 'change', (e) => handleFileSelected(e.target.files?.[0]));
  on('galleryInput', 'change', (e) => handleFileSelected(e.target.files?.[0]));

  on('saveSheetsBtn', 'click', () => handleSaveToSheets(false));

  // 결과 이미지 탭 전환 (마스크 / 크롭)
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => setActivePreviewTab(btn.dataset.tab));
  });

  window.addEventListener('resize', updateCameraGuideGeometry);
  window.addEventListener('orientationchange', () => setTimeout(updateCameraGuideGeometry, 150));

  // 설정 모달
  on('settingsBtn', 'click', openSettingsModal);
  on('closeSettingsBtn', 'click', closeSettingsModal);
  on('settingsModal', 'click', (e) => {
    if (e.target === $('settingsModal')) closeSettingsModal();
  });

  on('saveSettingsBtn', 'click', () => {
    saveSheetsConfig({
      url: $('sheetsUrlInput').value,
      autoSave: $('autoSaveToggle').checked,
    });
    closeSettingsModal();
    showToast('구글 시트 연동 설정이 저장되었습니다.', 'success');
  });

  on('testSheetsBtn', 'click', async () => {
    const url = $('sheetsUrlInput').value.trim();
    const btn = $('testSheetsBtn');
    btn.disabled = true;
    btn.textContent = '연결 확인 중...';
    try {
      await testGoogleSheetsConnection(url);
      showToast('구글 시트 Apps Script 연결 성공!', 'success');
    } catch (err) {
      showToast(err.message || '연결 실패 — URL 및 배포 권한을 확인해 주세요.', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '연결 테스트';
    }
  });
}

// 자동 검증/디버깅을 위한 전역 노출
window.__ELECTRO3_APP__ = {
  getState: () => state,
  runPipelineOnImage,
  openWaitTimer,
  updateTimerVisual,
};

function bootApp() {
  try {
    bindEvents();
    restoreLastScreen();
    initEngine();
  } catch (err) {
    console.error('앱 초기화 오류:', err);
    setEngineStatus(`초기화 오류: ${err?.message || err}`, false, true);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootApp);
} else {
  bootApp();
}
