/**
 * 스트립 인식, 그림자 보정, 패드 위치 및 색상 추출 모듈 (urine_strip/strip.py 1:1 JS 포팅)
 */
import {
  PATCH_POINTS,
  PATCH_HSIZE,
  REF_POINTS,
  STRIP_LENGTH,
  BBOX_PADDING,
} from './config.js';
import {
  fitLineSoftL1,
  meanArray,
  medianArray,
  quantileArray,
} from './math_utils.js';

function fitStripCenterline(cv, grayMat, ksize, crop) {
  const [cy, cx] = crop;
  const h = grayMat.rows - 2 * cy;
  const w = grayMat.cols - 2 * cx;
  if (h <= 0 || w <= 0) return { success: false, poly: [0, 0] };

  const cropped = grayMat.roi(new cv.Rect(cx, cy, w, h));
  const kernel = cv.Mat.ones(ksize, ksize, cv.CV_8U);
  const edge = new cv.Mat();
  const binary = new cv.Mat();

  try {
    cv.morphologyEx(cropped, edge, cv.MORPH_GRADIENT, kernel);
    const thresh = cv.threshold(edge, binary, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);

    const data = edge.data;
    const X = [];
    const Y = [];
    for (let y = 0; y < h; y++) {
      let sumX = 0;
      let cnt = 0;
      const rowOffset = y * w;
      for (let x = 0; x < w; x++) {
        if (data[rowOffset + x] > thresh) {
          sumX += x;
          cnt++;
        }
      }
      if (cnt > 0) {
        X.push(sumX / cnt);
        Y.push(y);
      }
    }

    if (Y.length < 2) return { success: false, poly: [0, 0] };

    // Python: err = lambda p, y, x: np.polyval(p, y) - x  =>  p[0]*y + p[1] ≈ x
    const res = fitLineSoftL1(Y, X, 0, w / 2, 0.1, 50);
    if (res.sumAbsFun > 6000) {
      return { success: false, poly: res.x };
    }
    return { success: res.success, poly: res.x };
  } finally {
    cropped.delete();
    kernel.delete();
    edge.delete();
    binary.delete();
  }
}

function buildStripGrid(h, w, poly, size) {
  const cols = size * 2; // m = -size .. size-1
  const X = new Int32Array(h * cols);
  const Y = new Int32Array(h * cols);
  const p0 = poly[0];
  const p1 = poly[1];

  for (let y = 0; y < h; y++) {
    const xBase = p0 * y + p1;
    const rowOff = y * cols;
    for (let j = 0; j < cols; j++) {
      const m = j - size;
      const n = -p0 * m;
      let xi = Math.trunc(xBase - m + 0.5);
      let yi = Math.trunc(y - n + 0.5);
      if (xi < 0) xi = 0;
      else if (xi >= w) xi = w - 1;
      if (yi < 0) yi = 0;
      else if (yi >= h) yi = h - 1;
      X[rowOff + j] = xi;
      Y[rowOff + j] = yi;
    }
  }
  return { X, Y, h, cols };
}

function bboxShadowCorrection(bboxFloat, outFloat, grayData, h, w, poly, patchHsize) {
  const deltaX = Math.hypot(59, poly[0] * 59);

  const leftGrid = buildStripGrid(h, w, [poly[0], poly[1] - deltaX], patchHsize);
  const rightGrid = buildStripGrid(h, w, [poly[0], poly[1] + deltaX], patchHsize);
  const cols = leftGrid.cols;

  const shadowLine = new Float64Array(h);
  for (let y = 0; y < h; y++) {
    let sumL = 0;
    let sumR = 0;
    const off = y * cols;
    for (let j = 0; j < cols; j++) {
      sumL += grayData[leftGrid.Y[off + j] * w + leftGrid.X[off + j]];
      sumR += grayData[rightGrid.Y[off + j] * w + rightGrid.X[off + j]];
    }
    const leftMean = sumL / cols;
    const rightMean = sumR / cols;
    shadowLine[y] = Math.trunc((leftMean + rightMean) * 0.5);
  }

  const halfPoint = Math.trunc(h / 2);
  const shadowLineVal = quantileArray(shadowLine.subarray(halfPoint), 0.75);

  for (let y = 0; y < h; y++) {
    const delta = -shadowLine[y] + shadowLineVal;
    const rowStart = y * w * 3;
    const rowEnd = rowStart + w * 3;
    for (let idx = rowStart; idx < rowEnd; idx++) {
      let bv = bboxFloat[idx] + delta;
      if (bv < 0) bv = 0;
      else if (bv > 255) bv = 255;
      bboxFloat[idx] = bv;

      let ov = outFloat[idx] + delta;
      if (ov < 0) ov = 0;
      else if (ov > 255) ov = 255;
      outFloat[idx] = ov;
    }
  }
}

