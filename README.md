# 전해질 3항목(Ca · Na · Cl) 소변검사 무서버 웹앱

별도의 백엔드 서버나 DB 서버 없이 **휴대폰 브라우저 안에서 직접 알고리즘을 실행**하고, 결과를 **구글 시트에 저장**하는 정적 웹앱입니다.

## 폴더 구조

```text
webapp/
├── index.html                        # 모바일 웹앱 메인 페이지
├── css/style.css                     # 모바일 UI 스타일
├── js/
│   ├── config.js                     # 좌표, 레퍼런스, 레벨→판정값/농도 변환표(LEVEL_MAP)
│   ├── math_utils.js                 # soft_l1 회귀, 3차 다항 잔차, PCHIP 단조 보간
│   ├── black_box.js                  # QR + 블랙박스 + ROI 템플릿 매칭 (black_box.py 포팅)
│   ├── strip.js                      # 스트립 검출 + 그림자 보정 + RGB 추출 (strip.py 포팅)
│   ├── estimate.js                   # PCHIP 색보정 + KNN 판정 + 마스크 렌더 (estimate.py 포팅)
│   ├── sheets.js                     # Google Apps Script 연동 + 로컬 히스토리/CSV 내보내기
│   └── app.js                        # UI 및 파이프라인 컨트롤러
├── assets/
│   ├── roi_template.jpg              # ROI 템플릿 이미지
│   └── 220620_SU_training_data.csv   # 3항목 KNN 학습 데이터
└── google_apps_script.gs             # 구글 시트에 붙여넣을 Apps Script 코드
```

---

## 1. 무료 무서버 배포 방법 (휴대폰에서 바로 접속)

정적 파일만으로 구성되어 있으므로 아래 중 가장 편한 곳으로 배포하면 HTTPS 주소가 생기고 휴대폰 카메라를 바로 쓸 수 있습니다.

### 방법 A: Netlify Drop (가장 빠름, 1분 완료)
1. [app.netlify.com/drop](https://app.netlify.com/drop) 접속
2. `webapp` 폴더 전체를 브라우저로 드래그 앤 드롭
3. 생성된 `https://xxxx.netlify.app` 주소를 휴대폰에서 열면 끝!

### 방법 B: GitHub Pages (무료 영구 호스팅)
1. GitHub 저장소에 `webapp/` 폴더 내용을 업로드
2. 저장소 `Settings > Pages > Branch` 선택 후 저장
3. `https://<아이디>.github.io/<저장소명>/` 주소로 휴대폰 접속

### 로컬 PC에서 바로 테스트하기
```powershell
cd z:\Python\Algorithm\Algorithm_5items\20240327_electro\webapp
python -m http.server 8000
```
브라우저에서 `http://localhost:8000` 접속

---

## 2. 구글 시트 DB 연동 방법 (3분 완료)

1. 결과를 저장할 **Google Sheets** 문서를 새로 만듭니다.
2. 상단 메뉴 `확장 프로그램` → `Apps Script` 클릭
3. 기본 코드를 지우고 `webapp/google_apps_script.gs` 내용을 그대로 붙여넣고 저장
4. 우측 상단 `배포` → `새 배포` 클릭
   - 유형: **웹 앱**
   - 다음 사용자 권한으로 실행: **나**
   - 액세스 권한이 있는 사용자: **모든 사용자**
5. 발급된 URL(`https://script.google.com/macros/s/.../exec`)을 복사
6. 웹앱 우측 상단 `⚙️ 시트 설정`에 붙여넣고 `연결 테스트` → `설정 저장` 클릭
   - 코드에 기본 URL을 고정하고 싶다면 `js/config.js`의 `DEFAULT_GOOGLE_SHEETS_URL`에 입력하면 됩니다.

---

## 3. 농도 · 판정값 표 및 학습 데이터 교체

- **레벨 → 판정값(Neg, 1+~4+) · 농도 수정**: `js/config.js` 안의 `LEVEL_MAP` 수정
- **실제 전해질 시약 RGB 학습 데이터 교체**: `assets/220620_SU_training_data.csv` 교체 (`category,R,G,B,expected` 형식 유지)
