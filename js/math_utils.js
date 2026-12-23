/**
 * 수치 연산 유틸리티 (NumPy / SciPy 함수의 1:1 JS 구현)
 * - sortPoints
 * - fitLineSoftL1 (scipy.optimize.least_squares(loss='soft_l1', f_scale=0.1))
 * - polyfitDeg3Residual (np.polyfit(y, x, 3, full=True))
 * - PchipInterpolator (scipy.interpolate.PchipInterpolator)
 * - quantile, median, mean, std
 */

export function sortPoints(points) {
  // 좌측상단(x+y min), 우측상단(x-y max), 우측하단(x+y max), 좌측하단(x-y min)
  let minSumIdx = 0;
  let maxSumIdx = 0;
  let minDiffIdx = 0;
  let maxDiffIdx = 0;

  let minSum = Infinity;
  let maxSum = -Infinity;
  let minDiff = Infinity;
  let maxDiff = -Infinity;

  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i];
    const s = x + y;
    const d = x - y;
    if (s < minSum) {
      minSum = s;
      minSumIdx = i;
    }
    if (s > maxSum) {
      maxSum = s;
      maxSumIdx = i;
    }
    if (d < minDiff) {
      minDiff = d;
      minDiffIdx = i;
    }
    if (d > maxDiff) {
      maxDiff = d;
      maxDiffIdx = i;
    }
  }

  return [
    [points[minSumIdx][0], points[minSumIdx][1]],
    [points[maxDiffIdx][0], points[maxDiffIdx][1]],
    [points[maxSumIdx][0], points[maxSumIdx][1]],
    [points[minDiffIdx][0], points[minDiffIdx][1]],
  ];
}

export function dist2D(p1, p2) {
  return Math.hypot(p1[0] - p2[0], p1[1] - p2[1]);
}

export function meanArray(arr) {
  if (!arr.length) return 0;
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s / arr.length;
}

