/**
 * 구글 시트 DB 연동용 Google Apps Script
 *
 * [설치 방법]
 * 1. 결과를 저장할 구글 시트를 새로 만듭니다.
 * 2. 상단 메뉴에서 [확장 프로그램] -> [Apps Script] 를 클릭합니다.
 * 3. 기본 코드를 모두 지우고 이 파일의 내용을 그대로 붙여넣은 뒤 저장합니다.
 * 4. 우측 상단 [배포] -> [새 배포] 클릭:
 *    - 유형 선택: 웹 앱
 *    - 다음 사용자 권한으로 실행: 나
 *    - 액세스 권한이 있는 사용자: 모든 사용자
 * 5. [배포] 후 생성된 웹 앱 URL (https://script.google.com/macros/s/.../exec)을
 *    웹앱의 [설정] 화면에 붙여넣으면 바로 자동 저장됩니다!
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
    JSON.stringify({ status: 'ok', service: 'urine-electro-3items-sheets-db' })
  ).setMimeType(ContentService.MimeType.JSON);
}
