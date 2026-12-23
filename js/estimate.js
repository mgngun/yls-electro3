/**
 * 그레이스케일 보정(PCHIP) + KNN 레벨 판정 + 결과 마스크 생성 모듈
 * (urine_strip/estimate.py 1:1 JS 포팅)
 */
import { CATEGORIES, MODEL_REF_RGB, LEVEL_MAP, CATEGORY_META } from './config.js';
import { PchipInterpolator, polyfitDeg3Residual } from './math_utils.js';

export function parseTrainingCsv(csvText) {
  const lines = csvText.trim().split(/\r?\n/);
  if (lines.length < 2) throw new Error('학습 데이터 CSV가 비어 있습니다.');

  const header = lines[0].split(',').map((s) => s.trim());
  const catIdx = header.indexOf('category');
  const rIdx = header.indexOf('R');
  const gIdx = header.indexOf('G');
  const bIdx = header.indexOf('B');
  const expIdx = header.indexOf('expected');

  if (catIdx < 0 || rIdx < 0 || gIdx < 0 || bIdx < 0 || expIdx < 0) {
    throw new Error('학습 데이터 CSV 헤더 형식이 올바르지 않습니다.');
  }

  const data = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(',');
    const cat = cols[catIdx].trim();
    if (!data[cat]) data[cat] = [];
    data[cat].push({
      rgb: [
        parseFloat(cols[rIdx]),
        parseFloat(cols[gIdx]),
        parseFloat(cols[bIdx]),
      ],
      expected: parseInt(cols[expIdx], 10),
    });
  }
  return data;
}

function knnPredict(samples, queryRgb, k = 5) {
  const dists = samples.map((s) => {
    const dr = queryRgb[0] - s.rgb[0];
    const dg = queryRgb[1] - s.rgb[1];
    const db = queryRgb[2] - s.rgb[2];
    return {
      sqDist: dr * dr + dg * dg + db * db,
      expected: s.expected,
    };
  });

  dists.sort((a, b) => a.sqDist - b.sqDist);
  const topK = dists.slice(0, Math.min(k, dists.length));

  const counts = new Map();
  let sumDist = 0;
  for (const item of topK) {
    sumDist += item.sqDist;
    counts.set(item.expected, (counts.get(item.expected) || 0) + 1);
  }

  // OpenCV KNearest 다수결 (동률일 경우 더 작은 레벨 우선)
  let bestLabel = topK[0].expected;
  let bestCount = -1;
  for (const [label, cnt] of counts.entries()) {
    if (cnt > bestCount || (cnt === bestCount && label < bestLabel)) {
      bestCount = cnt;
      bestLabel = label;
    }
  }

  return {
    level: bestLabel,
    avgSqDist: sumDist / topK.length,
  };
}

function renderMaskMat(cv, outFloat, outH, outW, masks, colorsCopy, levels) {
  const bgrU8 = new Uint8Array(outH * outW * 3);
  for (let i = 0; i < bgrU8.length; i++) {
    let v = outFloat[i];
    if (v < 0) v = 0;
    else if (v > 255) v = 255;
    bgrU8[i] = Math.trunc(v);
  }

  // 색보정된 패드 색상 칠하기
  let labelPos = null;
  const annotations = [];

  for (const [name, mask] of Object.entries(masks)) {
    const r = Math.trunc(Math.max(0, Math.min(255, colorsCopy[name].R)));
    const g = Math.trunc(Math.max(0, Math.min(255, colorsCopy[name].G)));
    const b = Math.trunc(Math.max(0, Math.min(255, colorsCopy[name].B)));

    let firstRow = -1;
    let lastRow = -1;
    let lastCol = -1;

    for (let i = 0; i < mask.length; i++) {
      if (mask[i]) {
        const p = i * 3;
        bgrU8[p] = b;
        bgrU8[p + 1] = g;
        bgrU8[p + 2] = r;

        const row = Math.trunc(i / outW);
        const col = i % outW;
        if (firstRow === -1) firstRow = row;
        lastRow = row;
        lastCol = col;
      }
    }

    if (name in levels && lastRow !== -1) {
      annotations.push({
        text: String(levels[name]),
        x: lastCol + 20,
        y: lastRow,
      });
      if (labelPos === null || firstRow < labelPos.topRow) {
        labelPos = { col: lastCol, topRow: firstRow };
      }
    }
  }

  const maskMat = cv.matFromArray(outH, outW, cv.CV_8UC3, bgrU8);
  const textColor = new cv.Scalar(150, 150, 255, 255); // BGR (150, 150, 255)

  for (const ann of annotations) {
    cv.putText(
      maskMat,
      ann.text,
      new cv.Point(ann.x, ann.y),
      cv.FONT_HERSHEY_SIMPLEX,
      2,
      textColor,
      5
    );
  }

  if (labelPos !== null) {
    cv.putText(
      maskMat,
      'Level:',
      new cv.Point(Math.max(0, labelPos.col - 90), Math.max(60, labelPos.topRow - 50)),
      cv.FONT_HERSHEY_SIMPLEX,
      2,
      textColor,
      5
    );
  }

  return maskMat;
}

