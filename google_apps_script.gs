/**
 * 구글 시트 DB 연동용 Google Apps Script (v2: 정상 결과 + 오류 원인 자동 기록)
 *
 * [최초 설치 방법]
 * 1. 구글 시트 -> [확장 프로그램] -> [Apps Script]
 * 2. 이 파일 전체를 붙여넣고 저장
 * 3. [배포] -> [새 배포] -> 유형: 웹 앱 / 실행: 나 / 액세스: 모든 사용자 -> [배포]
 *
 * [이미 v1을 배포한 경우 업데이트 방법]
 * 1. Apps Script 편집기에서 기존 코드를 이 코드로 교체 후 저장(Ctrl+S)
 * 2. 우측 상단 [배포] -> [배포 관리] -> 연필(수정) 아이콘 클릭
 * 3. 버전: [새 버전] 선택 -> [배포] 클릭 (기존 URL 그대로 유지됨!)
 */

const SHEET_NAME = '측정결과';

const HEADERS = [
  '측정일시',
  '샘플ID',
  'Ca_레벨',
  'Ca_판정값',
  'Ca_농도',
  'Na_레벨',
  'Na_판정값',
  'Na_농도',
  'Cl_레벨',
  'Cl_판정값',
  'Cl_농도',
  'Ca_RGB',
  'Na_RGB',
  'Cl_RGB',
  '메모',
  '결과상태',
  '오류코드',
  '오류원인',
];

function getOrCreateSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  } else if (sheet.getLastColumn() < HEADERS.length) {
    // 기존 15열 시트인 경우 우측에 결과상태/오류코드/오류원인 헤더 자동 추가
    const startCol = sheet.getLastColumn() + 1;
    const missing = HEADERS.slice(startCol - 1);
    sheet.getRange(1, startCol, 1, missing.length).setValues([missing]).setFontWeight('bold');
  }
  return sheet;
}

function doPost(e) {
  try {
    const raw = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    const data = JSON.parse(raw);

    const sheet = getOrCreateSheet();
    const ca = (data.results && data.results.calcium) || {};
    const na = (data.results && data.results.sodium) || {};
    const cl = (data.results && data.results.chloride) || {};

    const formatRgb = (item) => {
      if (!item || !item.rgb) return '';
      return `${Number(item.rgb.R).toFixed(1)}, ${Number(item.rgb.G).toFixed(1)}, ${Number(item.rgb.B).toFixed(1)}`;
    };

    const status = data.status || (data.errorCode ? 'FAIL' : 'PASS');
    const errorCode = data.errorCode || '';
    const errorReason = data.errorReason || '';

    const row = [
      data.timestamp || Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'),
      data.sampleId || '',
      ca.level ?? '',
      ca.grade || '',
      ca.concentration || '',
      na.level ?? '',
      na.grade || '',
      na.concentration || '',
      cl.level ?? '',
      cl.grade || '',
      cl.concentration || '',
      formatRgb(ca),
      formatRgb(na),
      formatRgb(cl),
      data.memo || '',
      status,
      errorCode,
      errorReason,
    ];

    sheet.appendRow(row);

    return ContentService.createTextOutput(
      JSON.stringify({ status: 'ok', row: sheet.getLastRow() })
    ).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(
      JSON.stringify({ status: 'error', message: String(err) })
    ).setMimeType(ContentService.MimeType.JSON);
  }
}

function doGet() {
  return ContentService.createTextOutput(
    JSON.stringify({ status: 'ok', service: 'urine-electro-3items-sheets-db', version: 2 })
  ).setMimeType(ContentService.MimeType.JSON);
}
