/**
 * 전해질 3항목 소변검사 알고리즘 설정 (urine_config.py 동일)
 * - 항목별 농도/판정값 표(LEVEL_MAP)와 구글 시트 URL을 여기서 수정할 수 있습니다.
 */

export function mm2px(mm, dpi = 300) {
  return Math.trunc((dpi / 25.4) * mm + 0.5);
}

// -----------------------------------------------------------------------------
// 블랙박스 및 ROI 좌표 (300 dpi 기준)
// -----------------------------------------------------------------------------
export const BBOX_POINTS = [
  [mm2px(12), mm2px(5)],
  [mm2px(12 + 20), mm2px(5)],
  [mm2px(12 + 20), mm2px(5 + 90)],
  [mm2px(12), mm2px(5 + 90)],
];

export const ROI_SIZE = [mm2px(47), mm2px(100)];

// -----------------------------------------------------------------------------
// QR 위치 및 크기
// -----------------------------------------------------------------------------
export const QR_CENTERS = [mm2px(39.5), mm2px(10.5)];
export const QR_SIZE = [mm2px(14), mm2px(14)];

// -----------------------------------------------------------------------------
// 스트립 3개 항목 설정 (하단 기준 mm)
// -----------------------------------------------------------------------------
export const CATEGORIES = ['chloride', 'sodium', 'calcium'];

export const PATCH_POINTS = {
  chloride: mm2px(5),
  sodium: mm2px(12.5),
  calcium: mm2px(20),
};

export const PATCH_HSIZE = mm2px(1.5);
export const STRIP_LENGTH = mm2px(80);
export const BBOX_PADDING = 6;

// -----------------------------------------------------------------------------
// 그레이스케일 레퍼런스 위치 (좌측상단부터 시계반대방향)
// -----------------------------------------------------------------------------
export const REF_POINTS = {
  ref1: [mm2px(7), mm2px(55)],
  ref2: [mm2px(7), mm2px(55 + 7.5)],
  ref3: [mm2px(7), mm2px(55 + 7.5 * 2)],
  ref4: [mm2px(7), mm2px(55 + 7.5 * 3)],
  ref5: [mm2px(7), mm2px(55 + 7.5 * 4)],
  ref6: [mm2px(37), mm2px(55 + 7.5 * 4)],
  ref7: [mm2px(37), mm2px(55 + 7.5 * 3)],
  ref8: [mm2px(37), mm2px(55 + 7.5 * 2)],
  ref9: [mm2px(37), mm2px(55 + 7.5)],
  ref10: [mm2px(37), mm2px(55)],
};

// all_white.jpg 측정 기반 그레이스케일 모델 레퍼런스 (R, G, B x ref1~ref10)
export const MODEL_REF_RGB = [
  [223.8, 222.7, 207.5, 183.2, 216.4, 220.7, 166.7, 128.3, 84.4, 224.5],
  [214.2, 214.0, 199.5, 174.3, 207.4, 210.7, 157.7, 122.4, 78.4, 216.6],
  [202.0, 201.2, 186.7, 165.2, 193.0, 198.7, 152.2, 122.2, 82.4, 203.7],
];

// -----------------------------------------------------------------------------
// Cym-Electro3 항목 메타정보 및 레벨 → 판정값(Normal, 1+~4+) / 농도 변환표
// 출처: Cym-Electro3 소변 전해질 3종 Dipstick 컬러차트 및 성능평가 프로토콜(Rev.2.0)
// -----------------------------------------------------------------------------
export const CATEGORY_META = {
  calcium: {
    symbol: 'Ca²⁺',
    nameKo: '칼슘',
    nameEn: 'Calcium',
    unit: 'mg/dL',
    normalRange: '5~20 mg/dL',
    cutoff: '고칼슘뇨 의심 ≥ 20 mg/dL',
  },
  sodium: {
    symbol: 'Na⁺',
    nameKo: '나트륨',
    nameEn: 'Sodium',
    unit: 'mM',
    normalRange: '40~220 mM',
    cutoff: '과다 섭취 경계 ≥ 150 mM',
  },
  chloride: {
    symbol: 'Cl⁻',
    nameKo: '염소',
    nameEn: 'Chloride',
    unit: 'mM',
    normalRange: '40~250 mM',
    cutoff: '고염소뇨 경계 ≥ 150 mM',
  },
};