function* thresholdGenerator(line) {
  const n = line.length;
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = i;

  let minIdx = 0;
  let minVal = line[0];
  for (let i = 1; i < n; i++) {
    if (line[i] < minVal) {
      minVal = line[i];
      minIdx = i;
    }
  }

  for (const [r0, r1] of [[0.2, 0.8], [0.6, 0.8], [0.2, 0.4]]) {
    const x0 = Math.trunc(n * r0);
    const x1 = Math.trunc(n * r1);
    const subX = x.subarray(x0, x1);
    const subY = line.subarray(x0, x1);
    const res = fitLineSoftL1(subX, subY, 0, 0, 0.1, 50);

    if (res.success) {
      const slope = Math.min(0.1, Math.max(-0.1, res.x[0]));
      const intercept = res.x[1];
      const delta = (slope * x[minIdx] + intercept) - line[minIdx];

      for (const ratio of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1]) {
        const b = intercept - delta * ratio;
        const th = new Float64Array(n);
        for (let i = 0; i < n; i++) th[i] = slope * i + b;
        yield th;
      }
    }
  }

  const m = meanArray(line);
  yield new Float64Array(n).fill(m);
  const med = medianArray(line);
  yield new Float64Array(n).fill(med);
}

function checkLength(poly, edges, length, lengthErrorrate) {
  const dy = edges[1] - edges[0];
  const dx = poly[0] * dy;
  const L = Math.hypot(dx, dy);
  if (L === 0) return false;
  return Math.abs(L - length) / L < lengthErrorrate;
}

function drawRedEdgeLine(outFloat, w, grid, edgeRow) {
  const off = edgeRow * grid.cols;
  for (let j = 0; j < grid.cols; j++) {
    const idx = (grid.Y[off + j] * w + grid.X[off + j]) * 3;
    outFloat[idx] = 0;
    outFloat[idx + 1] = 0;
    outFloat[idx + 2] = 255;
  }
}

function findEdges(grayData, w, grid, measureType, poly, length, outFloat, lengthErrorrate) {
  const { h, cols, X, Y } = grid;
  const line = new Float64Array(h);
  const rowVals = new Float64Array(cols);

  for (let y = 0; y < h; y++) {
    const off = y * cols;
    if (measureType === 'mean') {
      let s = 0;
      for (let j = 0; j < cols; j++) s += grayData[Y[off + j] * w + X[off + j]];
      line[y] = s / cols;
    } else if (measureType === 'max') {
      let mx = -Infinity;
      for (let j = 0; j < cols; j++) {
        const v = grayData[Y[off + j] * w + X[off + j]];
        if (v > mx) mx = v;
      }
      line[y] = mx;
    } else {
      for (let j = 0; j < cols; j++) rowVals[j] = grayData[Y[off + j] * w + X[off + j]];
      line[y] = medianArray(rowVals);
    }
  }

  for (const th of thresholdGenerator(line)) {
    let firstRising = -1;
    let lastFalling = -1;
    for (let i = 0; i < h - 1; i++) {
      if (firstRising === -1 && line[i] < th[i] && line[i + 1] > th[i + 1]) {
        firstRising = i + 1;
      }
      if (line[i] > th[i] && line[i + 1] < th[i + 1]) {
        lastFalling = i + 1;
      }
    }

    if (firstRising !== -1 && lastFalling !== -1) {
      const edges = [firstRising, lastFalling];
      if (checkLength(poly, edges, length, lengthErrorrate)) {
        drawRedEdgeLine(outFloat, w, grid, edges[0]);
        drawRedEdgeLine(outFloat, w, grid, edges[1]);
        return { found: true, edges, line };
      }
    }
  }

  return { found: false, edges: [0, 0], line };
}

function findEdgesBent(grayData, w, grid, outFloat, poly, length) {
  const { h, cols, X, Y } = grid;
  const line = new Float64Array(h);
  for (let y = 0; y < h; y++) {
    let s = 0;
    const off = y * cols;
    for (let j = 0; j < cols; j++) s += grayData[Y[off + j] * w + X[off + j]];
    line[y] = s / cols;
  }

  let maxAbsDy = 0;
  const absDy = new Float64Array(h - 1);
  for (let i = 0; i < h - 1; i++) {
    const v = Math.abs(line[i + 1] - line[i]);
    absDy[i] = v;
    if (v > maxAbsDy) maxAbsDy = v;
  }

  const halfMax = maxAbsDy * 0.5;
  let firstIdx = -1;
  let lastIdx = -1;
  for (let i = 0; i < absDy.length; i++) {
    if (absDy[i] > halfMax) {
      if (firstIdx === -1) firstIdx = i;
      lastIdx = i;
    }
  }
  if (firstIdx === -1 || lastIdx === -1) {
    return { found: false, edges: [0, 0], line };
  }

  const edges = [firstIdx + 1, lastIdx + 1];
  drawRedEdgeLine(outFloat, w, grid, edges[0]);
  drawRedEdgeLine(outFloat, w, grid, edges[1]);

  const dy = edges[1] - edges[0];
  const dx = poly[0] * dy;
  const L = Math.hypot(dx, dy);
  if (Math.abs(L - length) / Math.max(1, L) < 0.1) {
    return { found: true, edges, line };
  }
  return { found: false, edges, line };
}

