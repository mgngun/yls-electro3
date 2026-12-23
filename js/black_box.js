/**
 * 블랙박스 / QR / ROI 인식 모듈 (urine_strip/black_box.py 1:1 JS 포팅 + 모바일 카메라 보강)
 * - 1순위: QR 코드 디코딩(jsQR + 확대/샤프닝/적응형 이진화) + ROI 템플릿 매칭(>= 0.85)
 * - 2순위(모바일 저해상도/미세 흔들림 폴백): QR이 작아 디코딩이 안 되어도
 *   ROI 템플릿 유사도(>= 0.90)가 높고, 정방향이 역방향보다 명확히 우세하며,
 *   우측 상단 QR 영역에 실제 패턴(표준편차 > 20)이 존재하면 정상 카드로 인식
 */
import { BBOX_POINTS, ROI_SIZE, QR_CENTERS, QR_SIZE } from './config.js';
import { sortPoints, dist2D } from './math_utils.js';

function decodeQrFromGray(cv, jsQR, grayMat) {
  const rgba = new cv.Mat();
  try {
    cv.cvtColor(grayMat, rgba, cv.COLOR_GRAY2RGBA);
    const clamped = new Uint8ClampedArray(rgba.data);
    const decoded = jsQR(clamped, rgba.cols, rgba.rows, {
      inversionAttempts: 'attemptBoth',
    });
    return decoded && decoded.data ? decoded.data : '';
  } finally {
    rgba.delete();
  }
}

function measureGrayStd(grayMat) {
  const data = grayMat.data;
  const n = data.length;
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += data[i];
  const mean = sum / n;
  let v = 0;
  for (let i = 0; i < n; i++) {
    const d = data[i] - mean;
    v += d * d;
  }
  return Math.sqrt(v / n);
}

