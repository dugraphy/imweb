/**
 * ============================================================================
 * 아임웹 Open API(v3, OAuth2)로 전체 상품 + 카테고리(브랜드) + 요약설명(차종/연료/시즌)을
 * 긁어와 products.json 파일로 저장
 * ============================================================================
 * Node.js 환경(GitHub Actions 등)에서 주기적으로 실행하는 스크립트입니다.
 *
 * ▶ 필요한 환경변수
 *   IMWEB_CLIENT_ID / IMWEB_CLIENT_SECRET / IMWEB_REFRESH_TOKEN / IMWEB_UNIT_CODE
 *   (선택) GH_PAT, GITHUB_REPOSITORY - 리프레시 토큰 자동 갱신용
 *
 * ▶ 카테고리 트리 규칙 (2026-08-18 변경)
 *   최상위 카테고리 이름으로 "타이어" / "오일" 두 트리를 구분합니다.
 *   "오일" 트리는 한 단계 더 들어가서 "엔진오일" / "브레이크오일"로 다시 나뉩니다.
 *
 *     타이어(최상위) > 한국타이어(브랜드, 리프) / 금호타이어(브랜드, 리프) ...
 *     오일(최상위)   > 엔진오일(중간) > 킥스(브랜드, 리프) / 모빌(브랜드, 리프) ...
 *                    > 브레이크오일(중간) > 펠릭스(브랜드, 리프) ...
 *
 *   "자식이 없는(children이 빈 배열인) 카테고리"만 브랜드 필터 대상으로 취급하는 건
 *   기존과 동일합니다. 새 브랜드를 추가하실 땐 반드시 위 트리 구조를 그대로 지켜서
 *   말단(리프) 카테고리로 만들어주세요. 이 구조 밖에 있는 카테고리에 속한 상품은
 *   타입을 판별할 수 없어 동기화 대상에서 제외됩니다.
 *
 * ▶ 상품 타입별 필드
 *   - 타이어(category: "tire")
 *       width / profile / rim   (상품명에서 정규식으로 파싱, 예: "245/50R20")
 *   - 오일(category: "oil")
 *       oilType: "engine-oil" | "brake-oil"  (소속된 중간 카테고리로 결정)
 *       - 엔진오일: viscosity  (상품명에서 파싱, 예: "5W-30")
 *       - 브레이크오일: dotGrade  (상품명에서 파싱, 예: "DOT4")
 *   상품명에서 해당 패턴을 찾지 못하면 그 상품은 필터 데이터에서 제외됩니다.
 *
 * ▶ 추천상품 규칙 (2026-08-24 추가)
 *   상품 타입(타이어/오일) 상관없이 모든 상품에 적용됩니다.
 *   요약 설명에 "추천" 글자가 포함되어 있으면 recommended: true, 없으면 false.
 *   관리자가 요약설명에 "#추천" 해시태그만 넣었다 뺐다 하면 "추천순" 정렬 노출을
 *   자유롭게 컨트롤할 수 있습니다. 위젯에서는 recommended:true인 상품을 먼저,
 *   그 다음 나머지를 원래 순서 그대로 보여주는 식으로 사용합니다.
 *
 * ▶ 차종 / 연료타입 / 시즌 규칙
 *   상품 상세 API의 simpleContent(요약 설명) 텍스트에서 키워드를 찾아 자동 분류합니다.
 *   [차종 - 타이어 상품에 적용]
 *     - "전기차" 포함 → 전기차
 *     - "SUV" 또는 "RV" 포함 → RV/SUV
 *     - "승용" 포함 → 승용
 *   [시즌 - 타이어 상품에만 적용] (2026-08-24 추가)
 *     - "올시즌" 포함 → 올시즌
 *     - "윈터" 또는 "겨울용" 포함 → 윈터
 *     - "썸머" 또는 "여름용" 포함 → 썸머
 *     여러 개가 동시에 감지되면 먼저 매치되는 것 하나만 사용합니다(상품당 시즌 1개 가정).
 *     아무 키워드도 없으면 season은 빈 문자열('')이 되고, 이 상품은 시즌 필터로
 *     걸러지지 않고 항상 노출됩니다. 요약설명에 "#올시즌" 처럼 해시태그로 적어주셔도
 *     정규식이 "올시즌"이라는 글자만 보기 때문에 정상 인식됩니다.
 *   [연료타입 - 엔진오일 상품에만 적용, 브레이크오일에는 적용 안 함]
 *     - "가솔린" 포함 → 가솔린
 *     - "디젤" 포함 → 디젤
 *     - "LPG" 포함 → LPG
 *     - "하이브리드" 포함 → 하이브리드
 *   요약 설명에 해당 단어가 없으면 그 필터 대상에서 제외됩니다(항상 노출).
 *   상품 개수만큼 상세 API를 추가로 호출하므로, 상품이 많아지면 동기화 시간이 늘어납니다.
 *
 * ▶ 상세 API 장애 방어 (2026-08-14 추가)
 *   아임웹 게이트웨이가 순간적으로 "upstream connect error..." 같은 비-JSON 응답을
 *   200으로 내려주는 경우가 있습니다. 이때 fetchProductDetail이 예외를 던지면 전체
 *   동기화가 죽으므로, 해당 상품 하나만 건너뛰고(차종/연료/시즌 정보 없이) 계속 진행합니다.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');

const CLIENT_ID     = process.env.IMWEB_CLIENT_ID;
const CLIENT_SECRET = process.env.IMWEB_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.IMWEB_REFRESH_TOKEN;
const UNIT_CODE     = process.env.IMWEB_UNIT_CODE;

const GH_PAT             = process.env.GH_PAT || null;
const GITHUB_REPOSITORY  = process.env.GITHUB_REPOSITORY || null;

const OUTPUT_FILE = path.join(__dirname, 'products.json');

// 최상위 카테고리 이름 ↔ 상품 타입 매핑
// 아임웹 관리자에서 카테고리 이름을 이 값과 정확히 똑같이 만들어주세요.
const TOP_CATEGORY_MAP = {
  '타이어': 'tire',
  '오일': 'oil'
};

// "오일" 최상위 밑, 두 번째 단계(중간) 카테고리 이름 ↔ 오일 세부 타입 매핑
const OIL_MID_CATEGORY_MAP = {
  '엔진오일': 'engine-oil',
  '브레이크오일': 'brake-oil'
};

// 타이어/오일 모두 같은 위젯 페이지 안에서 탭으로 전환하는 구조라
// href 경로는 대분류(category) 기준으로만 나눕니다.
const SHOP_PATH_BY_TYPE = {
  tire: '/tirelist',
  oil: '/oillist'
};

if (!CLIENT_ID || !CLIENT_SECRET || !REFRESH_TOKEN || !UNIT_CODE) {
  console.error('IMWEB_CLIENT_ID / IMWEB_CLIENT_SECRET / IMWEB_REFRESH_TOKEN / IMWEB_UNIT_CODE 환경변수가 모두 필요합니다.');
  process.exit(1);
}

async function refreshAccessToken() {
  const body = new URLSearchParams({
    grantType: 'refresh_token',
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_TOKEN
  });
  const res = await fetch('https://openapi.imweb.me/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  const json = await res.json();
  if (!res.ok || !json?.data?.accessToken) {
    throw new Error('토큰 갱신 실패: ' + JSON.stringify(json));
  }
  return json.data;
}

async function fetchAllProducts(accessToken) {
  const all = [];
  let page = 1;
  const limit = 100;
  while (true) {
    const url = `https://openapi.imweb.me/products?page=${page}&limit=${limit}&unitCode=${encodeURIComponent(UNIT_CODE)}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    const json = await res.json();
    if (!res.ok || json.statusCode !== 200) throw new Error('상품 조회 실패: ' + JSON.stringify(json));
    all.push(...(json.data.list || []));
    console.log(`상품 page ${page}/${json.data.totalPage} 완료 (누적 ${all.length}/${json.data.totalCount})`);
    if (page >= json.data.totalPage) break;
    page++;
    await sleep(200);
  }
  return all;
}

// 카테고리 트리를 codeToName 맵 + 리프 코드 집합 +
// (리프 코드 → 최상위 타입) 맵 + (리프 코드 → 오일 세부 타입) 맵으로 평탄화
async function fetchCategoryMap(accessToken) {
  const url = `https://openapi.imweb.me/products/shop-categories?unitCode=${encodeURIComponent(UNIT_CODE)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  const json = await res.json();
  if (!res.ok || json.statusCode !== 200) throw new Error('카테고리 조회 실패: ' + JSON.stringify(json));

  const codeToName = new Map();
  const leafCodes = new Set();
  const leafCodeToType = new Map();     // leafCode -> 'tire' | 'oil'
  const leafCodeToOilType = new Map();  // leafCode -> 'engine-oil' | 'brake-oil' (오일일 때만)

  function walk(nodes, pathNames) {
    (nodes || []).forEach(node => {
      codeToName.set(node.categoryCode, node.name);
      const newPath = pathNames.concat(node.name);

      if (!node.children || node.children.length === 0) {
        leafCodes.add(node.categoryCode);

        const topName = newPath[0];
        const type = TOP_CATEGORY_MAP[topName] || null;
        if (type) {
          leafCodeToType.set(node.categoryCode, type);

          if (type === 'oil' && newPath.length >= 2) {
            const midName = newPath[1];
            const oilType = OIL_MID_CATEGORY_MAP[midName] || null;
            if (oilType) leafCodeToOilType.set(node.categoryCode, oilType);
          }
        }
      } else {
        walk(node.children, newPath);
      }
    });
  }
  walk(json.data, []);

  return { codeToName, leafCodes, leafCodeToType, leafCodeToOilType };
}

// 상품 상세 조회 (요약설명/차종/연료/시즌용). 실패해도 절대 예외를 던지지 않고 null을 반환합니다.
async function fetchProductDetail(accessToken, prodNo, retries = 1) {
  const url = `https://openapi.imweb.me/products/${prodNo}?unitCode=${encodeURIComponent(UNIT_CODE)}`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });

      let json;
      try {
        json = await res.json();
      } catch (parseErr) {
        console.warn(`상품 ${prodNo} 상세 응답이 JSON이 아님 (attempt ${attempt + 1}/${retries + 1}): ${parseErr.message}`);
        json = null;
      }

      if (json && res.ok && json.statusCode === 200) {
        return json.data;
      }

      console.warn(`상품 ${prodNo} 상세 조회 실패 (attempt ${attempt + 1}/${retries + 1}), 차종/연료/시즌 분류 건너뜀`);
    } catch (networkErr) {
      console.warn(`상품 ${prodNo} 상세 조회 중 네트워크 오류 (attempt ${attempt + 1}/${retries + 1}): ${networkErr.message}`);
    }

    if (attempt < retries) await sleep(500);
  }

  return null;
}

function stripHtml(html) {
  return String(html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function detectVehicleTypes(summaryText) {
  const types = [];
  if (/전기차/.test(summaryText)) types.push('전기차');
  if (/\bRV\b/i.test(summaryText) || /SUV/i.test(summaryText)) types.push('RV/SUV');
  if (/승용/.test(summaryText)) types.push('승용');
  return types;
}

// 시즌은 (다중 선택이 아니라) 상품 하나당 보통 하나이므로 첫 매치만 사용합니다.
// 타이어 상품에만 적용합니다. "#올시즌" 처럼 해시태그로 적어도 글자만 보므로 인식됩니다.
function detectSeason(summaryText) {
  if (/올시즌/.test(summaryText)) return '올시즌';
  if (/윈터|겨울용/.test(summaryText)) return '윈터';
  if (/썸머|여름용/.test(summaryText)) return '썸머';
  return '';
}

// 상품 타입 상관없이 공통으로 적용. 요약설명에 "추천"(예: "#추천") 글자가 있으면 true.
function detectRecommended(summaryText) {
  return /추천/.test(summaryText);
}

// 연료타입은 (다중 선택이 아니라) 상품 하나당 보통 하나이므로 첫 매치만 사용합니다.
// 엔진오일 상품에만 사용하며, 브레이크오일에는 적용하지 않습니다.
function detectFuelType(summaryText) {
  if (/가솔린/.test(summaryText)) return '가솔린';
  if (/디젤/.test(summaryText)) return '디젤';
  if (/LPG/i.test(summaryText)) return 'LPG';
  if (/하이브리드/i.test(summaryText)) return '하이브리드';
  return '';
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 타이어 규격 파싱: "245/50R20 ..." → { width, profile, rim }
function parseTireSize(title) {
  const m = String(title || '').match(/(\d{3})\s*\/\s*(\d{2})\s*R\s*(\d{2})/i);
  if (!m) return null;
  return { width: +m[1], profile: +m[2], rim: +m[3] };
}

// 엔진오일 점도등급 파싱: "킥스 KIXX GX5 5W-30" → "5W-30"
// 공백/하이픈 표기가 섞여 있어도("5W30", "5W 30") "5W-30" 형태로 정규화합니다.
function parseViscosity(title) {
  const m = String(title || '').match(/(\d{1,2})\s*W\s*-?\s*(\d{2})/i);
  if (!m) return null;
  return `${m[1]}W-${m[2]}`;
}

// 브레이크오일 DOT등급 파싱: "펠릭스 FELIX DOT4 브레이크 오일" → "DOT4"
// "DOT 4", "dot4", "DOT5.1" 처럼 표기가 섞여도 "DOT4" / "DOT5.1" 형태로 정규화합니다.
function parseDotGrade(title) {
  const m = String(title || '').match(/DOT\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (!m) return null;
  return `DOT${m[1]}`;
}


async function updateGithubSecret(name, value, maxAttempts = 6) {
  if (!GH_PAT || !GITHUB_REPOSITORY) {
    console.log('GH_PAT 또는 GITHUB_REPOSITORY가 없어 시크릿 자동 갱신은 건너뜁니다.');
    return false;
  }
  const sodium = require('libsodium-wrappers');
  await sodium.ready;
  const [owner, repo] = GITHUB_REPOSITORY.split('/');
  const headers = { Authorization: `Bearer ${GH_PAT}`, Accept: 'application/vnd.github+json' };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const keyRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/secrets/public-key`, { headers });
      if (!keyRes.ok) {
        throw Object.assign(new Error(`공개키 조회 실패 (${keyRes.status}): ${await keyRes.text()}`), { status: keyRes.status });
      }
      const keyData = await keyRes.json();
      if (!keyData || !keyData.key) throw new Error('공개키 응답에 key 필드가 없습니다');

      const binKey = sodium.from_base64(keyData.key, sodium.base64_variants.ORIGINAL);
      const encBytes = sodium.crypto_box_seal(sodium.from_string(value), binKey);
      const encrypted = sodium.to_base64(encBytes, sodium.base64_variants.ORIGINAL);

      const putRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/secrets/${name}`, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ encrypted_value: encrypted, key_id: keyData.key_id })
      });
      if (putRes.ok) {
        console.log(`GitHub Secret [${name}] 갱신 완료`);
        return true;
      }
      throw Object.assign(new Error(`시크릿 저장 실패 (${putRes.status}): ${await putRes.text()}`), { status: putRes.status });
    } catch (err) {
      // 상태코드가 없거나(네트워크 오류), 5xx, 429만 재시도. 401/403/404/422는 재시도해도 소용없음
      const retryable = !err.status || err.status >= 500 || err.status === 429;
      console.error(`시크릿 자동 갱신 실패 (시도 ${attempt}/${maxAttempts}): ${err.message}`);
      if (!retryable || attempt === maxAttempts) return false;
      await sleep(Math.min(5000 * 2 ** (attempt - 1), 60000));
    }
  }
  return false;
}

async function main() {
  console.log('액세스 토큰 갱신 중...');
  const tokenData = await refreshAccessToken();
  const accessToken = tokenData.accessToken;
  console.log('토큰 갱신 완료. scope:', tokenData.scope);

  let secretSaveFailed = false;
  if (tokenData.refreshToken && tokenData.refreshToken !== REFRESH_TOKEN) {
    const saved = await updateGithubSecret('IMWEB_REFRESH_TOKEN', tokenData.refreshToken);
    if (!saved) {
      secretSaveFailed = true;
      console.error('⚠️ 새 리프레시 토큰 저장 실패: 다음 실행부터 30170 에러가 납니다. 재인증이 필요합니다.');
    }
  }

  console.log('카테고리 조회 중...');
  const { codeToName, leafCodes, leafCodeToType, leafCodeToOilType } = await fetchCategoryMap(accessToken);
  console.log(`카테고리 ${codeToName.size}개 조회 완료 (브랜드 대상 리프 카테고리 ${leafCodes.size}개)`);

  console.log('전체 상품 조회 중...');
  const rawProducts = await fetchAllProducts(accessToken);
  console.log(`총 ${rawProducts.length}개 상품 조회 완료`);

  console.log('상품별 요약설명(차종/연료/시즌) 조회 중...');
  const products = [];
  let detailFailCount = 0;
  let skippedNoType = 0;
  let skippedNoOilType = 0;
  let skippedNoPattern = 0;

  for (const p of rawProducts) {
    const productLeafCodes = (p.categories || []).filter(code => leafCodes.has(code));

    // 이 상품이 속한 리프 카테고리들 중, 최상위 타입(tire/oil)이 매핑된 것을 찾음
    const productType = productLeafCodes
      .map(code => leafCodeToType.get(code))
      .find(Boolean);

    if (!productType) {
      // "타이어" 또는 "오일" 최상위 카테고리 밑에 속하지 않은 상품은 판별 불가 → 제외
      skippedNoType++;
      continue;
    }

    let oilType = null;
    if (productType === 'oil') {
      oilType = productLeafCodes
        .map(code => leafCodeToOilType.get(code))
        .find(Boolean);

      if (!oilType) {
        // "오일" 밑이긴 한데 "엔진오일"/"브레이크오일" 중간 카테고리에 속하지 않은 경우 → 제외
        skippedNoOilType++;
        continue;
      }
    }

    const brands = productLeafCodes
      .map(code => codeToName.get(code))
      .filter(Boolean);

    let sizeFields = null;
    if (productType === 'tire') {
      const parsed = parseTireSize(p.name);
      if (!parsed) { skippedNoPattern++; continue; }
      sizeFields = { width: parsed.width, profile: parsed.profile, rim: parsed.rim };
    } else if (oilType === 'engine-oil') {
      const viscosity = parseViscosity(p.name);
      if (!viscosity) { skippedNoPattern++; continue; }
      sizeFields = { viscosity };
    } else if (oilType === 'brake-oil') {
      const dotGrade = parseDotGrade(p.name);
      if (!dotGrade) { skippedNoPattern++; continue; }
      sizeFields = { dotGrade };
    }

    const detail = await fetchProductDetail(accessToken, p.prodNo);
    if (!detail) detailFailCount++;
    const summaryText = detail ? stripHtml(detail.simpleContent) : '';

    // recommended는 타입 상관없이 모든 상품에 공통으로 붙습니다.
    let extraFields = { recommended: detectRecommended(summaryText) };
    if (productType === 'tire') {
      extraFields.vehicle = detectVehicleTypes(summaryText);
      extraFields.season = detectSeason(summaryText);
    } else if (oilType === 'engine-oil') {
      extraFields.fuelType = detectFuelType(summaryText);
    }
    // 브레이크오일은 연료타입/시즌 필드를 붙이지 않지만, recommended는 붙습니다.

    products.push({
      idx: p.prodNo,
      category: productType,               // 'tire' | 'oil'
      ...(oilType ? { oilType } : {}),      // 'engine-oil' | 'brake-oil' (오일일 때만)
      name: p.name,
      price: p.price,
      oldPrice: p.priceOrg,
      img: (p.productImages && p.productImages[0]) || '',
      href: `${SHOP_PATH_BY_TYPE[productType]}?idx=${p.prodNo}`,
      brands,
      ...sizeFields,
      ...extraFields
    });

    await sleep(150);
  }

  if (detailFailCount > 0) {
    console.warn(`상세 조회 실패한 상품 ${detailFailCount}개 (차종/연료/시즌 정보 없이 저장됨, 동기화는 정상 완료)`);
  }
  if (skippedNoType > 0) {
    console.warn(`"타이어"/"오일" 최상위 카테고리에 속하지 않아 제외된 상품 ${skippedNoType}개`);
  }
  if (skippedNoOilType > 0) {
    console.warn(`"오일" 밑이지만 "엔진오일"/"브레이크오일"에 속하지 않아 제외된 상품 ${skippedNoOilType}개`);
  }
  if (skippedNoPattern > 0) {
    console.warn(`이름에서 규격/점도/DOT등급을 파싱하지 못해 제외된 상품 ${skippedNoPattern}개`);
  }

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(products, null, 2), 'utf-8');
  console.log(`저장 완료: ${OUTPUT_FILE} (${products.length}개 상품)`);
  
  if (secretSaveFailed) process.exitCode = 1;
}

main().catch(err => {
  console.error('동기화 실패:', err);
  process.exit(1);
});