function buildCombinedMasks(edges, line, h, w, grid, points, size, length) {
  const L = edges[1] - edges[0];
  if (L <= 0) return { success: false, masks: {} };

  const crop = 0.025 * L;
  const start = Math.max(0, Math.trunc(edges[0] + crop));
  const end = Math.min(line.length, Math.trunc(edges[1] - crop));
  if (end - start < 4) return { success: false, masks: {} };

  const lineCropped = line.subarray(start, end);
  const dy = new Float64Array(lineCropped.length - 1);
  for (let i = 0; i < dy.length; i++) {
    dy[i] = Math.abs(lineCropped[i + 1] - lineCropped[i]);
  }

  const half = Math.trunc(lineCropped.length / 2);
  const avgDy = meanArray(dy);
  let varSum = 0;
  for (let i = 0; i < dy.length; i++) {
    const diff = dy[i] - avgDy;
    varSum += diff * diff;
  }
  const stdDy = Math.sqrt(varSum / dy.length);

  let ltHalf = 0;
  let gtHalf = 0;
  for (let i = 0; i < dy.length; i++) {
    if (dy[i] - avgDy > stdDy) {
      if (i < half) ltHalf++;
      else if (i > half) gtHalf++;
    }
  }

  let minGray = Infinity;
  for (let i = 0; i < line.length; i++) {
    if (line[i] < minGray) minGray = line[i];
  }

  const masks = {};
  const { X, Y, cols } = grid;

  const normalOrientation = ltHalf < gtHalf;
  const paperSlice = normalOrientation
    ? lineCropped.subarray(0, half)
    : lineCropped.subarray(half);
  const stripPaper = meanArray(paperSlice);
  const minStripDiff = stripPaper - minGray;

  if (minStripDiff > 95) {
    for (const [name, center] of Object.entries(points)) {
      let a, b;
      if (normalOrientation) {
        a = Math.trunc(edges[1] - ((center + size) / length) * L);
        b = Math.trunc(edges[1] - ((center - size) / length) * L);
      } else {
        a = Math.trunc(edges[0] + ((center - size) / length) * L);
        b = Math.trunc(edges[0] + ((center + size) / length) * L);
      }
      a = Math.max(0, Math.min(h, a));
      b = Math.max(0, Math.min(h, b));

      const mask = new Uint8Array(h * w);
      for (let row = a; row < b; row++) {
        const off = row * cols;
        for (let j = 0; j < cols; j++) {
          mask[Y[off + j] * w + X[off + j]] = 1;
        }
      }
      masks[name] = mask;
    }
    return { success: true, masks };
  }

  return { success: false, masks };
}

function extractColorsFromMask(bgrData, masks) {
  const colors = {};
  for (const [name, mask] of Object.entries(masks)) {
    let cnt = 0;
    let sumB = 0;
    let sumG = 0;
    let sumR = 0;

    for (let i = 0; i < mask.length; i++) {
      if (mask[i]) {
        const p = i * 3;
        sumB += bgrData[p];
        sumG += bgrData[p + 1];
        sumR += bgrData[p + 2];
        cnt++;
      }
    }

    if (cnt === 0) {
      colors[name] = { B: 0, G: 0, R: 0, std: 0 };
      continue;
    }

    const meanB = sumB / cnt;
    const meanG = sumG / cnt;
    const meanR = sumR / cnt;

    let varB = 0;
    let varG = 0;
    let varR = 0;
    for (let i = 0; i < mask.length; i++) {
      if (mask[i]) {
        const p = i * 3;
        const db = bgrData[p] - meanB;
        const dg = bgrData[p + 1] - meanG;
        const dr = bgrData[p + 2] - meanR;
        varB += db * db;
        varG += dg * dg;
        varR += dr * dr;
      }
    }

    const avgVar = (varB / cnt + varG / cnt + varR / cnt) / 3.0;
    colors[name] = {
      B: meanB,
      G: meanG,
      R: meanR,
      std: Math.sqrt(avgVar),
    };
  }
  return colors;
}

function buildRefMasks(h, w, points, hsize) {
  const masks = {};
  for (const [name, center] of Object.entries(points)) {
    const x0 = Math.max(0, Math.trunc(center[0] - hsize));
    const y0 = Math.max(0, Math.trunc(center[1] - hsize));
    const x1 = Math.min(w, Math.trunc(center[0] + hsize));
    const y1 = Math.min(h, Math.trunc(center[1] + hsize));

    const mask = new Uint8Array(h * w);
    for (let y = y0; y < y1; y++) {
      const rowOff = y * w;
      for (let x = x0; x < x1; x++) {
        mask[rowOff + x] = 1;
      }
    }
    masks[name] = mask;
  }
  return masks;
}