function testQr(cv, jsQR, roiGray, centers, size) {
  const h = roiGray.rows;
  const w = roiGray.cols;
  // 약간의 원근 오차를 고려해 QR 탐색 영역을 1.2배 여유 있게 크롭
  const hw = (size[0] * 1.2) / 2;
  const hh = (size[1] * 1.2) / 2;
  const [xc, yc] = centers;

  const x0 = Math.trunc(Math.max(xc - hw, 0));
  const y0 = Math.trunc(Math.max(yc - hh, 0));
  const x1 = Math.trunc(Math.min(xc + hw, w));
  const y1 = Math.trunc(Math.min(yc + hh, h));
  if (x1 <= x0 || y1 <= y0) return { code: '', qrStd: 0 };

  const rect = new cv.Rect(x0, y0, x1 - x0, y1 - y0);
  const baseArea = roiGray.roi(rect);
  const qrStd = measureGrayStd(baseArea);

  try {
    // 1) 원본 + medianBlur + Otsu 시도
    for (const ksize of [1, 3, 5]) {
      const area = new cv.Mat();
      const binary = new cv.Mat();
      try {
        if (ksize > 1) {
          cv.medianBlur(baseArea, area, ksize);
        } else {
          baseArea.copyTo(area);
        }

        let code = decodeQrFromGray(cv, jsQR, area);
        if (code.length > 0) return { code, qrStd };

        cv.threshold(area, binary, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
        code = decodeQrFromGray(cv, jsQR, binary);
        if (code.length > 0) return { code, qrStd };
      } finally {
        area.delete();
        binary.delete();
      }
    }

    // 2) 작은/살짝 흐린 QR 대응: 2배 확대 + 샤프닝 + 적응형 이진화 시도
    const up = new cv.Mat();
    const gblur = new cv.Mat();
    const sharp = new cv.Mat();
    const adap = new cv.Mat();
    try {
      cv.resize(baseArea, up, new cv.Size(baseArea.cols * 2, baseArea.rows * 2), 0, 0, cv.INTER_CUBIC);
      cv.GaussianBlur(up, gblur, new cv.Size(0, 0), 1.8);
      cv.addWeighted(up, 1.7, gblur, -0.7, 0, sharp);

      let code = decodeQrFromGray(cv, jsQR, sharp);
      if (code.length > 0) return { code, qrStd };

      cv.adaptiveThreshold(sharp, adap, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, 31, 6);
      code = decodeQrFromGray(cv, jsQR, adap);
      if (code.length > 0) return { code, qrStd };
    } finally {
      up.delete();
      gblur.delete();
      sharp.delete();
      adap.delete();
    }

    return { code: '', qrStd };
  } finally {
    baseArea.delete();
  }
}

/**
 * 입력 BGR cv.Mat에서 블랙박스/QR/ROI를 추출합니다.
 * 반환되는 roi, bbox, crop Mat은 호출자가 사용 후 .delete() 해야 합니다.
 */
export function detectBlackBox(cv, jsQR, inputBgr, templateGray, minAreaRatio = 0.008) {
  const startTime = performance.now();
  const points = sortPoints(BBOX_POINTS);
  const dstPtsMat = cv.matFromArray(4, 1, cv.CV_32FC2, [
    points[0][0], points[0][1],
    points[1][0], points[1][1],
    points[2][0], points[2][1],
    points[3][0], points[3][1],
  ]);

  const bgr = new cv.Mat();
  const gray = new cv.Mat();
  const blur = new cv.Mat();

  let bestRoi = null;
  let bestBbox = null;
  let bestBboxPoints = null;
  let bestQr = '';
  let bestMatching = 0;

  // QR이 미세하게 흐려 디코딩이 실패한 경우를 위한 고정밀 템플릿 매칭 폴백 후보
  let fbRoi = null;
  let fbBbox = null;
  let fbPoints = null;
  let fbMatching = 0;
  let globalMaxMatch = 0;

  try {
    if (inputBgr.rows < inputBgr.cols) {
      cv.rotate(inputBgr, bgr, cv.ROTATE_90_COUNTERCLOCKWISE);
    } else {
      inputBgr.copyTo(bgr);
    }

    cv.cvtColor(bgr, gray, cv.COLOR_BGR2GRAY);
    cv.medianBlur(gray, blur, 5);

    const minArea = gray.rows * gray.cols * minAreaRatio;
    const x0 = Math.trunc(points[0][0]);
    const y0 = Math.trunc(points[0][1]);
    const x1 = Math.trunc(points[2][0]);
    const y1 = Math.trunc(points[2][1]);
    const bboxRect = new cv.Rect(x0, y0, x1 - x0, y1 - y0);
    const roiCvSize = new cv.Size(ROI_SIZE[0], ROI_SIZE[1]);

    for (const ksize of [5, 10, 15, 20]) {
      const kernel = cv.Mat.ones(ksize, ksize, cv.CV_8U);
      const edge = new cv.Mat();
      const binary = new cv.Mat();
      const contours = new cv.MatVector();
      const hierarchy = new cv.Mat();

      let maxMatching = 0;
      let iterRoi = null;
      let iterBbox = null;
      let iterPts = null;
      let iterQr = '';

      try {
        cv.morphologyEx(blur, edge, cv.MORPH_GRADIENT, kernel);
        cv.threshold(edge, binary, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
        cv.findContours(binary, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

        for (let i = 0; i < contours.size(); i++) {
          const contour = contours.get(i);
          const approx = new cv.Mat();
          try {
            const epsilon = 0.02 * cv.arcLength(contour, true);
            cv.approxPolyDP(contour, approx, epsilon, true);
            const area = cv.contourArea(approx);

            if (approx.rows >= 4 && area > minArea) {
              const rawPts = [];
              const data = approx.data32S;
              for (let p = 0; p < approx.rows; p++) {
                rawPts.push([data[p * 2], data[p * 2 + 1]]);
              }

              let pt0 = sortPoints(rawPts);
              if (dist2D(pt0[0], pt0[1]) > dist2D(pt0[1], pt0[2])) {
                pt0 = [pt0[1], pt0[2], pt0[3], pt0[0]];
              }
              const pt1 = [pt0[2], pt0[3], pt0[0], pt0[1]];

              // 두 방향(0°, 180°)의 템플릿 유사도를 모두 계산해 비교
              const candidates = [];
              for (const pts of [pt0, pt1]) {
                const srcPtsMat = cv.matFromArray(4, 1, cv.CV_32FC2, [
                  pts[0][0], pts[0][1],
                  pts[1][0], pts[1][1],
                  pts[2][0], pts[2][1],
                  pts[3][0], pts[3][1],
                ]);
                const M = cv.getPerspectiveTransform(srcPtsMat, dstPtsMat);
                const roi = new cv.Mat();
                const roiGray = new cv.Mat();
                const res = new cv.Mat();
                try {
                  cv.warpPerspective(bgr, roi, M, roiCvSize);
                  cv.cvtColor(roi, roiGray, cv.COLOR_BGR2GRAY);
                  cv.matchTemplate(roiGray, templateGray, res, cv.TM_CCORR_NORMED);
                  const { maxVal } = cv.minMaxLoc(res);
                  if (maxVal > globalMaxMatch) globalMaxMatch = maxVal;

                  // 템플릿 유사도가 일정 이상일 때만 무거운 QR 디코딩 실행 (속도 최적화)
                  let qr = '';
                  let qrStd = 0;
                  if (maxVal >= 0.80) {
                    const qrRes = testQr(cv, jsQR, roiGray, QR_CENTERS, QR_SIZE);
                    qr = qrRes.code;
                    qrStd = qrRes.qrStd;
                  }

                  candidates.push({ pts, maxVal, qr, qrStd, roi: roi.clone() });
                } finally {
                  srcPtsMat.delete();
                  M.delete();
                  roi.delete();
                  roiGray.delete();
                  res.delete();
                }
              }

              try {
                // 1순위: QR 코드가 정상 디코딩된 후보
                for (const c of candidates) {
                  if (c.qr.length > 0 && c.maxVal > maxMatching) {
                    maxMatching = c.maxVal;
                    if (iterRoi) iterRoi.delete();
                    if (iterBbox) iterBbox.delete();
                    iterRoi = c.roi.clone();
                    const sub = c.roi.roi(bboxRect);
                    iterBbox = sub.clone();
                    sub.delete();
                    iterPts = c.pts;
                    iterQr = c.qr;
                  }
                }

                // 2순위 폴백: QR이 살짝 흐려 디코딩 실패했지만 템플릿 유사도가 매우 높고
                // 정방향이 역방향(180°)보다 명확히 우세하며 QR 위치에 패턴(std > 20)이 있는 경우
                if (candidates.length === 2) {
                  const [c0, c1] = candidates;
                  const winner = c0.maxVal >= c1.maxVal ? c0 : c1;
                  const loser = c0.maxVal >= c1.maxVal ? c1 : c0;
                  if (
                    winner.maxVal >= 0.895 &&
                    winner.maxVal - loser.maxVal >= 0.015 &&
                    winner.qrStd >= 20 &&
                    winner.maxVal > fbMatching
                  ) {
                    fbMatching = winner.maxVal;
                    if (fbRoi) fbRoi.delete();
                    if (fbBbox) fbBbox.delete();
                    fbRoi = winner.roi.clone();
                    const sub = winner.roi.roi(bboxRect);
                    fbBbox = sub.clone();
                    sub.delete();
                    fbPoints = winner.pts;
                  }
                }
              } finally {
                for (const c of candidates) c.roi.delete();
              }
            }
          } finally {
            contour.delete();
            approx.delete();
          }
        }

        if (maxMatching >= 0.85 && iterQr.length > 0) {
          bestMatching = maxMatching;
          bestRoi = iterRoi;
          bestBbox = iterBbox;
          bestBboxPoints = iterPts;
          bestQr = iterQr;
          iterRoi = null;
          iterBbox = null;
          break;
        }
      } finally {
        kernel.delete();
        edge.delete();
        binary.delete();
        contours.delete();
        hierarchy.delete();
        if (iterRoi) iterRoi.delete();
        if (iterBbox) iterBbox.delete();
      }
    }

    // 1순위 실패 시 2순위 고정밀 템플릿 매칭 폴백 채택
    if (!bestRoi && fbRoi && fbBbox && fbPoints) {
      bestRoi = fbRoi;
      bestBbox = fbBbox;
      bestBboxPoints = fbPoints;
      bestMatching = fbMatching;
      bestQr = 'TEMPLATE_FALLBACK';
      fbRoi = null;
      fbBbox = null;
    }

    if (bestRoi && bestBbox && bestBboxPoints) {
      const [pnt0, pnt1, pnt2, pnt3] = bestBboxPoints;
      const xl = Math.trunc(Math.max(0, Math.min(pnt0[0], pnt3[0]) - 300));
      const xr = Math.trunc(Math.min(bgr.cols, Math.max(pnt1[0], pnt2[0]) + 350));
      const yt = Math.trunc(Math.max(0, Math.min(pnt0[1], pnt1[1]) - 150));
      const yb = Math.trunc(Math.min(bgr.rows, Math.max(pnt3[1], pnt2[1]) + 150));

      const cropRect = new cv.Rect(xl, yt, Math.max(1, xr - xl), Math.max(1, yb - yt));
      const cropSub = bgr.roi(cropRect);
      const crop = cropSub.clone();
      cropSub.delete();

      return {
        success: true,
        roi: bestRoi,
        bbox: bestBbox,
        crop,
        qr: bestQr,
        maxMatching: bestMatching,
        elapsedMs: performance.now() - startTime,
      };
    }

    return {
      success: false,
      error: 'QR_BBOX',
      detail: `입력 ${bgr.cols}x${bgr.rows}, 최대 유사도 ${globalMaxMatch.toFixed(3)}`,
      elapsedMs: performance.now() - startTime,
    };
  } finally {
    dstPtsMat.delete();
    bgr.delete();
    gray.delete();
    blur.delete();
    if (fbRoi) fbRoi.delete();
    if (fbBbox) fbBbox.delete();
  }
}