export const LEVEL_MAP = {
  chloride: {
    1: { grade: 'Normal', concentration: '25 mM', range: '< 50 mM', refHex: '#F5EEC8', refRgb: [245, 238, 200], severity: 'normal' },
    2: { grade: '1+', concentration: '75 mM', range: '50 ~ 110 mM', refHex: '#EEC382', refRgb: [238, 195, 130], severity: 'mild' },
    3: { grade: '2+', concentration: '150 mM', range: '110 ~ 180 mM', refHex: '#DC8A48', refRgb: [220, 138, 72], severity: 'moderate' },
    4: { grade: '3+', concentration: '225 mM', range: '180 ~ 260 mM', refHex: '#B2522E', refRgb: [178, 82, 46], severity: 'high' },
    5: { grade: '4+', concentration: '300 mM', range: '≥ 260 mM', refHex: '#7A2A1C', refRgb: [122, 42, 28], severity: 'critical' },
  },
  sodium: {
    1: { grade: 'Normal', concentration: '25 mM', range: '< 50 mM', refHex: '#3A6CB8', refRgb: [58, 108, 184], severity: 'normal' },
    2: { grade: '1+', concentration: '75 mM', range: '50 ~ 110 mM', refHex: '#625CB0', refRgb: [98, 92, 176], severity: 'mild' },
    3: { grade: '2+', concentration: '150 mM', range: '110 ~ 180 mM', refHex: '#8E4EA2', refRgb: [142, 78, 162], severity: 'moderate' },
    4: { grade: '3+', concentration: '225 mM', range: '180 ~ 260 mM', refHex: '#B84486', refRgb: [184, 68, 134], severity: 'high' },
    5: { grade: '4+', concentration: '300 mM', range: '≥ 260 mM', refHex: '#DA3E6C', refRgb: [218, 62, 108], severity: 'critical' },
    // 기존 6단계 임시 CSV 호환용 폴백 (실측 5단계 CSV 적용 전까지 사용)
    6: { grade: '4+', concentration: '300 mM', range: '≥ 260 mM', refHex: '#DA3E6C', refRgb: [218, 62, 108], severity: 'critical' },
  },
  calcium: {
    1: { grade: 'Normal', concentration: '7 mg/dL', range: '< 10 mg/dL', refHex: '#E08294', refRgb: [224, 130, 148], severity: 'normal' },
    2: { grade: '1+', concentration: '14 mg/dL', range: '10 ~ 18 mg/dL', refHex: '#BA629A', refRgb: [186, 98, 154], severity: 'mild' },
    3: { grade: '2+', concentration: '20 mg/dL', range: '18 ~ 24 mg/dL', refHex: '#8652A8', refRgb: [134, 82, 168], severity: 'moderate' },
    4: { grade: '3+', concentration: '30 mg/dL', range: '24 ~ 35 mg/dL', refHex: '#4E56B0', refRgb: [78, 86, 176], severity: 'high' },
    5: { grade: '4+', concentration: '40 mg/dL', range: '≥ 35 mg/dL', refHex: '#244E9E', refRgb: [36, 78, 158], severity: 'critical' },
    // 기존 6단계 임시 CSV 호환용 폴백 (실측 5단계 CSV 적용 전까지 사용)
    6: { grade: '4+', concentration: '40 mg/dL', range: '≥ 35 mg/dL', refHex: '#244E9E', refRgb: [36, 78, 158], severity: 'critical' },
  },
};

// 기본 Google Apps Script 웹 앱 URL (앱 내 설정 화면에서도 변경 가능)
export const DEFAULT_GOOGLE_SHEETS_URL = 'https://script.google.com/macros/s/AKfycbzXp4SfZHeBP6rDhOb1xmhgsr0QqYQtB88w58VVCk7x_BqvQlGZij8S17iQYonkwWcn/exec';

export const ERROR_MESSAGES = {
  QR_BBOX: 'QR 코드 또는 검사 카드(블랙박스)를 인식하지 못했습니다. 카드 전체가 선명하게 보이도록 다시 촬영해 주세요.',
  STRIP: '소변검사 스트립을 찾지 못했습니다. 스트립을 검은 영역 중앙에 반듯하게 올려놓고 다시 촬영해 주세요.',
  NOSTRIP: '스트립이 감지되지 않았거나 너무 어둡습니다. 스트립이 제대로 놓였는지 확인해 주세요.',
  SHADOW: '조명이 너무 어둡거나 그림자가 강하게 졌습니다. 밝고 균일한 조명 아래에서 다시 촬영해 주세요.',
  REF: '색상 보정(그레이스케일 레퍼런스) 오차가 큽니다. 빛 반사나 그림자가 없도록 정면에서 다시 촬영해 주세요.',
  UNKNOWN: '이미지 분석 중 오류가 발생했습니다. 다른 사진으로 다시 시도해 주세요.',
};