function processWithKsize(cv, bboxMat, blurGrayMat, ksize, roiMat) {
  const p = BBOX_PADDING;
  const paddings = [p, p * 3];
  const bboxPaddingPoints = [
    [p, p],
    [paddings[0], paddings[1]],
    [Math.trunc(paddings[0] * 1.5), Math.trunc(paddings[1] * 1.5)],
    [paddings[0] * 2, paddings[1] * 2],
    [Math.trunc(paddings[0] * 2.5), Math.trunc(paddings[1] * 2.5)],
  ];

  let chosenCrop = null;
  let poly = null;
  for (const crop of bboxPaddingPoints) {
    const fitRes = fitStripCenterline(cv, blurGrayMat, ksize, crop);
    if (fitRes.success) {
      chosenCrop = crop;
      poly = fitRes.poly;
      break;
    }
  }
  if (!chosenCrop) return { ok: false };

  const [cy, cx] = chosenCrop;
  const h = bboxMat.rows - 2 * cy;
  const w = bboxMat.cols - 2 * cx;
  const rect = new cv.Rect(cx, cy, w, h);

  const bboxCrop = bboxMat.roi(rect);
  const grayCrop = blurGrayMat.roi(rect);
  const bboxContig = bboxCrop.clone();
  const grayContig = grayCrop.clone();
  bboxCrop.delete();
  grayCrop.delete();

  try {
    const bboxFloat = Float32Array.from(bboxContig.data);
    const outFloat = Float32Array.from(bboxContig.data);
    const grayData = grayContig.data;

    const grid = buildStripGrid(h, w, poly, PATCH_HSIZE);
    // out[Y, X] = (204, 255, 102)
    for (let i = 0; i < grid.X.length; i++) {
      const idx = (grid.Y[i] * w + grid.X[i]) * 3;
      outFloat[idx] = 204;
      outFloat[idx + 1] = 255;
      outFloat[idx + 2] = 102;
    }

    bboxShadowCorrection(bboxFloat, outFloat, grayData, h, w, poly, PATCH_HSIZE);

    let edgeRes = { found: false, edges: [0, 0], line: null };
    outer: for (const lengthErrorrate of [0.0127, 0.0254, 0.0381]) {
      for (const measure of ['mean', 'median', 'max']) {
        edgeRes = findEdges(grayData, w, grid, measure, poly, STRIP_LENGTH, outFloat, lengthErrorrate);
        if (edgeRes.found) break outer;
      }
    }

    if (!edgeRes.found) {
      edgeRes = findEdgesBent(grayData, w, grid, outFloat, poly, STRIP_LENGTH);
      if (!edgeRes.found) return { ok: false };
    }

    const maskRes = buildCombinedMasks(
      edgeRes.edges,
      edgeRes.line,
      h,
      w,
      grid,
      PATCH_POINTS,
      PATCH_HSIZE,
      STRIP_LENGTH
    );
    if (!maskRes.success) {
      return { ok: false, error: 'NOSTRIP' };
    }

    const colors = extractColorsFromMask(bboxFloat, maskRes.masks);
    const refMasks = buildRefMasks(roiMat.rows, roiMat.cols, REF_POINTS, PATCH_HSIZE);
    const refColors = extractColorsFromMask(roiMat.data, refMasks);
    Object.assign(colors, refColors);

    return {
      ok: true,
      outFloat,
      outH: h,
      outW: w,
      masks: maskRes.masks,
      colors,
    };
  } finally {
    bboxContig.delete();
    grayContig.delete();
  }
}

export function analyzeStrip(cv, bboxMat, roiMat) {
  const startTime = performance.now();
  const gray = new cv.Mat();
  const blur = new cv.Mat();

  try {
    cv.cvtColor(bboxMat, gray, cv.COLOR_BGR2GRAY);
    cv.medianBlur(gray, blur, 5);

    let lastError = 'STRIP';
    for (const ksize of [5, 10, 15]) {
      const res = processWithKsize(cv, bboxMat, blur, ksize, roiMat);
      if (res.ok) {
        return {
          success: true,
          outFloat: res.outFloat,
          outH: res.outH,
          outW: res.outW,
          masks: res.masks,
          colors: res.colors,
          elapsedMs: performance.now() - startTime,
        };
      }
      if (res.error) lastError = res.error;
    }

    return {
      success: false,
      error: lastError,
      elapsedMs: performance.now() - startTime,
    };
  } finally {
    gray.delete();
    blur.delete();
  }
}
