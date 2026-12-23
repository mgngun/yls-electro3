/**
 * 블랙박스 / QR / ROI 인식 모듈 (urine_strip/black_box.py 1:1 JS 포팅)
 */
import { BBOX_POINTS, ROI_SIZE, QR_CENTERS, QR_SIZE } from './config.js';
import { sortPoints, dist2D } from './math_utils.js';

function decodeQrFromGray(cv, jsQR, grayMat) {
  const rgba = new cv.Mat();
  try {
    cv.cvtColor(grayMat, rgba, cv.COLOR_GRAY2RGBA);
    const clamped = new Uint8ClampedArray(rgba.data);
    const decoded = jsQR(clamped, rgba.cols, rgba.rows, {
      inversionAttempts: 'dontInvert',
    });
    return decoded && decoded.data ? decoded.data : '';
  } finally {
    rgba.delete();
  }
}

function testQr(cv, jsQR, roiBgr, centers, size) {
  const gray = new cv.Mat();
  try {
    cv.cvtColor(roiBgr, gray, cv.COLOR_BGR2GRAY);
    const h = gray.rows;
    const w = gray.cols;
    const hw = size[0] / 2;
    const hh = size[1] / 2;
    const [xc, yc] = centers;

    const x0 = Math.trunc(Math.max(xc - hw, 0));
    const y0 = Math.trunc(Math.max(yc - hh, 0));
    const x1 = Math.trunc(Math.min(xc + hw, w));
    const y1 = Math.trunc(Math.min(yc + hh, h));
    if (x1 <= x0 || y1 <= y0) return '';

    const rect = new cv.Rect(x0, y0, x1 - x0, y1 - y0);
    const baseArea = gray.roi(rect);

    try {
      for (const ksize of [1, 3, 5, 7, 9]) {
        const area = new cv.Mat();
        const binary = new cv.Mat();
        try {
          if (ksize > 1) {
            cv.medianBlur(baseArea, area, ksize);
          } else {
            baseArea.copyTo(area);
          }

          let code = decodeQrFromGray(cv, jsQR, area);
          if (code.length > 0) return code;

          cv.threshold(area, binary, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
          code = decodeQrFromGray(cv, jsQR, binary);
          if (code.length > 0) return code;
        } finally {
          area.delete();
          binary.delete();
        }
      }
      return '';
    } finally {
      baseArea.delete();
    }
  } finally {
    gray.delete();
  }
}

/**
 * 입력 BGR cv.Mat에서 블랙박스/QR/ROI를 추출합니다.
 * 반환되는 roi, bbox, crop Mat은 호출자가 사용 후 .delete() 해야 합니다.
 */
export function detectBlackBox(cv, jsQR, inputBgr, templateGray, minAreaRatio = 0.01) {
  const startTime = performance.now();
  const points = sortPoints(BBOX_POINTS);
  const dstPtsMat = cv.matFromArray(4, 1, cv.CV_32FC2, [
    points[0][0], points[0][1],
    points[1][0], points[1][1],
    points[2][0], points[2][1],
    points[3][0], points[3][1],
  ]);

  let bgr = new cv.Mat();
  const gray = new cv.Mat();
  const blur = new cv.Mat();

  let bestRoi = null;
  let bestBbox = null;
  let bestBboxPoints = null;
  let bestQr = '';
  let bestMatching = 0;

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

              for (const pts of [pt0, pt1]) {
                const srcPtsMat = cv.matFromArray(4, 1, cv.CV_32FC2, [
                  pts[0][0], pts[0][1],
                  pts[1][0], pts[1][1],
                  pts[2][0], pts[2][1],
                  pts[3][0], pts[3][1],
                ]);
                const M = cv.getPerspectiveTransform(srcPtsMat, dstPtsMat);
                const roi = new cv.Mat();
                try {
                  cv.warpPerspective(bgr, roi, M, roiCvSize);
                  const qr = testQr(cv, jsQR, roi, QR_CENTERS, QR_SIZE);

                  if (qr.length > 0) {
                    const roiGray = new cv.Mat();
                    const res = new cv.Mat();
                    try {
                      cv.cvtColor(roi, roiGray, cv.COLOR_BGR2GRAY);
                      cv.matchTemplate(roiGray, templateGray, res, cv.TM_CCORR_NORMED);
                      const { maxVal } = cv.minMaxLoc(res);

                      if (maxVal > maxMatching) {
                        maxMatching = maxVal;
                        if (iterRoi) iterRoi.delete();
                        if (iterBbox) iterBbox.delete();
                        iterRoi = roi.clone();
                        const sub = roi.roi(bboxRect);
                        iterBbox = sub.clone();
                        sub.delete();
                        iterPts = pts;
                        iterQr = qr;
                      }
                    } finally {
                      roiGray.delete();
                      res.delete();
                    }
                  }
                } finally {
                  srcPtsMat.delete();
                  M.delete();
                  roi.delete();
                }
              }
            }
          } finally {
            contour.delete();
            approx.delete();
          }
        }

        if (maxMatching >= 0.9 && iterQr.length > 0) {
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
      elapsedMs: performance.now() - startTime,
    };
  } finally {
    dstPtsMat.delete();
    bgr.delete();
    gray.delete();
    blur.delete();
  }
}
