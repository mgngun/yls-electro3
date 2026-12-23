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

  for (const [r0, r1] of [