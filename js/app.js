/**
 * 전해질 3항목(Ca, Na, Cl) 소변검사 웹앱 메인 컨트롤러
 * - 브라우저 내장 OpenCV.js + jsQR 로 서버 없이 100% 로컬 분석
 */
import { CATEGORIES, ERROR_MESSAGES } from './config.js';
import { detectBlackBox } from './black_box.js';
import { analyzeStrip } from './strip.js';
import { parseTrainingCsv, estimateLevels } from './estimate.js';
import {
  getSheetsConfig,
  saveSheetsConfig,
  formatKstTimestamp,
  sendToGoogleSheets,
  testGoogleSheetsConnection,
  loadHistory,
  appendHistory,
  clearHistory,
  exportHistoryToCsv,
} from './sheets.js';

const DISPLAY_ORDER = ['calcium', 'sodium', 'chloride'];
const MAX_INPUT_DIM = 2400; // 초대형 모바일 사진 OOM 방지 (일반 사진은 원본 유지)

const state = {
  ready: false,
  cv: null,
  templateGray: null,
  trainingData: null,
  currentRecord: null,
};

// DOM 헬퍼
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

function matBgrToDataUrl(cv, bgrMat) {
  const rgba = new cv.Mat();
  try {
    cv.cvtColor(bgrMat, rgba, cv.COLOR_BGR2RGBA);
    const canvas = document.createElement('canvas');
    canvas.width = rgba.cols;
    canvas.height = rgba.rows;
    const ctx = canvas.getContext('2d');
    const imgData = new ImageData(new Uint8ClampedArray(rgba.data), rgba.cols, rgba.rows);
    ctx.putImageData(imgData, 0, 0);
    return canvas.toDataURL('image/jpeg', 0.92);
  } finally {
    rgba.delete();
  }
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (e) => reject(new Error(`이미지 로드 실패: ${src}`));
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
    setEngineStatus('분석 준비 완료 (로컬 내장 엔진)', true);
  } catch (err) {
    console.error(err);
    setEngineStatus('엔진 초기화 실패', false, true);
    showToast(err.message || '엔진 로딩 실패', 'error');
  }
}