export function medianArray(arr) {
  if (!arr.length) return 0;
  const sorted = Float64Array.from(arr).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

export function quantileArray(arr, q) {
  if (!arr.length) return 0;
  const sorted = Float64Array.from(arr).sort();
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * 1차 직선 y_target ≈ p0 * x_in + p1 에 대한 soft_l1 로버스트 회귀
 * scipy.optimize.least_squares(lambda p: p[0]*x + p[1] - y, p0, loss='soft_l1', f_scale=0.1)
 */
export function fitLineSoftL1(xArr, yArr, initSlope = 0, initIntercept = 0, fScale = 0.1, maxIter = 50) {
  const n = xArr.length;
  if (n === 0) return { success: false, x: [initSlope, initIntercept], sumAbsFun: Infinity };
  if (n === 1) return { success: true, x: [0, yArr[0]], sumAbsFun: 0 };

  let a = initSlope;
  let b = initIntercept;
  const invS2 = 1.0 / (fScale * fScale);

  // IRLS: soft_l1 rho(z) = 2*(sqrt(1+z)-1) => weight = 1 / sqrt(1 + (r/s)^2)
  for (let iter = 0; iter < maxIter; iter++) {
    let sW = 0;
    let sWX = 0;
    let sWY = 0;
    let sWXX = 0;
    let sWXY = 0;

    for (let i = 0; i < n; i++) {
      const xi = xArr[i];
      const yi = yArr[i];
      const r = a * xi + b - yi;
      const w = 1.0 / Math.sqrt(1.0 + r * r * invS2);
      sW += w;
      sWX += w * xi;
      sWY += w * yi;
      sWXX += w * xi * xi;
      sWXY += w * xi * yi;
    }

    const det = sWXX * sW - sWX * sWX;
    if (Math.abs(det) < 1e-12) {
      break;
    }

    const newA = (sWXY * sW - sWX * sWY) / det;
    const newB = (sWXX * sWY - sWX * sWXY) / det;

    const da = Math.abs(newA - a);
    const db = Math.abs(newB - b);
    a = newA;
    b = newB;

    if (da < 1e-9 && db < 1e-9) break;
  }

  let sumAbsFun = 0;
  for (let i = 0; i < n; i++) {
    sumAbsFun += Math.abs(a * xArr[i] + b - yArr[i]);
  }

  return {
    success: Number.isFinite(a) && Number.isFinite(b),
    x: [a, b],
    sumAbsFun,
  };
}

/**
 * 3차 다항 회귀 잔차 제곱합 계산 (np.polyfit(y, x, 3, full=True) 잔차와 동일)
 */
export function polyfitDeg3Residual(yArr, xArr) {
  const n = yArr.length;
  const deg = 3;
  const m = deg + 1;
  if (n <= m) return 0.0;

  // 수치 안정성을 위해 y를 정규화한 Vandermonde 행렬로 정규방정식 풀이
  let yMin = Infinity;
  let yMax = -Infinity;
  for (let i = 0; i < n; i++) {
    if (yArr[i] < yMin) yMin = yArr[i];
    if (yArr[i] > yMax) yMax = yArr[i];
  }
  const yMid = 0.5 * (yMin + yMax);
  const yScale = Math.max(1e-6, 0.5 * (yMax - yMin));

  // 정규방정식 A^T A c = A^T x (4x4 가우스 소거법, 부분 피벗팅)
  const ata = Array.from({ length: m }, () => new Float64Array(m));
  const atx = new Float64Array(m);

  for (let i = 0; i < n; i++) {
    const t = (yArr[i] - yMid) / yScale;
    const basis = [1, t, t * t, t * t * t];
    const xi = xArr[i];
    for (let r = 0; r < m; r++) {
      atx[r] += basis[r] * xi;
      for (let c = 0; c < m; c++) {
        ata[r][c] += basis[r] * basis[c];
      }
    }
  }

  // Gaussian elimination with partial pivoting
  const aug = ata.map((row, i) => {
    const r = new Float64Array(m + 1);
    r.set(row);
    r[m] = atx[i];
    return r;
  });

  for (let col = 0; col < m; col++) {
    let pivotRow = col;
    for (let r = col + 1; r < m; r++) {
      if (Math.abs(aug[r][col]) > Math.abs(aug[pivotRow][col])) {
        pivotRow = r;
      }
    }
    if (pivotRow !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivotRow];
      aug[pivotRow] = tmp;
    }
    const piv = aug[col][col];
    if (Math.abs(piv) < 1e-12) continue;
    for (let r = col + 1; r < m; r++) {
      const factor = aug[r][col] / piv;
      for (let c = col; c <= m; c++) {
        aug[r][c] -= factor * aug[col][c];
      }
    }
  }

  const coeff = new Float64Array(m);
  for (let r = m - 1; r >= 0; r--) {
    let sum = aug[r][m];
    for (let c = r + 1; c < m; c++) {
      sum -= aug[r][c] * coeff[c];
    }
    coeff[r] = Math.abs(aug[r][r]) < 1e-12 ? 0 : sum / aug[r][r];
  }

  let resid = 0.0;
  for (let i = 0; i < n; i++) {
    const t = (yArr[i] - yMid) / yScale;
    const pred = coeff[0] + coeff[1] * t + coeff[2] * t * t + coeff[3] * t * t * t;
    const diff = pred - xArr[i];
    resid += diff * diff;
  }
  return resid;
}

/**
 * SciPy PchipInterpolator (Fritsch-Carlson 단조 3차 에르미트 보간) 1:1 구현
 */
export class PchipInterpolator {
  constructor(x, y) {
    this.x = Float64Array.from(x);
    this.y = Float64Array.from(y);
    this.n = this.x.length;
    this.d = this._computeSlopes(this.x, this.y);
  }

  _computeSlopes(x, y) {
    const n = x.length;
    const d = new Float64Array(n);
    if (n === 2) {
      const slope = (y[1] - y[0]) / (x[1] - x[0]);
      d[0] = slope;
      d[1] = slope;
      return d;
    }

    const h = new Float64Array(n - 1);
    const mk = new Float64Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
      h[i] = x[i + 1] - x[i];
      mk[i] = (y[i + 1] - y[i]) / h[i];
    }

    // 내부 점: 가중 조화 평균 (동일 부호일 때만)
    for (let i = 1; i < n - 1; i++) {
      if (mk[i - 1] === 0 || mk[i] === 0 || Math.sign(mk[i - 1]) !== Math.sign(mk[i])) {
        d[i] = 0;
      } else {
        const w1 = 2 * h[i] + h[i - 1];
        const w2 = h[i] + 2 * h[i - 1];
        d[i] = (w1 + w2) / (w1 / mk[i - 1] + w2 / mk[i]);
      }
    }

    // 양 끝점: SciPy _edge_case 구현과 동일
    d[0] = this._edgeSlope(h[0], h[1], mk[0], mk[1]);
    d[n - 1] = this._edgeSlope(h[n - 2], h[n - 3], mk[n - 2], mk[n - 3]);
    return d;
  }

  _edgeSlope(h0, h1, m0, m1) {
    let slope = ((2 * h0 + h1) * m0 - h0 * m1) / (h0 + h1);
    if (Math.sign(slope) !== Math.sign(m0)) {
      slope = 0;
    } else if (Math.sign(m0) !== Math.sign(m1) && Math.abs(slope) > Math.abs(3 * m0)) {
      slope = 3 * m0;
    }
    return slope;
  }

  evaluate(xv) {
    const { x, y, d, n } = this;
    // 구간 탐색
    let i = 0;
    if (xv <= x[0]) {
      i = 0;
    } else if (xv >= x[n - 1]) {
      i = n - 2;
    } else {
      let lo = 0;
      let hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (x[mid] <= xv) lo = mid;
        else hi = mid;
      }
      i = lo;
    }

    const h = x[i + 1] - x[i];
    const t = (xv - x[i]) / h;
    const t2 = t * t;
    const t3 = t2 * t;

    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;

    return h00 * y[i] + h10 * h * d[i] + h01 * y[i + 1] + h11 * h * d[i + 1];
  }
}