export function estimateLevels(cv, colors, outFloat, outH, outW, masks, trainingData, categories = CATEGORIES) {
  // 깊은 복사 (원본 보존)
  const colorsCopy = {};
  for (const [k, v] of Object.entries(colors)) {
    colorsCopy[k] = { ...v };
  }

  const references = ['ref1', 'ref2', 'ref3', 'ref4', 'ref5', 'ref6', 'ref7', 'ref8', 'ref9', 'ref10'];
  const rgbKeys = ['R', 'G', 'B'];
  const testRefRGB = [new Float64Array(10), new Float64Array(10), new Float64Array(10)];

  for (let i = 0; i < 10; i++) {
    const refColor = colorsCopy[references[i]];
    for (let c = 0; c < 3; c++) {
      testRefRGB[c][i] = refColor[rgbKeys[c]];
    }
  }

  // shadow compensation (4개 코너 기준 상대적 어둡기 보정)
  const maxRefR = Math.max(testRefRGB[0][0], testRefRGB[0][4], testRefRGB[0][5], testRefRGB[0][9]);
  const Rm0 = maxRefR - testRefRGB[0][0];
  const Rm4 = maxRefR - testRefRGB[0][4];
  const Rm5 = maxRefR - testRefRGB[0][5];
  const Rm9 = maxRefR - testRefRGB[0][9];

  for (let c = 0; c < 3; c++) {
    testRefRGB[c][1] += Rm0;
    testRefRGB[c][2] += (Rm0 + Rm4) / 2;
    testRefRGB[c][3] += Rm4;
    testRefRGB[c][6] += Rm5;
    testRefRGB[c][7] += (Rm5 + Rm9) / 2;
    testRefRGB[c][8] += Rm9;
  }

  const grayscaleIdx = [8, 7, 6, 3, 2, 1];
  const cornerIdx = [0, 4, 5, 9];

  const xRgb = [new Float64Array(6), new Float64Array(6), new Float64Array(6)];
  const yRgb = [new Float64Array(6), new Float64Array(6), new Float64Array(6)];
  for (let c = 0; c < 3; c++) {
    for (let k = 0; k < 6; k++) {
      xRgb[c][k] = MODEL_REF_RGB[c][grayscaleIdx[k]];
      yRgb[c][k] = testRefRGB[c][grayscaleIdx[k]];
    }
  }

  const cornersAvg = new Float64Array(4);
  for (let k = 0; k < 4; k++) {
    const idx = cornerIdx[k];
    cornersAvg[k] = (testRefRGB[0][idx] + testRefRGB[1][idx] + testRefRGB[2][idx]) / 3.0;
  }

  // 역전 레퍼런스 보정
  const yRgbAvg = new Float64Array(6);
  for (let k = 0; k < 6; k++) {
    yRgbAvg[k] = (yRgb[0][k] + yRgb[1][k] + yRgb[2][k]) / 3.0;
  }
  if (yRgbAvg[0] > yRgbAvg[1]) {
    for (let c = 0; c < 3; c++) {
      yRgb[c][0] = 2 * yRgb[c][1] - yRgb[c][2];
    }
  }
  for (let idx = 1; idx < 5; idx++) {
    if (yRgbAvg[idx] > yRgbAvg[idx + 1]) {
      for (let c = 0; c < 3; c++) {
        yRgb[c][idx] = (yRgb[c][idx - 1] + yRgb[c][idx + 1]) / 2;
      }
    }
  }

  // PCHIP 단조 보간 + 선형 외삽 + [0, 255] 클리핑
  let maxResidual = 0;
  for (let c = 0; c < 3; c++) {
    const x = xRgb[c];
    const y = yRgb[c];
    const resid = polyfitDeg3Residual(y, x);
    if (resid > maxResidual) maxResidual = resid;

    const yMono = Float64Array.from(y);
    for (let idx = 1; idx < yMono.length; idx++) {
      if (yMono[idx] <= yMono[idx - 1]) {
        yMono[idx] = yMono[idx - 1] + 1e-3;
      }
    }

    const pchip = new PchipInterpolator(yMono, x);
    const yMin = yMono[0];
    const yMax = yMono[yMono.length - 1];
    const xMin = x[0];
    const xMax = x[x.length - 1];

    for (const cat of categories) {
      const val = colorsCopy[cat][rgbKeys[c]];
      let corrected;
      if (val < yMin) {
        corrected = xMin + (val - yMin);
      } else if (val > yMax) {
        corrected = xMax + (val - yMax);
      } else {
        corrected = pchip.evaluate(val);
      }
      colorsCopy[cat][rgbKeys[c]] = Math.max(0.0, Math.min(255.0, corrected));
    }
  }

  // 에러 처리 (실제 모바일 촬영 환경 및 시제품/타 스트립 테스트를 고려해 완화된 기준 적용)
  if (maxResidual > 5000) {
    return { success: false, error: 'REF', detail: `레퍼런스 잔차 초과 (${maxResidual.toFixed(0)})` };
  }
  const maxCorner = Math.max(...cornersAvg);
  const minCorner = Math.min(...cornersAvg);
  if (maxCorner < 80) {
    return { success: false, error: 'SHADOW', detail: `조명 너무 어두움 (max=${maxCorner.toFixed(0)})` };
  }
  if (maxCorner - minCorner > 150) {
    return { success: false, error: 'SHADOW', detail: `코너 그림자 편차 큼 (diff=${(maxCorner - minCorner).toFixed(0)})` };
  }

  // KNN 판정 (K = 5)
  const levels = {};
  const knnDist = {};
  for (const cat of categories) {
    const samples = trainingData[cat];
    if (!samples || samples.length === 0) {
      return { success: false, error: 'UNKNOWN' };
    }
    const q = [colorsCopy[cat].R, colorsCopy[cat].G, colorsCopy[cat].B];
    const pred = knnPredict(samples, q, 5);
    levels[cat] = pred.level;
    knnDist[cat] = pred.avgSqDist;
  }

  const distValues = Object.values(knnDist);
  const overdist = distValues.filter((d) => d > 60000).length;
  if (overdist >= categories.length) {
    return { success: false, error: 'REF', detail: `전체 항목 색거리 초과 (${distValues.map((d) => Math.round(d)).join(', ')})` };
  }
  if (distValues.some((d) => d > 180000)) {
    return { success: false, error: 'REF', detail: `단일 항목 극단 색거리 (${distValues.map((d) => Math.round(d)).join(', ')})` };
  }

  // 결과 마스크 생성
  const maskMat = renderMaskMat(cv, outFloat, outH, outW, masks, colorsCopy, levels);

  // 항목별 레벨 + 판정값(Normal, 1+~4+) + 대표 농도/구간 매핑
  const results = {};
  for (const cat of categories) {
    const level = levels[cat];
    const mapped = (LEVEL_MAP[cat] && LEVEL_MAP[cat][level]) || {
      grade: `Lv.${level}`,
      concentration: '-',
      range: '',
      severity: 'normal',
    };
    const concWithRange = mapped.range
      ? `${mapped.concentration} (${mapped.range})`
      : mapped.concentration;
    results[cat] = {
      category: cat,
      symbol: CATEGORY_META[cat]?.symbol || cat,
      nameKo: CATEGORY_META[cat]?.nameKo || cat,
      nameEn: CATEGORY_META[cat]?.nameEn || cat,
      normalRange: CATEGORY_META[cat]?.normalRange || '',
      level,
      grade: mapped.grade,
      concentration: concWithRange,
      representativeConc: mapped.concentration,
      range: mapped.range || '',
      severity: mapped.severity,
      rgb: {
        R: colorsCopy[cat].R,
        G: colorsCopy[cat].G,
        B: colorsCopy[cat].B,
      },
      std: colorsCopy[cat].std,
      knnDist: knnDist[cat],
    };
  }

  return {
    success: true,
    levels,
    results,
    colors: colorsCopy,
    knnDist,
    maskMat,
  };
}