/**
 * 전체 3항목 분석 파이프라인 실행 (BlackBox -> Strip -> Estimate)
 * 외부 테스트 스크립트에서도 window.runElectrolytePipeline(imgElement)로 호출 가능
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
      return { success: false, error: bboxRes.error || 'QR_BBOX' };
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
      return { success: false, error: estRes.error || 'REF' };
    }

    maskMat = estRes.maskMat;
    const maskDataUrl = matBgrToDataUrl(cv, maskMat);
    const cropDataUrl = matBgrToDataUrl(cv, bboxRes.crop);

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

function renderHistoryList() {
  const list = loadHistory();
  const container = $('historyList');
  $('historyCount').textContent = `${list.length}건`;

  if (list.length === 0) {
    container.innerHTML = '<div class="empty-state">아직 측정 기록이 없습니다.</div>';
    return;
  }

  container.innerHTML = list
    .map((entry) => {
      const ca = entry.results?.calcium || {};
      const na = entry.results?.sodium || {};
      const cl = entry.results?.chloride || {};
      return `
        <div class="history-item">
          <div class="history-top">
            <span class="history-time">${entry.timestamp}</span>
            <span class="sync-pill ${entry.synced ? 'synced' : 'local'}">
              ${entry.synced ? '시트 저장됨' : '로컬 저장'}
            </span>
          </div>
          ${entry.sampleId ? `<div class="history-sample">샘플 ID: ${entry.sampleId}</div>` : ''}
          <div class="history-values">
            <span><strong>Ca</strong> ${ca.grade ?? '-'} (${ca.concentration ?? '-'}, Lv.${ca.level ?? '-'})</span>
            <span><strong>Na</strong> ${na.grade ?? '-'} (${na.concentration ?? '-'}, Lv.${na.level ?? '-'})</span>
            <span><strong>Cl</strong> ${cl.grade ?? '-'} (${cl.concentration ?? '-'}, Lv.${cl.level ?? '-'})</span>
          </div>
        </div>
      `;
    })
    .join('');
}

async function handleFileSelected(file) {
  if (!file) return;
  if (!state.ready) {
    showToast('엔진이 아직 로딩 중입니다. 잠시만 기다려 주세요.', 'error');
    return;
  }

  $('errorSection').classList.add('hidden');
  $('resultSection').classList.add('hidden');
  $('loadingOverlay').classList.remove('hidden');

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(objectUrl);

    // UI 로딩 오버레이가 그려진 뒤 무거운 OpenCV 계산 수행
    await new Promise((r) => setTimeout(r, 60));
    const output = runPipelineOnImage(img);

    if (!output.success) {
      const msg = ERROR_MESSAGES[output.error] || output.message || ERROR_MESSAGES.UNKNOWN;
      $('errorCode').textContent = `에러 코드: ${output.error}`;
      $('errorText').textContent = msg;
      $('errorSection').classList.remove('hidden');
      return;
    }

    const timestamp = formatKstTimestamp();
    const record = {
      timestamp,
      sampleId: $('sampleIdInput').value.trim(),
      memo: $('memoInput').value.trim(),
      qr: output.qr,
      levels: output.levels,
      results: output.results,
      synced: false,
    };
    state.currentRecord = record;

    $('resultTime').textContent = timestamp;
    renderResultCards(output.results);
    $('maskPreview').src = output.maskDataUrl;
    $('cropPreview').src = output.cropDataUrl;
    $('downloadMaskBtn').href = output.maskDataUrl;
    $('downloadMaskBtn').download = `electro3_mask_${timestamp.replace(/[: ]/g, '_')}.jpg`;
    $('resultSection').classList.remove('hidden');
    $('saveSheetsBtn').disabled = false;
    $('saveSheetsBtn').textContent = '구글 시트에 저장';

    // 자동 저장 옵션이 켜져 있으면 즉시 구글 시트 전송
    const sheetsCfg = getSheetsConfig();
    if (sheetsCfg.autoSave && sheetsCfg.url) {
      await handleSaveToSheets(true);
    } else {
      appendHistory(record);
      renderHistoryList();
    }
  } catch (err) {
    console.error(err);
    $('errorCode').textContent = '에러 코드: UNKNOWN';
    $('errorText').textContent = err.message || ERROR_MESSAGES.UNKNOWN;
    $('errorSection').classList.remove('hidden');
  } finally {
    URL.revokeObjectURL(objectUrl);
    $('loadingOverlay').classList.add('hidden');
    $('cameraInput').value = '';
    $('galleryInput').value = '';
  }
}

async function handleSaveToSheets(isAuto = false) {
  const record = state.currentRecord;
  if (!record) return;

  record.sampleId = $('sampleIdInput').value.trim();
  record.memo = $('memoInput').value.trim();

  const { url } = getSheetsConfig();
  if (!url) {
    showToast('먼저 우측 상단 [설정]에서 구글 시트 웹 앱 URL을 입력해 주세요.', 'error');
    openSettingsModal();
    return;
  }

  const btn = $('saveSheetsBtn');
  btn.disabled = true;
  btn.textContent = '구글 시트에 저장 중...';

  try {
    const res = await sendToGoogleSheets(url, record);
    record.synced = true;

    // 로컬 히스토리 업데이트 (중복 방지)
    const history = loadHistory();
    const existingIdx = history.findIndex((h) => h.timestamp === record.timestamp);
    if (existingIdx >= 0) {
      history[existingIdx] = record;
      localStorage.setItem('electro3_history_v1', JSON.stringify(history));
    } else {
      appendHistory(record);
    }
    renderHistoryList();

    btn.textContent = '구글 시트 저장 완료 ✓';
    const rowMsg = res.row ? ` (${res.row}행)` : '';
    showToast(`${isAuto ? '자동으로 ' : ''}구글 시트에 저장되었습니다${rowMsg}`, 'success');
  } catch (err) {
    console.error(err);
    if (isAuto) {
      appendHistory(record);
      renderHistoryList();
    }
    btn.disabled = false;
    btn.textContent = '구글 시트에 저장 재시도';
    showToast(err.message || '구글 시트 저장 실패', 'error');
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
  $('cameraBtn').addEventListener('click', () => $('cameraInput').click());
  $('galleryBtn').addEventListener('click', () => $('galleryInput').click());
  $('cameraInput').addEventListener('change', (e) => handleFileSelected(e.target.files?.[0]));
  $('galleryInput').addEventListener('change', (e) => handleFileSelected(e.target.files?.[0]));

  $('saveSheetsBtn').addEventListener('click', () => handleSaveToSheets(false));

  // 결과 이미지 탭 전환 (마스크 / 크롭)
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const target = btn.dataset.tab;
      $('maskPreviewWrap').classList.toggle('hidden', target !== 'mask');
      $('cropPreviewWrap').classList.toggle('hidden', target !== 'crop');
    });
  });

  // 설정 모달
  $('settingsBtn').addEventListener('click', openSettingsModal);
  $('closeSettingsBtn').addEventListener('click', closeSettingsModal);
  $('settingsModal').addEventListener('click', (e) => {
    if (e.target === $('settingsModal')) closeSettingsModal();
  });

  $('saveSettingsBtn').addEventListener('click', () => {
    saveSheetsConfig({
      url: $('sheetsUrlInput').value,
      autoSave: $('autoSaveToggle').checked,
    });
    closeSettingsModal();
    showToast('구글 시트 연동 설정이 저장되었습니다.', 'success');
  });

  $('testSheetsBtn').addEventListener('click', async () => {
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

  // 히스토리 CSV 내보내기 / 초기화
  $('exportCsvBtn').addEventListener('click', () => {
    const list = loadHistory();
    if (list.length === 0) {
      showToast('내보낼 기록이 없습니다.', 'error');
      return;
    }
    const csv = exportHistoryToCsv(list);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `electro3_results_${formatKstTimestamp().replace(/[: ]/g, '_')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  });

  $('clearHistoryBtn').addEventListener('click', () => {
    if (!confirm('브라우저에 저장된 로컬 측정 기록을 모두 삭제할까요? (구글 시트 데이터는 유지됩니다)')) return;
    clearHistory();
    renderHistoryList();
    showToast('로컬 기록을 삭제했습니다.');
  });
}

// 자동 검증/디버깅을 위한 전역 노출
window.__ELECTRO3_APP__ = {
  getState: () => state,
  runPipelineOnImage,
};

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  renderHistoryList();
  initEngine();
});
