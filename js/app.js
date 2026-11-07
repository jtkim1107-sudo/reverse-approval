/* ============================================================
   주식회사 리버스 전자결재 시스템 — Supabase 연동 버전
   - 정적 웹앱 (GitHub Pages) + Supabase (DB/인증)
   - 모든 직원이 같은 데이터를 실시간 공유
   ============================================================ */

"use strict";

/* ---------- Supabase 연결 ---------- */
const SUPA_URL = "https://lqdgoqlkfckifqyjhnon.supabase.co";
const SUPA_KEY = "sb_publishable_MV6Ph9WOrv0nzVIvseXlLw_O5WhfQPv"; // publishable key (공개 가능)
const sb = window.supabase.createClient(SUPA_URL, SUPA_KEY);
window.sb = sb;   // 분리 모듈(js/sales_statistics_panel.js)이 세션 JWT를 재사용하려고 참조해요

// 쿠팡 WING 실제 제출 backend (taltal-server, GCP Compute Engine). 이 프론트는
// 여기로 "제출 요청"만 보내고(내 Supabase 로그인 세션 JWT를 그대로 실어서),
// 실제 WING 세션/쿠키/제출 로직은 전부 저 서버 안에서만 처리돼요 - 이 파일에는
// WING 관련 비밀정보가 전혀 없어요.
const WING_SUBMIT_API_BASE = "https://34-30-248-218.sslip.io";

// 2026-09-07 [live_stock ERP 화면 배선, 사용자 명시 "기존 live inventory
// API/발주추천 API를 READ-only로 조합"] taltal-server(위 WING_SUBMIT_API_BASE,
// 같은 GCP 서버)의 새 read 전용 경로(/api/coupang/rg-inventory-live)를 그대로
// 씀 - 새 서버/새 시크릿을 만들지 않고, 이미 이 화면이 로그인 시 갖고 있는
// Supabase 세션 JWT를 그대로 재사용(WING 제출과 동일한 인증 방식).
const LIVE_STOCK_API_BASE = WING_SUBMIT_API_BASE;
// 2026-09-07 [live 조회 안정성 수정, 사용자 명시 실측 사고 - cold cache에서
// fallback 재현됨] 기존 8000ms 단일 timeout이 taltal-server의 TTL 캐시가
// 콜드일 때(28개 상품 bulk+per-vid fallback 조회, rg_live_inventory_helper.py
// 문서상 최대 7~12초 예상) 실측으로 부족한 것을 실제 브라우저 세션에서
// 재현·확인함.
//
// *** timeout만 늘리기 vs timeout+제한된 1회 retry 비교(사용자 명시 요청) ***
// - timeout만 늘리면(예: 15000ms) 매번 최악의 경우 15초를 기다려야 함(성공
//   케이스도 콜드 캐시 첫 진입마다 그만큼 느려짐 체감).
// - retry는 "무한 retry 금지"만 지키면 오히려 유리함: taltal-server의
//   get_cached_live_rg_inventory()는 클라이언트가 timeout으로 fetch를
//   중단해도 서버 쪽 동기 처리(Coupang API 호출)는 이미 시작된 요청이라
//   계속 실행돼 TTL 캐시를 채움 - 그래서 짧은 대기 후 재시도하면 이미 캐시가
//   따뜻해져 있어 두 번째 시도가 훨씬 빨리 끝날 가능성이 높음(실측: 콜드
//   ~8초+ vs 웜 900ms 수준).
// *** 최종 선택: timeout을 10000ms로 소폭만 늘리고, 실패(timeout/네트워크
// 오류)시에만 정확히 1회만 재시도 - 그 이상은 절대 재시도 안 함(사용자 명시
// "무한 retry 금지") ***. non-ok HTTP 응답(401 등, 재시도해도 안 고쳐지는
// 문제)은 재시도 대상에서 제외.
const LIVE_STOCK_FETCH_TIMEOUT_MS = 10000;
const LIVE_STOCK_FETCH_MAX_ATTEMPTS = 2; // 최초 1회 + 재시도 최대 1회 = 합계 2회, 그 이상 없음

async function _fetchLiveStockMapAttempt(vendorItemIds, jwt, forceRefresh) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIVE_STOCK_FETCH_TIMEOUT_MS);
  try {
    const qs = `vids=${encodeURIComponent(vendorItemIds.join(","))}${forceRefresh ? "&force_refresh=true" : ""}`;
    const resp = await fetch(
      `${LIVE_STOCK_API_BASE}/api/coupang/rg-inventory-live?${qs}`,
      { headers: { Authorization: `Bearer ${jwt}` }, signal: controller.signal },
    );
    if (!resp.ok) return { outcome: "http_error", ok: false, map: {} };
    const body = await resp.json().catch(() => null);
    return { outcome: "ok", ok: true, map: (body && body.live_stock_map) || {} };
  } catch (e) {
    // AbortError(timeout) 또는 네트워크 오류 - 재시도 가치가 있는 케이스
    return { outcome: "network_or_timeout", ok: false, map: {} };
  } finally {
    clearTimeout(timer);
  }
}

// 2026-09-07 [live_stock ERP 화면 배선, 사용자 명시] 지정한 vendor_item_id들의
// 실시간 로켓그로스 재고를 taltal-server에서 조회 - Supabase 스키마 변경/WRITE
// 전혀 없음(이 함수는 조회만, 그것도 taltal-server가 이미 하고 있음).
//
// *** 실패해도 화면이 절대 안 죽음(사용자 명시) *** - 로그인 세션 없음/
// 네트워크 오류/timeout/서버 오류/JSON 파싱 실패 전부 잡아서 {ok:false,
// map:{}}를 반환해요 - 호출부(mergeLiveStockIntoRows)가 이 경우 모든 행을
// 기존 스냅샷 기준으로 그대로 보여주되, "실시간 조회 실패"임을 화면에
// 명확히 표시해요(연동 자체가 안 된 것과 구분 - stockSourceBadgeHtml 참고).
// ok:true인데 특정 vid가 map에 없는 것도 정상(그 SKU만 live 데이터가 없다는
// 뜻 - taltal-server가 이미 그렇게 설계됨).
// 2026-09-08 [PHASE 9 STEP 2, 사용자 명시 실측 지적] forceRefresh=true면
// taltal-server의 5분 TTL 캐시를 우회하고 실제 Coupang API를 다시 조회하도록
// force_refresh 쿼리파라미터를 실어 보냄(서버 쪽 rg_live_inventory_helper.
// get_cached_live_rg_inventory(..., force_refresh=True) 배선과 짝) - 예전엔
// 이 값 자체가 서버로 전달 안 돼서 "새로고침"을 눌러도 서버 캐시가 안 비워짐.
async function fetchLiveStockMap(vendorItemIds, forceRefresh = false) {
  if (!vendorItemIds.length) return { ok: true, map: {} };
  const { data: { session } } = await sb.auth.getSession().catch(() => ({ data: {} }));
  const jwt = session?.access_token;
  if (!jwt) return { ok: false, map: {} };

  let lastResult = { ok: false, map: {} };
  for (let attempt = 1; attempt <= LIVE_STOCK_FETCH_MAX_ATTEMPTS; attempt++) {
    const result = await _fetchLiveStockMapAttempt(vendorItemIds, jwt, forceRefresh);
    if (result.outcome === "ok") return { ok: true, map: result.map };
    if (result.outcome === "http_error") return { ok: false, map: {} }; // 재시도해도 안 고쳐짐 - 즉시 포기
    lastResult = { ok: false, map: {} }; // network_or_timeout - 재시도 대상(루프가 최대 1회만 더 돎)
  }
  return lastResult;
}

// 2026-09-07 [live_stock ERP 화면 배선, 사용자 명시 "현재재고 = live 우선,
// pending/incoming/available_stock는 기존 Supabase 데이터 유지"] purchase_
// recommendations 행에 live_stock_map을 merge - current_stock을 live 값으로
// override하기 *전에* 원래 BigQuery 스냅샷 값을 snapshot_stock에 보존해두고,
// incoming_qty/available_stock/pending 관련 필드는 이 함수가 절대 안 건드림
// (기존 컬럼 그대로). r._liveFetchOk는 화면 전용 임시 플래그(Supabase에 저장
// 안 됨) - stockSourceBadgeHtml()이 "연동 전"과 "이번엔 조회 실패"를 구분해서
// 보여주는 데 씀.
function mergeLiveStockIntoRows(rows, liveResult) {
  const { ok, map } = liveResult;
  rows.forEach(r => {
    r._liveFetchOk = ok;
    const live = map[r.vendor_item_id];
    if (live && live.live_stock != null) {
      r.snapshot_stock = r.current_stock;
      r.current_stock = live.live_stock;
      r.live_stock = live.live_stock;
      r.stock_source = "COUPANG_RG_LIVE";
      r.stock_updated_at = live.stock_updated_at || null;
    }
  });
  return rows;
}

const VAPID_PUBLIC_KEY = "BDGjrHCi-tBEuRwLkJ5HGtuB32VcQNwF69x1T0XJZy4QyUsO7D9RlWEfbVaXL-qQXI9S9JgRGJikX4DkdBFqbf4";

const ACCOUNTS = ["상품매입비", "운반비", "복리후생비", "여비교통비", "접대비", "소모품비", "지급수수료", "광고선전비", "통신비", "차량유지비", "교육훈련비", "기타"];
const PAY_METHODS = ["법인카드", "개인카드(환급)", "계좌이체", "현금"];

/* ---------- 전역 상태 ---------- */
let me = null;      // 내 프로필 {id, name, dept, role, approver}
let USERS = [];     // 전체 프로필
let loginTarget = null;

/* ---------- 유틸 ---------- */
const fmt = n => (Number(n) || 0).toLocaleString("ko-KR");
// 금액 입력칸은 쉼표가 섞여 들어오므로, 읽을 때는 반드시 이걸로 (Number("1,000")은 NaN)
const numOf = v => Number(String(v ?? "").replace(/,/g, "")) || 0;
// 입력칸 초기값용: 값이 있으면 쉼표를 붙이고, 없으면 빈칸
const cfv = v => (v == null || v === "" ? "" : fmt(v));
// class="comma" 입력칸: 숫자를 치는 즉시 1,000,000 식으로 쉼표를 붙인다 (커서 위치 유지)
document.addEventListener("input", e => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || !el.classList.contains("comma")) return;
  const before = el.value;
  const caret = el.selectionStart ?? before.length;
  const digitsLeft = before.slice(0, caret).replace(/\D/g, "").length; // 커서 왼쪽의 숫자 개수
  const neg = before.trim().startsWith("-");
  const digits = before.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
  const formatted = digits ? (neg ? "-" : "") + Number(digits).toLocaleString("ko-KR") : (neg ? "-" : "");
  if (formatted === before) return;
  el.value = formatted;
  let pos = 0, seen = 0;
  while (pos < formatted.length && seen < digitsLeft) { if (/\d/.test(formatted[pos])) seen++; pos++; }
  try { el.setSelectionRange(pos, pos); } catch (_) { /* 일부 브라우저 미지원 무시 */ }
});
const pad2 = n => String(n).padStart(2, "0");
// 항상 한국(KST) 기준. 기기 시간대에 의존하면 해외에서 접속했을 때 하루 어긋난 채로 저장됨
const KST = { timeZone: "Asia/Seoul" };
const today = () =>
  new Intl.DateTimeFormat("en-CA", { ...KST, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date());
const nowStr = () => {
  const t = new Intl.DateTimeFormat("en-GB", { ...KST, hour: "2-digit", minute: "2-digit", hour12: false })
    .format(new Date());
  return `${today()} ${t}`;
};
// 2026-09-08 [오전 7시 매출 브리핑] "어제"도 today()와 동일하게 KST 기준으로 계산
// (기기 시간대에 의존하면 자정 근처에 하루 어긋날 수 있음 - today()와 같은 이유)
const yesterday = () => {
  const d = new Date(`${today()}T00:00:00+09:00`);
  d.setDate(d.getDate() - 1);
  return new Intl.DateTimeFormat("en-CA", { ...KST, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
};
const localDT = ts => {
  const d = new Date(ts);
  if (isNaN(d)) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- 부가세 ----------
   이익은 반드시 '공급가액(부가세 뺀 금액)' 기준으로 계산해야 합니다.
   판매가에는 부가세가 들어있고 원가에는 안 들어있으면, 그 차액만큼 이익이 부풀려 보입니다. */
let vatCfg = { enabled: true, salePriceIncludesVat: true, purchaseCostIncludesVat: false, expenseIncludesVat: true };
const VAT_RATE = 0.1;
// 부가세가 포함된 금액에서 공급가액만 떼어냄
const netAmt = (amount, included) => {
  const a = Number(amount) || 0;
  return (vatCfg.enabled && included) ? Math.round(a / (1 + VAT_RATE)) : a;
};
// 그 거래에 딸린 부가세.
// 부가세가 포함된 금액이면 빼내고, 별도로 적은 금액이면 그 10%를 따로 주고받은 것
const vatAmt = (amount, included) => {
  if (!vatCfg.enabled) return 0;
  const a = Number(amount) || 0;
  return included ? a - netAmt(a, true) : Math.round(a * VAT_RATE);
};
// 제품 정보를 못 찾으면(삭제된 제품 등) 과세로 간주 — 대부분이 과세라 안전한 기본값
const isTaxable = p => (p?.tax_type || "과세") === "과세";
// 매출: 면세 상품은 부가세가 없으므로 판매가 전체가 공급가액
const saleNet = (amount, p) => (isTaxable(p) ? netAmt(amount, vatCfg.salePriceIncludesVat) : Number(amount) || 0);
const saleVat = (amount, p) => (isTaxable(p) ? vatAmt(amount, vatCfg.salePriceIncludesVat) : 0);
const buyNet = (amount, p) => (isTaxable(p) ? netAmt(amount, vatCfg.purchaseCostIncludesVat) : Number(amount) || 0);
const buyVat = (amount, p) => (isTaxable(p) ? vatAmt(amount, vatCfg.purchaseCostIncludesVat) : 0);
const expNet = amount => netAmt(amount, vatCfg.expenseIncludesVat);
const expVat = amount => vatAmt(amount, vatCfg.expenseIncludesVat);

/* 입력칸 옆에 '부가세 포함/별도'를 항상 붙여 준다 — 이걸 헷갈리면 이익이 10% 틀어짐 */
function vatTag(kind) {
  if (!vatCfg.enabled) return "";
  const inc = { sale: vatCfg.salePriceIncludesVat, buy: vatCfg.purchaseCostIncludesVat, exp: vatCfg.expenseIncludesVat }[kind];
  const label = inc ? "부가세 포함" : "부가세 별도";
  const color = inc ? "#2b8a3e" : "#d9480f";
  const bg = inc ? "#ebfbee" : "#fff4e6";
  const tip = inc
    ? "부가세가 들어 있는 금액으로 입력하세요 (고객에게 받는 금액 / 청구된 금액 그대로)"
    : "부가세를 뺀 금액(공급가액)으로 입력하세요 (세금계산서의 '공급가액')";
  return `<span title="${tip}" style="background:${bg};color:${color};border-radius:5px;padding:1px 6px;font-size:11px;font-weight:700;margin-left:4px">${label}</span>`;
}
// 실제로 오간 현금은 언제나 부가세까지 포함된 금액
const vatTagCash = () => vatCfg.enabled
  ? `<span title="통장에 실제로 오간 금액 그대로 입력하세요" style="background:#ebfbee;color:#2b8a3e;border-radius:5px;padding:1px 6px;font-size:11px;font-weight:700;margin-left:4px">부가세 포함</span>`
  : "";

/* 발주서에 찍히는 우리 회사 정보 */
let companyCfg = { name: "주식회사 리버스", biz_no: "", ceo: "", addr: "", phone: "", email: "" };
async function loadCompanyCfg() {
  const { data } = await sb.from("settings").select("value").eq("key", "company").maybeSingle();
  if (data?.value) companyCfg = { ...companyCfg, ...data.value };
  return companyCfg;
}

let vatCfgLoaded = false;
async function loadVatCfg() {
  const { data, error } = await sb.from("settings").select("value").eq("key", "vat").maybeSingle();
  if (error) { vatCfgLoaded = false; return vatCfg; }  // 실패하면 기본값 — 화면에 경고를 띄운다
  if (data?.value) vatCfg = { ...vatCfg, ...data.value };
  vatCfgLoaded = true;
  return vatCfg;
}
// 설정을 못 불러왔으면 숫자를 믿으면 안 되므로 경고
const vatCfgWarning = () => vatCfgLoaded ? "" : `
  <div style="background:#fff4e6;border:1px solid #ffa94d;border-radius:9px;padding:10px;margin-bottom:12px;font-size:13px">
    ⚠️ 부가세 설정을 불러오지 못해 <b>기본값</b>으로 계산했습니다. 화면을 새로고침해 주세요.</div>`;

/* ===== 차량 적재 규격 · 과거 운반비 재사용 (2026-11-06 대표 확인) =====================
 * 운임은 PLT 비례가 아니라 '차량 단위'로 매겨지고, 적재량에 맞춰 꽉 채워 보내요.
 * 그래서 (센터 × 차종)이 같으면 과거 운반비를 그대로 쓸 수 있어요 - 발주 시점엔 PLT 만 알면 됩니다.
 *
 * 세 가지 근거를 섞지 않아요(_loadFillWaitingCardHtml 과 같은 원칙):
 *   규격 = 사람이 확인해준 차량 적재 한도 (아래 값 · 운영 설정에서 수정)
 *   실적 = 과거 운송 기록 (운임의 유일한 출처 - inbound_freight_costs)
 *   정책 = 1PLT 단독 출발 금지 (데이터와 무관)
 * 채워 넣기만 하고 저장은 하지 않아요 - 재무 필드를 조용히 바꾸지 않는다는 기존 원칙(loadPOFreightReview)과 같아요.
 */
const VEHICLE_SPECS_DEFAULT = [
  { type: "1톤", maxPlt: 2 }, { type: "2.5톤", maxPlt: 3 }, { type: "3.5톤", maxPlt: 4 },
  { type: "5톤", maxPlt: 10 }, { type: "5톤축", maxPlt: 12 }, { type: "11톤", maxPlt: 18 },
];
let vehicleSpecs = VEHICLE_SPECS_DEFAULT.map(s => ({ ...s }));
let vehicleSpecsSaved = false;   // settings 에 저장된 값인가 - 아니면 기본값이라 화면에 그렇게 적어요
async function loadVehicleSpecs() {
  const { data, error } = await sb.from("settings").select("value").eq("key", "vehicle_specs").maybeSingle();
  if (error) { vehicleSpecsSaved = false; return vehicleSpecs; }
  const rows = Array.isArray(data?.value) ? data.value : null;
  const clean = (rows || []).filter(s => s && s.type && Number(s.maxPlt) > 0)
    .map(s => ({ type: String(s.type), maxPlt: Number(s.maxPlt) }));
  if (clean.length) { vehicleSpecs = clean; vehicleSpecsSaved = true; }
  else vehicleSpecsSaved = false;
  return vehicleSpecs;
}

// PLT → 차종. 규격이 없거나 PLT 가 비면 추측하지 않고 이유를 돌려줘요.
function vehicleForPlt(plt, specs) {
  const list = (specs || []).filter(s => s && s.type && Number(s.maxPlt) > 0)
    .map(s => ({ type: String(s.type), maxPlt: Number(s.maxPlt) }))
    .sort((a, b) => a.maxPlt - b.maxPlt);
  if (!list.length) return { ok: false, reason: "차량 적재 규격이 등록되지 않았어요 - 운영 설정에서 먼저 등록해 주세요" };
  const n = Number(plt);
  if (!Number.isFinite(n) || n <= 0) return { ok: false, reason: "입고 PLT 를 넣으면 차종과 과거 운반비를 찾아 드려요" };
  if (!Number.isInteger(n)) return { ok: false, reason: "PLT 는 정수로 입력해 주세요" };
  const fit = list.find(s => n <= s.maxPlt);
  if (fit) return { ok: true, over: false, type: fit.type, maxPlt: fit.maxPlt, trucks: 1, slack: fit.maxPlt - n };
  const big = list[list.length - 1];
  return { ok: true, over: true, type: big.type, maxPlt: big.maxPlt, trucks: Math.ceil(n / big.maxPlt), slack: 0 };
}

// 과거 운송 기록에서 지금 조건에 맞는 운반비 후보를 뽑아요.
//   · 무효·대체된 기록(status ≠ ACTIVE)은 제외 - 기존 집계 규칙(inbound_freight.js)과 같아요
//   · 같은 (센터 × 차종) 은 가장 최근 1건만 - 같은 값으로 목록이 길어지지 않게
//   · 정렬: 차종 일치(4) > 센터 일치(2) > 실제 청구(1) > 최신
function freightSuggestions({ costs = [], groups = [], plans = [], vehicleType = null, centerId = null, limit = 6 } = {}) {
  const gById = new Map((groups || []).map(g => [String(g.id), g]));
  const centerByGroup = new Map();
  (plans || []).forEach(p => {
    const k = String(p.shipment_group_id || "");
    if (!k || centerByGroup.has(k) || !p.destination_center_id) return;
    centerByGroup.set(k, p.destination_center_id);
  });
  const seen = new Set();
  const rows = (costs || [])
    .filter(c => (c.status || "ACTIVE") === "ACTIVE")
    .map(c => {
      const k = String(c.shipment_group_id || "");
      const g = gById.get(k) || null;
      return {
        id: c.id, shipmentGroupId: c.shipment_group_id || null,
        gross: Number(c.gross_amount) || 0,
        actual: String(c.basis || "") === "ACTUAL",
        date: String(c.invoice_date || c.date || "").slice(0, 10),
        vehicleType: g && g.vehicle_type ? String(g.vehicle_type) : null,
        vehicleCount: g ? (Number(g.vehicle_count) || 1) : 1,
        plt: g && Number(g.total_pallet_count) > 0 ? Number(g.total_pallet_count) : null,
        centerId: centerByGroup.get(k) || null,
      };
    })
    .filter(r => r.gross > 0)
    .sort((a, b) => (Number(b.actual) - Number(a.actual)) || b.date.localeCompare(a.date))
    .filter(r => {
      const k = `${r.centerId || "-"}|${r.vehicleType || "-"}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  const score = r => (vehicleType && r.vehicleType === vehicleType ? 4 : 0)
    + (centerId && r.centerId === centerId ? 2 : 0) + (r.actual ? 1 : 0);
  return rows.sort((a, b) => (score(b) - score(a)) || b.date.localeCompare(a.date))
    .slice(0, Math.max(1, Number(limit) || 6));
}
const userName = id => (USERS.find(u => u.id === id) || {}).name || "?";
const userRole = id => (USERS.find(u => u.id === id) || {}).role || "";

function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add("hidden"), 2400);
}

function docStatusChip(doc) {
  if (doc.status === "approved") return `<span class="chip approved">승인 완료</span>`;
  if (doc.status === "rejected") return `<span class="chip rejected">반려</span>`;
  const cur = doc.approval_line[doc.current_step];
  return `<span class="chip progress">결재 중 (${userName(cur?.userId)})</span>`;
}

/* ---------- 로그인 ---------- */
async function boot() {
  const { data: { session } } = await sb.auth.getSession();
  if (session) {
    const ok = await enterApp(session.user.id);
    if (ok) return;
  }
  await showLogin();
}

async function showLogin(attempt = 0) {
  document.getElementById("app").classList.add("hidden");
  document.getElementById("login-screen").classList.remove("hidden");
  const { data: profiles, error } = await sb.from("profiles").select("*").order("name");
  const box = document.getElementById("login-users");
  if (error || !profiles?.length) {
    // 서버가 잠시 안 깨어 있을 수 있으므로(무료 플랜 휴면 등) 2·4·8초 간격으로 자동 재시도
    if (attempt < 3) {
      box.innerHTML = `<p style="color:var(--text-sub);font-size:13px">서버에 연결하는 중입니다… (${attempt + 1}/4)</p>`;
      setTimeout(() => showLogin(attempt + 1), 2000 * 2 ** attempt);
    } else {
      box.innerHTML = `
        <p style="color:var(--red);font-size:13px;margin-bottom:10px">서버 연결에 실패했습니다.</p>
        <button class="btn" style="width:100%" onclick="showLogin()">다시 연결</button>`;
    }
  } else {
    USERS = profiles;
    box.innerHTML = profiles.map(u => `
      <button class="login-user-btn" onclick="pickUser('${u.id}')">
        <span class="avatar">${esc(u.name[0])}</span>
        <span><b>${esc(u.name)}</b><small>${esc(u.dept)} · ${esc(u.role)}</small></span>
      </button>`).join("");
  }
}

function pickUser(id) {
  loginTarget = USERS.find(u => u.id === id);
  if (!loginTarget) return;
  document.getElementById("login-users").classList.add("hidden");
  document.getElementById("login-selected").innerHTML =
    `<span class="avatar">${esc(loginTarget.name[0])}</span> ${esc(loginTarget.name)} (${esc(loginTarget.role)})`;
  document.getElementById("login-form").classList.remove("hidden");
  document.getElementById("login-error").textContent = "";
  document.getElementById("login-pw").focus();
}

function resetLoginForm() {
  loginTarget = null;
  document.getElementById("login-form").classList.add("hidden");
  document.getElementById("login-users").classList.remove("hidden");
  document.getElementById("login-pw").value = "";
  document.getElementById("login-error").textContent = "";
}

async function doLogin(ev) {
  ev.preventDefault();
  if (!loginTarget) return false;
  const pw = document.getElementById("login-pw").value;
  const errEl = document.getElementById("login-error");
  errEl.textContent = "";
  const { error } = await sb.auth.signInWithPassword({ email: loginTarget.email, password: pw });
  if (error) {
    errEl.textContent = "비밀번호가 올바르지 않습니다.";
    errEl.className = "login-note error";
    return false;
  }
  await enterApp(loginTarget.id);
  return false;
}

async function enterApp(userId) {
  const { data: profiles, error } = await sb.from("profiles").select("*").order("name");
  if (error || !profiles?.length) return false;
  USERS = profiles;
  me = USERS.find(u => u.id === userId);
  if (!me) { await sb.auth.signOut(); return false; }

  await Promise.all([loadVatCfg(), loadCompanyCfg()]); // 이익 계산 기준이므로 화면을 그리기 전에
  document.getElementById("login-screen").classList.add("hidden");
  document.getElementById("app").classList.remove("hidden");
  document.getElementById("login-pw").value = "";
  renderUserBox();
  if (!location.hash || location.hash === "#/") location.hash = "#/dashboard";
  await route();
  // 이미 알림 권한이 있으면 이 기기 구독을 현재 사용자로 갱신
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    ensurePushSubscribed(false);
  }
  return true;
}

/* ---------- 푸시 알림 ---------- */
function urlB64ToUint8Array(s) {
  const pad = "=".repeat((4 - s.length % 4) % 4);
  const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}

async function ensurePushSubscribed(interactive) {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || typeof Notification === "undefined") {
    if (interactive) toast("이 브라우저는 알림을 지원하지 않습니다. (아이폰은 홈 화면에 추가 후 앱에서 켜주세요)");
    return false;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    let perm = Notification.permission;
    if (perm === "default" && interactive) perm = await Notification.requestPermission();
    if (perm !== "granted") {
      if (interactive) toast("알림 권한이 허용되지 않았습니다");
      return false;
    }
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlB64ToUint8Array(VAPID_PUBLIC_KEY),
      });
    }
    const json = sub.toJSON();
    const { error } = await sb.from("push_subscriptions").upsert(
      { user_id: me.id, endpoint: sub.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth },
      { onConflict: "endpoint" });
    if (error) throw error;
    if (interactive) toast("이 기기에서 알림이 켜졌습니다");
    return true;
  } catch (err) {
    console.error(err);
    if (interactive) toast("알림 설정에 실패했습니다");
    return false;
  }
}

async function logout() {
  await sb.auth.signOut();
  me = null;
  const wingBanner = document.getElementById("wing-session-banner");
  if (wingBanner) { wingBanner.innerHTML = ""; wingBanner.hidden = true; }
  resetLoginForm();
  await showLogin();
}

async function changePassword() {
  const pw = document.getElementById("pw-new").value;
  const pw2 = document.getElementById("pw-new2").value;
  if (pw.length < 6) return toast("비밀번호는 6자 이상이어야 합니다");
  if (pw !== pw2) return toast("두 비밀번호가 일치하지 않습니다");
  const btn = document.getElementById("btn-pw");
  btn.disabled = true;
  const { error } = await sb.auth.updateUser({ password: pw });
  if (error) {
    btn.disabled = false;
    return toast(error.message.includes("different") ? "기존과 다른 비밀번호를 입력하세요" : "변경에 실패했습니다");
  }
  toast("비밀번호가 변경되었습니다");
  document.getElementById("pw-new").value = "";
  document.getElementById("pw-new2").value = "";
  btn.disabled = false;
}

function applyAdminNav() {
  // 2026-09-28 관리자 전용 도구(재입고 WING 복구·재입고 문의 테스트 종료·WING 직접입고 최종수량 정정)는
  // 승인 권한자(me.approver)에게만 사이드바에 노출한다. UI 숨김일 뿐이며, 최종 접근은 각 화면의 me.approver
  // 게이트('승인 권한자만 볼 수 있는 화면')와 서버 RPC(auth.uid())가 강제한다 - 기존 권한보다 넓히지 않는다.
  const admin = !!(me && me.approver);
  document.querySelectorAll(".nav-admin").forEach(el => el.classList.toggle("hidden", !admin));
}

function renderUserBox() {
  document.getElementById("user-avatar").textContent = me.name[0];
  document.getElementById("user-name").textContent = me.name;
  document.getElementById("user-role").textContent = `${me.dept} · ${me.role}`;
  document.getElementById("topbar-user").textContent = `${me.name} (${me.role})`;
  applyAdminNav();
}

/* ---------- 데이터 조회 ---------- */
async function fetchDocs(filter) {
  let q = sb.from("documents").select("*").order("created_at", { ascending: false });
  if (filter?.drafter) q = q.eq("drafter_id", filter.drafter);
  if (filter?.status) q = q.eq("status", filter.status);
  const { data, error } = await q;
  if (error) { toast("문서를 불러오지 못했습니다"); return []; }
  return data || [];
}

function inboxOf(docs) {
  return docs.filter(d => d.status === "progress" && d.approval_line[d.current_step]?.userId === me.id);
}

async function updateBadge() {
  // 2026-09-11 고객문의 새 문의(미답변 + 아직 확인 안 함) 배지 - 실패해도 다른 배지는 그대로
  (async () => {
    const vb = document.getElementById("badge-voc");
    if (!vb || typeof CsInquiries === "undefined") return;
    try {
      const data = await CsInquiries.load(sb);
      const n = data.error ? 0 : CsInquiries.summary(data.rows).pending;
      vb.textContent = n;
      vb.classList.toggle("hidden", !n);
      vb.title = data.error ? "고객문의를 불러오지 못함" : `새 문의 ${n}건`;
    } catch (_) { /* 배지 실패는 조용히 - 고객문의 탭이 오류를 보여줘요 */ }
  })();
  const docs = await fetchDocs({ status: "progress" });
  const n = inboxOf(docs).length;
  const b = document.getElementById("badge-inbox");
  b.textContent = n;
  b.classList.toggle("hidden", n === 0);
  // 내가 받은 미완료 업무 지시 수
  const { count } = await sb.from("tasks").select("id", { count: "exact", head: true })
    .eq("assignee_id", me.id).eq("status", "open");
  const tb = document.getElementById("badge-tasks");
  if (tb) {
    tb.textContent = count || 0;
    tb.classList.toggle("hidden", !count);
  }
  // 발주서: 내 결재 차례 + 입고 대기
  const pb = document.getElementById("badge-po");
  if (pb) {
    const { data: pos } = await sb.from("purchase_orders").select("status,approval_line,current_step");
    const n2 = (pos || []).filter(p =>
      (p.status === "progress" && p.approval_line?.[p.current_step]?.userId === me.id) ||
      ["ordered", "partial"].includes(p.status)).length;
    pb.textContent = n2;
    pb.classList.toggle("hidden", !n2);
  }
  // 쿠팡 입고관리: 처리 대기(rgCanDecide()와 동일 조건 - PRE-FLIGHT 통과 +
  // 승인대기 + 미제출) 건수
  const rb = document.getElementById("badge-rginbound");
  if (rb) {
    const { count: rgCount } = await sb.from("inbound_plans").select("id", { count: "exact", head: true })
      .eq("preflight_status", "PASSED").eq("approval_status", "PENDING_APPROVAL").eq("submit_status", "NOT_SUBMITTED")
      .neq("internal_status", "CANCELLED");   // 2026-09-11 취소된 요청(대체·실패 이력)은 승인 대기 건수에서 제외
    rb.textContent = rgCount || 0;
    rb.classList.toggle("hidden", !rgCount);
  }
}

/* ---------- 영역별 통합 메뉴 ---------- */
// 왼쪽 메뉴에는 대표 영역만 표시하고, 기존 세부 화면은 이 상단 탭에서 전환해요.
// 기존 hash와 render 함수는 그대로 사용하므로 북마크·딥링크·업무 기능은 바뀌지 않아요.
const ERP_AREA_GROUPS = [
  { id: "sales", title: "매출 · 고객", tabs: [
    { href: "sales", label: "매출 내역", routes: ["sales"] },
    { href: "unmatched", label: "누락 매출", routes: ["unmatched"] },
    { href: "voc", label: "리뷰 · 고객문의", routes: ["voc"] },
  ]},
  { id: "purchase", title: "매입 · 상품", tabs: [
    { href: "po", label: "발주서", routes: ["po", "podoc"] },
    { href: "purchases", label: "매입 입력", routes: ["purchases"] },
    { href: "suppliers", label: "거래처", routes: ["suppliers"] },
    { href: "procurement", label: "발주·물류 정보", routes: ["procurement"] },
    { href: "products", label: "제품 마스터", routes: ["products"] },
  ]},
  { id: "inventory", title: "재고 · 발주", tabs: [
    { href: "stockflow/stock", label: "재고 현황 · 발주 판단", routes: ["stockflow/stock"] },
  ]},
  { id: "finance", title: "자금 · 결재", tabs: [
    { href: "cash", label: "자금일보", routes: ["cash"] },
    { href: "vat", label: "부가세", routes: ["vat"] },
    { href: "inbox", label: "결재 대기", routes: ["inbox"] },
    { href: "new", label: "지출결의 작성", routes: ["new"] },
    { href: "drafts", label: "내 기안", routes: ["drafts"] },
    { href: "docs", label: "전체 문서", routes: ["docs", "doc"] },
  ]},
  { id: "inbound", title: "자동 입고", tabs: [
    { href: "stockflow/rginbound", label: "쿠팡 입고관리", routes: ["stockflow/rginbound"] },
    { href: "restockapproval", label: "재입고 후보 승인", routes: ["restockapproval"] },
    { href: "suppliermailapproval", label: "공급처 메일 승인", routes: ["suppliermailapproval"] },
  ]},
  { id: "reports", title: "보고 · 결산", tabs: [
    { href: "briefing", label: "아침 보고서 · 월 결산", routes: ["briefing"] },
    { href: "profit", label: "공헌이익", routes: ["profit"] },
    { href: "report", label: "월별 리포트", routes: ["report"] },
  ]},
  { id: "ads", title: "광고", tabs: [
    { href: "ads", label: "광고 현황", routes: ["ads"] },
    { href: "adprofit", label: "상품별 광고 · 이익", routes: ["adprofit"] },
  ]},
  { id: "work", title: "업무 · 일정", tabs: [
    { href: "tasks", label: "업무 지시", routes: ["tasks"] },
    { href: "calendar", label: "공용 일정", routes: ["calendar"] },
    { href: "team", label: "우리 팀 목표", routes: ["team"] },
  ]},
  { id: "settings", title: "운영 설정", tabs: [
    { href: "settings", label: "설정 · 알림", routes: ["settings"] },
    { href: "channels", label: "판매채널 · SCM 계정", routes: ["channels"] },
  ]},
];

function erpRouteKey(name, param) {
  return name === "stockflow" ? `stockflow/${param || "stock"}` : name;
}
function erpAreaFor(name, param) {
  const key = erpRouteKey(name, param);
  return ERP_AREA_GROUPS.find(area => area.tabs.some(tab => tab.routes.includes(key) || tab.routes.includes(name))) || null;
}
function erpAreaTabsHtml(area, name, param) {
  if (!area || area.tabs.length < 2) return "";
  const key = erpRouteKey(name, param);
  return `<nav class="area-tabs" aria-label="${esc(area.title)} 세부 메뉴">
    ${area.tabs.map(tab => {
      const active = tab.routes.includes(key) || tab.routes.includes(name);
      return `<a href="#/${tab.href}" class="area-tab${active ? " active" : ""}"${active ? ' aria-current="page"' : ""}>${esc(tab.label)}</a>`;
    }).join("")}
  </nav>`;
}

/* ---------- 라우터 ---------- */
const routes = {
  dashboard: { title: "대시보드", render: viewDashboard, after: () => dashboardHydrate() },
  new: { title: "지출결의서 작성", render: viewNewDoc, after: () => addItemRow() },
  inbox: { title: "결재 대기함", render: viewInbox },
  drafts: { title: "내 기안함", render: viewDrafts },
  docs: { title: "전체 문서함", render: viewAllDocs },
  products: { title: "제품 마스터", render: viewProducts },
  channels: { title: "판매채널·SCM 계정", render: viewChannels },
  suppliers: { title: "매입 거래처", render: viewSuppliers },
  procurement: { title: "발주·물류 정보", render: viewProcurementInput },
  // 2026-09-27 재입고 WING 복구(js/restock_wing_recovery.js) - 재입고 택배 입고신청 취소 승인·대체 후보(승인 권한자만). WING 직접입고 취소와 별개
  // 2026-09-27 재입고 후보 승인(js/restock_candidate_approval.js) - 예약 파이프라인이 만든 PENDING_APPROVAL 후보 승인·거절(승인 권한자만, 택배만 승인)
  restockapproval: { title: "재입고 후보 승인", render: () => (globalThis.RestockCandidateApproval ? RestockCandidateApproval.view(sb, me) : "<div class='card'>화면 파일을 불러오지 못했어요</div>") },
  // 2026-09-27 재입고 문의 테스트 종료(js/restock_inquiry_close.js) - 보낸 재입고 문의가 테스트였을 때 문의·대기 재확인을 함께 닫음(승인 권한자만, SMTP·WING 0)
  // 2026-09-27 WING 직접입고 최종수량 정정(js/wing_direct_receipt_fix.js) - SKU 별 확정 기록·발주 입고수량 조정 기록(승인 권한자만, SMTP·WING 0)
  wingreceiptfix: { title: "WING 직접입고 최종수량 정정", render: () => (globalThis.WingReceiptFix ? WingReceiptFix.view(sb, me) : "<div class='card'>화면 파일을 불러오지 못했어요</div>") },
  // 2026-09-28 공급처 메일 발송 승인(js/supplier_mail_approval.js, migration 20260928b) - 승인 필요 공급처 메일 초안 미리보기·승인·거부(승인 권한자만, SMTP 0)
  suppliermailapproval: { title: "공급처 메일 발송 승인", render: () => (globalThis.SupplierMailApproval ? SupplierMailApproval.view(sb, me) : "<div class='card'>화면 파일을 불러오지 못했어요</div>") },
  restockinquiryclose: { title: "재입고 문의 테스트 종료", render: () => (globalThis.RestockInquiryClose ? RestockInquiryClose.view(sb, me) : "<div class='card'>화면 파일을 불러오지 못했어요</div>") },
  restockrecovery: { title: "재입고 WING 복구", render: () => (globalThis.RestockWingRecovery ? RestockWingRecovery.view(sb, me) : "<div class='card'>화면 파일을 불러오지 못했어요</div>") },
  sales: { title: "매출 입력", render: viewSales, after: () => addSaleRow() },
  po: { title: "발주서", render: viewPurchaseOrders },
  podoc: { title: "발주서", render: viewPODoc },
  purchases: { title: "매입 입력", render: viewPurchases, after: () => addBuyRow() },
  profit: { title: "공헌이익", render: viewProfit },
  // 2026-09-16 상품별 광고·이익(js/ad_product_profit.js) - 광고센터 보고서 올리기·조회만(광고 조작 없음)
  adprofit: { title: "상품별 광고·이익", render: () => (globalThis.AdProductProfit ? AdProductProfit.view() : "<div class='card'>화면 파일을 불러오지 못했어요</div>") },
  vat: { title: "부가세", render: viewVat },
  report: { title: "월별 리포트", render: viewReport },
  // 2026-10-03 [ERP 7개 영역 재정리] 6. 하루·월간 브리핑 · 7. 광고 현황(js/ad_status_view.js - VM /api/ad-status)
  briefing: { title: "하루 · 월간 브리핑", render: viewBriefing, after: () => { loadKakaoReportStatus(); loadBriefingHistory(); } },
  ads: { title: "광고 현황", render: () => (globalThis.AdStatusView ? AdStatusView.view({ sb, base: WING_SUBMIT_API_BASE, hash: location.hash }) : "<div class='card'>화면 파일을 불러오지 못했어요</div>") },
  cash: { title: "자금일보", render: viewCash },
  tasks: { title: "업무 지시", render: viewTasks },
  calendar: { title: "공용 일정", render: viewCalendar },
  team: { title: "우리 팀 목표", render: viewTeam },
  settings: { title: "설정 · 알림", render: viewSettings },
  doc: { title: "문서 상세", render: viewDocDetail },
  stockflow: { title: "재고 · 발주 · 입고", render: viewStockFlow },
  voc: { title: "리뷰 · 고객문의", render: viewVoc },
  unmatched: { title: "누락 매출", render: viewUnmatchedSales },
};

// 날짜가 바뀌면 화면 기본 날짜도 따라 옮김 (PWA는 며칠씩 안 닫고 쓰기 때문)
let lastKnownDay = today();
function syncTodayState() {
  const now = today();
  if (now === lastKnownDay) return;
  if (cashDate === lastKnownDay) cashDate = now;
  if (erpMonth === lastKnownDay.slice(0, 7)) erpMonth = now.slice(0, 7);
  lastKnownDay = now;
}

let routeSeq = 0;
async function route() {
  if (!me) return;
  // 2026-09-13 WING 세션 경고(로그인 필요·확인 필요)는 모든 화면 상단에 - 1분 캐시, 5분마다 다시 확인
  globalThis.SalesRefresh?.renderTopBanner?.().catch?.(() => {});
  if (!globalThis.__wingBannerTimer && globalThis.SalesRefresh?.renderTopBanner) {
    globalThis.__wingBannerTimer = setInterval(() => {
      if (me && document.visibilityState !== "hidden") SalesRefresh.renderTopBanner({ force: true }).catch(() => {});
    }, 5 * 60 * 1000);
  }
  const seq = ++routeSeq;
  let hash = location.hash.replace(/^#\//, "") || "dashboard";
  // 2026-09-09 [옛 #/inventory 라우트 폐기, 사용자 명시 - "동일 기능의 화면이
  // 두 개 존재해 서로 다른 재고·안전재고 값을 보여주면 안 된다"] purchase_
  // recommendations 기반의 옛 화면(viewInventory, 2026-09-08 통합 이전)은
  // GCP 배치가 안 돌아서 갱신이 멈춰 있고, 캐노니컬 판단 엔진(viewInventory
  // Decisions, /api/inventory/decisions 기반 #/stockflow/stock)과 값이
  // 어긋난 채로 계속 남아있었음(실측 확인 - 같은 상품이 두 값으로 보임).
  // 대시보드 경고 링크는 이미 #/stockflow/stock으로 바꿨지만, 기존 북마크나
  // 직접 URL 입력으로도 절대 이 화면에 다시 도달하지 않도록 라우터 레벨에서
  // 즉시 리다이렉트해요. location.hash=로 새 엔트리를 쌓지 않고
  // history.replaceState로 현재 엔트리를 그 자리에서 바꿔치기하므로(hashchange
  // 재발화도 없음 - 그대로 이어서 렌더) 뒤로가기가 "#/inventory로 왔다가
  // 다시 튕겨나가는" 엔트리를 남기지 않고 #/inventory 이전 화면으로 곧장
  // 돌아가요(반복 루프 없음).
  // 2026-09-09 [옛 #/purchasereco도 동일 처리, 사용자 명시 "캐노니컬 발주추천
  // 탭의 실제 route를 코드에서 확인한 뒤 redirect해"] - 코드 확인 결과
  // STOCKFLOW_TABS에는 stock/rginbound 두 키뿐이고 별도 reco 탭은 없어요
  // (2026-09-08에 재고현황+발주추천을 viewInventoryDecisions() 하나로 합침 -
  // 추천발주 열이 그 표에 있음). viewStockFlow()도 모르는 탭 키는 "stock"으로
  // fallback하므로, 발주추천의 캐노니컬 목적지는 #/stockflow/reco가 아니라
  // #/stockflow/stock이에요.
  if (hash === "inventory" || hash.startsWith("inventory/")
      || hash === "purchasereco" || hash.startsWith("purchasereco/")) {
    history.replaceState(null, "", "#/stockflow/stock");
    hash = "stockflow/stock";
  }
  // 2026-09-29 [사용자 지시: "실시간 매출 별도 탭을 없애고 대시보드에"] 예전 #/livesales 주소·북마크는 대시보드로 -
  // 위 #/inventory 와 같이 replaceState 로 엔트리를 바꿔치기(뒤로가기 루프 없음). 대시보드는 '실시간 매출' 카드로 스크롤.
  if (hash === "livesales" || hash.startsWith("livesales/") || hash.startsWith("livesales?")) {
    history.replaceState(null, "", "#/dashboard");
    hash = "dashboard";
    globalThis.__dashFocusLive = true;
  }
  // 2026-10-03 [ERP 7개 영역 재정리] 통합·숨긴 화면의 옛 주소·북마크는 새 위치로(위 #/inventory 와 같은 replaceState 방식).
  //   AI 아침 리포트 → 하루·월간 브리핑 · 단독 쿠팡 입고관리·입고 물류 최적화 → 자동 입고(재고·발주·입고의 쿠팡입고 탭)
  const MOVED = { aireport: "briefing", rginbound: "stockflow/rginbound", shipmentplans: "stockflow/rginbound" };
  const movedKey = hash.split("?")[0].split("/")[0];
  if (MOVED[movedKey]) {
    history.replaceState(null, "", `#/${MOVED[movedKey]}`);
    hash = MOVED[movedKey];
  }
  // 2026-09-27 deep link 의 쿼리(#/wingreceiptfix?id=…)는 라우트 이름·param 에서 떼요 - 쿼리까지 이름으로 보면
  // 라우트를 못 찾아 대시보드로 떨어졌어요. location.hash 는 그대로 두므로 화면이 id·po 를 계속 읽어요.
  const [name, param] = hash.split("?")[0].split("/");
  const r = routes[name] || routes.dashboard;
  syncTodayState(); // 앱을 켜둔 채 자정을 넘겨도 '오늘'이 어제로 굳지 않도록
  const area = erpAreaFor(name, param);
  document.getElementById("page-title").textContent = r.title;
  document.querySelectorAll(".nav-item").forEach(el => {
    const areaActive = el.dataset.area && area && el.dataset.area === area.id;
    const routeActive = !el.dataset.area && el.dataset.route === name && (!el.dataset.tab || el.dataset.tab === (param || "stock"));
    el.classList.toggle("active", !!(areaActive || routeActive));
  });
  const content = document.getElementById("content");
  content.innerHTML = `<div class="card" style="color:var(--text-sub)">불러오는 중…</div>`;
  let html;
  try {
    // 쿠팡 센터 마스터는 첫 화면에서 한 번만 읽어요(이후 즉시 반환). 센터명을 쓰는 모든 화면이 같은 값을 봐요.
    await CoupangCenters.load(sb);
    html = await r.render(param);
  } catch (e) {
    // 화면 그리다 오류가 나면 '불러오는 중…'에서 멈춰 버리므로, 무엇이 잘못됐는지 보여준다
    console.error("화면 오류:", e);
    if (seq !== routeSeq) return;
    content.innerHTML = `
      <div class="card" style="border:2px solid var(--red)">
        <h2 style="color:var(--red)">화면을 여는 중 문제가 생겼습니다</h2>
        <p style="font-size:13.5px;color:var(--text-sub);margin:8px 0 14px">
          데이터를 불러오지 못했거나 일시적인 오류입니다. 아래 버튼으로 다시 시도해 주세요.<br>
          계속 같은 문제가 생기면 이 내용을 알려 주세요: <code style="font-size:12px">${esc(String(e && e.message || e))}</code></p>
        <button class="btn" onclick="route()">다시 시도</button>
        <button class="btn secondary" onclick="location.hash='#/dashboard'">대시보드로</button>
      </div>`;
    closeSidebar();
    return;
  }
  if (seq !== routeSeq) return; // 다른 페이지로 이동한 경우 무시
  content.innerHTML = `${erpAreaTabsHtml(area, name, param)}${html}`;
  if (r.after) r.after(param);
  updateBadge();
  closeSidebar();
  window.scrollTo(0, 0);
}

/* ==================== 우리 팀 목표 (협력형) ====================
   개인 실적을 비교하지 않는다. 주어는 항상 '우리'.
   축은 월 누적 공헌이익 하나, 눈금은 손익분기(자동)와 우리 목표(선택) 둘. */

// 한 달치 팀 상태를 모은다. sumCM/cmOfSale이 전역(erpProducts·erpChannelList)에 의존하므로 loadErpBase가 먼저.
async function loadTeamMonth(month) {
  const { buys, sales } = await loadErpBase();
  const [adSrc, fixRes, goalRes, cashRes] = await Promise.all([
    loadAdSources(),
    sb.from("fixed_costs").select("*"),
    sb.from("team_goals").select("*").eq("month", month).maybeSingle(),
    sb.from("cash_txns").select("date"),
  ]);
  // 2026-09-11 광고비는 자동수집 + 계산에 포함된 수동 입력(js/ad_costs.js) - 공헌이익 화면과 같은 목록
  const ads = adRowsAll(adSrc);
  const adInfo = adMonthState(adSrc, month);
  const fixed = (fixRes.data || []).filter(f => f.active !== false);
  const m = computeCmOfMonth(month, sales, ads, fixed);

  const td = today();
  const lastDay = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
  const isThisMonth = month === td.slice(0, 7);
  const elapsed = isThisMonth ? Number(td.slice(8, 10)) : lastDay;
  const remainDays = isThisMonth ? lastDay - elapsed : 0;

  const target = Number(goalRes.data?.cm_target) || 0;
  const dailyTarget = Number(goalRes.data?.daily_sales_target) || 0;

  // 일간 매출 목표가 쌓여 월 매출이 되고, 그 매출이 공헌이익으로 남는다
  const byDay = Object.fromEntries(m.dayRows.map(x => [x.d, x]));
  const recorded = new Set([
    ...sales.map(r => r.date), ...buys.map(r => r.date), ...(cashRes.data || []).map(r => String(r.date)),
  ].filter(d => (d || "").slice(0, 7) === month));
  const days = [];
  for (let i = 1; i <= (isThisMonth ? elapsed : lastDay); i++) {
    const ds = `${month}-${pad2(i)}`;
    const dow = new Date(`${ds}T00:00:00`).getDay();
    const gross = byDay[ds]?.gross || 0;
    days.push({ date: ds, gross, hit: dailyTarget > 0 && gross >= dailyTarget,
                on: recorded.has(ds), weekend: dow === 0 || dow === 6, today: ds === td });
  }
  const covOn = days.filter(d => d.on).length;
  const hitDays = days.filter(d => d.hit).length;

  const monthGross = m.rows.reduce((s, r) => s + cmOfSale(r, m.shipCharged).gross, 0);
  const todayGross = byDay[td]?.gross || 0;
  const todayCm = byDay[td]?.cm || 0;

  // 경험치 = 지금까지 쌓아온 공헌이익 전체 (달이 바뀌어도 유지)
  const allSales = sales.filter(r => (r.date || "") <= td);
  const lifetimeCm = sumCM(allSales).cm - ads.filter(a => String(a.date) <= td)
    .reduce((s, a) => s + adNetOf(a), 0);
  const level = levelOf(Math.max(0, lifetimeCm));
  const paceTarget = dailyTarget * elapsed;           // 오늘까지 쌓였어야 할 매출
  const monthTarget = dailyTarget * lastDay;          // 이 달 전체 목표

  return { month, isThisMonth, lastDay, elapsed, remainDays, target, dailyTarget,
           goalNote: goalRes.data?.note || "",
           monthGross, todayGross, todayCm, paceTarget, monthTarget, hitDays, lifetimeCm, level,
           cov: { days, on: covOn, elapsed: days.length, rate: days.length ? covOn / days.length : 0 },
           sales, buys, ads, adInfo, fixed, ...m };
}

// 게이지 축과 눈금 위치 계산
function computeTeamGauge(st) {
  const { cmNet, fixTotal, target } = st;
  let axis = Math.max(fixTotal, target, 1);
  if (cmNet > axis) axis = cmNet;                       // 목표를 넘기면 축을 늘려 100%로 채운다
  const pct = v => Math.max(0, Math.min(100, (v / axis) * 100));
  const hitBep = fixTotal > 0 && cmNet >= fixTotal;
  const hitTarget = target > 0 && cmNet >= target;
  // 다음으로 닿을 지점
  const next = (!hitBep && fixTotal > 0) ? { label: "손익분기", amt: fixTotal }
             : (!hitTarget && target > 0) ? { label: "우리 목표", amt: target }
             : null;
  return {
    axis, hitBep, hitTarget,
    fillPct: cmNet > 0 ? pct(cmNet) : 0,
    fillTone: cmNet < 0 ? "red" : hitTarget || (hitBep && !target) ? "green" : "",
    bepPct: fixTotal > 0 ? pct(fixTotal) : null,
    targetPct: target > 0 ? pct(target) : null,
    nextLabel: next ? next.label : "목표 달성",
    remainAmt: next ? Math.max(0, next.amt - cmNet) : 0,
    needPerDay: next && st.remainDays > 0 ? Math.ceil(Math.max(0, next.amt - cmNet) / st.remainDays) : 0,
  };
}

// 지금 가장 도움 되는 한 문장만. 미달을 비난하지 않고 항상 '다음 한 걸음'으로 끝낸다.
function teamHeadline(st, g, hy) {
  const link = (href, text) => `<a onclick="location.hash='${href}'" style="color:var(--brand);cursor:pointer;font-weight:600">${text} →</a>`;
  if (hy.count) return `지금 이익 숫자에 <b>${hy.count}가지 확인할 점</b>이 있습니다 — ${esc(hy.top.text)} ${link(hy.top.href, "고치러 가기")}`;
  if (st.overdueTasks) return `기한이 지난 우리 일이 <b>${st.overdueTasks}건</b> 남아 있습니다. ${link("#/tasks", "보러 가기")}`;
  // 오늘 목표가 남았으면 오늘 할 일을 먼저 보여준다 (일간 목표가 쌓여 이익이 된다)
  if (st.dailyTarget > 0 && st.isThisMonth) {
    const leftToday = st.dailyTarget - st.todayGross;
    if (leftToday > 0 && st.todayGross > 0)
      return `오늘 <b>₩${fmt(st.todayGross)}</b> — 하루 목표까지 <b>₩${fmt(leftToday)}</b> 남았습니다.`;
    if (leftToday <= 0)
      return `오늘 목표 <b>₩${fmt(st.dailyTarget)}</b>를 채웠습니다. 🔥 ${st.hitDays}일째 달성입니다.`;
  }
  if (g.hitTarget) return `우리 목표 ₩${fmt(st.target)}를 넘었습니다. 남은 ${st.remainDays}일은 그대로 이익입니다. 🏔️`;
  if (g.hitBep) return `손익분기를 넘겼습니다. 지금부터 버는 ₩1은 그대로 우리 이익입니다. 🎉`;
  if (st.cmNet < 0) return `아직 광고비가 먼저 나가는 구간입니다. 매출이 쌓이면 곧 올라옵니다.`;
  if (!st.rows.length && st.dailyTarget > 0)
    return `오늘 목표는 <b>₩${fmt(st.dailyTarget)}</b>입니다. 첫 매출이 기록되면 여기에 쌓이기 시작합니다.`;
  if (!st.rows.length) return `이번 달이 시작됐습니다. 첫 매출이 기록되면 여기에 진척이 나타납니다.`;
  if (g.remainAmt > 0 && st.remainDays > 0) {
    // 이번 달에 못 닿을 것 같으면 절망 대신 다음 지점을 알려준다
    const perDay = st.elapsed > 0 ? st.cmNet / st.elapsed : 0;
    if (perDay > 0 && g.needPerDay > perDay * 2) {
      const daysNeeded = Math.ceil(g.remainAmt / perDay);
      return `${g.nextLabel}까지 <b>₩${fmt(g.remainAmt)}</b> — 이번 달 안에는 빠듯하지만,
        지금 속도면 <b>약 ${daysNeeded}일 뒤</b>에 닿습니다.`;
    }
    return `${g.nextLabel}까지 <b>₩${fmt(g.remainAmt)}</b> —
      남은 ${st.remainDays}일 동안 하루 <b>₩${fmt(g.needPerDay)}</b>씩이면 닿습니다.`;
  }
  return `${st.month} 진행 중입니다. 기록을 채워 주시면 진척이 여기에 쌓입니다.`;
}

/* ---------- 레벨 ----------
   경험치 = 지금까지 쌓은 공헌이익(진짜 남은 돈). 달이 바뀌어도 초기화되지 않고 계속 쌓인다. */
/* 뒤로 갈수록 배율이 커진다(×2.5→×3.3) — 레벨업이 점점 어려워야 오래 재미있다는 대표 주문 */
const LEVELS = [
  { need: 0,             mascot: "🌱", title: "씨앗 상인" },
  { need: 500000,        mascot: "🌿", title: "새싹 상인" },
  { need: 1500000,       mascot: "🪴", title: "자라는 가게" },
  { need: 4000000,       mascot: "🌳", title: "든든한 가게" },
  { need: 10000000,      mascot: "🌲", title: "동네 강자" },
  { need: 25000000,      mascot: "🍎", title: "열매 맺는 가게" },
  { need: 60000000,      mascot: "🏞️", title: "지역 강자" },
  { need: 150000000,     mascot: "⭐", title: "커머스 고수" },
  { need: 400000000,     mascot: "👑", title: "커머스 마스터" },
  { need: 1000000000,    mascot: "🚀", title: "전설의 셀러" },
  { need: 3000000000,    mascot: "💎", title: "다이아 셀러" },
  { need: 10000000000,   mascot: "🐉", title: "커머스 드래곤" },
  { need: 30000000000,   mascot: "🏰", title: "유통 제국" },
  { need: 100000000000,  mascot: "🌌", title: "신화가 된 셀러" },
];

function levelOf(xp) {
  let i = 0;
  for (let k = 0; k < LEVELS.length; k++) if (xp >= LEVELS[k].need) i = k;
  const cur = LEVELS[i], nxt = LEVELS[i + 1] || null;
  const base = cur.need;
  const span = nxt ? nxt.need - base : 1;
  const gained = Math.max(0, xp - base);
  return {
    lv: i + 1, mascot: cur.mascot, title: cur.title,
    xp, gained, span, isMax: !nxt,
    toNext: nxt ? Math.max(0, nxt.need - xp) : 0,
    pct: nxt ? Math.max(0, Math.min(100, (gained / span) * 100)) : 100,
    nextTitle: nxt ? nxt.title : "", nextMascot: nxt ? nxt.mascot : "",
  };
}

/* 일간 매출 목표 → 월 누적 → 공헌이익으로 이어지는 흐름을 한 블록에 보여준다 */
function salesChainHtml(st) {
  if (!st.dailyTarget) return "";
  const todayPct = Math.min(100, Math.round((st.todayGross / st.dailyTarget) * 100));
  const pacePct = st.paceTarget ? Math.min(100, Math.round((st.monthGross / st.paceTarget) * 100)) : 0;
  const monthPct = st.monthTarget ? Math.min(100, Math.round((st.monthGross / st.monthTarget) * 100)) : 0;
  const ahead = st.monthGross - st.paceTarget;          // 목표 페이스 대비 앞섬/뒤처짐
  const convRate = st.monthGross ? (st.cmNet / st.monthGross) * 100 : 0;
  return `
    <div style="margin-bottom:16px">
      <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:6px">
        <span><b>이번 달 누적</b> 매출 <span style="color:var(--text-sub)">(${st.elapsed}일째)</span></span>
        <b>₩${fmt(st.monthGross)} / ₩${fmt(st.monthTarget)}</b></div>
      <div class="bar-wrap" style="padding-bottom:24px">
        <div class="bar bar-lg"><div class="bar-fill ${monthPct >= 100 ? "green" : ahead >= 0 ? "" : "amber"}" style="width:${monthPct}%"></div></div>
        ${st.paceTarget && st.monthTarget ? `<div class="bar-mark" style="left:${Math.min(100, (st.paceTarget / st.monthTarget) * 100)}%">
          <span>오늘까지 목표 ₩${fmt(st.paceTarget)}</span></div>` : ""}
        ${st.paceTarget && st.monthTarget ? `<div class="bar-legend">
          <span><i>│</i> 오늘까지 목표 ₩${fmt(st.paceTarget)}</span></div>` : ""}
      </div>
      <p style="font-size:13px;color:var(--text-sub);margin-top:2px">
        ${(() => {
          if (ahead >= 0) return `목표 속도보다 <b style="color:var(--green)">₩${fmt(ahead)} 앞서</b> 있습니다.`;
          const need = Math.ceil((st.monthTarget - st.monthGross) / Math.max(1, st.remainDays));
          // 따라잡으려면 하루 목표의 2배가 넘게 필요하면, 무리한 숫자 대신 지금 속도로 도달할 지점을 보여준다
          if (st.remainDays > 0 && need <= st.dailyTarget * 2)
            return `목표 속도까지 <b style="color:var(--amber)">₩${fmt(-ahead)}</b> — 남은 ${st.remainDays}일에 하루 ₩${fmt(need)}씩이면 월 목표에 닿습니다.`;
          const avg = st.elapsed > 0 ? Math.round(st.monthGross / st.elapsed) : 0;
          const projected = avg * st.lastDay;
          return `지금 속도(하루 평균 <b>₩${fmt(avg)}</b>)면 이 달은 <b>₩${fmt(projected)}</b> 정도가 됩니다.
            내일 하루 목표부터 다시 채워 가면 됩니다.`;
        })()}
        · 목표 채운 날 <b>${st.hitDays}일</b>
      </p>
    </div>

    <div style="background:var(--brand-light);border-radius:9px;padding:12px 14px;font-size:13.5px;line-height:1.7;margin-bottom:16px">
      매출 <b>₩${fmt(st.monthGross)}</b> → 원가·수수료·배송비·광고비를 빼고
      <b style="color:${st.cmNet >= 0 ? "var(--green)" : "var(--red)"}">₩${fmt(st.cmNet)}</b>가 남았습니다
      ${st.monthGross ? `<span style="color:var(--text-sub)">(매출의 ${convRate.toFixed(1)}%)</span>` : ""}<br>
      <span style="color:var(--text-sub)">이 남은 돈이 아래 게이지를 채웁니다.</span>
      ${st.adInfo && st.adInfo.state === AdCosts.STATE.UNDETERMINED
        ? `<br><span style="color:var(--amber)">정상 수집되지 않은 날의 광고비가 빠져 있어(공헌이익 탭 참고) 이 금액은 미확정입니다.</span>`
        : st.adInfo && (st.adInfo.state === AdCosts.STATE.ROUNDING_DIFFERENCE || st.adInfo.state === AdCosts.STATE.PENDING_RECON)
        ? `<br><span style="color:var(--amber)">쿠팡 광고비 반영 · ${AdCosts.cmBadge(st.adInfo).replace(/<[^>]+>/g, "")}</span>` : ""}
    </div>`;
}

// 흩어져 있던 데이터 위생 경고를 한곳에 모은다 (급한 순서)
function collectHygiene(st) {
  const items = [];
  const add = (n, text, href) => { if (n > 0) items.push({ n, text, href }); };
  add(st.t.noCostRows, `원가가 비어 있는 매출 ${st.t.noCostRows}줄`, "#/products");
  add(st.t.unknownChannels.size,
      `채널 목록에 없는 이름 ${st.t.unknownChannels.size}개 (${[...st.t.unknownChannels].join(", ")})`, "#/channels");
  const checkN = erpStockCheck ? 1 : Object.values(erpStock).filter(s => s.check && !s.isSet).length;
  if (checkN) items.push({ n: checkN, text: erpStockDisabled ? "취소·회수 확인 기능 꺼짐 - 원장 재고 확정 안 됨"
    : erpStockCheck ? `재고 계산 확인 필요(${erpStockCheck})` : `원장 재고 확정 안 됨 ${checkN}종(취소·반품 회수 확인 필요 등)`, href: "#/stockflow/stock" });
  // 이동 기록 없이 팔린 쿠팡 재고 — 지금까지 계산만 되고 어디에도 표시되지 않던 신호
  const untracked = erpStockCheck ? [] : Object.entries(erpStock).filter(([, s]) => !s.check && (s.coupangUntracked || 0) > 0);
  if (untracked.length) items.push({
    n: untracked.length,
    text: `이동 기록 없이 팔린 쿠팡 재고 ${fmt(untracked.reduce((s, [, x]) => s + x.coupangUntracked, 0))}개`,
    href: "#/stockflow/stock",
  });
  // 원장이 '쿠팡에 있다'고 보는데 실재고에는 없는 수량 - 반출을 기록 안 한 경우가 여기 잡혀요
  const gaps = coupangStockGaps({ stock: erpStock, live: erpLiveStockByProduct, products: erpProducts, stockCheck: erpStockCheck });
  const gapOut = gaps.filter(r => r.kind === "MISSING_OUT");
  if (gapOut.length) items.push({
    n: gapOut.length,
    text: `원장과 쿠팡 실재고가 안 맞음 ${fmt(coupangGapSum(gaps, "MISSING_OUT"))}개(쿠팡에서 빠졌는데 기록 없음)`,
    href: "#/stockflow/stock",
  });
  const gapIn = gaps.filter(r => r.kind === "UNRECORDED_IN");
  if (gapIn.length) items.push({
    n: gapIn.length,
    text: `쿠팡 실재고가 원장보다 많음 ${fmt(coupangGapSum(gaps, "UNRECORDED_IN"))}개(입고·이동 기록 누락)`,
    href: "#/stockflow/stock",
  });
  // 위탁 상품(공급처 재고)과 연동 세트(낱개에서 파생)는 재고를 갖지 않으므로 마이너스 점검에서 제외
  const negStock = erpStockCheck ? 0 : erpProducts.filter(p => tradeTypeOf(p) === "사입" && !isSetProd(p) && !erpStock[p.id]?.check
    && ((erpStock[p.id]?.stock ?? 0) < 0 || (erpStock[p.id]?.inHouse ?? 0) < 0)).length;
  add(negStock, `마이너스가 된 재고 ${negStock}종`, "#/stockflow/stock");
  add(erpChannelList.filter(c => !Number(c.fee_rate)).length,
      `수수료율이 비어 있는 채널 ${erpChannelList.filter(c => !Number(c.fee_rate)).length}개`, "#/channels");
  // 연동 세트상품은 낱개 원가에서 자동 계산되므로 제외 (낱개에 원가가 없으면 낱개 쪽이 잡힌다)
  add(erpProducts.filter(p => tradeTypeOf(p) === "사입" && !isSetProd(p) && !p.cost_price).length,
      `원가가 없는 사입 상품 ${erpProducts.filter(p => tradeTypeOf(p) === "사입" && !isSetProd(p) && !p.cost_price).length}종`, "#/products");
  // 광고비율(광고비 ÷ 매출)이 기준치를 넘으면 경보 — 기준은 회사 설정, 기본 15%
  const adLimit = Number(companyCfg.ad_ratio_limit) || 15;
  if (st.monthGross > 0 && st.adGross > 0) {
    const adRatio = (st.adGross / st.monthGross) * 100;
    if (adRatio >= adLimit) items.push({
      n: 1, text: `광고비율 ${adRatio.toFixed(1)}% — 기준 ${adLimit}% 초과 (광고비 ₩${fmt(st.adGross)} / 매출 ₩${fmt(st.monthGross)})`,
      href: "#/profit",
    });
  }
  return { count: items.length, items, top: items[0] || null };
}

const TEAM_BADGES = [
  { kind: "first_sale", ico: "🌱", label: "첫 매출", tip: "이번 달 첫 매출이 기록되면" },
  { kind: "bep", ico: "🎉", label: "손익분기", tip: "공헌이익이 월 고정비를 넘으면" },
  { kind: "cm_target", ico: "🏔️", label: "목표 달성", tip: "우리가 정한 목표에 닿으면" },
  { kind: "clean_data", ico: "🔍", label: "숫자 정확", tip: "확인할 점이 하나도 없으면" },
  { kind: "coverage", ico: "🔥", label: "꾸준한 달성", tip: "하루 매출 목표를 절반 이상의 날에 달성하면" },
];

function teamBadgeStates(st, g, hy) {
  const on = {
    first_sale: st.rows.length > 0,
    bep: g.hitBep,
    cm_target: g.hitTarget,
    clean_data: hy.count === 0 && st.rows.length > 0,
    // 하루 목표를 절반 이상의 날에 달성 (기록 충실보다 실제 성과에 가까운 지표)
    coverage: st.dailyTarget > 0 && st.elapsed >= 7 && st.hitDays >= Math.ceil(st.elapsed / 2),
  };
  return TEAM_BADGES.map(b => ({ ...b, on: !!on[b.kind] }));
}

/* 축하 — 같은 마일스톤이 두 번 뜨지 않게 3중으로 막는다.
   ① DB unique(kind,period)  ② ignoreDuplicates로 '새로 딴 것'만 회수  ③ seen_by로 사람별 1회 */
async function claimMilestones(st, g, hy) {
  const on = teamBadgeStates(st, g, hy).filter(b => b.on);
  const rows = on.map(b => ({ kind: b.kind, period: st.month, value: st.cmNet }));
  // 레벨업은 평생 1회 — period를 'all'로 두면 unique(kind,period)가 중복을 막는다
  if (st.level.lv > 1) rows.push({ kind: `level_${st.level.lv}`, period: "all", value: st.level.xp });
  if (!rows.length) return [];
  const { data, error } = await sb.from("team_milestones")
    .upsert(rows, { onConflict: "kind,period", ignoreDuplicates: true })
    .select("*");
  if (error) { console.error("마일스톤:", error); return []; }   // 축하 실패가 업무를 막으면 안 됨
  return data || [];
}

const MILESTONE_TEXT = {
  first_sale: { ico: "🌱", head: "이번 달 첫 매출이 기록되었습니다",
    body: m => `${String(m.period)}의 시작입니다. 여기서부터 쌓아 올리면 됩니다.` },
  bep: { ico: "🎉", head: "우리 팀이 손익분기를 넘었습니다",
    body: m => `공헌이익이 이번 달 고정비를 넘어섰습니다. 지금부터 버는 ₩1은 그대로 우리 이익입니다.` },
  cm_target: { ico: "🏔️", head: "우리가 정한 목표에 닿았습니다",
    body: m => `₩${fmt(m.value)}까지 왔습니다. 남은 날은 덤입니다.` },
  clean_data: { ico: "🔍", head: "지금 숫자는 그대로 믿어도 됩니다",
    body: () => `원가·채널·재고 어디에도 어긋난 곳이 없습니다. 이익 숫자를 그대로 판단에 쓰셔도 됩니다.` },
  coverage: { ico: "🔥", head: "하루 목표를 절반 넘게 채우고 있습니다",
    body: () => `매일의 목표가 쌓여 이번 달 이익이 됩니다. 지금 속도가 가장 큰 자산입니다.` },
};

async function fetchCelebrations(month) {
  // 최근 7일 이내에 달성했고, 내가 아직 확인하지 않은 것 (밤에 상대가 달성해도 다음 날 내가 본다)
  const { data } = await sb.from("team_milestones").select("*").in("period", [month, "all"]);
  const week = Date.now() - 7 * 86400000;
  return (data || []).filter(m =>
    !(m.seen_by || []).includes(me.id) && new Date(m.achieved_at).getTime() > week);
}

function celebrationHtml(list) {
  return list.map(m => {
    // 레벨업 축하는 전용 카드로 크게
    if (String(m.kind).startsWith("level_")) {
      const lv = Number(String(m.kind).slice(6));
      const info = LEVELS[lv - 1] || LEVELS[0];
      const prev = LEVELS[lv - 2] || LEVELS[0];
      return `
        <div class="gcard done" style="text-align:center">
          <div style="font-size:13px;font-weight:800;opacity:.9;letter-spacing:1px">LEVEL UP!</div>
          <div style="font-size:52px;margin:10px 0;line-height:1">
            <span style="opacity:.5">${prev.mascot}</span>
            <span style="font-size:26px;opacity:.7"> → </span>
            <span class="gmascot" style="display:inline-block;font-size:56px">${info.mascot}</span>
          </div>
          <div style="font-size:24px;font-weight:900">LV.${lv} ${esc(info.title)}</div>
          <p style="font-size:14px;opacity:.95;margin:10px 0 16px;line-height:1.7">
            쌓아온 공헌이익이 <b>₩${fmt(m.value)}</b>을 넘었습니다.<br>두 분이 함께 만든 결과입니다. 🎊</p>
          <button class="btn" style="background:#fff;color:var(--green)" onclick="dismissCelebration('${m.id}')">좋아요!</button>
        </div>`;
    }
    const t = MILESTONE_TEXT[m.kind];
    if (!t) return "";
    return `
      <div class="card celebrate">
        <h2>${t.ico} ${esc(t.head)}</h2>
        <p style="font-size:14px;line-height:1.75;margin:6px 0 14px">${esc(t.body(m))}</p>
        <div class="modal-actions" style="margin-top:0">
          <button class="btn secondary" onclick="location.hash='#/profit'">숫자 보기</button>
          <button class="btn green" onclick="dismissCelebration('${m.id}')">확인</button>
        </div>
      </div>`;
  }).join("");
}

async function dismissCelebration(id) {
  const { data } = await sb.from("team_milestones").select("seen_by").eq("id", id).maybeSingle();
  const seen = [...new Set([...(data?.seen_by || []), me.id])];
  const { error } = await sb.from("team_milestones").update({ seen_by: seen }).eq("id", id).select("id");
  if (error) return toast("처리에 실패했습니다");
  route();
}

/* 레벨 히어로 카드 — 경험치가 차오르고 레벨이 오르는 게임 화면 */
function levelHeroHtml(st, g, compact) {
  const L = st.level;
  const dayPct = st.dailyTarget ? Math.min(100, Math.round((st.todayGross / st.dailyTarget) * 100)) : 0;
  return `
    <div class="gcard ${L.isMax || g.hitTarget ? "done" : ""}">
      <div class="gcard-head">
        <span class="gmascot">${L.mascot}</span>
        <div style="flex:1;min-width:0">
          <div class="glevel">LV.${L.lv} · 주식회사 리버스</div>
          <div class="gtitle">${esc(L.title)}</div>
        </div>
        <div class="team-avatars">${USERS.map(u =>
          `<span class="avatar" title="${esc(u.name)}">${esc(u.name[0])}</span>`).join("")}</div>
        ${compact ? `<button class="btn sm" style="background:rgba(255,255,255,.22);color:#fff"
          onclick="location.hash='#/team'">자세히</button>` : ""}
      </div>

      <div class="gbar-row">
        <div class="gbar-label">
          <span>경험치 (쌓은 공헌이익)</span>
          <span>${L.isMax ? "MAX" : `다음 레벨까지 ₩${fmt(L.toNext)}`}</span>
        </div>
        <div class="gbar">
          <div class="gbar-fill ${L.isMax ? "full" : ""}" style="width:${L.pct}%"></div>
          <span class="gbar-pct">₩${fmt(L.xp)}</span>
        </div>
        <div class="gsub">
          ${L.isMax
            ? `최고 레벨에 도달했습니다. 🎊`
            : `${L.nextMascot} <b>LV.${L.lv + 1} ${esc(L.nextTitle)}</b>까지 <b>${Math.round(L.pct)}%</b> 왔습니다.`}
          ${st.todayCm > 0 ? ` · 오늘 <b>+₩${fmt(st.todayCm)}</b> 획득` : ""}
        </div>
      </div>

      ${st.dailyTarget ? `
      <div class="gbar-row">
        <div class="gbar-label">
          <span>오늘의 매출 목표</span>
          <span>₩${fmt(st.todayGross)} / ₩${fmt(st.dailyTarget)}</span>
        </div>
        <div class="gbar">
          <div class="gbar-fill ${dayPct >= 100 ? "full" : ""}" style="width:${dayPct}%"></div>
          <span class="gbar-runner" style="left:${Math.max(4, Math.min(96, dayPct))}%">${dayPct >= 100 ? "🎉" : "🏃"}</span>
        </div>
        <div class="gsub">${dayPct >= 100
          ? `오늘 목표 달성! 🔥 이번 달 <b>${st.hitDays}일째</b> 채웠습니다.`
          : `목표까지 <b>₩${fmt(st.dailyTarget - st.todayGross)}</b> 남았습니다.`}</div>
      </div>` : ""}
    </div>`;
}

// 오늘 할 일을 퀘스트 카드로 (전부 실제 업무와 연결된 것만)
function questsHtml(st, g, hy) {
  const q = [];
  if (st.dailyTarget) q.push({ done: st.todayGross >= st.dailyTarget, ico: "💰",
    title: `오늘 매출 ₩${fmt(st.dailyTarget)} 채우기`,
    desc: st.todayGross >= st.dailyTarget ? `달성! ₩${fmt(st.todayGross)}` : `지금 ₩${fmt(st.todayGross)} · ₩${fmt(st.dailyTarget - st.todayGross)} 남음`,
    href: "#/sales" });
  q.push({ done: hy.count === 0, ico: "🔍",
    title: "숫자 정확하게 만들기",
    desc: hy.count === 0 ? "확인할 점이 없습니다" : `${hy.count}가지 남음 — ${hy.top.text}`,
    href: hy.count ? hy.top.href : "#/team" });
  q.push({ done: !st.overdueTasks, ico: "✅",
    title: "기한 지난 업무 없애기",
    desc: st.overdueTasks ? `${st.overdueTasks}건 밀려 있습니다` : "밀린 업무가 없습니다",
    href: "#/tasks" });
  if (st.fixTotal) q.push({ done: g.hitBep, ico: "🎉",
    title: "이번 달 손익분기 넘기기",
    desc: g.hitBep ? "넘겼습니다! 이제 버는 만큼 이익입니다" : `₩${fmt(Math.max(0, st.fixTotal - st.cmNet))} 남음`,
    href: "#/profit" });
  const doneCnt = q.filter(x => x.done).length;
  return `
    <div class="card">
      <div class="card-head"><h2>📋 오늘의 퀘스트</h2>
        <span class="chip ${doneCnt === q.length ? "approved" : "progress"}">${doneCnt} / ${q.length} 완료</span></div>
      <div class="quests">${q.map(x => `
        <div class="quest ${x.done ? "done" : ""}" onclick="location.hash='${x.href}'">
          <span class="quest-ico">${x.ico}</span>
          <div class="quest-body">
            <div class="quest-title">${esc(x.title)}</div>
            <div class="quest-desc">${esc(x.desc)}</div>
          </div>
          <span class="quest-check">✓</span>
        </div>`).join("")}</div>
    </div>`;
}

function teamCardHtml(st, g, hy, compact) {
  const badges = teamBadgeStates(st, g, hy);
  return `
    ${levelHeroHtml(st, g, compact)}
    <div class="card team-card ${g.hitTarget || (g.hitBep && !st.target) ? "done" : ""}">
      <div class="card-head">
        <h2>🎯 ${st.month} 우리 팀</h2>
      </div>
      ${vatCfgWarning()}
      <p style="font-size:15px;line-height:1.75;margin-bottom:16px">${teamHeadline(st, g, hy)}</p>

      ${salesChainHtml(st)}

      ${st.fixTotal || st.target ? `
      <div style="font-size:13px;margin-bottom:2px"><b>쌓인 공헌이익</b></div>
      <div class="bar-wrap">
        <div class="bar bar-lg"><div class="bar-fill ${g.fillTone}" style="width:${g.fillPct}%"></div></div>
        ${g.bepPct != null ? `<div class="bar-mark" style="left:${g.bepPct}%"><span>손익분기 ₩${fmt(st.fixTotal)}</span></div>` : ""}
        ${g.targetPct != null ? `<div class="bar-mark" style="left:${g.targetPct}%"><span>우리 목표 ₩${fmt(st.target)}</span></div>` : ""}
        <div class="bar-legend">
          ${g.bepPct != null ? `<span><i>│</i> 손익분기 ₩${fmt(st.fixTotal)}</span>` : ""}
          ${g.targetPct != null ? `<span><i>│</i> 우리 목표 ₩${fmt(st.target)}</span>` : ""}
        </div>
      </div>` : ""}

      <div class="grid-stats" style="margin-bottom:0">
        ${st.dailyTarget ? `<div class="stat" onclick="location.hash='#/sales'">
          <div class="stat-label">오늘 남은 매출</div>
          <div class="stat-value ${st.todayGross >= st.dailyTarget ? "green" : "amber"}">
            ${st.todayGross >= st.dailyTarget ? "달성 🔥" : "₩" + fmt(st.dailyTarget - st.todayGross)}</div></div>` : ""}
        <div class="stat" onclick="location.hash='#/profit'">
          <div class="stat-label">지금까지 우리가 남긴 돈</div>
          <div class="stat-value ${st.cmNet >= 0 ? "blue" : "red"}">₩${fmt(st.cmNet)}</div>
          ${AdCosts.cmBadge(st.adInfo)}</div>
        ${st.fixTotal || st.target ? `<div class="stat" onclick="location.hash='#/team'">
          <div class="stat-label">${esc(g.nextLabel)}까지</div>
          <div class="stat-value ${g.remainAmt <= 0 ? "green" : "amber"}">
            ${g.remainAmt <= 0 ? "넘었습니다" : "₩" + fmt(g.remainAmt)}</div></div>` : ""}
        <div class="stat" onclick="location.hash='#/team'">
          <div class="stat-label">이번 달 남은 날</div>
          <div class="stat-value">${st.remainDays}일</div></div>
      </div>

      <div class="coins" style="margin-top:16px">${badges.map(b =>
        `<div class="coin ${b.on ? "on" : ""}" title="${esc(b.tip)}">
          <div class="coin-disc">${b.ico}</div><div class="coin-label">${b.label}</div></div>`).join("")}</div>

      ${!st.fixTotal && !st.target ? `<p style="font-size:12.5px;color:var(--text-sub);margin-top:12px">
        ℹ️ 월 고정비를 등록하면 손익분기선이 생기고, 목표를 정하면 두 번째 눈금이 생깁니다.
        <a onclick="location.hash='#/team'" style="color:var(--brand);cursor:pointer;font-weight:600">시작하기 →</a></p>` : ""}
    </div>`;
}

async function viewTeam() {
  const month = today().slice(0, 7);
  const st = await loadTeamMonth(month);
  // 운영 상태의 '원장↔실재고 차이' 신호도 실재고가 있어야 떠요. 기존 조회와 나란히 돌려 지연을 더하지 않아요.
  const [{ data: taskRows }] = await Promise.all([
    sb.from("tasks").select("status,due_date"),
    loadErpLiveStock(),
  ]);
  st.overdueTasks = (taskRows || []).filter(t => t.status === "open" && t.due_date && t.due_date < today()).length;
  const g = computeTeamGauge(st);
  const hy = collectHygiene(st);
  const badges = teamBadgeStates(st, g, hy);
  await claimMilestones(st, g, hy);
  const cel = await fetchCelebrations(month);

  // 최근 6개월 되돌아보기 (viewReport와 같은 방식)
  const months = [];
  const now = new Date();
  for (let i = 0; i < 6; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push(`${d.getFullYear()}-${pad2(d.getMonth() + 1)}`);
  }
  const history = months.map(mm => {
    const c = computeCmOfMonth(mm, st.sales, st.ads, st.fixed);
    return { month: mm, cm: c.cmNet, bepHit: c.fixTotal > 0 && c.cmNet >= c.fixTotal, hasFix: c.fixTotal > 0 };
  });

  const suggested = st.fixTotal ? Math.round(st.fixTotal * 1.5 / 100000) * 100000 : 1000000;
  const dayNum = Number(today().slice(8, 10));

  return `
    ${celebrationHtml(cel)}
    ${teamCardHtml(st, g, hy, false)}
    ${questsHtml(st, g, hy)}

    ${!st.dailyTarget ? `
    <div class="card" style="border-left:4px solid var(--amber)">
      <p style="font-size:14px;margin-bottom:10px">${st.month} 하루 매출 목표를 정할까요?
        매일의 목표가 쌓여 이번 달 이익이 됩니다.</p>
      <button class="btn" onclick="openTeamGoalModal('${st.month}', ${st.target || 0}, ${st.fixTotal}, 1000000)">목표 정하기</button>
    </div>` : ""}

    <div class="card">
      <div class="card-head"><h2>🎯 목표 설정</h2>
        <button class="btn sm secondary" onclick="openTeamGoalModal('${st.month}', ${st.target || suggested}, ${st.fixTotal}, ${st.dailyTarget || 1000000})">
          목표 바꾸기</button></div>
      <div class="table-wrap"><table>
        <tbody>
          <tr><td><b>하루 매출 목표</b> ${vatTagCash()}<br>
            <small style="color:var(--text-sub)">매일 이만큼씩 쌓는 것이 출발점입니다</small></td>
            <td class="num" style="font-size:18px;font-weight:800">${st.dailyTarget ? "₩" + fmt(st.dailyTarget) : "—"}</td></tr>
          <tr><td>↳ 이 달 전체로는 (${st.lastDay}일)</td>
            <td class="num">₩${fmt(st.monthTarget)}</td></tr>
          <tr><td><b>월 공헌이익 목표</b>
            <span style="background:#fff4e6;color:#d9480f;border-radius:5px;padding:1px 6px;font-size:11px;font-weight:700;margin-left:4px">부가세 제외</span><br>
            <small style="color:var(--text-sub)">매출에서 원가·수수료·배송비·광고비를 뺀 뒤 남는 돈</small></td>
            <td class="num" style="font-size:18px;font-weight:800">${st.target ? "₩" + fmt(st.target) : "미설정"}</td></tr>
          <tr><td>↳ 손익분기 (월 고정비)</td>
            <td class="num">${st.fixTotal ? "₩" + fmt(st.fixTotal) : '<span style="color:var(--text-sub)">미등록</span>'}</td></tr>
        </tbody>
      </table></div>
      ${st.goalNote ? `<p style="font-size:13px;color:var(--text-sub);margin-top:10px">📝 ${esc(st.goalNote)}</p>` : ""}
      ${!st.fixTotal ? `<p style="font-size:13px;color:var(--text-sub);margin-top:10px">
        고정비를 등록하면 손익분기선이 표시됩니다.
        <a onclick="location.hash='#/profit'" style="color:var(--brand);cursor:pointer;font-weight:600">등록하기 →</a></p>` : ""}
    </div>

    <div class="card">
      <div class="card-head"><h2>🔥 하루 목표 달성한 날</h2>
        <span class="chip ${st.hitDays >= st.elapsed * 0.5 ? "approved" : "waiting"}">${st.hitDays} / ${st.elapsed}일</span></div>
      <p style="font-size:13px;color:var(--text-sub)">
        진한 초록 = 목표(₩${fmt(st.dailyTarget)}) 달성 · 연한 초록 = 매출 있음 · 회색 = 없음</p>
      <div class="daydots">${st.cov.days.map(d =>
        `<span class="daydot ${d.hit ? "on" : d.gross > 0 ? "half" : ""} ${d.weekend ? "weekend" : ""} ${d.today ? "today" : ""}"
          title="${d.date} · ₩${fmt(d.gross)}${d.hit ? " · 목표 달성" : ""}"></span>`).join("")}</div>
      <p style="font-size:12.5px;color:var(--text-sub);margin-top:12px">
        기록 자체가 있던 날은 <b>${st.cov.on}/${st.cov.elapsed}일</b>입니다.
        회색이 이어지면 <b>실제로 거래가 없던 날인지</b> 확인해 주세요 — 매출 누락은 이렇게 잡힙니다.</p>
    </div>

    <div class="card">
      <div class="card-head"><h2>🔍 숫자를 믿을 수 있는 상태인가</h2>
        ${hy.count === 0
          ? '<span class="chip approved">✔ 지금 숫자는 그대로 믿어도 됩니다</span>'
          : `<span class="chip progress">확인할 점 ${hy.count}가지</span>`}</div>
      ${hy.count === 0 ? `
        <p style="font-size:13.5px;color:var(--text-sub)">
          원가·채널·재고 어디에도 어긋난 곳이 없습니다. 이 상태라면 이익 숫자를 그대로 판단에 쓰셔도 됩니다.</p>` : `
        <p style="font-size:13.5px;color:var(--text-sub);margin-bottom:12px">
          하나씩 고칠 때마다 이익 숫자가 정확해집니다. 급한 순서입니다.</p>
        <div class="table-wrap"><table><tbody>${hy.items.map(it => `
          <tr class="clickable" onclick="location.hash='${it.href}'">
            <td>${esc(it.text)}</td>
            <td class="num" style="width:110px"><span class="chip progress">확인 →</span></td>
          </tr>`).join("")}</tbody></table></div>`}
    </div>

    <div class="card">
      <h2>🏅 이번 달 배지</h2>
      <div class="coins" style="margin-top:12px">${badges.map(b =>
        `<div class="coin ${b.on ? "on" : ""}" title="${esc(b.tip)}">
          <div class="coin-disc">${b.ico}</div><div class="coin-label">${b.label}</div></div>`).join("")}</div>
      <p style="font-size:12.5px;color:var(--text-sub);margin-top:14px">
        회색은 아직 못 딴 배지입니다. 달이 바뀌면 모두 초기화되고 다시 도전합니다.</p>
    </div>

    <div class="card">
      <h2>🎮 레벨</h2>
      <p style="font-size:13.5px;color:var(--text-sub);margin-bottom:14px">
        레벨은 <b>지금까지 쌓아온 공헌이익</b>으로 오릅니다. 달이 바뀌어도 초기화되지 않고 계속 쌓입니다.<br>
        현재 <b>LV.${st.level.lv} ${esc(st.level.title)}</b> · 누적 <b>₩${fmt(st.level.xp)}</b></p>
      <div class="table-wrap"><table>
        <thead><tr><th style="width:60px">레벨</th><th>칭호</th><th class="num">필요 누적 공헌이익</th></tr></thead>
        <tbody>${LEVELS.map((l, i) => {
          const lv = i + 1, cur = lv === st.level.lv, got = st.level.xp >= l.need;
          return `<tr ${cur ? 'style="background:var(--brand-light)"' : ""}>
            <td><b>${l.mascot} LV.${lv}</b></td>
            <td>${esc(l.title)}${cur ? ' <span class="chip mine">지금</span>' : ""}</td>
            <td class="num" style="${got ? "color:var(--green);font-weight:700" : "color:var(--text-sub)"}">
              ${l.need ? "₩" + fmt(l.need) : "시작"}${got && !cur ? " ✔" : ""}</td>
          </tr>`; }).join("")}
        </tbody>
      </table></div>
    </div>

    <div class="card">
      <h2>📈 지난 6개월</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>월</th><th class="num">공헌이익</th><th>손익분기</th></tr></thead>
        <tbody>${history.map(h => `
          <tr ${h.month === st.month ? 'style="background:var(--brand-light)"' : ""}>
            <td><b>${h.month}</b>${h.month === st.month ? ' <span class="chip mine">이번 달</span>' : ""}</td>
            <td class="num" style="color:${h.cm >= 0 ? "var(--green)" : "var(--red)"}">₩${fmt(h.cm)}</td>
            <td>${!h.hasFix ? '<span style="color:var(--text-sub)">—</span>'
              : h.bepHit ? '<span class="chip approved">넘김</span>' : '<span class="chip waiting">아직</span>'}</td>
          </tr>`).join("")}
        </tbody>
      </table></div>
      <p style="font-size:12px;color:var(--text-sub);margin-top:10px">
        ※ 손익분기는 <b>현재 등록된 고정비</b> 기준으로 계산합니다. 과거에 고정비가 달랐다면 실제와 차이가 날 수 있습니다.</p>
    </div>`;
}

function openTeamGoalModal(month, cmTarget, fixTotal, dailyTarget) {
  const lastDay = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>🎯 ${month} 우리 목표</h3>
        <div class="form-grid">
          <div class="field full"><label>하루 매출 목표(원) *${vatTagCash()}</label>
            <input id="tg-daily" type="text" inputmode="numeric" class="comma" value="${fmt(dailyTarget || 1000000)}"
              oninput="document.getElementById('tg-monthly').textContent='₩'+fmt(numOf(this.value)*${lastDay})">
            <p style="font-size:12px;color:var(--text-sub);margin-top:4px">
              고객이 실제로 결제한 금액 기준입니다. 이 달(${lastDay}일)이면 모두 <b id="tg-monthly">₩${fmt((dailyTarget || 1000000) * lastDay)}</b>가 됩니다.</p></div>
          <div class="field full"><label>월 공헌이익 목표(원)
            <span style="background:#fff4e6;color:#d9480f;border-radius:5px;padding:1px 6px;font-size:11px;font-weight:700;margin-left:4px">부가세 제외</span></label>
            <input id="tg-amt" type="text" inputmode="numeric" class="comma" value="${cmTarget ? fmt(cmTarget) : ""}" placeholder="아직 정하지 않아도 됩니다">
            <p style="font-size:12px;color:var(--text-sub);margin-top:4px">
              매출에서 원가·수수료·배송비·광고비를 뺀 뒤 남는 돈입니다.
              ${fixTotal ? `월 고정비 ₩${fmt(fixTotal)}를 넘긴 다음의 목표로 잡으시면 됩니다 (제안 ₩${fmt(Math.round(fixTotal * 1.5 / 100000) * 100000)}).`
                         : "몇 달 지켜보면서 정하셔도 됩니다. 비워두면 손익분기만 표시됩니다."}</p></div>
          <div class="field full"><label>메모 (선택)</label>
            <input id="tg-note" maxlength="60" placeholder="예) 쿠팡 광고 늘리는 달"></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-tg-save" onclick="saveTeamGoal('${month}')">저장</button>
        </div>
      </div>
    </div>`;
  document.getElementById("tg-daily").focus();
}

async function saveTeamGoal(month) {
  const daily = numOf(document.getElementById("tg-daily").value) || 0;
  const amt = numOf(document.getElementById("tg-amt").value) || 0;
  if (daily <= 0) return toast("하루 매출 목표를 입력해 주세요");
  const btn = document.getElementById("btn-tg-save");
  if (btn) btn.disabled = true;
  const { data, error } = await sb.from("team_goals").upsert(
    { month, daily_sales_target: daily, cm_target: amt,
      note: document.getElementById("tg-note").value.trim(),
      updated_by: me.name, updated_at: new Date().toISOString() },
    { onConflict: "month" }).select("month");
  if (error || !data?.length) { if (btn) btn.disabled = false; return toast("저장에 실패했습니다"); }
  toast("우리 목표가 저장되었습니다");
  closeModal();
  route();
}

/* ---------- 매출 브리핑(오전 7시 자동 생성, daily_sales_briefing) ----------
   2026-09-08 [취소/반품/환불 사후대사 + 오전 7시 브리핑] GCP 서버의
   daily_sales_briefing_pipeline이 매일 06:30~07:00 사이에 채우는 테이블을
   그대로 읽기만 함(ai_reports/viewAiReport와 동일한 "서버가 하루 1행 써두면
   프론트는 읽기만" 패턴 재사용) - 이 화면에서 직접 계산/집계하지 않음.
   *** 참고: 이 단계에서는 daily_sales_briefing_pipeline이 아직 GCP에서
   시작되지 않아서(사용자 명시: 운영 스케줄 미활성화) 실제 데이터는 없고
   빈 상태(placeholder)만 보임 - 코드/UI 구조만 미리 반영해둠. *** */
// 접수일 기준 취소/반품 차감. 철회는 제외하고 행별 확정/추정 금액을 선택한다.
function summarizeSalesAdjustments(rows) {
  const out = { cancel_qty: 0, return_qty: 0, cancel_amount: 0, return_amount: 0,
    includes_estimated: false, channel_amounts: {}, rows: [] };
  for (const r of rows) {
    if (r.amount_status === 'WITHDRAWN') continue;
    if (!['CANCEL', 'RETURN'].includes(r.receipt_type)) throw new Error('알 수 없는 취소·반품 유형');
    const settled = r.amount_status === 'SETTLED' && r.settled_adjustment_amount != null;
    const amount = Number(settled ? r.settled_adjustment_amount : r.estimated_adjustment_amount);
    const qty = Number(r.qty);
    if (!Number.isFinite(amount) || !Number.isFinite(qty)) throw new Error('취소·반품 금액/수량 확인 필요');
    const prefix = r.receipt_type === 'RETURN' ? 'return' : 'cancel';
    out[`${prefix}_qty`] += qty;
    out[`${prefix}_amount`] += amount;
    out.includes_estimated ||= !settled;
    const channel = r.channel || '기타';
    out.channel_amounts[channel] = (out.channel_amounts[channel] || 0) + amount;
    out.rows.push({ ...r, used_amount: amount });
  }
  return out;
}

async function loadSalesAdjustments(dateFrom, dateTo) {
  const rows = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await sb.from('sales_adjustments')
      .select('id,date,channel,product_id,receipt_type,qty,estimated_adjustment_amount,settled_adjustment_amount,amount_status')
      .gte('date', dateFrom).lte('date', dateTo).order('id').range(offset, offset + pageSize - 1);
    if (error) throw error;
    if (!Array.isArray(data)) throw new Error('취소·반품 조회 결과 없음');
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return summarizeSalesAdjustments(rows);
}

// 2026-09-10 [사용자 지적: "9월 9일 로켓그로스 매출의 마이너스 조정이 반영되는지
// 확인하라"] 실측 결과: 로켓그로스 취소·반품은 *** 어떤 수집 경로에도 잡히지 않아요 ***.
//   - RG 주문 API(rg/orders)에는 취소·반품/상태 필드 자체가 없음(order 4필드, item 5필드)
//   - returnRequests v6는 08-20~09-10 조회에서 0건(RG 반품이 이 API에 안 나타남)
//   - revenue-history도 최근일은 0건(정산 인식 지연)
// 그래서 sales_adjustments는 0행이고, 화면이 "반품 0개 · ₩0"으로 보이면 "반품이 없었다"로
// 오해하게 됩니다. 실제로는 2026-09-09 하루만 8개 / 136,660원이 리포트에서 차감됐어요.
// *** 숫자를 임의로 채우지 않고, 수집되지 않았다는 사실만 표시합니다. ***
const RG_CHANNEL_NAME = "쿠팡 로켓그로스";
function rgAdjustmentNotCollectedHtml(hasRgSales) {
  if (!hasRgSales) return "";
  return `<p role="alert" style="font-size:12.5px;color:var(--amber,#b26a00);margin:6px 0">
    ⚠️ <b>로켓그로스 취소·반품은 현재 자동 수집되지 않습니다.</b>
    아래 취소·반품 금액에는 로켓그로스 건이 <b>포함돼 있지 않으며</b>, 0원이어도 "반품 없음"을 뜻하지 않습니다.
    쿠팡 판매 리포트(처리일 기준 차감)와 차이가 납니다 — 정확한 순매출은 쿠팡 판매 리포트를 확인하세요.
  </p>`;
}

function salesAdjustmentSummaryHtml(summary, grossAmount) {
  if (!summary) return '<p role="alert">취소·반품 내역을 불러오지 못했습니다. 순매출은 확인할 수 없습니다.</p>';
  return `<p style="font-size:12px;color:var(--text-sub)">취소·반품은 접수일 기준입니다. ${summary.includes_estimated ? '원주문 단가로 계산한 추정금액 포함.' : ''}</p>
    <div class="grid-stats">
      <div class="stat"><div class="stat-label">취소</div><div class="stat-value amber">${fmt(summary.cancel_qty)}개 · ₩${fmt(summary.cancel_amount)}</div></div>
      <div class="stat"><div class="stat-label">반품·환불</div><div class="stat-value amber">${fmt(summary.return_qty)}개 · ₩${fmt(summary.return_amount)}</div></div>
      <div class="stat"><div class="stat-label">순매출(주문 − 취소 − 반품)</div><div class="stat-value green">₩${fmt(grossAmount - summary.cancel_amount - summary.return_amount)}</div></div>
    </div>`;
}

async function loadDailySalesBriefing(dateStr) {
  const { data, error } = await sb.from("daily_sales_briefing").select("*").eq("date", dateStr).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  try {
    const adjustments = await loadSalesAdjustments(dateStr, dateStr);
    // 저장된 브리핑과 차감 합계가 같은 경우에만 유형별 금액을 보완한다.
    // 접수 내역이 이후 변경됐다면 서로 다른 시점의 값을 섞지 않는다.
    const total = adjustments.cancel_amount + adjustments.return_amount;
    // 미수집(NULL)이면 비교 자체가 불가능해요 - '생성 이후 변경' 오해 문구를 띄우지 않습니다.
    if (data.gross_amount == null || data.net_amount == null || data.cancel_qty == null) {
      return { ...data, adjustment_summary: null, adjustment_display_error: null };
    }
    const matches = Math.abs(Number(data.gross_amount) - Number(data.net_amount) - total) < 0.5
      && Number(data.cancel_qty) === adjustments.cancel_qty && Number(data.return_qty) === adjustments.return_qty;
    return { ...data, adjustment_summary: matches ? adjustments : null,
      adjustment_display_error: matches ? null : '취소·반품 내역이 브리핑 생성 이후 변경되었습니다. 유형별 금액은 재집계가 필요합니다.' };
  } catch (e) {
    return { ...data, adjustment_summary: null, adjustment_display_error: '취소·반품 상세 조회 실패: 유형별 금액을 확인할 수 없습니다.' };
  }
}

// 2026-09-08 [매출 이중집계 수정, 사용자 명시] 자동화(2026-08-31~) 이전 수기
// 입력 습관이 남아있던 09-01~09-06에 자동 동기화(external_key 있음) 행과
// 수기 입력(external_key=NULL) 행이 같은 (date,product_id,channel)에 함께
// 존재해서 단순 SUM하면 실제 매출의 최대 2배로 잡히는 문제가 실측으로 확인됨
// (Coupang 원본 대비 auto 행은 7일 전부 100% 일치, manual 행은 별도 수기
// 추정치). *** external_key IS NULL을 무조건 제외하는 건 금지 *** - 자동화
// 이전(2026-08-31 이전 등)의 정상 수기 매출까지 사라져 보이면 안 되므로,
// "같은 그룹에 auto 행이 있을 때만" manual 행을 접음. sales DB 행 자체는
// 전혀 안 건드림(DELETE/UPDATE 없음) - 화면 집계 시에만 적용.
function dedupeAutoOverManualSales(rows) {
  const autoGroups = new Set();
  for (const r of rows) {
    if (r.external_key) autoGroups.add(`${r.date}|${r.product_id}|${r.channel}`);
  }
  return rows.filter(r => {
    if (r.external_key) return true;
    return !autoGroups.has(`${r.date}|${r.product_id}|${r.channel}`);
  });
}

// 2026-09-08 [PHASE 10 STEP 2] 매출내역 상세용 "그 날짜 판매상품 전체"를
// (product_id, channel) 기준으로 집계 - daily_sales_briefing에 저장 안 하고
// sales에서 화면 진입 시 직접 계산(새 DB 조회/컬럼 없음, 이미 로드된
// erpProducts로 이름만 조인). 매출 내림차순 정렬.
async function loadDailyProductBreakdown(dateStr) {
  const { data: raw } = await sb.from("sales").select("date,channel,product_id,qty,amount,external_key").eq("date", dateStr);
  const data = dedupeAutoOverManualSales(raw || []);
  if (!data || !data.length) return [];
  const byKey = {};
  for (const r of data) {
    const key = `${r.product_id}|${r.channel}`;
    if (!byKey[key]) byKey[key] = { product_id: r.product_id, channel: r.channel, qty: 0, amount: 0 };
    byKey[key].qty += Number(r.qty) || 0;
    byKey[key].amount += Number(r.amount) || 0;
  }
  const nameById = Object.fromEntries((erpProducts || []).map(p => [p.id, p.name]));
  return Object.values(byKey)
    .map(e => ({ ...e, name: nameById[e.product_id] || e.product_id }))
    .sort((a, b) => b.amount - a.amount);
}

// 2026-09-08 [매출 3층 구조 정리, 사용자 명시] "주문매출"(sales/daily_sales_
// briefing 기반, RG/MP paidAt 결제시점 기준)과 "쿠팡 실적매출"(쿠팡 앱/판매
// 현황 기준 - 취소·반품·박스훼손 등 조정 포함), "정산매출"(settlement/revenue
// 확정 기준)은 서로 다른 값일 수 있음이 실측으로 확인됨(2026-09-07: 주문매출
// 53개/₩823,520 vs 쿠팡 실적매출 39개/₩588,170). *** 이번 단계는 라벨/설명만
// 수정 - DB 컬럼 추가나 수치 변경 없음, 쿠팡 실적매출은 아직 자동/수동 기록
// 안 함(별도 승인 필요) ***.
const ORDER_REVENUE_NOTICE_HTML =
  `<p style="font-size:11.5px;color:var(--text-sub);background:var(--bg-soft, rgba(0,0,0,.03));` +
  `border-radius:6px;padding:6px 9px;margin:0 0 8px">` +
  `📋 <b>주문매출</b>(결제시점 기준, 잠정) — 취소·반품·박스훼손 등 조정 미반영. ` +
  `쿠팡 앱에서 확인하는 <b>실적매출</b>이나 정산상 <b>정산매출</b>과 다를 수 있습니다.</p>`;

// 2026-09-08 [PHASE 9/10] 채널 표시 아이콘 - 알 수 없는 채널이면 아이콘 없이
// 이름만(추측 없음).
function channelIconLabel(channel) {
  if (channel === "쿠팡 로켓그로스") return `🚀 ${esc(channel)}`;
  if (channel === "쿠팡 판매자배송") return `📦 ${esc(channel)}`;
  return esc(channel || "기타");
}

// 2026-09-08 [PHASE 10 STEP 2, 사용자 명시] 상품 단위 판매 카드 - "쿠팡 판매
// 화면처럼" 상품명/매출/판매량/채널이 한 카드 안에 한눈에 보이게 함. *** 구형
// {name, amount}만 있는 과거 브리핑 행(2026-09-07 등)도 절대 안 깨지게 -
// qty/channel이 없으면 그 부분만 생략하고 표시함(에러 없이 안전 렌더링) ***.
// 2026-09-08 [사용자 지적 - 카드가 세로로 너무 길어짐] 큰 카드 대신 데스크톱은
// "상품명 | 채널 | 판매량 | 매출" 1행(기존 ERP 테이블 행높이), 모바일은 상품명
// + 요약 1줄(최대 2줄)로 압축. *** 행 하나(<tr>)에 데스크톱용 개별 칸과
// 모바일용 요약 칸을 같이 두고 CSS로 보이는 쪽만 전환 ***(JS 분기 없이 한
// 마크업으로 두 레이아웃 다 커버 - product-sales-table 규칙 참고).
// 구형 {name, amount}만 있는 행도 안전(qty/channel 없으면 그 부분만 생략).
function productSalesRowHtml(item, rank) {
  const name = esc(item.name || item.product_id);
  const channelHtml = item.channel ? channelIconLabel(item.channel) : "-";
  const qtyText = item.qty != null ? `${fmt(item.qty)}개` : "-";
  const amountText = `₩${fmt(item.amount)}`;
  const mobileMetaParts = [qtyText !== "-" ? qtyText : null, amountText, item.channel ? channelIconLabel(item.channel) : null].filter(Boolean);
  return `
    <tr>
      ${rank != null ? `<td class="ps-rank num">${rank}</td>` : ""}
      <td class="ps-name">${name}</td>
      <td class="ps-channel">${channelHtml}</td>
      <td class="ps-qty num">${qtyText}</td>
      <td class="ps-amount num">${amountText}</td>
      <td class="ps-mobile-meta">${mobileMetaParts.join(" · ")}</td>
    </tr>`;
}

function productSalesTableHtml(items, { showRank = false } = {}) {
  if (!items || !items.length) return `<p style="color:var(--text-sub);font-size:13px">데이터 없음</p>`;
  return `
    <div class="table-wrap">
      <table class="product-sales-table">
        <thead><tr>
          ${showRank ? '<th class="num"></th>' : ""}
          <th>상품명</th><th>채널</th><th class="num">판매량</th><th class="num">매출</th><th class="ps-mobile-meta"></th>
        </tr></thead>
        <tbody>${items.map((t, i) => productSalesRowHtml(t, showRank ? i + 1 : null)).join("")}</tbody>
      </table>
    </div>`;
}

function briefingCardHtml(b, dateStr, { detailed = false, fullProductList = null, csLine = "" } = {}) {
  if (!b) {
    return `<div class="card">
      <div class="card-head"><h2>${detailed ? "매출 브리핑 상세" : "어제 매출 브리핑"}</h2></div>
      <p style="color:var(--text-sub);font-size:13.5px">
        ${esc(dateStr)} 브리핑이 아직 없습니다. <b>매일 아침 7시</b>에 자동으로 생성됩니다.
      </p>
      ${csLine}
    </div>`;
  }
  // 2026-09-08 [사용자 지적] withdraw 보조 API 실패 하나만으로 브리핑 전체를
  // "데이터 확인 필요"(심각한 오류)처럼 보여주지 않음 - 판매 sync/CANCEL/
  // RETURN/mapping/매출금액이 실제로 문제없으면(=data_quality_flags에 그
  // 항목 하나뿐이면) 별도의 가벼운 warning으로 분리하고 숫자는 정상 표시.
  // 원문(내부 진단용 URL 등)은 data_quality_flags에 그대로 남아있지만 화면엔
  // 절대 노출 안 함(짧은 안내 문구만).
  const allFlags = b.data_quality_flags || [];
  const withdrawFlags = allFlags.filter(f => f.startsWith("WITHDRAW_CHECK_UNAVAILABLE"));
  const otherFlags = allFlags.filter(f => !f.startsWith("WITHDRAW_CHECK_UNAVAILABLE"));
  const needsCheck = b.status !== "OK" && otherFlags.length > 0;
  const withdrawOnlyWarning = withdrawFlags.length > 0 && otherFlags.length === 0;

  // 2026-09-16 원천(판매통계) 미수집이면 그 칸은 NULL 로 저장돼요(migrations/20260916c) - 0원처럼 보이면 안 돼요.
  const NOT_COLLECTED = '<span style="color:var(--text-sub)">미수집</span>';
  const bQty = v => v == null ? NOT_COLLECTED : `${fmt(v)}개`;
  const bMoney = v => v == null ? NOT_COLLECTED : `₩${fmt(v)}`;
  const notCollected = ["gross_qty", "gross_amount", "cancel_qty", "net_qty", "net_amount"].some(k => b[k] == null);
  const cancelAmt = b.adjustment_summary?.cancel_amount;
  const returnAmt = b.adjustment_summary?.return_amount;
  const adjustmentMoney = amount => amount == null ? '금액 확인 필요' : `₩${fmt(amount)}`;
  const rate = b.cancel_return_rate != null ? `${(Number(b.cancel_return_rate) * 100).toFixed(1)}%` : "-";
  const dod = b.dod_change_pct != null
    ? `<span style="color:${Number(b.dod_change_pct) >= 0 ? "var(--green)" : "var(--red)"}">${Number(b.dod_change_pct) >= 0 ? "▲" : "▼"} ${Math.abs(Number(b.dod_change_pct)).toFixed(1)}%</span>`
    : "-";
  const channelRows = Object.entries(b.channel_breakdown || {})
    .map(([ch, amt]) => `<tr><td>${esc(ch)}</td><td class="num">${amt == null ? NOT_COLLECTED : `₩${fmt(amt)}`}</td></tr>`).join("");
  const top5Table = productSalesTableHtml(b.top5, { showRank: true });

  return `
    <div class="card" ${needsCheck ? 'style="border:2px solid var(--amber)"' : ""}>
      <div class="card-head">
        <h2>${detailed ? "매출 브리핑 상세" : "어제 매출 브리핑"} · ${esc(b.date)}</h2>
        ${needsCheck
          ? '<span class="chip rejected">데이터 확인 필요</span>'
          : withdrawOnlyWarning ? '<span class="chip progress">⚠️ 반품 철회 확인 지연</span>'
          : b.includes_estimated ? '<span class="chip progress">추정치 포함</span>' : '<span class="chip approved">확정</span>'}
      </div>
      ${notCollected ? `<p style="color:var(--amber);font-size:12.5px;margin:0 0 8px">
        ⚠️ 그날 판매통계를 아직 받지 못해 '미수집'으로 표시합니다 - 매출 0원이 아니에요. 수집이 끝나면 다시 계산돼요.
      </p>
      ` : ""}${needsCheck ? `<p style="color:var(--amber);font-size:12.5px;margin:0 0 8px">
        ⚠️ 동기화 중 일부 오류/매핑실패가 있어 아래 수치가 확정값이 아닐 수 있습니다.
        ${otherFlags.map(esc).join(" · ")}
      </p>` : ""}
      ${withdrawOnlyWarning ? `<p style="color:var(--text-sub);font-size:12.5px;margin:0 0 8px">
        ⚠️ 반품 철회 상태 확인 지연 · 매출·취소·반품 집계에는 영향 없음 · 추후 자동 재확인
      </p>` : ""}
      <p style="font-size:12px;color:var(--text-sub)">총 주문매출은 조정 전 금액이며, 순매출은 접수일 기준 취소·반품을 차감한 금액입니다. 쿠팡 실적매출·정산매출과는 다를 수 있습니다.</p>
      ${b.adjustment_display_error ? `<p role="alert">${esc(b.adjustment_display_error)}</p>` : ''}
      ${rgAdjustmentNotCollectedHtml(Number((b.channel_breakdown || {})[RG_CHANNEL_NAME] || 0) > 0)}
      <div class="grid-stats">
        <div class="stat"><div class="stat-label">총 판매수량</div><div class="stat-value">${bQty(b.gross_qty)}</div></div>
        <div class="stat"><div class="stat-label">총 주문매출(잠정)</div><div class="stat-value blue">${bMoney(b.gross_amount)}</div></div>
        <div class="stat"><div class="stat-label">취소</div><div class="stat-value amber">${b.cancel_qty == null ? NOT_COLLECTED : `${fmt(b.cancel_qty)}개 · ${adjustmentMoney(cancelAmt)}`}</div></div>
        <div class="stat"><div class="stat-label">반품·환불</div><div class="stat-value amber">${fmt(b.return_qty)}개 · ${adjustmentMoney(returnAmt)}</div></div>
        <div class="stat"><div class="stat-label">순판매수량</div><div class="stat-value">${bQty(b.net_qty)}</div></div>
        <div class="stat"><div class="stat-label">순매출(주문 기준)</div><div class="stat-value green">${bMoney(b.net_amount)}</div></div>
        <div class="stat"><div class="stat-label">취소·반품률</div><div class="stat-value">${rate}</div></div>
        <div class="stat"><div class="stat-label">전일 대비</div><div class="stat-value">${dod}</div></div>
      </div>
      ${detailed ? `
      <div class="briefing-detail-grid">
        <div><h3 style="font-size:13px;color:var(--text-sub);margin:0 0 6px">채널별 주문매출</h3>
          <table class="items-table"><tbody>${channelRows || '<tr><td colspan="2" style="color:var(--text-sub)">데이터 없음</td></tr>'}</tbody></table></div>
        <div><h3 style="font-size:13px;color:var(--text-sub);margin:0 0 6px">주문매출 TOP5</h3>
          ${top5Table}</div>
      </div>
      ${b.unmatched_count ? `<p style="font-size:12px;color:var(--text-sub);margin-top:8px">매핑 실패/수집 오류 ${fmt(b.unmatched_count)}건</p>` : ""}
      ${fullProductList ? `
      <h3 style="font-size:13px;color:var(--text-sub);margin:16px 0 6px">판매 상품 전체 (${fullProductList.length}종, 주문매출 내림차순)</h3>
      ${productSalesTableHtml(fullProductList)}
      ` : ""}
      ` : `
      <h3 style="font-size:13px;color:var(--text-sub);margin:12px 0 6px">주문매출 TOP5</h3>
      ${top5Table}
      `}
      ${csLine}
    </div>`;
}

/* ---------- 화면: 대시보드 ---------- */
// 2026-09-13 [대시보드 정리, 사용자 지시] 위에서부터 A 운영 상태 → B 오늘 해야 할 일 → C 매출 요약 →
// D·G 공헌이익·광고비 → E 재고·발주 → F 입고·운송. 숫자는 기존 공통 함수 그대로(새 계산 없음):
//   이번 달 순매출·일 매출 = buildMonthlyNetSales(공통 집계 SalesMonthlySummary) · 공헌이익 = computeCmOfMonth(공헌이익 화면과 같은 입력)
//   광고비 = adMonthState · 재고 = /api/inventory/decisions · 입고 건수 = rgCountPlan(입고관리 화면과 같은 규칙)
// 쓰기 호출 없음(이동·화면 새로고침·안내 보기만 - WING 수집 버튼은 매출 화면에만, 확인창 뒤). 영역마다 따로 불러와서 하나가 실패해도 나머지는 보이고,
// 새로고침이 실패하면 0 으로 바꾸지 않고 마지막 정상값과 오류를 같이 보여줘요.
// 팀 목표 카드·최근 문서·제품 마스터는 아래 '다른 화면' 링크로 옮겼어요(팀 목표 축하 기록은 팀 목표 화면에서).
// 2026-09-15 [사용자 지시] 순서: 운영 상태(항상 맨 위) → 매출 요약 · 공헌이익 → 오늘 해야 할 일 · 재고·발주 → 입고·운송
const DASH_SECTIONS = [["dash-sales", "매출 요약"], ["dash-profit", "공헌이익 · 광고비"],
  ["dash-stock", "재고·발주"], ["dash-inbound", "입고·운송"]];
let _dashGen = 0;
const _dashLast = {};          // 영역 id → { html, at } 마지막 정상 화면
let _dashHealth = null;        // WING 로그인 갱신 방법 보기용(서버가 준 안내 문구)

async function viewDashboard() {
  const statusLast = _dashLast["dash-status"];
  // 2026-09-30 [사용자 지시] '운영 상태 / 운영 확인 필요' 카드는 대시보드 맨 아래(다른 모든 카드·섹션 뒤) - 렌더 순서만, 내용·판정·버튼 그대로
  return `<div class="dash" id="dash-root">
    <div id="dash-home-slot">${_dashLast["dash-home"] ? _dashLast["dash-home"].html
      : `<section class="card eh" id="dash-home" aria-busy="true"><div class="card-head"><h2>한눈에 보기</h2></div><p class="eh-none">매출·공헌이익·재고금액·자금·광고를 불러오는 중…</p></section>`}</div>
    <div id="dash-live-slot" style="min-width:0">${_dashLast["dash-live"] ? _dashLast["dash-live"].html : ErpDashboard.loadingHtml("dash-live", "실시간 매출")}</div>
    <details class="dash-more" ontoggle="if(this.open)requestAnimationFrame(()=>ErpDashboard.fitKpis(document.getElementById('dash-sales-slot')))" >
      <summary><span><b>상세 현황 보기</b><small>매출 · 공헌이익 · 재고 · 입고</small></span></summary>
      <div class="dash-grid">${DASH_SECTIONS.map(([id, t]) => `<div class="dash-slot" id="${id}-slot">${ErpDashboard.loadingHtml(id, t)}</div>`).join("")}</div>
    </details>
    <div id="dash-status-slot">${statusLast ? statusLast.html
      : `<section class="dash-status dash-status--ok" id="dash-status" aria-busy="true">${ErpUi.badge("muted", { text: "운영 상태 불러오는 중…", small: true })}</section>`}</div>
  </div>`;
}

function dashboardRefresh() {
  if (!document.getElementById("dash-root")) return route();
  const st = document.getElementById("dash-status");
  if (st) st.setAttribute("aria-busy", "true");
  dashboardHydrate();
}

function dashboardWingGuide() {
  const s = _dashHealth && _dashHealth.session;
  ErpUi.infoModal("WING 로그인 갱신 방법", `
    ${s && s.action_hint ? `<p class="dash-note" style="font-weight:600">${esc(s.action_hint)}</p>` : ""}
    <ol class="dash-guide">
      <li>맥에서 WING 로그인 갱신 도구를 열고 쿠팡 WING 에 직접 로그인해요(비밀번호는 ERP 에 입력하지 않아요).</li>
      <li>로그인이 끝나면 서버가 실제 인증(재인증·다운로드 확인)을 다시 해요. 성공하면 위쪽 경고가 자동으로 사라져요.</li>
      <li>오늘 06:20 수집이 실패했다면 로그인 뒤 자동 복구가 한 번 다시 받아요(수동 실행 필요 없음).</li>
    </ol>
    <p class="rg-muted">쿠키 남은 시간만으로는 정상으로 보지 않아요. WING 로그인은 로그인 시각부터 약 12시간 뒤 끝나요(관측) - 06:20 수집을 덮으려면 전날 19:20 이후 로그인.</p>`);
}

// 2026-10-03 [ERP 7개 영역 재정리] 첫 화면 '한눈에 보기' - VM /api/erp/home(아침 보고서와 같은 계산). 실패하면 실패라고(마지막 값 재사용 안 함)
async function loadDashHome(gen) {
  const slot = document.getElementById("dash-home-slot");
  if (!slot || !globalThis.ErpHome) return;
  try {
    const { data: { session } } = await sb.auth.getSession();
    if (!session?.access_token) throw new Error("ERP 로그인이 필요합니다");
    const [rawHome, docsResult] = await Promise.all([
      ErpHome.load({ base: WING_SUBMIT_API_BASE, token: session.access_token }),
      sb.from("documents").select("status,approval_line,current_step").eq("status", "progress"),
    ]);
    const h = ErpHome.withPendingApprovals(rawHome, docsResult.error
      ? { error: true }
      : { count: inboxOf(docsResult.data || []).length });
    if (gen !== _dashGen || !document.getElementById("dash-home-slot")) return;
    const html = ErpHome.html(h);
    _dashLast["dash-home"] = { html, at: Date.now() };
    slot.innerHTML = html;
  } catch (e) {
    if (gen !== _dashGen || !document.getElementById("dash-home-slot")) return;
    delete _dashLast["dash-home"];
    slot.innerHTML = ErpHome.errorHtml(String(e?.message || e));
  }
}

async function dashboardHydrate() {
  const gen = ++_dashGen;
  const at = new Date();
  loadDashHome(gen);
  const month = today().slice(0, 7), td = today(), yd = yesterday();
  const live = () => gen === _dashGen && document.getElementById("dash-root");
  const put = (id, html, ok = true) => {
    if (!live()) return;
    const slot = document.getElementById(`${id}-slot`);
    if (!slot) return;
    slot.innerHTML = html;
    if (ok) _dashLast[id] = { html, at };
    if (id === "dash-sales") ErpDashboard.fitKpis(slot);       // 금액 칸 맞춤(글자 크기·3+2 배치만)
  };
  const fail = (id, title, e) => put(id, ErpDashboard.errorHtml(id, title, e && (e.message || e.error || String(e)), _dashLast[id]), false);
  // 글꼴이 늦게 오거나 창 폭이 바뀌면 금액 칸을 다시 맞춰요
  document.fonts?.ready?.then(() => { if (live()) ErpDashboard.fitKpis(document.getElementById("dash-sales-slot")); });
  if (!globalThis.__dashKpiResize) {
    let t = 0;
    globalThis.__dashKpiResize = () => { clearTimeout(t); t = setTimeout(() => ErpDashboard.fitKpis(document.getElementById("dash-sales-slot")), 120); };
    addEventListener("resize", globalThis.__dashKpiResize);
  }
  const rows = r => { if (r.error) throw r.error; return r.data || []; };
  const settled = ps => Promise.allSettled(ps).then(rs => rs.map(r => (r.status === "fulfilled" ? { ok: true, v: r.value } : { ok: false, e: r.reason })));

  // 원천(모두 읽기) - 공헌이익 화면과 같은 loadErpBase · 공통 집계 buildMonthlyNetSales
  const baseP = loadErpBase();
  const salesP = baseP.then(b => buildMonthlyNetSales(month, b.sales, id => erpProducts.find(p => p.id === id)?.name || id))
    .then(r => { if (r.error) throw r.error; return r.summary; });
  const healthP = globalThis.SalesRefresh.loadHealth();
  const adsP = loadAdSources();
  const fixedP = sb.from("fixed_costs").select("*").order("created_at").then(rows);
  const invP = fetchInventoryDecisions().then(r => { if (!r.ok) throw new Error(r.error); return r; });
  const plansP = Promise.all([sb.from("inbound_plans").select("*").order("created_at", { ascending: false }), sb.from("inbound_plan_items").select("*")])
    .then(([a, b]) => ({ plans: rows(a), items: rows(b) }));
  const jobsP = sb.from("sync_job_status").select("*").then(rows);
  const dayStateP = globalThis.SalesRefresh.loadDayState(yd);
  const liveStateP = globalThis.SalesRefresh.loadDayState(td);
  const csP = CsInquiries.load(sb).then(d => { if (d.error) throw d.error; return d; });

  // A. 운영 상태
  const statusP = settled([healthP, salesP, dayStateP, adsP, jobsP, plansP, liveStateP]).then(([h, sm, ds, ad, jobs, pl, lv]) => {
    _dashHealth = h.ok ? h.v : null;
    const adYd = ad.ok ? (adMonthState(ad.v, yd.slice(0, 7)).days || []).find(x => x.date === yd) : null;
    const dates = sm.ok && sm.v ? sm.v.collected_dates || [] : [];
    const model = ErpDashboard.statusModel({
      health: h.ok ? h.v : null, healthError: h.ok ? null : String(h.e && h.e.message || h.e),
      dataDate: dates.length ? (dates.includes(td) ? td : dates[dates.length - 1]) : null, today: td, yesterday: yd,
      dayState: ds.ok ? ds.v : null, liveState: lv.ok ? lv.v : null, adYesterday: adYd ? { status: adYd.status, lastError: adYd.lastError } : null,
      jobs: jobs.ok ? jobs.v : [], plans: pl.ok ? pl.v.plans : null,
    });
    put("dash-status", ErpDashboard.statusHtml(model, { at }));
    return model;
  }).catch(e => { fail("dash-status", "운영 상태 확인 불가", e); return null; });

  // E. 재고·발주 (B 의 재고 확인·물류정보 건수도 여기서)
  const stockP = settled([invP, baseP]).then(([inv, base]) => {
    if (!inv.ok) throw inv.e;
    const nameOf = d => {
      const p = base.ok ? erpProducts.find(x => x.id === d.product_id) : null;
      return p ? ErpUi.displayName(p.code, p.name) : (d.product_name || d.vendor_item_id || "-");
    };
    // 2026-09-24 공유재고는 대표 1줄 기준으로 세요(서버 display) - 없으면 예전처럼 SKU 기준
    const invEntries = globalThis.InventoryDisplay ? InventoryDisplay.entries(inv.v.decisions, inv.v.display) : null;
    // 2026-09-28 대시보드 '자동화 차단'도 의도적 보류를 빼고 실제 조치 필요만(보류는 따로 표시)
    const dashSplit = invEntries ? InventoryDisplay.blockedSplit(invEntries.map(e => e.d), inv.v.display.automation_blocked_count) : null;
    const model = ErpDashboard.stockModel(invEntries ? invEntries.map(e => e.d) : inv.v.decisions,
      dashSplit ? { blocked: dashSplit.actionable, held: dashSplit.held } : undefined);
    put("dash-stock", ErpDashboard.stockHtml(model, { at, calculatedAt: inv.v.calculatedAt, stockText: inventoryStockText,
      outlookText: inventoryOutlookText, nameOf }));
    return model;
  }).catch(e => { fail("dash-stock", "재고·발주", e); return null; });

  // F. 입고·운송 (B 의 입고 승인 건수도 같은 규칙으로)
  const inboundP = settled([plansP, baseP]).then(([pl, base]) => {
    if (!pl.ok) throw pl.e;
    const itemsByPlan = {};
    pl.v.items.forEach(it => { (itemsByPlan[it.inbound_plan_id] ||= []).push(it); });
    const supersededIds = new Set(pl.v.plans.filter(x => x.retry_of_plan_id).map(x => x.retry_of_plan_id));
    const counts = rgNewCounts();
    pl.v.plans.forEach(p => {
      const items = itemsByPlan[p.id] || [];
      if (items.length) rgCountPlan(counts, p, InboundApproval.loadBlock(p, items));
    });
    // 복구가 필요한 실패만(이미 재시도·대체된 실패는 빼요)
    counts.failed = pl.v.plans.filter(p => p.internal_status === "FAILED" && !supersededIds.has(p.id) && (itemsByPlan[p.id] || []).length).length;
    const freightReview = base.ok ? (erpFreight.history || []).filter(c => ["NEEDS_REVIEW", "VOID_PENDING_REBUILD"].includes(c.status)) : [];
    const statusOf = p => {
      const items = itemsByPlan[p.id] || [];
      if (InboundApproval.wingSubmittedLabel(p)) return { tone: "awaiting", text: "쿠팡 제출됨 · 입고대기" };
      if (rgCanDecide(p)) return { tone: "approval", text: "승인대기" };
      if (InboundApproval.loadBlock(p, items) && p.submit_status === "NOT_SUBMITTED") return { tone: "check", text: "적재 보완 필요" };
      if (p.approval_status === "APPROVED" && p.submit_status === "NOT_SUBMITTED") return { tone: "check", text: "승인됨 · 미제출" };
      return { tone: "none", text: "진행 중" };
    };
    const model = ErpDashboard.inboundModel({ plans: pl.v.plans, itemsByPlan, counts, freightReview, today: td, statusOf });
    put("dash-inbound", ErpDashboard.inboundHtml(model, { at, fmt, itemsByPlan, itemsLabel: InboundApproval.itemsLabel,
      qtySum: InboundApproval.qtySum, palletSum: InboundApproval.palletSum,
      centerText: p => CoupangCenters.text({ id: p.destination_center_id, code: p.destination_center_raw }) }));
    return model;
  }).catch(e => { fail("dash-inbound", "입고·운송", e); return null; });

  // C. 매출 요약 - 이번 달 순매출은 buildMonthlyNetSales(공통 집계), 일 매출은 forDate(로켓그로스)
  // 2026-09-29 [사용자 지시] 어제 확정 vs 그제 확정만(오늘 진행 중 값은 H. 실시간 매출에서만). 매월 1·2일엔 지난달 집계도 같은 함수로.
  settled([salesP, csP, baseP]).then(async ([sm, cs, base]) => {
    const csData = cs.ok ? cs.v : { error: cs.e };
    let briefingHtml = "";
    try { briefingHtml = briefingCardHtml(await loadDailySalesBriefing(yd), yd, { detailed: false }); } catch (e) { console.error("매출 브리핑 카드:", e); }
    const detail = `<details class="dash-detail"><summary>어제(${esc(yd)}) 판매통계 · 오전 브리핑 상세</summary>
      <div id="rg-sales-statistics-mount">${briefingHtml}</div>
      <div class="cs-brief-card" style="padding:8px 2px 0"><b style="font-size:13px">오전 브리핑 · 고객문의</b>${CsInquiries.briefingLineHtml(csData)}</div></details>`;
    if (!sm.ok) throw sm.e;
    let prevMonthSummary = null;
    const d2 = addDaysStr(td, -2);
    if (d2.slice(0, 7) !== month && base.ok) {
      const r = await buildMonthlyNetSales(d2.slice(0, 7), base.v.sales, id => erpProducts.find(p => p.id === id)?.name || id);
      if (r.error) console.error("지난달 매출 요약 집계:", r.error);
      else prevMonthSummary = r.summary;
    }
    const model = ErpDashboard.salesModel(sm.v, td, globalThis.SalesMonthlySummary.forDate, { prevMonthSummary });
    let statusLine = "";
    let confirmed = null, prevConfirmed = null;
    if (!model.empty) {
      const stateOf = d => (d === yd ? dayStateP : globalThis.SalesRefresh.loadDayState(d)).catch(() => null);
      const [state, prevState] = await Promise.all([stateOf(model.shown), model.prevDate ? stateOf(model.prevDate) : null]);
      // 확정 = 그날이 끝난 뒤(다음 날 00:00 KST 이후) 받은 판매통계 - 실시간 매출 카드와 같은 규칙(LiveSales.confirmState)
      const conf = (d, st) => (st ? LiveSales.confirmState({ date: d, rgCollected: true }, st) === "CONFIRMED" : null);
      confirmed = conf(model.shown, state);
      prevConfirmed = model.prevDate ? conf(model.prevDate, prevState) : null;
      // 기준일·마지막 수집은 위 운영 상태에 있어요 - 수집이 실패했을 때만 원인 줄을 붙여요(WING 줄은 빼고 health 없이)
      if (state && state.latest && state.latest.status !== "OK") {
        statusLine = globalThis.SalesRefresh.statusLineHtml({ date: model.shown, state, hasData: true, today: td, health: null });
      }
    }
    put("dash-sales", ErpDashboard.salesHtml(model, { fmt, at, statusLine, detail, confirmed, prevConfirmed }));
  }).catch(e => fail("dash-sales", "매출 요약", e));

  // H. 실시간 매출(오늘 누적·전일) - 2026-09-29 [사용자 지시] 별도 탭(#/livesales)을 대시보드로 합침(js/live_sales.js).
  // 매출 요약과 같은 salesP(이번 달 공통 집계)를 그대로 쓰고, 전일이 지난달이면(매월 1일) 그 달만 같은 buildMonthlyNetSales 로 더 읽어요.
  // 읽기만 - 수집은 기존 'WING 판매데이터 다시 수집'(확인창 → GCP), '화면 새로고침'은 dashboardRefresh(다시 읽기).
  settled([salesP, baseP]).then(async ([sm, base]) => {
    if (!sm.ok) throw sm.e;
    let ydSummary = sm.v;
    if (yd.slice(0, 7) !== month) {
      if (!base.ok) throw base.e;
      const r = await buildMonthlyNetSales(yd.slice(0, 7), base.v.sales, id => erpProducts.find(p => p.id === id)?.name || id);
      if (r.error) throw r.error;
      ydSummary = r.summary;
    }
    const [todayState, yesterdayState] = await Promise.all([
      liveStateP.catch(() => null), dayStateP.catch(() => null)]);
    const model = LiveSales.model({ todaySummary: sm.v, yesterdaySummary: ydSummary, today: td, yesterday: yd,
      todayState, yesterdayState, forDate: globalThis.SalesMonthlySummary.forDate });
    // WING 세션 줄은 맨 위 운영 상태에 있으므로 health 없이(중복 방지)
    const statusLine = globalThis.SalesRefresh.statusLineHtml({ date: td, state: todayState, hasData: model.today.rgCollected, today: td, health: null });
    put("dash-live", LiveSales.dashboardHtml(model, { today: td, yesterday: yd, statusLine, at,
      refreshButton: globalThis.SalesRefresh.buttonHtml({ date: td, source: "dashboard", label: "화면 새로고침", confirm: false }) }));
    if (globalThis.__dashFocusLive) {
      globalThis.__dashFocusLive = false;
      document.getElementById("dash-live")?.scrollIntoView?.({ block: "start" });
    }
  }).catch(e => fail("dash-live", "실시간 매출", e));

  // D+G. 공헌이익 · 광고비 - 공헌이익 화면(viewProfit)과 같은 입력으로 computeCmOfMonth
  settled([baseP, adsP, fixedP]).then(async ([base, ad, fx]) => {
    if (!ad.ok) throw ad.e;
    if (!fx.ok) throw fx.e;
    const fixed = fx.v.filter(f => f.active !== false);
    // 2026-11-07 [대표 승인 "살려두자"] 매출을 끝까지 못 읽었어도 정산자료 기준 공헌이익은 그 매출을
    // 쓰지 않고 서버가 계산한 값이라 그대로 보여 줘요. 아래 ref 분기(settlement 가 있을 때)는 원장 표
    // (매출·원가·수수료·공헌이익)를 아예 그리지 않으므로 못 읽은 값이 0원으로 새어나가지 않습니다.
    // 보여 줄 서버 결과가 없으면(OFF·조회 실패) 예전처럼 섹션을 실패로 둬요 - 빈 표를 만들지 않아요.
    const ledgerBlocked = base.ok ? null : String((base.e && base.e.message) || base.e);
    const sales = base.ok ? base.v.sales : [];
    const cm = computeCmOfMonth(month, sales, adRowsAll(ad.v), fixed);
    const model = ErpDashboard.profitModel(cm, adMonthState(ad.v, month), { month });
    // 대시보드에는 최신 기여액/잠정 공헌이익만 보여 주고, 과거 저장 스냅샷은 공헌이익 상세 화면에 남겨요.
    const st = await cmSettlementState(month, sales, adRowsAll(ad.v), fixed);
    // 정산자료 계산이 꺼져 있으면 ref 분기를 못 타서 원장 표가 0원으로 그려질 수 있어요 - 그때만 섹션을 실패로.
    if (ledgerBlocked && st.mode === "OFF") throw base.e;
    // 2026-11-07 [대표 지시: "대시보드도 서버 금액과 기준시각을 표시"] 그 달 확정 결과가 아직 없어도
    // (mode EMPTY) 최신 잠정 기여액 자료가 있으면 #/profit 과 *같은 자료*로 금액·기준일·갱신시각을
    // 보여 줘요. 예전에는 PRIMARY 만 통과시켜, 서버에 잠정액이 있는데도 "결과 없음"으로 보였습니다
    // (2026-10-22 [대표 지시]로 loadContribution 은 이미 EMPTY 에서도 조회하고 있었어요).
    const contrib = st.contribution && !st.contribution.error && st.contribution.detail ? st.contribution : null;
    const canShowContrib = ["PRIMARY", "EMPTY"].includes(st.mode) && !!contrib && !!CmSettlement.dashboardContributionHtml;
    const latestHtml = canShowContrib ? CmSettlement.dashboardContributionHtml(st.contribution) : "";
    const p = st.contribution && st.contribution.detail && st.contribution.detail.provisional_cm;
    const latestAvailable = canShowContrib;
    const settlement = st.mode === "OFF" ? null : {
      mode: st.mode,
      mainHtml: (ledgerBlocked ? ledgerBlockedNoticeHtml(ledgerBlocked, { hasSettlement: canShowContrib, compact: true }) : "")
        + (latestHtml
          || (st.mode === "PRIMARY" ? `<p class="dash-empty">최신 잠정 공헌이익 자료가 아직 없어요. 상세 계산을 확인해 주세요.</p>`
            : CmSettlement.dashboardNoticeHtml(st.mode, st.error))),
      breakdownHtml: latestAvailable ? CmSettlement.dashboardProvisionalBreakdownHtml(st.contribution) : "",
      meta: (ledgerBlocked ? "원장 기반 계산 멈춤 · " : "") + (st.mode === "PRIMARY"
        ? CmSettlement.dashboardMeta(st.cur) + (contrib ? ` · 기여액 기준 ${contrib.detail.latest_data_date}` : "")
        : canShowContrib
          ? `정산자료 기준 · 월 확정 전 · 기여액 기준 ${contrib.detail.latest_data_date} · 갱신 ${CmSettlement.kstTime(contrib.lastSuccessAt)}`
        : st.mode === "ERROR" ? "정산자료 계산 조회 실패" : "정산자료 계산 결과 없음"),
      tone: st.mode === "ERROR" ? "error" : p && p.is_confirmed === false && Number(p.amount) < 0 ? "error" : ledgerBlocked ? "check" : null,
    };
    put("dash-profit", ErpDashboard.profitHtml(model, { fmt, at, settlement }));
  }).catch(e => fail("dash-profit", "공헌이익 · 광고비", e));

}

/* ---------- 문서 목록 테이블 ---------- */
function docTable(list) {
  if (!list.length) return `<div class="table-wrap rtable"><table><tbody><tr><td class="empty rt-empty">문서가 없습니다</td></tr></tbody></table></div>`;
  return `<div class="table-wrap rtable"><table>
    <thead><tr><th>문서번호</th><th>제목</th><th>기안자</th><th>기안일</th><th class="num">금액</th><th>상태</th></tr></thead>
    <tbody>${list.map(d => `
      <tr class="clickable" onclick="location.hash='#/doc/${d.id}'">
        <td data-label="문서번호">${esc(d.doc_no)}</td>
        <td data-label="제목"><b>${esc(d.title)}</b></td>
        <td data-label="기안자">${userName(d.drafter_id)}</td>
        <td data-label="기안일">${esc(d.date)}</td>
        <td class="num" data-label="금액">₩${fmt(d.total)}</td>
        <td data-label="상태">${docStatusChip(d)}</td>
      </tr>`).join("")}
    </tbody></table></div>`;
}

/* ---------- 화면: 지출결의서 작성 ---------- */
async function viewNewDoc() {
  // 조직도상 나보다 윗사람만 결재 가능
  const approvers = USERS.filter(u => u.id !== me.id && u.approver && (u.rank || 0) > (me.rank || 0))
    .sort((a, b) => (a.rank || 0) - (b.rank || 0));
  if (!approvers.length) {
    // 최상위 결재권자(대표)가 직접 기안하는 경우 → 전결(자동 승인)
    return viewNewDocForm([], true);
  }
  return viewNewDocForm(approvers, false);
}

function viewNewDocForm(approvers, isTopRank) {
  return `
    <div class="card">
      <h2>지출결의서 작성</h2>
      <div class="form-grid">
        <div class="field full">
          <label>제목 *</label>
          <input id="f-title" placeholder="예) 8월 사무용품 구입 건" maxlength="80">
        </div>
        <div class="field">
          <label>지출(예정)일 *</label>
          <input id="f-date" type="date" value="${today()}">
        </div>
        <div class="field">
          <label>지불 방법</label>
          <select id="f-pay">${PAY_METHODS.map(m => `<option>${m}</option>`).join("")}</select>
        </div>
        <div class="field full">
          <label>비고 / 증빙 메모</label>
          <textarea id="f-note" placeholder="영수증 첨부 여부, 특이사항 등"></textarea>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>지출 항목</h2>
        <button class="btn sm secondary" onclick="addItemRow()">＋ 항목 추가</button>
      </div>
      <div class="table-wrap">
        <table class="items-table">
          <thead><tr><th style="width:150px">계정과목</th><th>내용</th><th style="width:140px" class="num">금액(원)</th><th style="width:40px"></th></tr></thead>
          <tbody id="item-rows"></tbody>
        </table>
      </div>
      <div class="total-line">합계 <b id="f-total">₩0</b></div>
    </div>

    <div class="card">
      <h2>결재선</h2>
      ${isTopRank ? `
      <p style="color:var(--text-sub);font-size:13px;margin-bottom:10px">
        상위 결재자가 없어 <b>즉시 전결</b> 처리됩니다.
      </p>` : `
      <p style="color:var(--text-sub);font-size:13px;margin-bottom:10px">순서대로 결재가 진행됩니다.</p>
      <div class="form-grid">
        <div class="field">
          <label>1차 결재자 *</label>
          <select id="f-appr1">
            ${approvers.map((u, i) => `<option value="${u.id}" ${i === 0 ? "selected" : ""}>${esc(u.name)} (${esc(u.role)})</option>`).join("")}
          </select>
        </div>
        <div class="field">
          <label>최종 결재자</label>
          <select id="f-appr2">
            <option value="">(없음 — 1차에서 종결)</option>
            ${approvers.map(u => `<option value="${u.id}" ${u.role === "대표이사" ? "selected" : ""}>${esc(u.name)} (${esc(u.role)})</option>`).join("")}
          </select>
        </div>
      </div>`}
      <div class="modal-actions">
        <button class="btn secondary" onclick="location.hash='#/dashboard'">취소</button>
        <button class="btn" id="btn-submit-doc" onclick="submitDoc()">${isTopRank ? "상신 (전결 처리)" : "상신 (결재 요청)"}</button>
      </div>
    </div>`;
}

function addItemRow() {
  const tbody = document.getElementById("item-rows");
  if (!tbody) return;
  const tr = document.createElement("tr");
  tr.innerHTML = `
    <td><select class="i-acct">${ACCOUNTS.map(a => `<option>${a}</option>`).join("")}</select></td>
    <td><input class="i-desc" placeholder="지출 내용" maxlength="100"></td>
    <td><input class="i-amt amount comma" type="text" inputmode="numeric" placeholder="0" oninput="calcTotal()"></td>
    <td><button class="btn-row-del" title="삭제" onclick="this.closest('tr').remove();calcTotal()">✕</button></td>`;
  tbody.appendChild(tr);
}
function calcTotal() {
  const total = [...document.querySelectorAll(".i-amt")].reduce((s, el) => s + numOf(el.value), 0);
  document.getElementById("f-total").textContent = "₩" + fmt(total);
  return total;
}

async function submitDoc() {
  const title = document.getElementById("f-title").value.trim();
  const date = document.getElementById("f-date").value;
  if (!title) return toast("제목을 입력해 주세요");
  if (!date) return toast("지출일을 선택해 주세요");

  const items = [...document.querySelectorAll("#item-rows tr")].map(tr => ({
    account: tr.querySelector(".i-acct").value,
    desc: tr.querySelector(".i-desc").value.trim(),
    amount: numOf(tr.querySelector(".i-amt").value) || 0,
  })).filter(it => it.desc || it.amount > 0);
  if (!items.length) return toast("지출 항목을 1개 이상 입력해 주세요");
  if (items.some(it => !it.desc)) return toast("항목 내용을 입력해 주세요");
  if (items.some(it => it.amount <= 0)) return toast("금액은 0보다 커야 합니다");

  // 결재선: 조직도상 윗사람. 최상위 직급이 기안하면 전결(자동 승인)
  const hasApprovalUI = !!document.getElementById("f-appr1");
  let line = [];
  if (hasApprovalUI) {
    const appr1 = document.getElementById("f-appr1").value;
    const appr2 = document.getElementById("f-appr2").value;
    line = [appr1, appr2].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i)
      .map(uid => ({ userId: uid, status: "waiting", comment: "", date: "" }));
    if (!line.length) return toast("결재자를 선택해 주세요");
  }
  const isJeongyeol = !hasApprovalUI;

  const btn = document.getElementById("btn-submit-doc");
  btn.disabled = true;
  try {
    const { data: docNo, error: e1 } = await sb.rpc("next_doc_no");
    if (e1) throw e1;
    const { data, error: e2 } = await sb.from("documents").insert({
      doc_no: docNo,
      title, date,
      pay: document.getElementById("f-pay").value,
      note: document.getElementById("f-note").value.trim(),
      drafter_id: me.id,
      items,
      total: items.reduce((s, it) => s + it.amount, 0),
      approval_line: line,
      current_step: 0,
      status: isJeongyeol ? "approved" : "progress",
    }).select().single();
    if (e2) throw e2;
    toast(isJeongyeol ? "전결 처리되었습니다" : "상신되었습니다");
    location.hash = "#/doc/" + data.id;
  } catch (err) {
    console.error(err);
    toast("상신에 실패했습니다. 다시 시도해 주세요.");
    btn.disabled = false;
  }
}

/* ---------- 화면: 결재 대기함 ---------- */
async function viewInbox() {
  const docs = await fetchDocs({ status: "progress" });
  const list = inboxOf(docs);
  return `
    <div class="card">
      <div class="card-head"><h2>내가 결재할 문서 (${list.length}건)</h2></div>
      ${docTable(list)}
    </div>`;
}

/* ---------- 화면: 내 기안함 ---------- */
async function viewDrafts() {
  const list = await fetchDocs({ drafter: me.id });
  return `
    <div class="card">
      <div class="card-head">
        <h2>내가 기안한 문서 (${list.length}건)</h2>
        <button class="btn sm" onclick="location.hash='#/new'">＋ 지출결의서 작성</button>
      </div>
      ${docTable(list)}
    </div>`;
}

/* ---------- 화면: 전체 문서함 ---------- */
let docsFilter = { q: "", status: "" };
let docsCache = [];
async function viewAllDocs() {
  docsCache = await fetchDocs();
  return `
    <div class="card">
      <div class="card-head"><h2 id="docs-count">전체 문서 (${filteredDocs().length}건)</h2></div>
      <div class="searchbar" style="margin-bottom:14px">
        <input placeholder="제목, 문서번호, 기안자 검색" value="${esc(docsFilter.q)}"
          oninput="docsFilter.q=this.value;refreshDocsTable()">
        <select onchange="docsFilter.status=this.value;refreshDocsTable()">
          <option value="">전체 상태</option>
          <option value="progress" ${docsFilter.status === "progress" ? "selected" : ""}>결재 중</option>
          <option value="approved" ${docsFilter.status === "approved" ? "selected" : ""}>승인 완료</option>
          <option value="rejected" ${docsFilter.status === "rejected" ? "selected" : ""}>반려</option>
        </select>
      </div>
      <div id="docs-table">${docTable(filteredDocs())}</div>
    </div>`;
}
function filteredDocs() {
  let list = docsCache;
  if (docsFilter.status) list = list.filter(d => d.status === docsFilter.status);
  if (docsFilter.q) {
    const q = docsFilter.q.toLowerCase();
    list = list.filter(d =>
      d.title.toLowerCase().includes(q) || d.doc_no.toLowerCase().includes(q) ||
      userName(d.drafter_id).includes(q));
  }
  return list;
}
function refreshDocsTable() {
  const list = filteredDocs();
  document.getElementById("docs-table").innerHTML = docTable(list);
  document.getElementById("docs-count").textContent = `전체 문서 (${list.length}건)`;
}

/* ---------- 화면: 문서 상세 ---------- */
async function viewDocDetail(id) {
  const { data: d, error } = await sb.from("documents").select("*").eq("id", id).single();
  if (error || !d) return `<div class="card"><p class="empty">문서를 찾을 수 없습니다.</p></div>`;

  const isMyTurn = d.status === "progress" && d.approval_line[d.current_step]?.userId === me.id;

  const steps = `
    <div class="appr-line">
      <div class="appr-step approved">
        <div class="step-role">기안</div>
        <div class="step-name">${userName(d.drafter_id)}</div>
        <div class="step-date">${esc(localDT(d.created_at))}</div>
      </div>
      ${d.approval_line.map((s, i) => {
        let cls = "", label = "대기";
        if (s.status === "approved") { cls = "approved"; label = "✔ 승인"; }
        else if (s.status === "rejected") { cls = "rejected"; label = "✖ 반려"; }
        else if (d.status === "progress" && i === d.current_step) { cls = "current"; label = "결재 차례"; }
        return `<div class="appr-step ${cls}">
          <div class="step-role">${i + 1}차 결재 · ${userRole(s.userId)}</div>
          <div class="step-name">${userName(s.userId)}</div>
          <div class="step-status">${label}</div>
          ${s.date ? `<div class="step-date">${esc(s.date)}</div>` : ""}
        </div>`;
      }).join("")}
    </div>
    ${d.approval_line.filter(s => s.comment).map(s =>
      `<div class="doc-comment"><b>${userName(s.userId)}</b> — ${esc(s.comment)}</div>`).join("")}`;

  return `
    <div class="card">
      <div class="card-head">
        <h2>${esc(d.title)}</h2>
        ${docStatusChip(d)}
      </div>
      <div class="doc-meta">
        <div><span>문서번호</span><b>${esc(d.doc_no)}</b></div>
        <div><span>기안자</span>${userName(d.drafter_id)} (${userRole(d.drafter_id)})</div>
        <div><span>지출일</span>${esc(d.date)}</div>
        <div><span>지불방법</span>${esc(d.pay)}</div>
      </div>
      ${d.note ? `<div class="doc-comment">📎 ${esc(d.note)}</div>` : ""}
    </div>

    <div class="card">
      <h2>지출 내역</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>계정과목</th><th>내용</th><th class="num">금액</th></tr></thead>
        <tbody>
          ${d.items.map(it => `<tr><td>${esc(it.account)}</td><td>${esc(it.desc)}</td><td class="num">₩${fmt(it.amount)}</td></tr>`).join("")}
        </tbody>
      </table></div>
      <div class="total-line">합계 <b>₩${fmt(d.total)}</b></div>
    </div>

    <div class="card">
      <h2>결재선</h2>
      ${steps}
      ${isMyTurn ? `
        <div class="approve-box">
          <textarea id="appr-comment" placeholder="결재 의견 (선택)"></textarea>
          <button class="btn green" onclick="decide('${d.id}', true)">승인</button>
          <button class="btn danger" onclick="decide('${d.id}', false)">반려</button>
        </div>` : ""}
      <div class="modal-actions">
        <button class="btn secondary" onclick="history.back()">← 뒤로</button>
        ${d.drafter_id === me.id && d.status === "rejected" ? `<button class="btn" onclick="location.hash='#/new'">다시 작성</button>` : ""}
      </div>
    </div>`;
}

async function decide(docId, approve) {
  // 최신 상태를 다시 읽어 동시 결재 충돌 방지
  const { data: d, error } = await sb.from("documents").select("*").eq("id", docId).single();
  if (error || !d || d.status !== "progress") { toast("이미 처리된 문서입니다"); route(); return; }
  const step = d.approval_line[d.current_step];
  if (step.userId !== me.id) { toast("결재 권한이 없습니다"); route(); return; }

  step.comment = document.getElementById("appr-comment")?.value.trim() || "";
  step.date = nowStr();
  let patch;
  if (approve) {
    step.status = "approved";
    patch = d.current_step < d.approval_line.length - 1
      ? { approval_line: d.approval_line, current_step: d.current_step + 1 }
      : { approval_line: d.approval_line, status: "approved" };
  } else {
    step.status = "rejected";
    patch = { approval_line: d.approval_line, status: "rejected" };
  }
  const { error: e2 } = await sb.from("documents").update(patch).eq("id", docId);
  if (e2) { toast("처리에 실패했습니다"); return; }
  toast(approve ? "승인 처리되었습니다" : "반려 처리되었습니다");
  route();
}

/* ---------- 화면: 제품 마스터 ---------- */
let prodFilter = "";
let prodTypeFilter = "";
let prodCache = [];
async function viewProducts() {
  const { data, error } = await sb.from("products").select("*").order("code");
  prodCache = error ? [] : (data || []);
  return `
    <div class="card">
      <div class="card-head">
        <h2 id="prod-count">제품 마스터 (${prodCache.length}종)</h2>
        <div style="display:flex;gap:8px">
          <button class="btn sm secondary" onclick="exportProductsCSV()">CSV 내보내기</button>
          <button class="btn sm" onclick="openProductModal()">＋ 제품 등록</button>
        </div>
      </div>
      ${vatCfg.enabled ? `<p style="font-size:12.5px;color:var(--text-sub);margin:-4px 0 12px">
        🧾 원가는 <b>${vatCfg.purchaseCostIncludesVat ? "부가세 포함" : "부가세 별도(공급가액)"}</b>,
        판매가·MSRP는 <b>${vatCfg.salePriceIncludesVat ? "부가세 포함" : "부가세 별도"}</b>로 입력합니다.
        마진은 양쪽 모두 부가세를 뺀 금액으로 계산합니다.
        (<a onclick="location.hash='#/settings'" style="color:var(--brand);cursor:pointer">기준 변경</a>)</p>` : ""}
      <div class="searchbar" style="margin-bottom:14px">
        <input placeholder="제품명, 코드, 분류 검색" value="${esc(prodFilter)}"
          oninput="prodFilter=this.value;refreshProductTable()">
        <select onchange="prodTypeFilter=this.value;refreshProductTable()">
          <option value="">전체 (사입+위탁)</option>
          <option value="사입" ${prodTypeFilter === "사입" ? "selected" : ""}>사입만</option>
          <option value="위탁" ${prodTypeFilter === "위탁" ? "selected" : ""}>위탁만</option>
        </select>
      </div>
      <div id="product-table">${productTable()}</div>
    </div>`;
}
function productTable() {
  let list = prodCache;
  if (prodTypeFilter) list = list.filter(p => (p.trade_type || "사입") === prodTypeFilter);
  if (prodFilter) {
    const q = prodFilter.toLowerCase();
    list = list.filter(p =>
      p.name.toLowerCase().includes(q) || p.code.toLowerCase().includes(q) ||
      (p.category || "").toLowerCase().includes(q));
  }
  if (!list.length) return `<div class="table-wrap"><table><tbody><tr><td class="empty">제품이 없습니다</td></tr></tbody></table></div>`;
  return `<div class="table-wrap"><table>
    <thead><tr><th>제품코드</th><th>제품명</th><th>구분</th><th>부가세</th><th>분류</th>
      <th class="num">원가</th><th class="num">판매가</th><th class="num">마진<br><small>부가세 제외</small></th><th class="num">마진율</th>
      <th class="num">MSRP</th><th class="num">박스입수</th><th>메모</th><th>최종수정</th><th></th></tr></thead>
    <tbody>${list.map(p => {
      // 연동 세트상품 원가는 '낱개 원가 × 구성 수량' 자동 계산
      const cost = effCost(p, prodCache) || 0, price = Number(p.price) || 0;
      const base = setBaseOf(p, prodCache);
      const taxable = isTaxable(p);
      const nPrice = taxable ? netAmt(price, vatCfg.salePriceIncludesVat) : price;
      const nCost = taxable ? netAmt(cost, vatCfg.purchaseCostIncludesVat) : cost;
      const margin = cost && price ? nPrice - nCost : null;
      const rate = margin !== null && nPrice ? Math.round((margin / nPrice) * 100) : null;
      return `
      <tr>
        <td>${esc(p.code)}</td>
        <td><b>${esc(p.name)}</b>${isSetProd(p) ? `<br><small style="color:var(--text-sub)">구성: ${esc(base?.name || "?")} × ${fmt(p.set_qty)}개</small>` : ""}</td>
        <td>${(p.trade_type || "사입") === "위탁"
          ? '<span class="chip waiting">위탁</span>'
          : '<span class="chip mine">사입</span>'}${isSetProd(p)
          ? ` <span class="chip progress">세트×${fmt(p.set_qty)}</span>`
          : p.is_set ? ' <span class="chip progress">세트</span>' : ""}</td>
        <td>${taxable ? '<span style="color:var(--text-sub)">과세</span>' : '<span class="chip waiting">면세</span>'}</td>
        <td>${esc(p.category)}</td>
        <td class="num">${cost ? "₩" + fmt(cost) + (isSetProd(p) ? ' <small style="color:var(--text-sub)">자동</small>' : "") : '<span style="color:var(--text-sub)">—</span>'}</td>
        <td class="num">₩${fmt(price)}</td>
        <td class="num">${margin !== null ? "₩" + fmt(margin) : '<span style="color:var(--text-sub)">—</span>'}</td>
        <td class="num">${rate !== null
          ? `<b style="color:${rate < 20 ? "#d9480f" : "var(--brand)"}">${rate}%</b>`
          : '<span style="color:var(--text-sub)">—</span>'}</td>
        <td class="num">${p.msrp ? "₩" + fmt(p.msrp) : '<span style="color:var(--text-sub)">—</span>'}</td>
        <td class="num">${p.box_qty ? fmt(p.box_qty) : '<span style="color:var(--text-sub)">—</span>'}</td>
        <td style="max-width:140px;overflow:hidden;text-overflow:ellipsis">${esc(p.memo)}</td>
        <td>${esc(p.updated_at)}<br><small style="color:var(--text-sub)">${esc(p.updated_by || "")}</small></td>
        <td style="white-space:nowrap">
          ${isSetProd(p) ? "" : `<button class="btn sm secondary" title="이 제품의 묶음 리스팅 만들기"
            onclick="openSetCreateModal('${p.id}')">＋세트</button>`}
          <button class="btn sm secondary" onclick="openProductModal('${p.id}')">수정</button>
          <button class="btn sm danger" onclick="deleteProduct('${p.id}')">삭제</button>
        </td>
      </tr>`; }).join("")}
    </tbody></table></div>`;
}
function refreshProductTable() {
  document.getElementById("product-table").innerHTML = productTable();
}

function openProductModal(id) {
  const p = id ? prodCache.find(x => x.id === id) : null;
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>${p ? "제품 수정" : "제품 등록"}</h3>
        <div class="form-grid">
          <div class="field"><label>제품코드 *</label><input id="p-code" value="${esc(p?.code || "")}" placeholder="RV-000" maxlength="20"></div>
          <div class="field"><label>구분 *</label>
            <select id="p-type" ${isSetProd(p) ? "disabled" : ""}>
              <option value="사입" ${(p?.trade_type || "사입") === "사입" ? "selected" : ""}>사입 (직접 재고 보유)</option>
              <option value="위탁" ${p?.trade_type === "위탁" ? "selected" : ""}>위탁 (공급처 직배송)</option>
            </select></div>
          ${isSetProd(p) ? `
          <div class="field full" style="background:var(--brand-light);border-radius:9px;padding:10px 12px">
            <label style="margin-bottom:4px">📦 세트상품 — 기본 제품의 배수</label>
            <div style="font-size:13.5px;line-height:1.7">
              기본 제품: <b>${esc(setBaseOf(p, prodCache)?.name || "?")}</b><br>
              <span style="color:var(--text-sub)">재고는 기본 제품에서 차감되고, 원가는 기본 원가 × 배수로 자동 계산됩니다.</span>
            </div>
            <label style="margin-top:8px">배수 (세트 1개 = 기본 제품 몇 개?)</label>
            <input id="p-set-qty" type="number" min="1" value="${p.set_qty}" data-self="${id}" oninput="calcMarginHint()">
            <input type="hidden" id="p-set-on" value="1">
          </div>` : `
          <div class="field"><label>세트 표기 <small style="color:var(--text-sub);font-weight:400">— 표시용, 계산 무관</small></label>
            <select id="p-set-on" onchange="toggleSetFields()">
              <option value="">일반 상품</option>
              <option value="tag" ${p?.is_set ? "selected" : ""}>세트 표기만 (묶음 리스팅)</option>
            </select></div>`}
          <div class="field full"><label>제품명 *</label><input id="p-name" value="${esc(p?.name || "")}" maxlength="60"></div>
          <div class="field"><label>분류</label><input id="p-cat" value="${esc(p?.category || "")}" placeholder="예) 건강식품" maxlength="30"></div>
          <div class="field"><label>부가세</label>
            <select id="p-tax" ${isSetProd(p) ? "disabled" : ""}>
              <option value="과세" ${(p?.tax_type || "과세") === "과세" ? "selected" : ""}>과세 (대부분의 공산품)</option>
              <option value="면세" ${p?.tax_type === "면세" ? "selected" : ""}>면세 (미가공 식품·도서 등)</option>
            </select></div>
          <div class="field"><label>규격</label><input id="p-spec" value="${esc(p?.spec || "")}" placeholder="예) 30g x 10입" maxlength="40"></div>
          <div class="field"><label>단위</label><input id="p-unit" value="${esc(p?.unit || "")}" placeholder="BOX / EA / 병" maxlength="10"></div>
          <div class="field" id="fld-cost" ${isSetProd(p) ? 'style="display:none"' : ""}><label>원가(원) — 매입 단가${vatTag("buy")}</label>
            <input id="p-cost" type="text" inputmode="numeric" class="comma" value="${cfv(p?.cost_price)}" oninput="calcMarginHint()"></div>
          <div class="field"><label>판매가(원) — 실제 판매${vatTag("sale")}</label>
            <input id="p-price" type="text" inputmode="numeric" class="comma" value="${cfv(p?.price)}" oninput="calcMarginHint()"></div>
          <div class="field"><label>MSRP(원) — 권장소비자가${vatTag("sale")}</label>
            <input id="p-msrp" type="text" inputmode="numeric" class="comma" value="${cfv(p?.msrp)}"></div>
          <div class="field"><label>박스입수(개)</label>
            <input id="p-box" type="number" min="0" value="${p?.box_qty ?? ""}" placeholder="예) 40"></div>
          <div class="field full" style="background:var(--brand-light);border-radius:9px;padding:10px 12px">
            <label style="margin-bottom:6px">채널 비용 <small style="color:var(--text-sub);font-weight:400">— 상품별로 다르면 입력, 비우면 채널 기본값 사용</small></label>
            <div class="form-grid" style="gap:8px 12px">
              <div class="field"><label>수수료율(%)</label>
                <input id="p-fee" type="number" step="0.01" min="0" max="100" value="${p?.fee_rate ?? ""}" placeholder="예) 10.8"></div>
              <div class="field"><label>개당 물류비(원) <small style="color:var(--text-sub);font-weight:400">로켓그로스</small></label>
                <input id="p-unitfee" type="text" inputmode="numeric" class="comma" value="${cfv(p?.unit_fee)}" placeholder="입출고비"></div>
              <div class="field"><label>주문당 배송비(원) <small style="color:var(--text-sub);font-weight:400">직접배송</small></label>
                <input id="p-shipfee" type="text" inputmode="numeric" class="comma" value="${cfv(p?.ship_fee)}" placeholder="택배비"></div>
            </div>
          </div>
          <div class="field full" id="margin-hint" style="font-size:13px;color:var(--text-sub)"></div>
          <div class="field full"><label>메모 (그 외 참고사항)</label><textarea id="p-memo" placeholder="원가·판매가·박스입수는 위 칸에 입력하세요">${esc(p?.memo || "")}</textarea></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" onclick="saveProduct('${id || ""}')">저장</button>
        </div>
      </div>
    </div>`;
  toggleSetFields();
}

// 세트 표기 선택 시 화면 갱신 (연동 세트는 [＋세트] 버튼으로만 만들어지므로 여기선 표기만 처리)
function toggleSetFields() {
  calcMarginHint();
}

/* 기본 제품에서 배수만 골라 세트상품을 만든다 — A+B 번들은 없으므로 구성 상품 선택 자체가 불필요 */
function openSetCreateModal(baseId) {
  const b = prodCache.find(x => x.id === baseId);
  if (!b) return;
  if (isSetProd(b)) return toast("세트상품으로는 다시 세트를 만들 수 없습니다");
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>📦 세트상품 만들기</h3>
        <p style="font-size:13.5px;color:var(--text-sub);margin:4px 0 12px;line-height:1.7">
          <b>${esc(b.name)}</b>를 여러 개 묶어 파는 리스팅을 만듭니다.<br>
          재고는 기본 제품에서 차감되고, 원가는 <b>기본 원가 × 배수</b>로 자동 계산됩니다.</p>
        <div class="form-grid">
          <div class="field full"><label>몇 개 묶음인가요? *</label>
            <div id="set-mult-btns" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
              ${[2, 3, 4, 5, 6, 10].map(n =>
                `<button type="button" class="btn sm secondary" onclick="pickSetMult(${n})">${n}개</button>`).join("")}
            </div>
            <input id="sc-qty" type="number" min="2" value="3" oninput="setCreatePreview('${baseId}')"></div>
          <div class="field full"><label>세트 판매가(원) *${vatTag("sale")}</label>
            <input id="sc-price" type="text" inputmode="numeric" class="comma" placeholder="쿠팡 리스팅 가격"
              oninput="setCreatePreview('${baseId}')"></div>
          <div class="field full" id="sc-preview" style="font-size:13px;color:var(--text-sub);line-height:1.8"></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-sc-save" onclick="saveNewSet('${baseId}')">세트 만들기</button>
        </div>
      </div>
    </div>`;
  setCreatePreview(baseId);
}
function pickSetMult(n) {
  const el = document.getElementById("sc-qty");
  if (el) { el.value = n; el.dispatchEvent(new Event("input", { bubbles: true })); }
}
function setCreatePreview(baseId) {
  const b = prodCache.find(x => x.id === baseId);
  const el = document.getElementById("sc-preview");
  if (!b || !el) return;
  const n = Number(document.getElementById("sc-qty")?.value) || 0;
  const price = numOf(document.getElementById("sc-price")?.value);
  if (n < 2) { el.innerHTML = "배수는 2 이상이어야 합니다."; return; }
  const cost = (Number(b.cost_price) || 0) * n;
  const taxable = isTaxable(b);
  const nPrice = taxable ? netAmt(price, vatCfg.salePriceIncludesVat) : price;
  const nCost = taxable ? netAmt(cost, vatCfg.purchaseCostIncludesVat) : cost;
  const margin = cost && price ? nPrice - nCost : null;
  const rate = margin !== null && nPrice ? Math.round((margin / nPrice) * 100) : null;
  el.innerHTML = `
    이렇게 만들어집니다 —<br>
    · 제품명 <b>${esc(b.name)} ${n}개 세트</b><br>
    · 제품코드 <b>${esc(setCodeFor(b, n))}</b><br>
    · 원가 <b>₩${fmt(cost)}</b> <span style="color:var(--text-sub)">(₩${fmt(b.cost_price || 0)} × ${n})</span>
    ${!b.cost_price ? ' <span style="color:#d9480f">⚠️ 기본 제품에 원가가 없습니다</span>' : ""}
    ${margin !== null ? `<br>· 마진 <b>₩${fmt(margin)}</b> · 마진율 <b style="color:${rate < 20 ? "#d9480f" : "var(--brand)"}">${rate}%</b>` : ""}`;
}
// 세트 제품코드: 기본코드-S{배수}. 이미 있으면 뒤에 번호를 붙여 충돌을 피한다
function setCodeFor(b, n) {
  let code = `${b.code}-S${n}`;
  let i = 2;
  while (prodCache.some(x => x.code === code)) code = `${b.code}-S${n}-${i++}`;
  return code;
}
async function saveNewSet(baseId) {
  const b = prodCache.find(x => x.id === baseId);
  if (!b) return;
  const n = Number(document.getElementById("sc-qty").value) || 0;
  const price = numOf(document.getElementById("sc-price").value);
  if (n < 2) return toast("배수는 2 이상으로 입력해 주세요");
  if (price <= 0) return toast("세트 판매가를 입력해 주세요");
  const btn = document.getElementById("btn-sc-save");
  if (btn) btn.disabled = true;
  const { error } = await sb.from("products").insert({
    code: setCodeFor(b, n),
    name: `${b.name} ${n}개 세트`,
    trade_type: b.trade_type || "사입",
    tax_type: b.tax_type || "과세",
    category: b.category,
    spec: b.spec, unit: b.unit,
    price,
    cost_price: null,              // 기본 원가 × 배수로 항상 자동 계산
    set_parent_id: b.id, set_qty: n, is_set: true,
    memo: `${b.name} ${n}개 묶음 — 재고·원가는 기본 제품과 자동 연동`,
    updated_at: today(), updated_by: me.name,
  });
  if (error) { if (btn) btn.disabled = false; return toast(error.code === "23505" ? "같은 제품코드가 이미 있습니다" : "저장에 실패했습니다"); }
  toast(`${b.name} ${n}개 세트가 만들어졌습니다`);
  closeModal();
  route();
}

function calcMarginHint() {
  const el = document.getElementById("margin-hint");
  if (!el) return;
  // 세트상품 수정 중이면 원가는 '기본 제품 원가 × 배수'
  const linked = document.getElementById("p-set-on")?.value === "1";
  let cost;
  if (linked) {
    const self = prodCache.find(x => x.id === (document.getElementById("p-set-qty")?.dataset.self || ""));
    const parent = setBaseOf(self, prodCache);
    const n = Number(document.getElementById("p-set-qty")?.value) || 0;
    cost = (Number(parent?.cost_price) || 0) * n;
    if (parent && n && !parent.cost_price) { el.innerHTML = `⚠️ 기본 제품 '${esc(parent.name)}'의 원가가 등록되어 있지 않습니다 — 먼저 기본 제품에 원가를 넣어 주세요.`; return; }
  } else {
    cost = numOf(document.getElementById("p-cost")?.value) || 0;
  }
  const price = numOf(document.getElementById("p-price")?.value) || 0;
  if (!cost || !price) { el.textContent = linked ? "배수와 판매가를 넣으면 마진이 자동 계산됩니다." : "원가와 판매가를 넣으면 마진이 자동 계산됩니다."; return; }
  const taxable = (document.getElementById("p-tax")?.value || "과세") === "과세";
  // 부가세를 뺀 금액끼리 비교해야 실제 마진
  const netPrice = taxable ? netAmt(price, vatCfg.salePriceIncludesVat) : price;
  const netCost = taxable ? netAmt(cost, vatCfg.purchaseCostIncludesVat) : cost;
  const m = netPrice - netCost, rate = netPrice ? Math.round((m / netPrice) * 100) : 0;
  el.innerHTML = `개당 마진 <b>₩${fmt(m)}</b> · 마진율 <b style="color:${rate < 20 ? "#d9480f" : "var(--brand)"}">${rate}%</b>`
    + (vatCfg.enabled && taxable ? ` <span style="color:var(--text-sub)">(부가세 제외: 판매 ₩${fmt(netPrice)} − 원가 ₩${fmt(netCost)})</span>` : "")
    + (rate < 20 ? " ⚠️ 마진율이 낮습니다" : "");
}

function closeModal() { document.getElementById("modal-root").innerHTML = ""; }

async function saveProduct(id) {
  const code = document.getElementById("p-code").value.trim();
  const name = document.getElementById("p-name").value.trim();
  if (!code || !name) return toast("제품코드와 제품명은 필수입니다");

  // 형태: "" 일반 / "tag" 세트 표기만 / "1" 연동 세트(수정 중일 때만 — 생성은 [＋세트] 버튼으로)
  const setMode = document.getElementById("p-set-on").value;
  const linked = setMode === "1";
  const self = id ? prodCache.find(x => x.id === id) : null;
  const setQty = linked ? (Number(document.getElementById("p-set-qty").value) || 0) : null;
  if (linked && setQty < 2) return toast("배수는 2 이상으로 입력해 주세요");

  const data = {
    code, name,
    set_parent_id: linked ? (self?.set_parent_id || null) : null,
    set_qty: linked ? setQty : null,
    is_set: setMode !== "",     // 연동이든 표기만이든 '세트' 표시는 남긴다
    trade_type: linked ? (self?.trade_type || "사입") : document.getElementById("p-type").value,
    tax_type: linked ? (self?.tax_type || "과세") : document.getElementById("p-tax").value,
    category: document.getElementById("p-cat").value.trim(),
    spec: document.getElementById("p-spec").value.trim(),
    unit: document.getElementById("p-unit").value.trim(),
    price: numOf(document.getElementById("p-price").value) || 0,
    // 연동 세트 원가는 저장하지 않는다 — '낱개 원가 × 수량'으로 항상 자동 계산
    cost_price: linked ? null : (numOf(document.getElementById("p-cost").value) || null),
    msrp: numOf(document.getElementById("p-msrp").value) || null,
    box_qty: numOf(document.getElementById("p-box").value) || null,
    fee_rate: document.getElementById("p-fee").value === "" ? null : Number(document.getElementById("p-fee").value),
    unit_fee: document.getElementById("p-unitfee").value === "" ? null : numOf(document.getElementById("p-unitfee").value),
    ship_fee: document.getElementById("p-shipfee").value === "" ? null : numOf(document.getElementById("p-shipfee").value),
    memo: document.getElementById("p-memo").value.trim(),
    updated_at: today(),
    updated_by: me.name,
  };
  let res = id
    ? await sb.from("products").update(data).eq("id", id)
    : await sb.from("products").insert(data);
  // DB에 상품별 채널비용 컬럼이 아직 없으면(마이그레이션 전) 그 값만 빼고 재시도
  for (const col of ["fee_rate", "unit_fee", "ship_fee"]) {
    if (res.error && String(res.error.message || "").includes(col)) {
      delete data[col];
      res = id
        ? await sb.from("products").update(data).eq("id", id)
        : await sb.from("products").insert(data);
    }
  }
  if (res.error) {
    toast(res.error.code === "23505" ? "이미 사용 중인 제품코드입니다" : "저장에 실패했습니다");
    return;
  }
  toast(id ? "제품이 수정되었습니다" : "제품이 등록되었습니다");
  closeModal();
  const { data: fresh } = await sb.from("products").select("*").order("code");
  prodCache = fresh || [];
  refreshProductTable();
  const cnt = document.getElementById("prod-count");
  if (cnt) cnt.textContent = `제품 마스터 (${prodCache.length}종)`;
}

async function deleteProduct(id) {
  const p = prodCache.find(x => x.id === id);
  if (!p) return;
  // 세트상품이 이 상품을 구성으로 쓰고 있으면 삭제 불가 (세트의 재고·원가 계산이 끊어짐)
  const kids = prodCache.filter(x => x.set_parent_id === id);
  if (kids.length) {
    return alert(
      `'${p.name}'은(는) 삭제할 수 없습니다.\n\n`
      + `이 상품을 구성으로 쓰는 세트상품이 있습니다: ${kids.map(k => k.name).join(", ")}\n`
      + `세트상품을 먼저 삭제하거나 구성 상품을 바꿔 주세요.`);
  }
  // 거래 기록이 있으면 DB가 삭제를 막는다 — 이유를 알려줘야 사용자가 헤매지 않음
  const [s, b] = await Promise.all([
    sb.from("sales").select("id", { count: "exact", head: true }).eq("product_id", id),
    sb.from("purchases").select("id", { count: "exact", head: true }).eq("product_id", id),
  ]);
  const used = (s.count || 0) + (b.count || 0);
  if (used) {
    return alert(
      `'${p.name}'은(는) 삭제할 수 없습니다.\n\n`
      + `매출 ${s.count || 0}건, 매입 ${b.count || 0}건에 이미 사용되고 있습니다.\n`
      + `지우면 과거 매출·매입 기록의 품목명이 사라지기 때문에 시스템이 막고 있습니다.\n\n`
      + `더 이상 취급하지 않는 상품이라면, 제품명 뒤에 '(단종)'을 붙여 두세요.`);
  }
  if (!confirm(`'${p.name}' 제품을 삭제할까요?`)) return;
  const { error } = await sb.from("products").delete().eq("id", id);
  if (error) return toast("삭제에 실패했습니다");
  prodCache = prodCache.filter(x => x.id !== id);
  refreshProductTable();
  toast("삭제되었습니다");
}

function exportProductsCSV() {
  const head = ["제품코드", "제품명", "구분", "세트", "부가세", "분류", "규격", "단위", "원가", "판매가",
    "마진(부가세제외)", "마진율(%)", "MSRP", "박스입수", "메모", "최종수정일", "수정자"];
  const rows = prodCache.map(p => {
    const cost = effCost(p, prodCache) || 0, price = Number(p.price) || 0;
    const taxable = isTaxable(p);
    const nPrice = taxable ? netAmt(price, vatCfg.salePriceIncludesVat) : price;
    const nCost = taxable ? netAmt(cost, vatCfg.purchaseCostIncludesVat) : cost;
    const margin = cost && price ? nPrice - nCost : "";
    const rate = margin !== "" && nPrice ? Math.round((margin / nPrice) * 100) : "";
    return [p.code, p.name, p.trade_type || "사입",
      isSetProd(p) ? `${setBaseOf(p, prodCache)?.name || "?"} x ${p.set_qty}` : (p.is_set ? "세트" : ""),
      p.tax_type || "과세", p.category, p.spec, p.unit,
      cost || "", price, margin, rate, p.msrp ?? "", p.box_qty ?? "",
      p.memo, p.updated_at, p.updated_by || ""];
  });
  const csv = "﻿" + [head, ...rows]
    .map(r => r.map(c => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
  downloadFile(csv, `리버스_제품마스터_${today()}.csv`, "text/csv");
}

/* ==================== ERP: 매출 / 매입 / 재고 / 리포트 ==================== */
let erpChannelList = [];  // sales_channels 테이블
let erpTransfers = [];    // stock_transfers (쿠팡 사외재고 이동)
let erpMonth = today().slice(0, 7);
let erpProducts = [];
let erpStock = {};      // product_id → {stock, lastCost}
// 2026-09-16 ERP 장부재고(매입−판매) 보정 - 사용자 확정 재고 흐름
//   · 판매 = 재고 −수량. 정산 취소(금전 환불)만으로는 재고가 돌아오지 않아요(재고 효과 0 · 회수 확인 대기).
//   · 출고 전 취소 확인(WING_CANCEL) 또는 실제 회수 확인(WING_RETURN 회수 수량)이 승인된 수량만 재고로 되돌려요
//     - 근거: cm_cost_recoveries 의 APPROVED 기록(승인 이벤트가 RPC 로 남은 것). 미회수·확인 전은 0.
//   · 반품 재판매 SKU 판매는 (임시) 정상 매입재고에서 빼지 않아요 - 회수 입고가 원장에 없어서 빼면 두 번 빠져요.
//     회수 이벤트 구조가 생기면 '회수 +1 · 재판매 −1' 로 바꿔요. 그 전에 회수 확인분과 겹치는 상품은 숫자를 보여 주지 않아요.
let erpResaleVids = new Set();
let erpStockCheck = null;   // 원천(역할·회수 확인·매출 등)을 못 읽었을 때 이유 - 재고 숫자 대신 '재고 계산 확인 필요'
let erpStockDisabled = false;   // 취소·회수 확인 기능이 꺼져 있음(ERP_CANCEL_RECORDS_ENABLED) - 실패는 아니지만 원장 재고를 확정값으로 쓰지 않음
function isResaleReturnSale(x) {
  const m = /^RG-\d+-(\d+)$/.exec(String(x?.external_key || ""));
  return !!(m && erpResaleVids.has(m[1]));
}
// 재고를 믿을 수 없는 상품이면 그 이유(전체 원천 실패 또는 그 상품만의 이유)
const erpStockCheckOf = pid => erpStockCheck || erpStock[pid]?.check || null;
// 2026-09-16 정산 취소가 원장에 연결됐는데 출고 전 취소·실제 회수가 확인되지 않은 수량(UNKNOWN)이 있으면 그 상품의
// 원장 재고는 확정 숫자가 아니에요 - '취소·반품 회수 확인 필요'로 보여 주고 '원장상 N개'는 참고로만(판단에 안 씀).
// 정산 취소 기록은 전용 표 sales_cancel_corrections(백엔드 동기화가 기록) - 화면은 상품별 뷰 sales_cancel_stock_by_product 만 읽고,
// 기록이 최신인지는 sync_job_status('rg_ledger_cancel_status') 요약(마지막 성공·실패)으로 확인해요.
const ERP_CANCEL_STATUS_JOB = "rg_ledger_cancel_status";
const ERP_CANCEL_STATUS_MAX_AGE_H = 36;      // 하루 두 번(07:00·11:00) 도는 동기화 기준 - 넘으면 오래된 자료로 보고 숨김
// WING 실시간 재고(재고 판단 화면과 같은 /api/inventory/decisions) - 상품 선택창은 이 값을 먼저 보여 줘요.
let erpLiveStockByProduct = {};
async function loadErpLiveStock(timeoutMs = 4000) {
  try {
    const r = inventoryDecisionsCache || await Promise.race([fetchInventoryDecisions(false), new Promise(res => setTimeout(() => res(null), timeoutMs))]);
    if (!r || !r.ok) return false;
    const map = {};
    (r.decisions || []).forEach(d => {
      if (!d.product_id || d.live_stock == null || d.stock_source !== "COUPANG_RG_LIVE") return;
      if (d.resale_pool && d.resale_pool.role === "resale") return;       // 반품 재판매 SKU 행이 아니라 기준 SKU 행(공유재고 합계)
      if (!(d.product_id in map)) map[d.product_id] = Number(d.live_stock);
    });
    erpLiveStockByProduct = map;
    return true;
  } catch (_) { return false; }
}
// 상품 선택창 한 줄의 재고 표시(판매 입력) - 확정 안 된 원장 재고는 숫자처럼 보이지 않게
function erpStockLabel(p) {
  if (tradeTypeOf(p) === "위탁") return "위탁";
  if (erpStockCheck && !erpStockDisabled) return "재고 계산 확인 필요";
  const set = isSetProd(p);
  const s = erpStock[p.id] || {};
  const live = erpLiveStockByProduct[p.id];
  const liveTxt = live != null ? `쿠팡 실재고 ${fmt(live)}${set ? "세트" : "개"}(WING) · ` : "";
  const ledger = `원장상 ${fmt(s.stock || 0)}${set ? "세트" : "개"}(참고)`;
  if (erpStockDisabled) return `${liveTxt}취소·회수 확인 기능 꺼짐 · ${ledger}`;
  if (s.recoveryUnknownQty > 0) return `${liveTxt}취소·반품 회수 확인 필요 · 회수 미확인 ${fmt(s.recoveryUnknownQty)}개 · ${ledger}`;
  if (s.check) return `${liveTxt}재고 계산 확인 필요 · ${ledger}`;
  if (live != null) return `쿠팡 실재고 ${fmt(live)}${set ? "세트" : "개"}(WING)`;
  return set ? `${fmt(s.stock || 0)}세트 가능` : `재고 ${fmt(s.stock || 0)}`;
}
// 2026-09-11 입고 트럭 운송비(운송 묶음당 1건) - 판매분 배부 계산 결과(js/inbound_freight.js). loadErpBase 가 채워요.
let erpFreight = { bySale: new Map(), records: [], history: [], costs: [], error: null };
let erpRowsCache = [];  // 현재 목록 캐시 (수정 모달용)
let monthlySalesLedgerGroups = {}; // 날짜+상품+채널 집계에서 원 주문을 여는 용도
let tossSettlementData = null;     // 2026-09-29 토스쇼핑 정산 행(읽기 전용) - 매출 내역 배지·주문 상세 수수료 표
// 2026-09-11 매출 내역 CSV = 화면에 방금 그린 월 집계 그대로. viewSales 가 그릴 때마다 덮어써요.
// { month, summary, statisticsError, adjustmentError, loadedAt }
let salesCsvSnapshot = null;
let erpCostsCache = []; // 부대비용(택배·운송) 캐시
let erpSuppliers = [];      // 과거 매입에 쓰인 거래처명
let erpSupplierList = [];   // suppliers 테이블 (등록된 거래처)
let erpChannels = [];

const prodName = id => (erpProducts.find(p => p.id === id) || {}).name || "?";

// 등록된 거래처 + 과거 매입에 쓰인 이름을 합쳐 선택지로. 하나도 없으면 등록을 안내
function supplierOptionsHtml(sel) {
  const active = erpSupplierList.filter(s => s.active !== false).map(s => s.name);
  const names = [...new Set([...active, ...erpSuppliers])].filter(Boolean);
  if (!names.length) {
    return `<div style="border:1.5px dashed var(--line);border-radius:9px;padding:10px;font-size:13px;color:var(--text-sub)">
      등록된 거래처가 없습니다 —
      <a onclick="location.hash='#/suppliers'" style="color:var(--brand);cursor:pointer;font-weight:600">거래처를 먼저 등록해 주세요 →</a>
      <input type="hidden" id="b-supplier" value="">
    </div>`;
  }
  return `<select id="b-supplier">
    <option value="">거래처를 선택하세요</option>
    ${names.map(n => `<option value="${esc(n)}" ${n === sel ? "selected" : ""}>${esc(n)}</option>`).join("")}
  </select>`;
}
const monthOf = r => (r.date || "").slice(0, 7);
// 쿠팡 사외재고에서 차감되는 판매 = '풀필먼트' 채널(로켓그로스 등) 매출.
// 쿠팡 판매자배송(윙)은 우리 창고에서 택배로 나가므로 자사창고에서 차감해야 한다 — 이름이 아니라 배송 방식으로 판단.
// 채널 목록에 없는 이름은 배송 방식을 알 수 없으므로, 이름에 '쿠팡'이 들어가면 기존 규칙대로 쿠팡 재고로 본다.
function isCoupangPoolSale(x) {
  const ch = x.channel || "";
  const reg = erpChannelList.find(c => c.name === ch);
  return reg ? reg.ship_type === "풀필먼트" : ch.includes("쿠팡");
}

// 2026-11-06 [대표 지시: "매출 1,000행 제한부터 수정"] *** 매출은 끝까지 나눠 읽어요. ***
// 실측(2026-11-06 기준시각): sales 3,646행인데 PostgREST 기본 상한 때문에 1,000행만 와서
// 2026-10-21 이전 판매가 통째로 빠져 있었어요(안 온 2,646행 = 10-21보다 엄격히 이전 2,628행
// + 경계일 10-21의 67행 중 못 받은 18행 - 상한이 하루 중간을 잘라 그 날도 49행만 왔음).
// 그 결과 원장 재고 합이 3,780개 부풀고(3,942 → 162), 8·9월 공헌이익이 매출 0원 + 광고비만
// 남아 적자처럼 보였어요. 조용히 잘리고 error 도 안 나서 아무도 알아채지 못했습니다.
//
// 쪽 나누기는 *유일키 id 순서로만* 해요. date·created_at 은 같은 값이 겹칠 수 있어 그 정렬로
// 쪽을 끊으면 경계에서 행이 겹치거나 새 나갑니다(안정 정렬이 아님). 보여줄 순서는 다 읽은 뒤
// 예전 조회와 같게 다시 맞춰요.
// 끝까지 못 읽거나 행수가 안 맞으면 *일부만 가지고 계산하지 않아요* - 이유를 담은 error 로
// 돌려보내 loadErpBase 가 숫자를 내지 않고 막습니다
// (이 코드베이스가 이미 쓰는 WING_PROMOTE_HISTORY_QUERY_CAP 과 같은 "모르면 막는다" 원칙).
const ERP_SALES_PAGE_SIZE = 500;
const ERP_SALES_MAX_PAGES = 400;          // 200,000행까지 - 끝없이 도는 것을 막고, 넘으면 실패로 처리
let erpSalesCheck = null;                 // 매출을 끝까지 못 읽었을 때의 이유(정상이면 null)

async function erpSalesRowCount() {
  const { count, error } = await sb.from("sales").select("id", { count: "exact", head: true });
  if (error) throw new Error(`매출 행수 확인 실패(${error.message || error})`);
  // count 가 null 이면 Number(null) 이 0 이라 '0행'으로 통과해 버려요(픽스처 F 에서 잡힌 실제 결함) -
  // 행수를 모르는 것과 0행인 것은 다릅니다. 모르면 숫자를 내지 않아요.
  if (count == null) throw new Error("매출 행수를 알 수 없음(행수가 안 옴)");
  const n = Number(count);
  if (!Number.isInteger(n) || n < 0) throw new Error(`매출 행수가 이상함(${count})`);
  return n;
}

async function loadAllSalesRows() {
  try {
    const expected = await erpSalesRowCount();
    const seen = new Map();
    let pages = 0;
    for (let off = 0; ; off += ERP_SALES_PAGE_SIZE) {
      if (++pages > ERP_SALES_MAX_PAGES)
        throw new Error(`매출이 ${ERP_SALES_MAX_PAGES}쪽을 넘어 끝까지 읽지 못함`);
      const { data, error } = await sb.from("sales").select("*")
        .order("id", { ascending: true }).range(off, off + ERP_SALES_PAGE_SIZE - 1);
      if (error) throw new Error(`${off + 1}번째 행부터 읽기 실패(${error.message || error})`);
      if (!Array.isArray(data)) throw new Error(`${off + 1}번째 쪽 응답 형식이 목록이 아님`);
      for (const r of data) {
        if (r.id == null) throw new Error("id 없는 매출 행이 있어 중복·누락을 확인할 수 없음");
        if (seen.has(r.id)) throw new Error(`같은 매출 행(id ${r.id})이 두 쪽에서 겹쳐 왔음`);
        seen.set(r.id, r);
      }
      if (data.length < ERP_SALES_PAGE_SIZE) break;
    }
    // 읽는 중에 누가 넣거나 지우면 쪽 경계가 밀려 조용히 건너뛸 수 있어요(id 가 uuid 라 새 행이
    // 중간에 끼어듭니다) - 그래서 읽기 전후 행수가 둘 다 읽은 수와 같아야 통과시켜요.
    const after = await erpSalesRowCount();
    if (seen.size !== expected || after !== expected)
      throw new Error(`매출 ${expected}행 중 ${seen.size}행만 읽혔어요`
        + (after !== expected ? ` (다 읽은 뒤 행수는 ${after}행 - 읽는 중에 자료가 바뀐 것 같아요)` : ""));
    // 예전 조회(date 내림차순 · created_at 내림차순)와 같은 순서로 돌려줘 화면 순서가 바뀌지 않게.
    // id 는 마지막 비교 기준일 뿐이라 매번 같은 순서가 나와요(정렬이 흔들리지 않음).
    const rows = [...seen.values()].sort((a, b) =>
      String(b.date || "").localeCompare(String(a.date || ""))
      || String(b.created_at || "").localeCompare(String(a.created_at || ""))
      || String(a.id).localeCompare(String(b.id)));
    return { data: rows, error: null, meta: { expected, read: rows.length, pages } };
  } catch (e) {
    return { data: null, error: { message: String((e && e.message) || e) }, meta: null };
  }
}

/* 제품·재고·거래처·채널 공통 로드 */
async function loadErpBase() {
  const [prodRes, buyRes, saleRes, costRes, chRes, trRes, spRes, frcRes, fraRes, roleRes, cancelViewRes, cancelRes] = await Promise.all([
    sb.from("products").select("*").order("name"),
    sb.from("purchases").select("*").order("date", { ascending: false }).order("created_at", { ascending: false }),
    loadAllSalesRows(),     // 1,000행 상한 없이 끝까지 - 못 읽으면 error 로 돌아와 아래에서 막아요
    sb.from("purchase_costs").select("*").order("date", { ascending: false }).order("created_at", { ascending: false }),
    sb.from("sales_channels").select("*").order("created_at"),
    sb.from("stock_transfers").select("*").order("date", { ascending: false }).order("created_at", { ascending: false }),
    sb.from("suppliers").select("*").order("name"),
    sb.from("inbound_freight_costs").select("*, purchase_orders(po_no)").order("created_at"),
    sb.from("inbound_freight_allocations").select("*"),
    sb.from("vendor_item_roles").select("vendor_item_id,product_id,role,active"),
    sb.from("sales_cancel_stock_by_product").select("product_id,unknown_qty,unknown_order_row_qty,unknown_manual_total_day_qty,unknown_unlinked_qty,resale_unknown_qty,stock_effect_qty,recovered_qty"),
    sb.from("sync_job_status").select("job_name,last_success_at,last_attempt_at,last_error,detail").eq("job_name", ERP_CANCEL_STATUS_JOB).maybeSingle(),
  ]);
  // 취소 기록 동기화 요약 - 없거나·실패했거나·오래됐거나·모양이 틀리거나·원천 취소가 다 기록되지 않았으면 원장 재고를 추정하지 않아요.
  // 기능이 꺼져 있으면(state DISABLED - 실패 아님) '취소·회수 확인 기능 꺼짐'으로 보여 주고 역시 확정값으로 쓰지 않아요.
  const cancelRow = cancelRes.data;
  const det = cancelRow?.detail || null;
  const cancelAgeH = cancelRow?.last_success_at ? (Date.now() - new Date(cancelRow.last_success_at).getTime()) / 3600000 : null;
  const cancelErr = cancelRes.error ? (cancelRes.error.message || String(cancelRes.error))
    : !cancelRow ? "아직 기록 없음"
    : (cancelRow.last_error && String(cancelRow.last_attempt_at || "") > String(cancelRow.last_success_at || "")) ? `최근 갱신 실패(${cancelRow.last_error})`
    : !(cancelAgeH != null && cancelAgeH <= ERP_CANCEL_STATUS_MAX_AGE_H) ? `마지막 갱신 ${cancelAgeH == null ? "알 수 없음" : Math.floor(cancelAgeH) + "시간 전"}`
    : !(det && det.version === 3 && (det.state === "DISABLED" || det.state === "OK")) ? "형식 오류"
    : det.state === "DISABLED" ? null
    : det.writes_enabled !== true ? "형식 오류"
    : det.complete !== true ? "취소 기록 불완전(원천 변경·미기록 확인 필요)" : null;
  const cancelDisabled = !cancelErr && det?.state === "DISABLED";
  if (cancelErr) cancelRes.error = { message: cancelErr };
  // 장부재고 원천 중 하나라도 못 읽으면 숫자를 추정하지 않아요(예전처럼 빈 목록으로 계산하지 않음).
  const stockSrcErr = [["상품", prodRes], ["매입", buyRes], ["매출", saleRes], ["채널", chRes], ["재고 이동", trRes],
                       ["반품 재판매 SKU", roleRes], ["취소·회수 기록", cancelViewRes], ["취소 자료", cancelRes]]
    .filter(([, r]) => r.error).map(([n, r]) => `${n}: ${r.error.message || r.error}`);
  erpStockDisabled = !stockSrcErr.length && cancelDisabled;
  erpStockCheck = stockSrcErr.length ? stockSrcErr.join(" · ") : cancelDisabled ? "취소·회수 확인 기능 꺼짐" : null;
  if (stockSrcErr.length) console.warn("[ERP 장부재고] 원천을 읽지 못해 재고 숫자를 표시하지 않아요:", erpStockCheck);
  else if (erpStockDisabled) console.info("[ERP 장부재고] 취소·회수 확인 기능 꺼짐 - 원장 재고는 참고로만 보여 줘요");
  // 매출을 끝까지 못 읽었으면 *여기서 멈춰요*. 재고·공헌이익·부가세·리포트·팀 목표가 모두 이 매출
  // 하나에서 나오므로, 일부만으로 계산하면 조용히 틀린 금액이 확정값처럼 화면에 뜹니다.
  // 라우터가 이 오류를 받아 "화면을 여는 중 문제가 생겼습니다 + 다시 시도"를 보여 줘요(route 의 try/catch).
  // 지난번에 읽은 재고·운임이 남아 확정값처럼 쓰이지 않도록 함께 비웁니다.
  erpSalesCheck = saleRes.error ? (saleRes.error.message || String(saleRes.error)) : null;
  if (erpSalesCheck) {
    erpStock = {};
    erpFreight = { bySale: new Map(), records: [], history: [], costs: [], error: erpSalesCheck };
    console.error("[ERP 매출] 끝까지 읽지 못해 금액·재고를 계산하지 않았어요:", erpSalesCheck);
    throw new Error(`매출 자료가 불완전해 숫자를 계산하지 않았어요 - ${erpSalesCheck}`);
  }
  const roles = (roleRes.data || []).filter(r => r.active && r.role === "RESALE_RETURN");
  erpResaleVids = new Set(roles.map(r => String(r.vendor_item_id)));
  const resaleProducts = new Set(roles.map(r => r.product_id));
  erpSupplierList = spRes.data || [];
  erpProducts = prodRes.data || [];
  const buys = buyRes.data || [];
  const sales = dedupeAutoOverManualSales(saleRes.data || []);
  const costs = costRes.data || [];
  erpChannelList = chRes.data || [];
  erpTransfers = trRes.data || [];
  // 상품별 취소·회수 기록(뷰): unknown_qty = 출고 전 취소·실제 회수가 확인되지 않은 수량(반품 재판매 SKU 주문 취소 제외) ·
  // stock_effect_qty = 승인된 WING_CANCEL(전량)·WING_RETURN(회수 수량)만큼 되돌릴 확정 수량 · recovered_qty = 그중 회수분
  const cancelByProduct = {};
  (cancelViewRes.data || []).forEach(r => { cancelByProduct[r.product_id] = r; });
  erpStock = {};
  // 재고는 '오늘까지 실제로 일어난' 입출고만 반영 (내일 입고 예정을 미리 입력해도 지금 재고는 그대로)
  const td = today();
  const upTo = arr => arr.filter(x => (x.date || "") <= td);
  // 1차: 낱개 상품 — 연동 세트상품 판매는 '낱개 수량'으로 환산해 여기서 함께 차감한다
  erpProducts.forEach(p => {
    if (isSetProd(p)) return;  // 연동 세트는 아래 2차에서 낱개 기준으로 파생
    const children = erpProducts.filter(x => x.set_parent_id === p.id && Number(x.set_qty) > 0);
    const unitQty = s => {
      const c = children.find(x => x.id === s.product_id);
      return c ? Number(s.qty) * Number(c.set_qty) : Number(s.qty);
    };
    const myBuys = upTo(buys.filter(b => b.product_id === p.id));
    // 매입이 어디로 들어왔는지로 나눈다 — 리파코→로켓그로스 직송처럼 자사창고를 안 거치는 경우가 있음
    const boughtCoupang = myBuys.filter(b => b.warehouse === "쿠팡").reduce((s, b) => s + Number(b.qty), 0);
    const boughtHouse = myBuys.filter(b => b.warehouse !== "쿠팡").reduce((s, b) => s + Number(b.qty), 0);
    const bought = boughtHouse + boughtCoupang;
    const mySalesAll = upTo(sales.filter(x => x.product_id === p.id || children.some(c => c.id === x.product_id)));
    // (임시) 반품 재판매 판매는 정상 매입재고에서 빼지 않고 따로 셈 - 매출·원가(공헌이익)는 그대로
    const mySales = mySalesAll.filter(x => !isResaleReturnSale(x));
    const resaleSold = mySalesAll.filter(isResaleReturnSale).reduce((s, x) => s + unitQty(x), 0);
    // 승인된 출고 전 취소·실제 회수 수량만 판매에서 되돌림(뷰가 반품 재판매 주문 취소·사람 합계일 기록은 이미 제외) · 세트는 기준 EA 로
    const sumOf = key => [p, ...children].reduce((s, c) => s + unitQty({ product_id: c.id, qty: Number(cancelByProduct[c.id]?.[key]) || 0 }), 0);
    const effQty = sumOf("stock_effect_qty");
    const recoveredQty = sumOf("recovered_qty");
    // 이 상품(세트 포함)에 걸린 회수 미확인 수량(기준상품 EA) - 원장 주문 연결분 + 사람 합계일분 + 원장에 없는 주문의 취소분
    const recoveryUnknownQty = sumOf("unknown_qty");
    const sold = mySales.reduce((s, x) => s + unitQty(x), 0) - effQty;
    // 창고에서 쿠팡으로 보낸(입고) − 회수
    const moved = upTo(erpTransfers.filter(t => t.product_id === p.id))
      .reduce((s, t) => s + (t.kind === "쿠팡입고" ? 1 : -1) * Number(t.qty), 0);
    // 쿠팡 사외재고에서 차감되는 판매(isCoupangPoolSale - 배송 방식 기준)
    const coupangSold = mySales.filter(isCoupangPoolSale).reduce((s, x) => s + unitQty(x), 0) - effQty;   // 취소·회수 기록은 로켓그로스(쿠팡 재고)
    const houseSold = sold - coupangSold;
    // 쿠팡 재고 = 직송 입고 + 창고에서 보낸 것 − 쿠팡 판매
    const atCoupangRaw = boughtCoupang + moved - coupangSold;
    const atCoupang = Math.max(0, atCoupangRaw);
    // 자사창고 = 창고 입고 − 쿠팡으로 보낸 것 − 창고 출고 판매
    const inHouse = boughtHouse - moved - houseSold;
    const stock = bought - sold;
    erpStock[p.id] = {
      stock, atCoupang, inHouse, bought, sold, resaleSold, recoveredQty, recoveryUnknownQty,
      boughtHouse, boughtCoupang,
      // 회수 확인분(+)과 반품 재판매 임시 제외가 한 상품에 겹치면 같은 반품 상품을 두 번 더할 수 있어 숫자를 보여 주지 않아요.
      check: recoveryUnknownQty > 0 ? `취소·반품 회수 확인 필요(회수 미확인 ${recoveryUnknownQty}개)`
        : recoveredQty > 0 && resaleProducts.has(p.id) ? "회수 확인분과 반품 재판매 임시 처리가 겹침 - 회수 +1·재판매 −1 방식 전환 필요" : null,
      coupangUntracked: atCoupangRaw < 0 ? -atCoupangRaw : 0, // 입고/이동 기록 누락 의심 수량
      // 최근 매입단가 우선, 없으면 제품 마스터의 등록 원가
      lastCost: (myBuys.length && Number(myBuys[0].unit_cost)) || Number(p.cost_price) || 0,
    };
  });
  // 2차: 연동 세트상품 — 자체 재고는 없고, '낱개 재고로 몇 세트를 팔 수 있는가'를 보여준다
  erpProducts.filter(isSetProd).forEach(p => {
    const b = erpStock[p.set_parent_id] || { stock: 0, atCoupang: 0, inHouse: 0 };
    const n = Number(p.set_qty) || 1;
    erpStock[p.id] = {
      stock: Math.floor(Math.max(0, b.stock) / n),
      atCoupang: Math.floor(Math.max(0, b.atCoupang) / n),
      inHouse: Math.floor(Math.max(0, b.inHouse) / n),
      bought: 0, sold: 0, resaleSold: 0, recoveredQty: 0, boughtHouse: 0, boughtCoupang: 0, coupangUntracked: 0,
      recoveryUnknownQty: (erpStock[p.set_parent_id] || {}).recoveryUnknownQty || 0,
      lastCost: effCost(p), isSet: true, check: (erpStock[p.set_parent_id] || {}).check || null,
    };
  });
  // 2026-09-11 입고 트럭 운송비: 입고된 수량의 재고원가에 얹고, 쿠팡 재고 선입선출로 실제 판매분만 공헌이익에 배부.
  // 표를 못 읽으면(권한·미적용) 운송비 차감 없이 계산하고 화면에 알림 - 조용히 0원으로 확정하지 않음.
  const frcErr = frcRes.error || fraRes.error
    || (roleRes.error ? { message: `반품 재판매 SKU 목록을 읽지 못함(${roleRes.error.message || roleRes.error})` } : null);
  const frCosts = frcErr ? [] : (frcRes.data || []);
  erpFreight = { ...InboundFreight.compute({
    // 2026-09-16 반품 재판매 판매에는 최초 매입 입고 운임을 다시 배부하지 않아요. 실제 반품 재입고·검수·배송 비용 기록이 생기면 그 비용만 따로.
    costs: frCosts, allocations: frcErr ? [] : (fraRes.data || []), buys, sales: sales.filter(x => !isResaleReturnSale(x)), transfers: erpTransfers,
    products: erpProducts, isCoupangSale: isCoupangPoolSale, today: td,
  }), costs: frCosts, error: frcErr ? (frcErr.message || String(frcErr)) : null };
  erpSuppliers = [...new Set([...buys.map(b => b.supplier), ...costs.map(c => c.supplier)].filter(Boolean))];
  // 채널 목록: 등록된 채널 + 과거 매출에 쓰인 채널
  erpChannels = [...new Set([...erpChannelList.map(c => c.name), ...sales.map(s => s.channel).filter(Boolean)])];
  return { buys, sales, costs };
}

// 2026-09-11 [사용자 지시: "재고 발주 화면의 판매량 집계 전면 수정"] 판매량·판매속도는
// 서버 inventory_sales_basis 하나에서 와요(RG 판매통계 NET + MP 주문−조정, KST 오늘 제외
// 완료일 7·30일, 수집 완결성). 목록과 상세 모달은 *같은 필드*(sales_7d/sales_30d/
// avg_daily_sales)를 보여주고, 상세에만 검산 내역을 덧붙여요.
function inventoryVelocityText(d) {
  const b = d.sales_basis;
  if (d.avg_daily_sales == null) {
    return b && b.covered_days_30d != null && b.covered_days_30d < 30 ? `데이터 부족 ${b.covered_days_30d}/30일` : "-";
  }
  return `${Number(d.avg_daily_sales).toFixed(2)}${d.shared_inventory?.role === "child" ? "세트" : ""}/일`;
}

function inventorySalesBasisHtml(d, stockUnit) {
  const b = d.sales_basis || null;
  const q = n => (n == null ? "-" : fmt(n));
  const w = k => (b && b[k] ? `${b[k][0].slice(5)}~${b[k][1].slice(5)}` : "");
  const isPool = d.shared_inventory?.role === "base";
  const main = `<div class="table-wrap"><table class="items-table"><tbody>
      <tr><td>최근 7일 / 30일 <small style="color:var(--text-sub)">${esc(w("window_7d"))} / ${esc(w("window_30d"))} · 오늘 제외</small></td>
        <td class="num">${q(d.sales_7d)}${stockUnit} / ${q(d.sales_30d)}${stockUnit}</td></tr>
      <tr><td>일평균 판매속도 <small style="color:var(--text-sub)">최근 30일 로켓그로스 순판매 ÷ 30</small></td>
        <td class="num">${d.avg_daily_sales != null ? Number(d.avg_daily_sales).toFixed(2) + stockUnit + "/일"
          : (b && b.covered_days_30d < 30 ? `데이터 부족(${b.covered_days_30d}/30일 수집)` : "-")}</td></tr>
    </tbody></table></div>`;
  if (!b) return main;
  // 2026-09-11 정책: 이 화면의 발주 판단은 로켓그로스 창고 재고 기준이라 판매자배송(MP)은
  // 발주 판매량에 넣지 않아요. MP 는 참고로만 따로 보여줍니다.
  const mp = n => `${q(b[`mp_qty_${n}d`])}`
    + (b[`mp_adjust_qty_${n}d`] ? ` (주문 ${q(b[`mp_order_qty_${n}d`])} − 조정 ${q(b[`mp_adjust_qty_${n}d`])})` : "");
  const opts = Object.entries(b.option_qty_30d || {}).map(([o, n]) => `${esc(o)} ${q(n)}`).join(" · ");
  const today = b.today || {};
  const flags = (b.flags || []).map(f => `<li>${esc(f.split(":").slice(1).join(":").trim() || f)}</li>`).join("");
  return main + `
    <div class="table-wrap" style="margin-top:6px"><table class="items-table"><tbody>
      ${isPool ? `<tr><td colspan="2" style="font-size:12px;color:var(--text-sub)">위 값은 공유재고 풀 전체를 DB의 세트 구성수량(set_qty)으로 환산한 합이에요. 아래는 이 옵션이 속한 ERP 상품 자체 판매예요.</td></tr>` : ""}
      <tr><td>로켓그로스 판매통계 순판매 <small style="color:var(--text-sub)">발주 기준 · 7일 / 30일</small></td>
        <td class="num">${q(b.rg_qty_7d)} / ${q(b.rg_qty_30d)}</td></tr>
      <tr><td>판매자배송 <small style="color:var(--text-sub)">참고 · 발주 계산 제외 · 7일 / 30일</small></td>
        <td class="num" style="color:var(--text-sub)">${mp(7)} / ${mp(30)}</td></tr>
      <tr><td>7일 평균 <small style="color:var(--text-sub)">7일 순판매 ÷ 7 · 참고</small></td>
        <td class="num">${b.velocity_7d != null ? Number(b.velocity_7d).toFixed(2) + "/일" : `데이터 부족(${b.covered_days_7d}/7일)`}</td></tr>
      <tr><td>수집 완료</td><td class="num">7일 ${b.covered_days_7d}/7 · 30일 ${b.covered_days_30d}/30${b.wing_zero_days ? ` (판매 0 확인 ${b.wing_zero_days}일 포함)` : ""}</td></tr>
      <tr><td>오늘 진행 중 <small style="color:var(--text-sub)">7·30일에 미포함</small></td>
        <td class="num">${today.rg_qty != null ? q(today.rg_qty) + stockUnit : "미수집"}</td></tr>
      <tr><td>연결된 쿠팡 옵션(30일)</td><td class="num"><small>${opts || "-"}</small></td></tr>
      <tr><td>기준 단위</td><td class="num"><small>${esc(b.unit_basis || "판매 옵션 수량")}</small></td></tr>
    </tbody></table></div>
    ${flags ? `<ul style="font-size:12px;color:#8a4b12;margin:6px 0 0;padding-left:18px">${flags}</ul>` : ""}
    <p style="font-size:11.5px;color:var(--text-sub);margin:4px 0 0">기준: 로켓그로스 창고 재고 판단이라 판매량·판매속도·재고 소진일·재발주점·추천수량은 쿠팡 판매통계 로켓그로스 순판매(취소·반품 반영, 다시 빼지 않음)만 써요. 판매자배송은 자사 창고 출고라 참고로만 표시해요.</p>`;
}

const tradeTypeOf = p => (p?.trade_type || "사입");

/* ===== 원장 쿠팡재고 ↔ 쿠팡 실재고(WING) 차이 (2026-11-06) ==========================
 * 입고 오류로 반출됐는데 재고 이동을 기록하지 않으면, 원장은 '쿠팡에 있다'고 보는데 실재고는 0 이에요.
 * 두 숫자를 맞대면 그 자리에서 드러납니다 - 쌓아 둘 게 없어서 빠뜨릴 일도 없어요.
 *   gap > 0 (원장 > 실재고)  = 쿠팡에서 빠졌는데 기록이 없음 (반출·분실·쿠팡 조정 등)
 *   gap < 0 (실재고 > 원장)  = 들어왔는데 기록이 없음 (입고·이동 기록 누락)
 * 둘은 원인이 달라 따로 셉니다. '반출'이라고 단정하지 않아요 - 아는 건 '안 맞는다'까지예요.
 * 모르면 비교하지 않습니다: 원장이 확정 안 됐거나(check) 실재고를 못 읽었으면 그 상품은 건너뜁니다.
 */
function coupangStockGaps({ stock = {}, live = {}, products = [], stockCheck = null } = {}) {
  if (stockCheck) return [];              // 원장 자체를 못 믿는 상태 - 비교하면 거짓 신호만 납니다
  const byId = new Map((products || []).map(p => [p.id, p]));
  const rows = [];
  for (const pid of Object.keys(stock || {})) {
    const st = stock[pid];
    if (!st || st.check || st.isSet) continue;                         // 확정 안 됨·연동 세트(자체 재고 없음)
    const p = byId.get(pid) || null;
    if ((p?.trade_type || "사입") === "위탁") continue;                 // 위탁은 공급처 재고
    const liveQty = live ? live[pid] : null;
    if (liveQty == null) continue;                                      // 실재고를 모르면 비교 안 함
    const ledger = Number(st.atCoupang) || 0;
    const gap = ledger - Number(liveQty);
    if (!gap) continue;
    rows.push({ product_id: pid, name: p?.name || "?", code: p?.code || "",
      ledger, live: Number(liveQty), gap: Math.abs(gap),
      kind: gap > 0 ? "MISSING_OUT" : "UNRECORDED_IN" });
  }
  return rows.sort((a, b) => b.gap - a.gap);
}
const coupangGapSum = (rows, kind) => rows.filter(r => r.kind === kind).reduce((s, r) => s + r.gap, 0);
const tradeTypeOfId = id => tradeTypeOf(erpProducts.find(p => p.id === id));

/* ---------- 세트상품 (재고·원가 연동) ----------
   세트상품 = 같은 낱개 상품 N개 묶음 (판매가만 다른 리스팅).
   구성 상품을 지정하면: 세트 판매 → 낱개 재고에서 N개 차감, 원가 = 낱개 원가 × N 자동.
   구성 지정 없이 is_set만 켠 것은 '표기만' — 계산에 영향 없음. */
const isSetProd = p => !!(p?.set_parent_id && Number(p.set_qty) > 0);
const setBaseOf = (p, list) => (p?.set_parent_id ? (list || erpProducts).find(x => x.id === p.set_parent_id) : null);
// 유효 원가: 연동 세트는 '낱개 원가 × 구성 수량'으로 항상 자동 계산 (낱개 원가가 바뀌면 따라 바뀜)
function effCost(p, list) {
  if (!p) return 0;
  const b = setBaseOf(p, list);
  return b ? (Number(b.cost_price) || 0) * (Number(p.set_qty) || 0) : (Number(p.cost_price) || 0);
}
const effCostOf = pid => effCost(erpProducts.find(p => p.id === pid));

/* ---------- 검색형 품목 선택 ----------
   상품이 늘어나면 드롭다운 스크롤은 감당이 안 된다. 이름 몇 글자나 상품코드를 치면 후보가 좁혀지게.
   선택된 상품 id는 input.dataset.pid에 담고, 읽을 때는 pidOf()를 쓴다. */
function productPickList(mode) {
  return (mode === "buy"
    ? erpProducts.filter(p => tradeTypeOf(p) === "사입" && !isSetProd(p))
    : erpProducts);
}
// 후보 목록에 표시할 한 줄 (코드까지 넣어 코드로도 검색되게)
function productPickLabel(p, mode) {
  const tag = mode === "buy"
    ? (p.cost_price ? `원가 ₩${fmt(p.cost_price)}` : "원가 미등록")
    : isSetProd(p)
      ? `세트×${p.set_qty}${tradeTypeOf(p) === "사입" ? ` · ${erpStockLabel(p)}` : ""}`
      : erpStockLabel(p) + (p.is_set ? " · 세트" : "");
  return `${p.code ? p.code + " · " : ""}${p.name} (${tag})`;
}
let __pickSeq = 0;
function productPicker(cls, sel, mode, onPick) {
  const id = `pk${++__pickSeq}`;
  const p = sel ? erpProducts.find(x => x.id === sel) : null;
  return `<input class="${cls} prod-pick" list="${id}" data-pid="${p ? p.id : ""}" data-mode="${mode || ""}"
      data-onpick="${onPick || ""}" value="${p ? esc(productPickLabel(p, mode)) : ""}"
      placeholder="상품명·코드 입력" autocomplete="off" oninput="onProductPick(this)">
    <datalist id="${id}">${productPickList(mode).map(x =>
      `<option value="${esc(productPickLabel(x, mode))}"></option>`).join("")}</datalist>`;
}
// 입력값 → 상품 id 해석. 완전히 일치하면 확정, 아니면 후보가 딱 하나일 때만 확정
function onProductPick(el) {
  const mode = el.dataset.mode || "";
  const list = productPickList(mode);
  const v = String(el.value || "").trim().toLowerCase();
  const norm = s => String(s || "").toLowerCase().replace(/\s+/g, "");
  let hit = list.find(x => productPickLabel(x, mode).toLowerCase() === v);
  if (!hit && v) {
    const cand = list.filter(x =>
      norm(productPickLabel(x, mode)).includes(norm(v)) || norm(x.code).includes(norm(v)));
    if (cand.length === 1) hit = cand[0];
  }
  el.dataset.pid = hit ? hit.id : "";
  el.style.borderColor = v && !hit ? "#d9480f" : "";
  if (hit && el.dataset.onpick && typeof window[el.dataset.onpick] === "function") window[el.dataset.onpick](el);
}
const pidOf = el => (el ? (el.dataset ? el.dataset.pid || "" : el.value || "") : "");

function productOptions(sel, mode) {
  // 매입은 사입 상품만 대상 (위탁은 우리가 사입하지 않음). 연동 세트는 매입 대상이 아님 — 낱개로 사서 묶는 것
  const list = mode === "buy"
    ? erpProducts.filter(p => tradeTypeOf(p) === "사입" && !isSetProd(p))
    : erpProducts;
  return `<option value="">품목 선택</option>` + list.map(p => {
    const tag = mode === "buy"
      ? (p.cost_price ? `원가 ₩${fmt(p.cost_price)}` : "원가 미등록") + (p.is_set ? " · 세트" : "")
      : isSetProd(p)
        ? `세트×${p.set_qty}${tradeTypeOf(p) === "사입" ? ` · ${erpStockLabel(p)}` : ""}`
        : erpStockLabel(p) + (p.is_set ? " · 세트" : "");
    return `<option value="${p.id}" ${p.id === sel ? "selected" : ""}>${esc(p.name)} (${tag})</option>`;
  }).join("");
}

function monthPicker() {
  return `<input type="month" value="${erpMonth}" style="border:1.5px solid var(--line);border-radius:9px;padding:8px 12px"
    onchange="if(this.value){erpMonth=this.value;route()}else{this.value=erpMonth}">`;
}

async function loadMonthlySalesStatistics(month) {
  const [year, monthNumber] = month.split("-").map(Number);
  const dateFrom = `${month}-01`;
  const dateTo = `${month}-${String(new Date(year, monthNumber, 0).getDate()).padStart(2, "0")}`;
  const { data, error } = await sb.from("sales_daily_statistics")
    .select("sales_date,channel,option_id,product_id,product_name,option_unit,gross_qty,gross_amount,cancel_qty,cancel_amount,net_qty,net_amount,mapping_status,reconciliation_status")
    .gte("sales_date", dateFrom).lte("sales_date", dateTo)
    .order("sales_date", { ascending: false });
  if (error) throw error;
  if (!Array.isArray(data)) throw new Error("판매통계 월 조회 결과가 없습니다");
  return data;
}

async function buildMonthlyNetSales(month, salesRows, productName = prodName) {
  const [year, monthNumber] = month.split("-").map(Number);
  const dateFrom = `${month}-01`;
  const dateTo = `${month}-${String(new Date(year, monthNumber, 0).getDate()).padStart(2, "0")}`;
  const [statisticsResult, adjustmentResult] = await Promise.allSettled([
    loadMonthlySalesStatistics(month),
    loadSalesAdjustments(dateFrom, dateTo),
  ]);
  if (statisticsResult.status !== "fulfilled") return { summary: null, error: statisticsResult.reason };
  if (adjustmentResult.status !== "fulfilled") return { summary: null, error: adjustmentResult.reason };
  const summary = globalThis.SalesMonthlySummary?.build({
    month,
    statisticsRows: statisticsResult.value,
    salesRows,
    adjustmentRows: adjustmentResult.value.rows || [],
    productName,
  });
  return { summary, error: null };
}
function monthlySalesSummaryHtml(summary, error) {
  if (error || !summary?.has_rg_statistics) {
    return `<div role="alert" style="background:#fff4e6;border:1px solid #ffa94d;border-radius:9px;padding:12px;margin:8px 0 14px">
      <b>월 판매통계를 불러오지 못했습니다.</b> 기존 주문 합계를 확정 매출로 대신 표시하지 않습니다.
      <div style="font-size:12px;color:var(--text-sub);margin-top:4px">${esc(error?.message || "이 달의 로켓그로스 판매통계가 아직 없습니다.")}</div>
    </div>`;
  }
  const rg = summary.rocket_growth;
  const mp = summary.marketplace;
  const dates = summary.collected_dates;
  const coverage = dates.length ? `${dates[0]} ~ ${dates[dates.length - 1]}` : "수집 대기";
  return `
    <div class="grid-stats">
      <div class="stat"><div class="stat-label">${erpMonth} 순매출 합계</div>
        <div class="stat-value blue">₩${fmt(summary.total.net_amount)}</div></div>
      <div class="stat"><div class="stat-label">${erpMonth} 순 판매수량</div>
        <div class="stat-value">${fmt(summary.total.net_qty)}개</div></div>
    </div>
    <p style="color:var(--text-sub);font-size:13px;margin-bottom:6px">
      로켓그로스 순매출 ₩${fmt(rg.net_amount)} (${fmt(rg.net_qty)}개)
      · 반품·취소 ₩${fmt(rg.cancel_amount)} (${fmt(rg.cancel_qty)}개)
      ${otherChannelsSummaryText(summary, mp)}
    </p>
    <p style="color:var(--text-sub);font-size:12px;margin:0 0 12px">
      기준: 로켓그로스는 쿠팡 판매통계 NET, 판매자배송·토스쇼핑 등은 주문 − 취소·반품 · 판매통계 반영기간 ${esc(coverage)}
    </p>`;
}

// 2026-09-29 '그 외' 순매출을 채널별로(쿠팡 판매자배송 먼저) - 같은 entries 를 채널로만 묶어 합이 mp 합계와 같아요
function otherChannelsSummaryText(summary, mp) {
  const by = {};
  (summary.entries || []).filter(e => e.source === "ORDER_MINUS_ADJUSTMENT").forEach(e => {
    const c = by[e.channel] || (by[e.channel] = { net_amount: 0, net_qty: 0 });
    c.net_amount += Number(e.net_amount) || 0; c.net_qty += Number(e.net_qty) || 0;
  });
  const names = Object.keys(by).sort((a, b) => (a === "쿠팡 판매자배송" ? -1 : b === "쿠팡 판매자배송" ? 1 : a.localeCompare(b, "ko")));
  if (!names.length) return `· 판매자배송 순매출 ₩${fmt(mp.net_amount)} (${fmt(mp.net_qty)}개)`;
  return names.map(n => `· ${esc(n === "쿠팡 판매자배송" ? "판매자배송" : n)} 순매출 ₩${fmt(by[n].net_amount)} (${fmt(by[n].net_qty)}개)`).join(" ");
}

function monthlySalesRowsHtml(summary) {
  if (!summary?.has_rg_statistics) return `<tr><td colspan="8" class="empty">판매통계 수집 대기</td></tr>`;
  monthlySalesLedgerGroups = {};
  for (const group of summary.entries) monthlySalesLedgerGroups[group.key] = group;
  if (!summary.entries.length) return `<tr><td colspan="8" class="empty">${erpMonth}월 매출이 없습니다</td></tr>`;
  return summary.entries.map(group => {
    const isNegative = group.net_amount < 0 || group.net_qty < 0;
    const detail = group.source === "STATISTICS_NET"
      ? `<span style="font-size:11px;color:var(--text-sub)">판매통계${group.option_ids.length ? ` · 옵션 ${group.option_ids.map(esc).join(", ")}` : ""}</span>`
      : `<button class="btn sm secondary" onclick="openMonthlySalesLedger('${encodeURIComponent(group.key)}')">주문 ${group.order_count}건</button>`;
    return `<tr${isNegative ? ` style="background:#fff7f7"` : ""}>
      <td>${esc(group.date)}</td>
      <td><b>${esc(salesRowTitle(group))}</b></td>
      <td>${esc(group.channel)}${tossBadgeHtml(group)}</td>
      <td class="num">${fmt(group.gross_qty)}</td>
      <td class="num" style="color:${group.cancel_qty ? "#b26a00" : "inherit"}">${fmt(group.cancel_qty)}</td>
      <td class="num"><b>${fmt(group.net_qty)}</b></td>
      <td class="num"><b style="color:${isNegative ? "#b42318" : "inherit"}">₩${fmt(group.net_amount)}</b></td>
      <td>${detail}</td>
    </tr>`;
  }).join("");
}

// 2026-09-29 토스쇼핑 연결: 쿠팡 외 채널(토스쇼핑 등) 매출 행은 '채널 · 상품명'으로 한눈에(쿠팡 두 채널은 기존 그대로)
const COUPANG_SALES_CHANNELS = new Set(["쿠팡 로켓그로스", "쿠팡 판매자배송"]);
function salesRowTitle(group) {
  return COUPANG_SALES_CHANNELS.has(group.channel) ? group.product_name : `${group.channel} · ${group.product_name}`;
}

// 2026-09-29 토스쇼핑 정산 배지(채널 칸 옆 작은 배지만 - 쿠팡 행은 빈 문자열)
function tossBadgeHtml(group) {
  const T = globalThis.TossSettlement;
  if (!T || !T.isToss(group)) return "";
  return ` ${T.badgeHtml(T.groupStatus(group, tossSettlementData))}`;
}

function openMonthlySalesLedger(encodedKey) {
  const group = monthlySalesLedgerGroups[decodeURIComponent(encodedKey)];
  if (!group || !group.ledger_rows?.length) return;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal" style="max-width:1000px">
        <h3>${esc(group.date)} · ${esc(salesRowTitle(group))}</h3>
        <p style="font-size:12px;color:var(--text-sub)">상품별 집계의 원 주문 ${group.ledger_rows.length}건입니다.${COUPANG_SALES_CHANNELS.has(group.channel) ? "" : " 적요에 주문번호·주문결제 시각(KST)·현재 상태(취소·반품 포함)가 자동 동기화로 갱신돼요."}</p>
        <div class="table-wrap"><table>
          <thead><tr><th>수량</th><th>단가</th><th>금액</th><th>적요</th><th>입력자</th><th></th></tr></thead>
          <tbody>${group.ledger_rows.map(r => `<tr>
            <td class="num">${fmt(r.qty)}</td><td class="num">₩${fmt(r.unit_price)}</td>
            <td class="num"><b>₩${fmt(r.amount)}</b></td>
            <td>${esc(r.memo)}</td><td>${esc(r.created_by)}</td>
            <td style="white-space:nowrap"><button class="btn sm secondary" onclick="openErpEditModal('sales','${r.id}')">수정</button>
              <button class="btn sm danger" onclick="deleteErpRow('sales','${r.id}')">삭제</button></td>
          </tr>`).join("")}</tbody>
        </table></div>
        ${globalThis.TossSettlement ? TossSettlement.feeTableHtml(group, tossSettlementData,
          { fmt, taxable: isTaxable(erpProducts.find(p => p.id === group.product_id)), today: today(),
            shipFee: (erpProducts.find(p => p.id === group.product_id) || {}).ship_fee ?? null,
            orderLines: TossSettlement.orderLineCounts(Object.values(monthlySalesLedgerGroups)) }) : ""}
        <div class="modal-actions"><button class="btn secondary" onclick="closeModal()">닫기</button></div>
      </div>
    </div>`;
}

/* ---------- 매출 (전표식 다품목 입력) ---------- */
async function viewSales() {
  const [{ sales }] = await Promise.all([loadErpBase(), loadErpLiveStock()]);
  const rows = sales.filter(r => monthOf(r) === erpMonth);
  erpRowsCache = rows;
  let adjustmentSummary = null;
  let monthlyStatistics = [];
  let monthlyStatisticsError = null;
  const [year, month] = erpMonth.split('-').map(Number);
  const lastDay = new Date(year, month, 0).getDate();
  const [adjustmentResult, statisticsResult] = await Promise.allSettled([
    loadSalesAdjustments(`${erpMonth}-01`, `${erpMonth}-${lastDay}`),
    loadMonthlySalesStatistics(erpMonth),
  ]);
  if (adjustmentResult.status === "fulfilled") adjustmentSummary = adjustmentResult.value;
  else console.error("월 취소·반품 조회 실패:", adjustmentResult.reason);
  if (statisticsResult.status === "fulfilled") monthlyStatistics = statisticsResult.value;
  else {
    monthlyStatisticsError = statisticsResult.reason;
    console.error("월 판매통계 조회 실패:", statisticsResult.reason);
  }
  const monthlySummary = globalThis.SalesMonthlySummary?.build({
    month: erpMonth,
    statisticsRows: monthlyStatistics,
    salesRows: rows,
    adjustmentRows: adjustmentSummary?.rows || [],
    productName: prodName,
  });
  // 2026-09-29 토스쇼핑 정산 행(읽기만) - 표가 없거나 실패해도 '정산 전'으로 두고 화면은 그대로
  tossSettlementData = globalThis.TossSettlement
    ? await TossSettlement.load(sb, (monthlySummary?.entries || []).filter(TossSettlement.isToss)
        .flatMap(g => (g.ledger_rows || []).map(TossSettlement.opidOf)))
    : null;
  // 아래 표가 그리는 것과 *같은* 집계 결과를 CSV 용으로 보관(다시 조회·계산하지 않음).
  salesCsvSnapshot = {
    month: erpMonth, summary: monthlySummary || null,
    statisticsError: monthlyStatisticsError || null,
    adjustmentError: adjustmentResult.status === "fulfilled" ? null : (adjustmentResult.reason || new Error("취소·반품 조회 실패")),
    loadedAt: new Date().toISOString(),
  };

  // 어제 매출 브리핑 상세 카드 - 실패해도(테이블 아직 없음 등) 매출 입력 화면 나머지는 보여야 하므로 따로 감쌈
  let briefingHtml = "";
  try {
    const yd = yesterday();
    const [briefing, fullProductList] = await Promise.all([
      loadDailySalesBriefing(yd), loadDailyProductBreakdown(yd),
    ]);
    briefingHtml = briefingCardHtml(briefing, yd, { detailed: true, fullProductList });
  } catch (e) { console.error("매출 브리핑 상세 카드:", e); }

  // 2026-09-10 [사용자 지시: "`매출 내역` 제목 옆에 `판매현황 새로고침` 버튼", "수집
  // 대상은 현재 선택한 날짜 또는 현재 월의 최신 판매일이며, 오늘 날짜를 조회할 수
  // 있으면 오늘 판매현황까지"] 이번 달이면 오늘, 지난 달이면 그 달 마지막 날을
  // GCP가 WING에서 다시 받아 옵니다. 값은 위 monthlySummary(공통 집계)에서만 꺼내요.
  const refreshDate = erpMonth === today().slice(0, 7)
    ? today() : `${erpMonth}-${String(lastDay).padStart(2, "0")}`;
  // 표시 기준일: 새로고침 대상 날짜에 값이 없으면(자정 직후 등) 그 달의 가장 최근
  // 수집일을 기준일과 함께 보여줘요 - 대시보드 카드와 같은 규칙입니다.
  const collectedDates = (monthlySummary?.collected_dates || []).filter(d => d <= refreshDate);
  const shownDate = collectedDates.includes(refreshDate)
    ? refreshDate : (collectedDates[collectedDates.length - 1] || refreshDate);
  let refreshState = null;
  let refreshHealth = null;
  try {
    [refreshState, refreshHealth] = await Promise.all([
      globalThis.SalesRefresh?.loadDayState(shownDate),
      globalThis.SalesRefresh?.loadHealth(),
    ]);
  } catch (e) { console.error("판매통계 수집 이력 조회 실패:", e); }
  const refreshDay = globalThis.SalesMonthlySummary?.forDate(monthlySummary, shownDate, { rgOnly: true });
  const refreshHtml = globalThis.SalesRefresh
    ? globalThis.SalesRefresh.statusLineHtml({ date: shownDate, state: refreshState,
        hasData: !!refreshDay?.collected, today: today(), health: refreshHealth })
      + globalThis.SalesRefresh.dayLineHtml(refreshDay, shownDate)
    : "";

  return `
    <div id="rg-sales-statistics-mount">${briefingHtml}</div>
    <div class="card">
      <div class="card-head"><h2>매출 입력</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn sm secondary" onclick="downloadXlsTemplate('sales')" title="엑셀 업로드용 표준 양식 내려받기">양식↓</button>
          <button class="btn sm secondary" onclick="openExcelImport('sales')">📎 엑셀 업로드</button>
          <button class="btn sm secondary" onclick="addSaleRow()">＋ 품목 추가</button>
        </div></div>
      <div class="form-grid" style="margin-bottom:10px">
        <div class="field"><label>판매일 *</label><input id="s-date" type="date" value="${today()}"></div>
        <div class="field"><label>판매 채널
          <a onclick="location.hash='#/channels'" style="color:var(--brand);font-size:12px;cursor:pointer;font-weight:400">＋채널 관리</a></label>
          <select id="s-channel">
            <option value="">채널을 선택하세요</option>
            ${erpChannels.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join("")}
            <option value="기타">기타</option>
          </select></div>
      </div>
      <div class="table-wrap"><table class="items-table">
        <thead><tr><th style="min-width:190px">품목 (현재 재고)</th><th style="width:85px" class="num">수량</th>
          <th style="width:150px" class="num">판매 단가${vatTag("sale")}</th>
          <th style="width:110px" class="num">금액</th><th>적요 (주문번호)</th><th style="width:40px"></th></tr></thead>
        <tbody id="sale-rows"></tbody>
      </table></div>
      <p style="font-size:12px;color:var(--text-sub);margin:6px 0 0">
        ※ 단가는 <b>${vatCfg.salePriceIncludesVat ? "고객이 실제로 낸 금액(부가세 포함)" : "부가세를 뺀 공급가액"}</b>으로 입력하세요.
        ${vatCfg.salePriceIncludesVat ? "예) 쿠팡 판매가 11,900원 → 11900" : "예) 공급가액 10,818원 → 10818"}<br>
        ※ 같은 주문의 여러 품목은 <b>적요에 같은 주문번호</b>를 적어 주세요 — 배송비가 주문당 1회만 계산됩니다.</p>
      <div class="total-line">합계${vatTag("sale")} <b id="s-total">₩0</b></div>
      <div class="modal-actions"><button class="btn" id="btn-save-sales" onclick="saveSales()">매출 저장</button></div>
    </div>

    <div class="card">
      <div class="card-head"><h2>매출 내역 <span style="font-size:11.5px;font-weight:400;color:var(--text-sub)">(날짜 · 상품별 순매출)</span>
          ${globalThis.SalesRefresh ? globalThis.SalesRefresh.buttonHtml({ date: refreshDate, source: "sales" }) : ""}</h2>
        <div style="display:flex;gap:8px;align-items:center">
          ${monthPicker()}
          <button class="btn sm secondary" onclick="exportMonthlySalesCSV()" title="화면에 보이는 날짜·상품별 순매출 집계(이 달 전체)를 CSV로">CSV</button>
        </div></div>
      ${refreshHtml}
      ${monthlySalesSummaryHtml(monthlySummary, monthlyStatisticsError)}
      <div class="table-wrap"><table>
        <thead><tr><th>판매일</th><th>상품</th><th>채널</th><th class="num">전체수량</th>
          <th class="num">취소·반품</th><th class="num">순판매수량</th><th class="num">순매출</th><th>원본</th></tr></thead>
        <tbody>${monthlySalesRowsHtml(monthlySummary)}</tbody>
      </table></div>
    </div>`;
}

function addSaleRow() {
  const tbody = document.getElementById("sale-rows");
  if (!tbody) return;
  const tr = document.createElement("tr");
  tr.innerHTML = `
    <td>${productPicker("sr-prod", "", "", "onSaleRowProduct")}</td>
    <td><input class="sr-qty" type="number" min="1" value="1" oninput="calcSalesTotal()"></td>
    <td><input class="sr-price comma" type="text" inputmode="numeric" placeholder="0" oninput="calcSalesTotal()"></td>
    <td class="num sr-amt" style="font-weight:700">₩0</td>
    <td><input class="sr-memo" placeholder="주문번호 등" maxlength="100"></td>
    <td><button class="btn-row-del" title="삭제" onclick="this.closest('tr').remove();calcSalesTotal()">✕</button></td>`;
  tbody.appendChild(tr);
}
function onSaleRowProduct(sel) {
  const p = erpProducts.find(x => x.id === pidOf(sel));
  if (p) sel.closest("tr").querySelector(".sr-price").value = p.price ? fmt(p.price) : "";
  calcSalesTotal();
}
function calcSalesTotal() {
  let total = 0;
  document.querySelectorAll("#sale-rows tr").forEach(tr => {
    const amt = (numOf(tr.querySelector(".sr-qty").value) || 0) * (numOf(tr.querySelector(".sr-price").value) || 0);
    tr.querySelector(".sr-amt").textContent = "₩" + fmt(amt);
    total += amt;
  });
  const el = document.getElementById("s-total");
  if (el) el.textContent = "₩" + fmt(total);
}

async function saveSales() {
  const date = document.getElementById("s-date").value;
  const channel = document.getElementById("s-channel").value.trim();
  if (!date) return toast("판매일을 선택해 주세요");
  // 채널이 틀리면 수수료·쿠팡 재고까지 어긋나므로 기본 선택으로 두지 않음
  if (!channel) return toast("판매 채널을 선택해 주세요");
  const recs = [];
  const qtyByPid = {};
  const priceWarns = [];
  for (const tr of document.querySelectorAll("#sale-rows tr")) {
    const pid = pidOf(tr.querySelector(".sr-prod"));
    const qty = numOf(tr.querySelector(".sr-qty").value) || 0;
    const price = numOf(tr.querySelector(".sr-price").value) || 0;
    if (!pid && !price) continue; // 빈 줄은 건너뜀
    if (!pid) return toast("품목을 선택해 주세요");
    if (qty <= 0) return toast("수량은 1 이상이어야 합니다");
    if (!Number.isInteger(qty)) return toast("수량은 정수로 입력해 주세요");
    if (price <= 0) return toast(`'${prodName(pid)}'의 단가를 입력해 주세요`);
    // 등록 판매가와 크게 다르면 0을 더 붙였을 가능성이 큼
    const listed = Number(erpProducts.find(p => p.id === pid)?.price) || 0;
    if (listed && (price >= listed * 5 || price * 5 <= listed)) {
      priceWarns.push(`'${prodName(pid)}' 단가 ₩${fmt(price)} (등록 판매가 ₩${fmt(listed)})`);
    }
    qtyByPid[pid] = (qtyByPid[pid] || 0) + qty;
    recs.push({ date, channel, product_id: pid, qty, unit_price: price, amount: qty * price,
      // 판매 시점 원가를 남겨야 나중에 원가가 바뀌어도 과거 이익이 흔들리지 않음 (세트는 낱개 원가 × 구성 수량)
      unit_cost: effCostOf(pid) || null,
      memo: tr.querySelector(".sr-memo").value.trim(), created_by: me.name });
  }
  if (!recs.length) return toast("품목을 1개 이상 입력해 주세요");
  if (priceWarns.length && !confirm(
    `단가가 평소와 많이 다릅니다. 자릿수를 확인해 주세요.\n\n${priceWarns.join("\n")}\n\n이대로 저장할까요?`)) return;
  // 같은 품목이 여러 줄이면 합산해서 비교해야 함 (줄마다 따로 보면 초과를 놓침)
  // 2026-09-16 재고를 믿을 수 없는 품목은 숫자 비교 대신 '재고 계산 확인 필요'로 물어요(기존처럼 확인창 - 막지는 않음).
  const stockWarns = Object.entries(qtyByPid)
    .filter(([pid, q]) => tradeTypeOfId(pid) === "사입" && (erpStockCheckOf(pid) || q > (erpStock[pid]?.stock ?? 0)))
    .map(([pid, q]) => erpStockCheckOf(pid) ? `'${prodName(pid)}' 재고 확정 안 됨(${erpStockCheckOf(pid)}) - 재고가 충분한지 판단하지 못함`
      : `'${prodName(pid)}' 재고 ${fmt(erpStock[pid]?.stock ?? 0)} < 판매 ${fmt(q)}`);
  if (stockWarns.length && !confirm(
    `재고를 확인해 주세요(재고보다 많거나, 재고가 확정되지 않았어요).\n\n${stockWarns.join("\n")}\n\n그래도 저장할까요?`)) return;
  // 2026-09-08 [매출 이중집계 수정, 사용자 명시 "삭제하지 말고 최소 안전장치"]
  // 같은 date/product_id/channel에 이미 자동 동기화(external_key 있음) 행이
  // 있으면 저장을 막지는 않되(수동입력 기능 자체는 유지) 경고함 - 09-01~09-06
  // 사례처럼 같은 매출이 수기로 또 들어가는 걸 방지하는 최소한의 장치.
  const pidList = Object.keys(qtyByPid);
  if (pidList.length) {
    const { data: existingAuto } = await sb.from("sales")
      .select("product_id").eq("date", date).eq("channel", channel)
      .in("product_id", pidList).not("external_key", "is", null);
    const dupNames = [...new Set((existingAuto || []).map(r => prodName(r.product_id)))];
    if (dupNames.length && !confirm(
      `이 날짜/채널에 이미 자동 동기화된 매출이 있습니다: ${dupNames.join(", ")}\n\n` +
      `중복 입력일 수 있습니다. 그래도 수동으로 저장할까요?`)) return;
  }
  const btn = document.getElementById("btn-save-sales");
  btn.disabled = true;
  const { error } = await sb.from("sales").insert(recs);
  if (error) { btn.disabled = false; return toast("저장에 실패했습니다"); }
  toast(`매출 ${recs.length}건 저장되었습니다`);
  erpMonth = date.slice(0, 7);
  route();
}

/* ---------- 매입 (전표식 다품목 입력) ---------- */
async function viewPurchases() {
  const { buys, costs } = await loadErpBase();
  const rows = buys.filter(r => monthOf(r) === erpMonth);
  const costRows = costs.filter(r => monthOf(r) === erpMonth);
  erpRowsCache = rows;
  erpCostsCache = costRows;
  const goodsTotal = rows.reduce((s, r) => s + Number(r.amount), 0);
  const shipTotal = costRows.filter(c => c.kind === "택배비").reduce((s, c) => s + Number(c.amount), 0);
  const freightTotal = costRows.filter(c => c.kind === "운송비").reduce((s, c) => s + Number(c.amount), 0);

  return `
    <div class="card">
      <div class="card-head"><h2>매입 입력 (사입)</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn sm secondary" onclick="downloadXlsTemplate('purchases')" title="엑셀 업로드용 표준 양식 내려받기">양식↓</button>
          <button class="btn sm secondary" onclick="openExcelImport('purchases')">📎 엑셀 업로드</button>
          <button class="btn sm secondary" onclick="addBuyRow()">＋ 품목 추가</button>
        </div></div>
      <div class="form-grid" style="margin-bottom:10px">
        <div class="field"><label>매입일 *</label><input id="b-date" type="date" value="${today()}"></div>
        <div class="field"><label>거래처 *
          <a onclick="location.hash='#/suppliers'" style="color:var(--brand);font-size:12px;cursor:pointer;font-weight:400">＋거래처 관리</a></label>
          ${supplierOptionsHtml()}</div>
        <div class="field"><label>입고처 *</label>
          <select id="b-warehouse">
            <option value="자사창고">자사창고 — 우리 창고로 들어옴</option>
            <option value="쿠팡">쿠팡 (로켓그로스) — 공급처에서 바로 입고</option>
          </select></div>
        <div class="field"><label>택배비(원) — 상품값과 별도${vatTag("exp")}</label><input id="b-ship" type="text" inputmode="numeric" class="comma" placeholder="0"></div>
        <div class="field"><label>운송비(원) — 상품값과 별도${vatTag("exp")}</label><input id="b-freight" type="text" inputmode="numeric" class="comma" placeholder="0"></div>
      </div>
      <div class="table-wrap"><table class="items-table">
        <thead><tr><th style="min-width:190px">품목 (등록 원가)</th><th style="width:85px" class="num">수량</th>
          <th style="width:150px" class="num">매입 단가${vatTag("buy")}</th>
          <th style="width:110px" class="num">금액</th><th>적요 (발주번호)</th><th style="width:40px"></th></tr></thead>
        <tbody id="buy-rows"></tbody>
      </table></div>
      <p style="font-size:12px;color:var(--text-sub);margin:6px 0 0">
        ※ 단가는 <b>${vatCfg.purchaseCostIncludesVat ? "부가세까지 낸 금액" : "세금계산서의 공급가액(부가세 뺀 금액)"}</b>으로 입력하세요.
        ${vatCfg.purchaseCostIncludesVat ? "예) 총 6,050원 지급 → 6050" : "예) 공급가액 5,500 + 부가세 550 = 6,050원 지급이면 → 5500"}</p>
      <div class="total-line">상품 합계${vatTag("buy")} <b id="b-total">₩0</b></div>
      <div class="modal-actions"><button class="btn" id="btn-save-buys" onclick="savePurchases()">매입 저장</button></div>
    </div>

    <div class="card">
      <div class="card-head"><h2>매입 내역</h2>
        <div style="display:flex;gap:8px;align-items:center">
          ${monthPicker()}
          <button class="btn sm secondary" onclick="exportErpCSV('purchases')">CSV</button>
        </div></div>
      <div class="grid-stats">
        <div class="stat"><div class="stat-label">${erpMonth} 상품 매입</div>
          <div class="stat-value blue">₩${fmt(goodsTotal)}</div></div>
        <div class="stat"><div class="stat-label">택배비</div>
          <div class="stat-value amber">₩${fmt(shipTotal)}</div></div>
        <div class="stat"><div class="stat-label">운송비</div>
          <div class="stat-value amber">₩${fmt(freightTotal)}</div></div>
        <div class="stat"><div class="stat-label">총 매입 (상품+부대비용)</div>
          <div class="stat-value">₩${fmt(goodsTotal + shipTotal + freightTotal)}</div></div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>매입일</th><th>품목</th><th>거래처</th><th>입고처</th><th class="num">수량</th><th class="num">단가</th><th class="num">금액</th><th>적요</th><th>입력자</th><th></th></tr></thead>
        <tbody>${rows.length ? rows.map(r => `
          <tr>
            <td>${esc(r.date)}</td>
            <td><b>${esc(prodName(r.product_id))}</b></td>
            <td>${esc(r.supplier)}</td>
            <td>${r.warehouse === "쿠팡" ? '<span class="chip mine">쿠팡 직송</span>' : '<span style="color:var(--text-sub)">자사창고</span>'}</td>
            <td class="num">${fmt(r.qty)}</td>
            <td class="num">₩${fmt(r.unit_cost)}</td>
            <td class="num"><b>₩${fmt(r.amount)}</b></td>
            <td style="max-width:140px;overflow:hidden;text-overflow:ellipsis">${esc(r.memo)}</td>
            <td>${esc(r.created_by)}</td>
            <td style="white-space:nowrap">
              <button class="btn sm secondary" onclick="openErpEditModal('purchases','${r.id}')">수정</button>
              <button class="btn sm danger" onclick="deleteErpRow('purchases','${r.id}')">삭제</button></td>
          </tr>`).join("") : `<tr><td colspan="10" class="empty">${erpMonth}월 매입이 없습니다</td></tr>`}
        </tbody>
      </table></div>
    </div>

    <div class="card">
      <h2>부대비용 내역 (택배비 · 운송비)</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>일자</th><th>구분</th><th>거래처</th><th class="num">금액</th><th>입력자</th><th></th></tr></thead>
        <tbody>${costRows.length ? costRows.map(c => `
          <tr>
            <td>${esc(c.date)}</td>
            <td>${c.kind === "택배비" ? '<span class="chip mine">택배비</span>' : '<span class="chip waiting">운송비</span>'}</td>
            <td>${esc(c.supplier)}</td>
            <td class="num"><b>₩${fmt(c.amount)}</b></td>
            <td>${esc(c.created_by)}</td>
            <td><button class="btn sm danger" onclick="deleteErpRow('purchase_costs','${c.id}')">삭제</button></td>
          </tr>`).join("") : `<tr><td colspan="6" class="empty">${erpMonth}월 부대비용이 없습니다</td></tr>`}
        </tbody>
      </table></div>
      <p style="color:var(--text-sub);font-size:12px;margin-top:10px">
        ※ 택배비·운송비는 상품 매입액과 분리 집계되며, 재고 단가에는 포함되지 않습니다.
      </p>
    </div>`;
}

function addBuyRow() {
  const tbody = document.getElementById("buy-rows");
  if (!tbody) return;
  const tr = document.createElement("tr");
  tr.innerHTML = `
    <td>${productPicker("br-prod", "", "buy", "onBuyRowProduct")}</td>
    <td><input class="br-qty" type="number" min="1" value="1" oninput="calcBuysTotal()"></td>
    <td><input class="br-cost comma" type="text" inputmode="numeric" placeholder="0" oninput="calcBuysTotal()"></td>
    <td class="num br-amt" style="font-weight:700">₩0</td>
    <td><input class="br-memo" placeholder="발주번호 등" maxlength="100"></td>
    <td><button class="btn-row-del" title="삭제" onclick="this.closest('tr').remove();calcBuysTotal()">✕</button></td>`;
  tbody.appendChild(tr);
}
function onBuyRowProduct(sel) {
  // 해당 품목의 최근 매입단가 자동 입력
  const st = erpStock[pidOf(sel)];
  if (st?.lastCost) sel.closest("tr").querySelector(".br-cost").value = fmt(st.lastCost);
  calcBuysTotal();
}
function calcBuysTotal() {
  let total = 0;
  document.querySelectorAll("#buy-rows tr").forEach(tr => {
    const amt = (numOf(tr.querySelector(".br-qty").value) || 0) * (numOf(tr.querySelector(".br-cost").value) || 0);
    tr.querySelector(".br-amt").textContent = "₩" + fmt(amt);
    total += amt;
  });
  const el = document.getElementById("b-total");
  if (el) el.textContent = "₩" + fmt(total);
}

async function savePurchases() {
  const date = document.getElementById("b-date").value;
  const supplier = document.getElementById("b-supplier").value.trim();
  if (!date) return toast("매입일을 선택해 주세요");
  if (!supplier) return toast("거래처를 선택해 주세요 (매입 거래처 화면에서 등록할 수 있습니다)");
  const ship = numOf(document.getElementById("b-ship").value) || 0;
  const freight = numOf(document.getElementById("b-freight").value) || 0;
  const recs = [];
  for (const tr of document.querySelectorAll("#buy-rows tr")) {
    const pid = pidOf(tr.querySelector(".br-prod"));
    const qty = numOf(tr.querySelector(".br-qty").value) || 0;
    const cost = numOf(tr.querySelector(".br-cost").value) || 0;
    if (!pid && !cost) continue;
    if (!pid) return toast("품목을 선택해 주세요");
    if (qty <= 0) return toast("수량은 1 이상이어야 합니다");
    if (!Number.isInteger(qty)) return toast("수량은 정수로 입력해 주세요");
    // 0원 매입이 들어가면 그 상품의 '최근 매입단가'가 0이 되어 재고 평가액과 이익이 전부 망가짐
    if (cost <= 0) return toast(`'${prodName(pid)}'의 매입 단가를 입력해 주세요`);
    recs.push({ date, supplier, product_id: pid, qty, unit_cost: cost, amount: qty * cost,
      warehouse: document.getElementById("b-warehouse")?.value || "자사창고",
      memo: tr.querySelector(".br-memo").value.trim(), created_by: me.name });
  }
  if (!recs.length && !ship && !freight) return toast("품목 또는 부대비용을 입력해 주세요");
  const btn = document.getElementById("btn-save-buys");
  btn.disabled = true;
  // 부대비용을 먼저 넣는다 — 상품 매입이 커밋된 뒤 실패하면 재시도 시 매입이 중복되기 때문
  const costRecs = [];
  if (ship > 0) costRecs.push({ date, kind: "택배비", amount: ship, supplier, created_by: me.name });
  if (freight > 0) costRecs.push({ date, kind: "운송비", amount: freight, supplier, created_by: me.name });
  let costIds = [];
  if (costRecs.length) {
    const ins = await sb.from("purchase_costs").insert(costRecs).select("id");
    if (ins.error) { btn.disabled = false; return toast("부대비용 저장에 실패했습니다 (매입은 아직 저장되지 않았습니다)"); }
    costIds = (ins.data || []).map(x => x.id);
  }
  if (recs.length) {
    const { error } = await sb.from("purchases").insert(recs);
    if (error) {
      btn.disabled = false;
      // 부대비용만 남으면 이중 계상이 되므로, 방금 넣은 행만 정확히 되돌린다
      // (날짜·거래처로 지우면 같은 날 같은 거래처의 기존 부대비용까지 지워질 수 있음)
      if (costIds.length) await sb.from("purchase_costs").delete().in("id", costIds);
      return toast("저장에 실패했습니다");
    }
  }
  toast(`저장되었습니다 (상품 ${recs.length}건${costRecs.length ? ", 부대비용 " + costRecs.length + "건" : ""})`);
  erpMonth = date.slice(0, 7);
  route();
}

/* ---------- 엑셀 업로드 → 초안 확인 → 승인 등록 ---------- */
let xlsDraft = null;

// 열 제목 인식 키워드 — code를 product보다 먼저 검사해야 "상품코드"가 상품명으로 오인되지 않음
const XLS_KEYS = [
  ["code", ["상품코드", "품목코드", "제품코드", "코드", "sku", "code"]],
  ["date", ["판매일", "매입일", "거래일", "주문일", "날짜", "일자", "date"]],
  ["product", ["상품명", "제품명", "품목명", "품명", "상품", "제품", "품목", "product"]],
  ["qty", ["수량", "판매수량", "매입수량", "개수", "qty", "ea"]],
  ["price", ["단가", "판매단가", "매입단가", "판매가", "가격", "price"]],
  ["amount", ["금액", "합계", "총액", "공급가액", "판매금액", "매입금액", "amount"]],
  ["channel", ["판매채널", "판매처", "채널", "쇼핑몰", "몰"]],
  ["supplier", ["거래처", "공급처", "매입처", "공급자"]],
  ["memo", ["적요", "메모", "비고", "주문번호", "발주번호", "note"]],
];
const XLS_LABEL = { code: "상품코드", date: "날짜", product: "상품명", qty: "수량",
  price: "단가", amount: "금액", channel: "채널", supplier: "거래처", memo: "적요" };
const xlsNorm = s => String(s ?? "").toLowerCase().replace(/[\s()\[\]·,\-_]/g, "");
const xlsNum = v => Number(String(v ?? "").replace(/[^\d.\-]/g, "")) || 0;

function xlsDateOf(v) {
  if (v instanceof Date && !isNaN(v)) return `${v.getFullYear()}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`;
  if (typeof v === "number" && v > 20000 && v < 60000) {
    // 엑셀 날짜 일련번호 (1900-01-01 기준)
    return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  }
  const s = String(v ?? "").trim();
  let m = s.match(/(\d{4})[.\-\/년\s]+(\d{1,2})[.\-\/월\s]+(\d{1,2})/);
  if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  m = s.match(/^(\d{1,2})[.\-\/월\s]+(\d{1,2})일?$/);
  if (m) {
    // 연도가 없으면 올해로 보되, 그러면 미래가 되는 경우(연초에 작년 12월 파일)엔 작년으로
    const y = Number(today().slice(0, 4));
    const guess = `${y}-${pad2(m[1])}-${pad2(m[2])}`;
    return guess > today() ? `${y - 1}-${pad2(m[1])}-${pad2(m[2])}` : guess;
  }
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);          // 20260823
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return "";
}

function xlsMatchProduct(nameRaw, codeRaw, isSale) {
  const list = isSale ? erpProducts : erpProducts.filter(p => tradeTypeOf(p) === "사입" && !isSetProd(p));
  const code = xlsNorm(codeRaw), name = xlsNorm(nameRaw);
  let p = null;
  if (code) p = list.find(x => xlsNorm(x.code) === code);
  if (!p && name) p = list.find(x => xlsNorm(x.name) === name) || list.find(x => xlsNorm(x.code) === name);
  if (!p && name && name.length >= 3) p = list.find(x => xlsNorm(x.name).includes(name) || name.includes(xlsNorm(x.name)));
  return p || null;
}

function openExcelImport(mode) {
  if (typeof XLSX === "undefined") return toast("엑셀 모듈을 아직 불러오지 못했습니다. 잠시 후 다시 시도해 주세요");
  let inp = document.getElementById("xls-file");
  if (!inp) {
    inp = document.createElement("input");
    inp.type = "file"; inp.id = "xls-file"; inp.accept = ".xlsx,.xls,.csv"; inp.style.display = "none";
    document.body.appendChild(inp);
  }
  inp.value = "";
  inp.onchange = () => { if (inp.files[0]) parseExcelFile(inp.files[0], mode); };
  inp.click();
}

function parseExcelFile(file, mode) {
  const reader = new FileReader();
  reader.onload = e => {
    let wsRows;
    try {
      const wb = XLSX.read(new Uint8Array(e.target.result), { type: "array", cellDates: true });
      const ws = wb.Sheets[wb.SheetNames[0]];
      wsRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
    } catch (err) { return toast("파일을 읽지 못했습니다. 엑셀(.xlsx) 파일인지 확인해 주세요"); }
    buildExcelDraft(wsRows, mode);
  };
  reader.readAsArrayBuffer(file);
}

function buildExcelDraft(wsRows, mode) {
  const isSale = mode === "sales";
  // 첫 20줄에서 열 제목 줄을 자동 탐색
  let headIdx = -1, colMap = null, bestScore = 0;
  for (let i = 0; i < Math.min(wsRows.length, 20); i++) {
    const map = {};
    (wsRows[i] || []).forEach((cell, ci) => {
      const t = xlsNorm(cell);
      if (!t || Object.values(map).includes(ci)) return;
      for (const [key, kws] of XLS_KEYS) {
        if (map[key] !== undefined) continue;
        if (kws.some(k => t === xlsNorm(k) || t.includes(xlsNorm(k)))) { map[key] = ci; return; }
      }
    });
    const score = Object.keys(map).length;
    if (score > bestScore) { bestScore = score; headIdx = i; colMap = map; }
  }
  if (bestScore < 2 || (colMap.product === undefined && colMap.code === undefined)) {
    return toast("열 제목(상품명·수량 등)을 찾지 못했습니다. '양식↓' 버튼의 표준 양식을 참고해 주세요");
  }
  const rows = [];
  for (let i = headIdx + 1; i < wsRows.length; i++) {
    const r = wsRows[i] || [];
    const get = k => (colMap[k] !== undefined ? r[colMap[k]] : "");
    const prodText = String(get("product") ?? "").trim() || String(get("code") ?? "").trim();
    const qtyRaw = xlsNum(get("qty"));
    const amount = xlsNum(get("amount"));
    if (!prodText && !qtyRaw && !amount) continue;       // 빈 줄
    if (/합계|총계|소계/.test(prodText)) continue;        // 합계 줄 제외
    const p = xlsMatchProduct(get("product"), get("code"), isSale);
    // 값이 없어서 시스템이 대신 채운 항목은 표시해 줘야 사용자가 검토할 수 있음
    const guessed = [];
    const qty = qtyRaw || (guessed.push("수량"), 1);
    let price = xlsNum(get("price"));
    if (!price && amount) price = Math.round(amount / qty);
    // 단가/금액이 아예 없으면 제품 마스터 기준가로 채움 (매출=판매가, 매입=원가)
    if (!price && p) { price = Number(isSale ? p.price : p.cost_price) || 0; if (price) guessed.push("단가"); }
    const parsedDate = xlsDateOf(get("date"));
    if (!parsedDate) guessed.push("날짜");
    rows.push({
      date: parsedDate || today(),
      pid: p ? p.id : "",
      prodText,
      qty, price,
      // 파일에 적힌 금액이 있으면 그대로 보존 (단가 역산 후 재곱하면 원 단위가 어긋남)
      srcAmount: amount || 0,
      guessed,
      party: String(get(isSale ? "channel" : "supplier") ?? "").trim(),
      memo: String(get("memo") ?? "").trim().slice(0, 100),
    });
  }
  if (!rows.length) return toast("읽을 수 있는 데이터 줄이 없습니다");
  if (rows.length > 300) return toast("한 번에 300줄까지만 올릴 수 있습니다. 파일을 나눠 주세요");
  const colNames = Object.entries(colMap)
    .map(([k, ci]) => `${XLS_LABEL[k] || k} ← "${String(wsRows[headIdx][ci]).trim()}"`);
  xlsDraft = { mode, rows, noDateCol: colMap.date === undefined, colNames,
               dateFailed: rows.filter(r => r.guessed.includes("날짜")).length };
  renderExcelPreview();
}

function xlsRowHtml(r, i, isSale) {
  return `
    <tr data-idx="${i}">
      <td><input type="checkbox" class="xr-chk" checked onchange="updateXlsSummary()"></td>
      <td style="white-space:nowrap"><span class="xr-st"></span>${r.guessed?.length
        ? `<div title="파일에 값이 없어 자동으로 채운 항목" style="font-size:11px;color:#d9480f">자동채움<br>${esc(r.guessed.join("·"))}</div>` : ""}</td>
      <td><input type="date" class="xr-date" value="${esc(r.date)}" style="width:130px" onchange="updateXlsSummary()"></td>
      <td>
        <select class="xr-prod" onchange="updateXlsSummary()">${productOptions(r.pid, isSale ? "" : "buy")}</select>
        <div style="font-size:11px;color:${r.pid ? "var(--text-sub)" : "#d9480f"};margin-top:2px">
          원본: ${esc(r.prodText) || "(품목 없음)"}</div>
      </td>
      <td><input type="number" class="xr-qty" min="1" value="${r.qty}" style="width:70px" oninput="updateXlsSummary()"></td>
      <td><input type="text" inputmode="numeric" class="xr-price comma" value="${fmt(r.price)}" style="width:100px" oninput="updateXlsSummary()"></td>
      <td class="num xr-amt" style="font-weight:700"></td>
      <td><input class="xr-party" value="${esc(r.party)}" placeholder="${isSale ? "채널" : "거래처"}" style="width:90px"
        list="${isSale ? "xls-channel-list" : "xls-supplier-list"}"></td>
      <td><input class="xr-memo" value="${esc(r.memo)}" maxlength="100" style="width:110px"></td>
    </tr>`;
}

function renderExcelPreview() {
  const d = xlsDraft;
  const isSale = d.mode === "sales";
  const unmatched = d.rows.filter(r => !r.pid).length;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal" style="max-width:980px;width:96vw">
        <h3>📎 엑셀 초안 확인 — ${isSale ? "매출" : "매입"} ${d.rows.length}줄</h3>
        <p style="font-size:13px;color:var(--text-sub);margin:4px 0 10px">
          엑셀 초안입니다. 확인 후 <b>등록</b>을 누르세요.
          ${unmatched ? `<br>⚠️ 품목을 못 찾은 줄이 <b>${unmatched}건</b> 있습니다 — 직접 선택하거나 체크를 해제해 주세요.` : ""}
          ${d.noDateCol ? `<br>ℹ️ 날짜 열이 없어 전부 오늘 날짜로 넣었습니다. 필요하면 줄마다 고쳐 주세요.` : ""}
          ${d.dateFailed && !d.noDateCol ? `<br>⚠️ 날짜를 읽지 못한 줄이 <b>${d.dateFailed}건</b> 있어 오늘 날짜로 채웠습니다 — 꼭 확인해 주세요.` : ""}</p>
        ${isSale ? "" : `<div class="form-grid" style="margin-bottom:8px">
          <div class="field"><label>입고처 (아래 전체에 적용)</label>
            <select id="xls-warehouse">
              <option value="자사창고">자사창고 — 우리 창고로 들어옴</option>
              <option value="쿠팡">쿠팡 (로켓그로스) — 공급처에서 바로 입고</option>
            </select></div>
        </div>`}
        ${d.colNames?.length ? `<details style="font-size:12px;color:var(--text-sub);margin-bottom:10px">
          <summary style="cursor:pointer">엑셀의 어느 열을 무엇으로 읽었는지 보기 (${d.colNames.length}개)</summary>
          <div style="padding:8px 0 0 6px">${d.colNames.map(esc).join(" · ")}</div>
          <div style="padding-top:4px">※ 잘못 읽었다면 취소하고, [양식↓] 버튼의 표준 양식으로 다시 만들어 주세요.</div>
        </details>` : ""}
        <div class="table-wrap" style="max-height:52vh;overflow:auto"><table>
          <thead><tr><th></th><th>상태</th><th>날짜</th><th style="min-width:200px">품목</th>
            <th class="num">수량</th><th class="num">단가${vatTag(isSale ? "sale" : "buy")}</th><th class="num">금액</th>
            <th>${isSale ? "채널" : "거래처"}</th><th>적요</th></tr></thead>
          <tbody id="xls-rows">${d.rows.map((r, i) => xlsRowHtml(r, i, isSale)).join("")}</tbody>
          <datalist id="xls-channel-list">${erpChannels.map(c => `<option value="${esc(c)}">`).join("")}</datalist>
          <datalist id="xls-supplier-list">${
            [...new Set([...erpSupplierList.filter(s => s.active !== false).map(s => s.name), ...erpSuppliers])]
              .filter(Boolean).map(n => `<option value="${esc(n)}">`).join("")}</datalist>
        </table></div>
        <div class="total-line" id="xls-summary"></div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-xls-go" onclick="confirmExcelImport()">등록</button>
        </div>
      </div>
    </div>`;
  updateXlsSummary();
}

function updateXlsSummary() {
  let valid = 0, warn = 0, total = 0;
  document.querySelectorAll("#xls-rows tr").forEach(tr => {
    const on = tr.querySelector(".xr-chk").checked;
    const pid = tr.querySelector(".xr-prod").value;
    const date = tr.querySelector(".xr-date").value;
    const qty = numOf(tr.querySelector(".xr-qty").value) || 0;
    const price = numOf(tr.querySelector(".xr-price").value) || 0;
    const amt = qty * price;
    tr.querySelector(".xr-amt").textContent = "₩" + fmt(amt);
    const st = tr.querySelector(".xr-st");
    if (!on) { st.textContent = "제외"; st.style.color = "var(--text-sub)"; tr.style.opacity = ".45"; return; }
    tr.style.opacity = "1";
    // 채널/거래처가 비면 수기 입력과 달리 조용히 통과해 수수료가 0으로 계산됨
    const party = tr.querySelector(".xr-party").value.trim();
    // 단가 0원은 매출·원가를 망가뜨리므로 반드시 확인시킴
    if (!pid || !date || qty <= 0 || price <= 0 || !party) { st.textContent = "⚠️ 확인"; st.style.color = "#d9480f"; warn++; }
    else { st.textContent = "✅"; st.style.color = ""; valid++; total += amt; }
  });
  const sum = document.getElementById("xls-summary");
  const btn = document.getElementById("btn-xls-go");
  if (!sum || !btn) return;
  sum.innerHTML = warn
    ? `⚠️ 확인 필요 <b style="color:#d9480f">${warn}건</b> — 품목·날짜·수량·단가·${xlsDraft?.mode === "sales" ? "채널" : "거래처"}을(를) 채우거나 체크를 해제해 주세요`
    : `등록 대상 <b>${valid}건</b> · 합계 <b>₩${fmt(total)}</b>`;
  btn.disabled = valid === 0 || warn > 0;
  btn.textContent = valid ? `${valid}건 등록` : "등록";
}

async function confirmExcelImport() {
  const isSale = xlsDraft.mode === "sales";
  const recs = [];
  document.querySelectorAll("#xls-rows tr").forEach(tr => {
    if (!tr.querySelector(".xr-chk").checked) return;
    const idx = Number(tr.dataset.idx);
    const src = xlsDraft.rows[idx];
    const pid = tr.querySelector(".xr-prod").value;
    const qty = numOf(tr.querySelector(".xr-qty").value) || 0;
    const price = numOf(tr.querySelector(".xr-price").value) || 0;
    const party = tr.querySelector(".xr-party").value.trim();
    // 파일에 적힌 금액을 그대로 쓴다 (단가를 역산해 다시 곱하면 원 단위가 어긋나고 할인가가 사라짐)
    const keepSrc = src && src.srcAmount > 0 && qty === src.qty && price === src.price;
    const base = {
      date: tr.querySelector(".xr-date").value, product_id: pid, qty,
      amount: keepSrc ? src.srcAmount : qty * price,
      memo: tr.querySelector(".xr-memo").value.trim(), created_by: me.name,
    };
    recs.push(isSale
      ? { ...base, unit_price: price, channel: party || "기타",
          unit_cost: effCostOf(pid) || null }
      : { ...base, unit_cost: price, supplier: party,
          warehouse: document.getElementById("xls-warehouse")?.value || "자사창고" });
  });
  if (!recs.length) return;

  // 같은 파일을 두 번 올리는 사고 방지 — 날짜+품목+수량+금액이 같은 기존 데이터와 대조
  const dates = [...new Set(recs.map(r => r.date))];
  const { data: exist } = await sb.from(isSale ? "sales" : "purchases")
    .select("date,product_id,qty,amount").in("date", dates);
  if (exist?.length) {
    const key = r => `${r.date}|${r.product_id}|${r.qty}|${r.amount}`;
    const existKeys = new Set(exist.map(key));
    const dup = recs.filter(r => existKeys.has(key(r)));
    if (dup.length && !confirm(
      `이미 등록된 것과 완전히 같은 내용이 ${dup.length}건 있습니다.\n`
      + `(같은 날짜·품목·수량·금액)\n\n`
      + `예시: ${dup.slice(0, 3).map(r => `${r.date} ${prodName(r.product_id)} ${r.qty}개`).join(", ")}\n\n`
      + `같은 파일을 두 번 올린 것이라면 [취소]를 누르세요.\n`
      + `실제로 같은 주문이 여러 건이면 [확인]을 눌러 계속하세요.`)) return;
  }

  if (isSale) {
    // 사입 상품 재고 초과 경고 (품목별 합산)
    const byPid = {};
    recs.forEach(r => { byPid[r.product_id] = (byPid[r.product_id] || 0) + r.qty; });
    const warns = Object.entries(byPid)
      .filter(([pid, q]) => tradeTypeOfId(pid) === "사입" && (erpStockCheckOf(pid) || q > (erpStock[pid]?.stock ?? 0)))
      .map(([pid, q]) => erpStockCheckOf(pid) ? `'${prodName(pid)}' 재고 확정 안 됨(${erpStockCheckOf(pid)}) - 재고가 충분한지 판단하지 못함`
        : `'${prodName(pid)}' 재고(${fmt(erpStock[pid]?.stock ?? 0)}) < 판매수량(${fmt(q)})`);
    if (warns.length && !confirm(warns.join("\n") + "\n\n재고보다 많거나 재고가 확정되지 않은 품목이 있어요. 그래도 등록할까요?")) return;
  }
  const btn = document.getElementById("btn-xls-go");
  btn.disabled = true;
  const { error } = await sb.from(isSale ? "sales" : "purchases").insert(recs);
  if (error) { btn.disabled = false; return toast("등록에 실패했습니다. 다시 시도해 주세요"); }
  const months = [...new Set(recs.map(r => r.date.slice(0, 7)))].sort();
  toast(months.length > 1
    ? `엑셀 ${recs.length}건 등록 (${months.join(", ")}) — 달을 바꿔 확인하세요`
    : `엑셀 ${recs.length}건이 등록되었습니다`);
  closeModal();
  xlsDraft = null;
  erpMonth = months[months.length - 1];   // 여러 달이면 가장 최근 달로
  route();
}

function downloadXlsTemplate(mode) {
  const isSale = mode === "sales";
  const vTag = isSale
    ? (vatCfg.salePriceIncludesVat ? "부가세포함" : "부가세별도")
    : (vatCfg.purchaseCostIncludesVat ? "부가세포함" : "부가세별도");
  const rows = isSale
    ? [["판매일", "채널", "상품명", "수량", `단가(${vTag})`, "적요(주문번호)"],
       [today(), "쿠팡 로켓그로스", "(상품명 또는 상품코드)", "3", "15000", "ORD-0001"]]
    : [["매입일", "거래처", "상품명", "수량", `단가(${vTag})`, "적요(발주번호)"],
       [today(), "(등록한 거래처명)", "(상품명 또는 상품코드)", "10", "8000", "PO-0001"]];
  const csv = "﻿" + rows.map(r => r.join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = isSale ? "매출_업로드양식.csv" : "매입_업로드양식.csv";
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------- 개선 요청 · 반복업무 신고 (→ 대표에게 알림) ----------
   반복업무 신고는 자동화 검토의 입력 데이터가 됩니다:
   AI가 주기적으로 [반복업무] 태그를 모아 "자주 하고 규칙이 명확한 일"부터 자동화를 제안합니다. */
function openFeedback() {
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>💬 대표에게 보내기</h3>
        <div style="display:flex;gap:14px;margin:8px 0 10px;font-size:13.5px">
          <label style="display:flex;align-items:center;gap:5px;cursor:pointer">
            <input type="radio" name="fb-kind" value="req" checked onchange="fbKindChange()"> 개선 요청·불편사항</label>
          <label style="display:flex;align-items:center;gap:5px;cursor:pointer">
            <input type="radio" name="fb-kind" value="manual" onchange="fbKindChange()"> 반복업무 신고</label>
        </div>
        <p id="fb-desc" style="font-size:13px;color:var(--text-sub);margin:4px 0 10px">
          불편한 점이나 원하는 기능을 적어 주세요. 대표에게 바로 전달됩니다.</p>
        <div id="fb-extra" class="hidden" style="display:flex;gap:10px;margin-bottom:10px">
          <div class="field" style="flex:1"><label>얼마나 자주?</label>
            <select id="fb-freq"><option>매일</option><option>매주</option><option>매월</option><option>가끔</option></select></div>
          <div class="field" style="flex:1"><label>1회 소요시간(분)</label>
            <input id="fb-mins" type="number" min="1" placeholder="예: 30"></div>
        </div>
        <textarea id="fb-text" rows="5" maxlength="500" placeholder="예) 매출 입력할 때 어제 날짜가 기본이면 좋겠어요"
          style="width:100%;border:1.5px solid var(--line);border-radius:9px;padding:10px;font:inherit;resize:vertical"></textarea>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-fb-send" onclick="sendFeedback()">보내기</button>
        </div>
      </div>
    </div>`;
  document.getElementById("fb-text").focus();
}

function fbKindChange() {
  const manual = document.querySelector('input[name="fb-kind"]:checked')?.value === "manual";
  document.getElementById("fb-extra").classList.toggle("hidden", !manual);
  document.getElementById("fb-desc").innerHTML = manual
    ? `<b>손으로 반복하는 일</b>을 알려주세요. AI가 자동화 방법을 찾아 없애 드립니다.`
    : `불편한 점이나 원하는 기능을 적어 주세요. 대표에게 바로 전달됩니다.`;
  document.getElementById("fb-text").placeholder = manual
    ? "예) 매주 월요일마다 쿠팡 정산 엑셀을 내려받아 순이익을 계산해요"
    : "예) 매출 입력할 때 어제 날짜가 기본이면 좋겠어요";
}

async function sendFeedback() {
  const text = document.getElementById("fb-text").value.trim();
  if (!text) return toast("내용을 입력해 주세요");
  const manual = document.querySelector('input[name="fb-kind"]:checked')?.value === "manual";
  // 최상위 직급(대표)에게 업무 지시 형태로 전달 → 기존 푸시 알림 그대로 활용
  // rank가 비어 있으면 자기 자신에게 보내지므로, 그 경우 결재권자를 우선 찾는다
  const top = USERS.reduce((a, b) => ((Number(b.rank) || 0) > (Number(a?.rank) || 0) ? b : a), null)
    || USERS.find(u => u.approver && u.id !== me.id) || me;
  const btn = document.getElementById("btn-fb-send");
  btn.disabled = true;
  const freq = manual ? document.getElementById("fb-freq").value : "";
  const mins = manual ? numOf(document.getElementById("fb-mins").value) : 0;
  const tag = manual ? "[반복업무]" : "[개선요청]";
  const meta = manual ? `주기: ${freq}${mins ? ` · 1회 약 ${mins}분` : ""}\n` : "";
  const { error } = await sb.from("tasks").insert({
    title: `${tag} ` + text.slice(0, 40) + (text.length > 40 ? "…" : ""),
    detail: meta + text + `\n\n— ${me.name}이(가) ${manual ? "신고한 손으로 하는 반복업무입니다. 자동화 검토 대상입니다." : "앱 사용 중 보낸 개선 요청입니다."}`,
    assignee_id: top.id,
    creator_id: me.id,
    due_date: null,
  });
  if (error) { btn.disabled = false; return toast("전송에 실패했습니다"); }
  toast(manual ? "반복업무를 신고했습니다 (자동화 검토 목록에 추가)" : "개선 요청을 보냈습니다 (알림 발송)");
  closeModal();
}

/* ---------- 내역 수정 / 삭제 / CSV ---------- */
function openErpEditModal(table, id) {
  const r = erpRowsCache.find(x => x.id === id);
  if (!r) return;
  const isSale = table === "sales";
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>${isSale ? "매출" : "매입"} 내역 수정</h3>
        <div class="form-grid">
          <div class="field"><label>${isSale ? "판매일" : "매입일"}</label><input id="e-date" type="date" value="${esc(r.date)}"></div>
          <div class="field"><label>${isSale ? "채널" : "거래처"}</label>
            ${isSale
              ? `<select id="e-party">${[...new Set([...erpChannels, r.channel, "기타"])].filter(Boolean).map(c => `<option ${c === r.channel ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>`
              : `<select id="e-party">${
                  [...new Set([...erpSupplierList.filter(s => s.active !== false).map(s => s.name), ...erpSuppliers, r.supplier])]
                    .filter(Boolean)
                    .map(n => `<option ${n === r.supplier ? "selected" : ""}>${esc(n)}</option>`).join("")}</select>`}</div>
          <div class="field full"><label>품목</label>${productPicker("e-prod", r.product_id, isSale ? "" : "buy")}</div>
          ${isSale ? "" : `<div class="field"><label>입고처</label>
            <select id="e-wh">
              <option value="자사창고" ${r.warehouse !== "쿠팡" ? "selected" : ""}>자사창고</option>
              <option value="쿠팡" ${r.warehouse === "쿠팡" ? "selected" : ""}>쿠팡 (로켓그로스 직송)</option>
            </select></div>`}
          <div class="field"><label>수량</label><input id="e-qty" type="number" min="1" value="${r.qty}"></div>
          <div class="field"><label>단가(원)${vatTag(isSale ? "sale" : "buy")}</label>
            <input id="e-price" type="text" inputmode="numeric" class="comma" value="${cfv(isSale ? r.unit_price : r.unit_cost)}"></div>
          <div class="field full"><label>적요</label><input id="e-memo" value="${esc(r.memo)}" maxlength="100"></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" onclick="saveErpEdit('${table}','${id}')">저장</button>
        </div>
      </div>
    </div>`;
}

async function saveErpEdit(table, id) {
  const isSale = table === "sales";
  const pid = pidOf(document.querySelector(".e-prod"));
  const qty = numOf(document.getElementById("e-qty").value) || 0;
  const price = numOf(document.getElementById("e-price").value) || 0;
  if (!pid) return toast("품목을 선택해 주세요");
  if (qty <= 0) return toast("수량은 1 이상이어야 합니다");
  const eDate = document.getElementById("e-date").value;
  // 날짜가 비면 그 내역이 모든 집계에서 사라지므로 반드시 막아야 함
  if (!eDate) return toast("날짜를 입력해 주세요");
  const patch = {
    date: eDate,
    product_id: pid, qty, amount: qty * price,
    memo: document.getElementById("e-memo").value.trim(),
  };
  const party = document.getElementById("e-party").value.trim();
  if (isSale) {
    patch.unit_price = price;
    patch.channel = party || "기타";
    // 품목을 바꾸면 원가 스냅샷도 새 품목 기준으로 갱신 (안 하면 이익 계산이 틀어짐)
    patch.unit_cost = effCostOf(pid) || null;
  } else {
    patch.unit_cost = price; patch.supplier = party;
    // 입고처가 틀리면 자사창고/쿠팡 재고가 서로 어긋나므로 수정할 수 있어야 함
    patch.warehouse = document.getElementById("e-wh")?.value || "자사창고";
  }
  const { data, error } = await sb.from(table).update(patch).eq("id", id).select("id");
  if (error) return toast("수정에 실패했습니다");
  if (!data?.length) return toast("수정할 내역을 찾지 못했습니다 (다른 사람이 이미 삭제했을 수 있습니다)");
  toast("수정되었습니다");
  closeModal();
  route();
}

// 삭제 대상 설명 (무엇을 지우는지 보여줘야 오클릭을 막을 수 있음)
function erpRowLabel(table, id) {
  // 테이블마다 데이터가 있는 캐시가 달라 전부 훑는다
  const row = [...erpRowsCache, ...erpCostsCache, ...profitAdsCache, ...erpTransfers].find(x => x.id === id);
  if (table === "cash_plans") {
    const p = cashPlans.find(x => x.id === id);
    if (!p) return "";
    return `\n\n${p.date} · ${p.kind} · ${p.title} · ₩${fmt(p.amount)}`
      + (p.repeat === "매월" ? "\n\n⚠️ '매월 반복' 계획입니다 — 이번 달뿐 아니라 반복 전체가 삭제됩니다." : "");
  }
  if (!row) return "";
  const who = row.channel || row.supplier || row.kind || "";
  const amt = row.amount != null ? ` · ₩${fmt(row.amount)}` : "";
  const nm = row.product_id ? ` · ${prodName(row.product_id)}` : "";
  const qty = row.qty != null && !row.amount ? ` · ${fmt(row.qty)}개` : "";
  return `\n\n${row.date} · ${who}${nm}${qty}${amt}`;
}

async function deleteErpRow(table, id) {
  const effect = table === "sales" ? "\n(매출을 지우면 재고와 공헌이익이 함께 바뀝니다)"
    : table === "purchases" ? "\n(매입을 지우면 재고가 줄어듭니다)" : "";
  if (!confirm(`이 내역을 삭제할까요?${erpRowLabel(table, id)}${effect}`)) return;
  const { data, error } = await sb.from(table).delete().eq("id", id).select("id");
  if (error) return toast("삭제에 실패했습니다");
  if (!data?.length) return toast("삭제할 내역을 찾지 못했습니다 (이미 삭제되었을 수 있습니다)");
  toast("삭제되었습니다");
  route();
}

/* 2026-09-11 매출 내역 CSV. 예전에는 exportErpCSV('sales')가 sales 주문 원장(주문별 행·로켓그로스
   주문 포함)을 그대로 내보내서, 판매통계 NET 기준으로 날짜·상품별 집계를 보여주는 화면과 달랐어요.
   이제는 viewSales 가 방금 그린 집계(salesCsvSnapshot.summary.entries)를 공통 직렬화 함수
   (SalesMonthlySummary.toCsv)로 그대로 옮깁니다 - 여기서 다시 조회하거나 계산하지 않아요.
   조회가 실패했거나 화면과 다른 달이면 빈 파일·이전 자료를 내려받지 않고 오류를 보여줘요. */
function salesCsvBlockReason(snap, month) {
  if (!snap || !snap.summary) return "매출 내역을 아직 불러오지 못했습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.";
  if (snap.month !== month) return `화면의 월(${snap.month})과 선택한 월(${month})이 다릅니다. 화면을 다시 불러온 뒤 시도해 주세요.`;
  if (snap.statisticsError) return `월 판매통계를 불러오지 못해 CSV를 만들지 않았습니다 (${snap.statisticsError.message || snap.statisticsError}).`;
  if (snap.adjustmentError) return `판매자배송 취소·반품을 불러오지 못해 CSV를 만들지 않았습니다 (${snap.adjustmentError.message || snap.adjustmentError}).`;
  if (!snap.summary.has_rg_statistics) return "이 달의 로켓그로스 판매통계가 아직 없어 CSV를 만들지 않았습니다.";
  return null;
}

function exportMonthlySalesCSV() {
  const snap = salesCsvSnapshot;
  const blocked = salesCsvBlockReason(snap, erpMonth);
  if (blocked) { alert(blocked); return null; }
  const csv = SalesMonthlySummary.toCsv(snap.summary, {
    productCode: id => (erpProducts.find(p => p.id === id) || {}).code || "",
  });
  const stamp = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
    .format(new Date()).replace(/[-: ]/g, "").replace(/^(\d{8})(\d{6})$/, "$1-$2");
  const filename = `리버스_매출내역_${snap.month}_${stamp}.csv`;
  downloadFile(csv, filename, "text/csv");
  return { filename, rows: snap.summary.entries.length, loadedAt: snap.loadedAt };
}

function exportErpCSV(table) {
  if (table === "sales") return exportMonthlySalesCSV();   // 매출은 주문 원장이 아니라 화면 집계로
  const isSale = table === "sales";
  const head = isSale
    ? ["판매일", "품목", "채널", "수량", "단가", "금액", "적요", "입력자"]
    : ["매입일", "품목", "거래처", "수량", "단가", "금액", "적요", "입력자"];
  const rows = erpRowsCache.map(r => [
    r.date, prodName(r.product_id), isSale ? r.channel : r.supplier,
    r.qty, isSale ? r.unit_price : r.unit_cost, r.amount, r.memo, r.created_by]);
  const csv = "﻿" + [head, ...rows]
    .map(r => r.map(c => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
  downloadFile(csv, `리버스_${isSale ? "매출" : "매입"}_${erpMonth}.csv`, "text/csv");
}

/* ---------- 재고 · 발주 · 입고 통합 화면(#/stockflow) ---------- */
// 2026-09-04: 기존 4개 화면(재고현황/발주추천/입고계획/쿠팡입고)을 상위
// 메뉴 하나로 묶었어요. 각 탭은 #/stockflow/<tab>으로 기존 라우터가 그대로
// 처리(hash를 '/'로 split해서 param을 넘겨주는 기존 route() 로직 재사용 -
// 새 라우팅 코드를 만들지 않음). 옛 라우트(#/inventory, #/purchasereco,
// #/shipmentplans, #/rginbound)는 전혀 손대지 않아서 그대로 계속 동작해요.
//
// stockFlowCache: purchase_recommendations는 1번(재고현황)과 2번(발주추천)
// 탭이 같은 데이터를 쓰므로, 탭을 오갈 때마다 다시 조회하지 않도록 세션 내
// 한 번만 조회해서 재사용해요("새로고침" 버튼을 누르면 캐시를 비우고 다시
// 조회). 3번(입고계획)/4번(쿠팡입고) 탭은 서로 다른 테이블을 조회하므로
// 공유 캐시 대상이 아니지만, 마찬가지로 한 번 조회한 뒤 탭을 오가도 재조회하지
// 않도록 탭별로 결과를 캐시해요.
let stockFlowCache = { purchaseReco: null, erpBase: null, rgData: null, poInfo: null };
// 2026-09-08 [PHASE 9 STEP 2] "새로고침" 버튼을 눌러서 들어온 다음 1번의
// getStockFlowPurchaseReco() 호출만 force_refresh=true로 보내기 위한 1회성
// 플래그(stockFlowRefresh()가 켜고, 여기서 소비하자마자 끔) - route() 호출
// 체인 전체에 파라미터를 새로 안 뚫고 기존 방식(캐시 null로 비움)과 동일하게
// 최소 변경으로 연결.
let _stockFlowForceRefreshNext = false;

async function getStockFlowPurchaseReco() {
  if (!stockFlowCache.purchaseReco) {
    const forceRefresh = _stockFlowForceRefreshNext;
    _stockFlowForceRefreshNext = false;
    const res = await sb.from("purchase_recommendations").select("*");
    // 2026-09-07 [live_stock ERP 화면 배선, 사용자 명시] 활성 상품만(비활성/
    // 제외 상품까지 live 조회하는 건 불필요한 API 호출) vendor_item_id를 모아
    // taltal-server에 실시간 재고를 물어보고, 성공한 만큼만 행에 merge해요.
    // 조회 자체가 실패해도(로그인 세션 없음/네트워크/timeout) 이 함수는 계속
    // 정상적으로 res를 반환해요(사용자 명시 "화면이 절대 안 죽음") - 그냥
    // 모든 행이 기존 스냅샷 기준으로 남을 뿐이에요.
    if (!res.error && res.data) {
      const activeVids = res.data.filter(r => r.is_active !== false).map(r => r.vendor_item_id).filter(Boolean);
      const liveResult = await fetchLiveStockMap(activeVids, forceRefresh);
      mergeLiveStockIntoRows(res.data, liveResult);
    }
    stockFlowCache.purchaseReco = res;
  }
  return stockFlowCache.purchaseReco;
}
async function getStockFlowRgData() {
  if (!stockFlowCache.rgData) {
    stockFlowCache.rgData = await Promise.all([
      sb.from("inbound_plans").select("*").order("created_at", { ascending: false }),
      sb.from("inbound_plan_items").select("*"),
    ]);
  }
  return stockFlowCache.rgData;
}
// 2026-09-07 [재고현황/발주추천 통합 표시, 사용자 명시] 재고현황(1번 탭)과
// 발주추천(2번 탭)이 "이미 진행 중인 발주(PO)" 정보를 같은 기준으로 봐야
// 그레이/블랙 판정이 두 화면에서 어긋나지 않아요 - purchaseReco와 동일하게
// 세션 내 1번만 조회해서 공유(새로고침 버튼으로 같이 무효화).
async function getStockFlowPoInfo() {
  if (!stockFlowCache.poInfo) {
    stockFlowCache.poInfo = await loadPoInfoByVid();
  }
  return stockFlowCache.poInfo;
}
function stockFlowRefresh() {
  stockFlowCache = { purchaseReco: null, erpBase: null, rgData: null, poInfo: null };
  _stockFlowForceRefreshNext = true; // 다음 getStockFlowPurchaseReco() 호출만 서버 캐시도 강제로 우회
  inventoryDecisionsCache = null; // 통합 판단 엔진 결과도 같이 비움(재고·발주 탭이 다시 fetch함)
  _inventoryProductIndex = null;  // 2026-09-13 상품 칸 ERP 코드·이름도 다시 읽기
  _inventoryDecisionsForceRefreshNext = true; // 2026-09-08 [성능개선 3A] 다음 fetchInventoryDecisions()만 서버 RG live 캐시도 강제로 우회
  route();
}

// =============================================================================
// 2026-09-08 [재고·발주 판단 엔진 통일, 사용자 명시] "재고현황"과 "발주추천"
// 두 대형 표를 프론트가 각자 계산하지 않고, GCP taltal-server의 단일
// /api/inventory/decisions(inventory_decision.compute_all_inventory_decisions())
// 결과 하나만 표시한다. 화면(이 탭/향후 대시보드 경고 등)이 재계산하면 다시
// "화면마다 다른 숫자" 문제로 돌아가므로, 이 fetch 결과를 그대로만 씀.
// =============================================================================
const INVENTORY_DECISION_META = {
  ORDER_NOW: { label: "🔴 지금 발주", chip: "rejected" },
  ORDER_SOON: { label: "🟠 곧 발주", chip: "progress" },
  AWAITING_INBOUND: { label: "🔵 입고대기", chip: "mine" },
  OK: { label: "🟢 정상", chip: "approved" },
  DATA_CHECK: { label: "⚠️ 데이터확인", chip: "waiting" },
  // 2026-09-13 승인 권한자가 발주·물류 정보 화면에서 등록한 재입고 제외 SKU - 추천·자동 발주·입고 초안 대상 아님
  RESTOCK_EXCLUDED: { label: "⛔ 재입고 제외", chip: "excluded" },
};
const INVENTORY_DECISION_FETCH_TIMEOUT_MS = 95000; // 서버 timeout(90초)보다 살짝 여유

// 2026-09-08 [재고·발주 성능개선 3A, 사용자 명시] forceRefresh=true일 때만 서버에
// RG live 재고를 강제로 다시 조회하게 함(?force_refresh=true) - 평소 화면 진입은
// 서버의 5분 캐시를 그대로 써서 훨씬 빠름. [새로고침] 버튼을 눌렀을 때만 true로 호출.
async function fetchInventoryDecisions(forceRefresh = false) {
  const { data: { session } } = await sb.auth.getSession().catch(() => ({ data: {} }));
  const jwt = session?.access_token;
  if (!jwt) return { ok: false, error: "로그인 세션이 없어요." };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INVENTORY_DECISION_FETCH_TIMEOUT_MS);
  try {
    const url = `${LIVE_STOCK_API_BASE}/api/inventory/decisions${forceRefresh ? "?force_refresh=true" : ""}`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${jwt}` }, signal: controller.signal,
    });
    const body = await resp.json().catch(() => null);
    if (!resp.ok) return { ok: false, error: body?.detail || body?.error || `HTTP ${resp.status}` };
    return { ok: true, decisions: body.decisions || [], summary: body.summary || {}, display: body.display || null, calculatedAt: body.calculated_at,
             cacheUpdatedAt: body.cache_updated_at || null, refreshError: body.refresh_error || null };
  } catch (e) {
    return { ok: false, error: e.name === "AbortError" ? "계산 시간 초과(약 95초) - 다시 시도해 주세요." : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

let inventoryDecisionsCache = null; // fetch 결과 원본 - 상세 패널이 재조회 없이 여기서 찾아 씀
let inventoryDecisionFilter = null; // 요약 칩 클릭 필터(5단계 중 하나 또는 null=전체)
// 2026-09-12 VAT 확인 대기 - 서버 판단에 procurement_vat_status 가 있으면 그걸, 없으면 화면이 직접 읽은 값(js/procurement_input.js)
let inventoryVatStatus = {};
const invVatOf = d => d.procurement_vat_status
  ? { status: d.procurement_vat_status, reason: d.procurement_vat_reason || "" }
  : inventoryVatStatus[d.product_id];
// 2026-09-08 [재고·발주 성능개선 3A, 사용자 명시] stockFlowRefresh()가 켜고, 다음
// viewInventoryDecisions() 진입이 소비하자마자 끔(1회성) - [새로고침] 버튼을 눌렀을
// 때만 서버에 강제 재조회를 요청하기 위한 플래그.
let _inventoryDecisionsForceRefreshNext = false;

// 2026-09-08 [아가드 shared inventory 정합성, 사용자 명시] 이 옵션이 세트 관계라면
// "세트", 아니면 "개" - 표/상세 여러 곳에서 재사용.
function inventoryStockUnit(d) {
  return d.shared_inventory?.role === "child" ? "세트" : "개";
}

// 2026-09-08 [아가드 shared inventory 정합성, 사용자 명시 핵심 원칙] live_stock이
// 없으면(base 자신이든, base를 그대로 따르는 child든) "확인 불가"를 정직하게 보여줌 -
// BigQuery snapshot(base.snapshot_stock 또는 child의 shared_inventory.
// snapshot_available_sets)은 삭제하지 않고 참고용으로만 같이 보여줌("실시간 재고
// 확인 불가 · 최근 스냅샷 N개" 형태) - 이 스냅샷 숫자를 live_stock인 것처럼 굵게/
// 확정된 값으로 보여주면 안 됨(그래서 항상 "확인 불가"를 먼저 말하고 참고용임을 명시).
function inventorySnapshotRef(d) {
  const isChild = d.shared_inventory?.role === "child";
  return isChild ? d.shared_inventory?.snapshot_available_sets : d.snapshot_stock;
}

function inventoryStockText(d) {
  const unit = inventoryStockUnit(d);
  // 2026-09-14 반품 재판매 공유재고(서버 스위치가 켜졌을 때만 필드가 옴): "288개 (정상 286 + 반품 2)"
  const resale = typeof ResaleReturn !== "undefined" ? ResaleReturn.stockSuffix(d) : "";
  if (d.live_stock != null) return `${fmt(d.live_stock)}${unit}${resale}`;
  const snapshot = inventorySnapshotRef(d);
  if (snapshot != null) return `확인 불가 · 스냅샷 ${fmt(snapshot)}${unit}`;
  return "-";
}

function inventoryStockDetailText(d) {
  const unit = inventoryStockUnit(d);
  if (d.live_stock != null) return `${fmt(d.live_stock)}${unit}`;
  const snapshot = inventorySnapshotRef(d);
  if (snapshot != null) return `실시간 재고 확인 불가 · 최근 스냅샷 ${fmt(snapshot)}${unit}`;
  return "실시간 재고 확인 불가";
}

// 2026-09-08 [DATA_CHECK UX 정확한 원인 구분, 사용자 명시] 서버가 이미 reason_code
// 기준으로 결정해준 decision_check_label을 그대로 씀(프론트가 다시 분기 안 함) -
// DATA_CHECK가 아니면 기존 INVENTORY_DECISION_META 라벨 그대로.
function inventoryDecisionLabel(d) {
  if (d.decision === "DATA_CHECK" && d.decision_check_label) return d.decision_check_label;
  return (INVENTORY_DECISION_META[d.decision] || { label: d.decision }).label;
}

// 상품 마스터에는 브랜드 칸이 없으므로 쿠팡 상품명의 첫 단어를 사용해
// 재고·발주 목록을 묶어요. "아가드X돗투돗"처럼 협업 브랜드는 앞 브랜드로 묶습니다.
function inventoryBrandName(d) {
  const first = String(d.product_name || "").trim().split(/\s+/)[0] || "";
  return first.split(/[X×]/)[0] || first;
}

function sortInventoryDecisionsByBrand(decisions, productIndex) {
  const collator = new Intl.Collator("ko-KR", { numeric: true, sensitivity: "base" });
  const displayName = d => {
    const p = productIndex[d.product_id];
    return p ? ErpUi.displayName(p.code, p.name) : (d.product_name || d.vendor_item_id || "");
  };
  return [...decisions].sort((a, b) =>
    collator.compare(inventoryBrandName(a), inventoryBrandName(b))
    || collator.compare(displayName(a), displayName(b))
    || collator.compare(a.option_name || "", b.option_name || "")
    || collator.compare(String(a.vendor_item_id || ""), String(b.vendor_item_id || "")));
}

function inventoryOutlookText(d) {
  if (d.decision === "RESTOCK_EXCLUDED") return "재입고 안 함";
  // 2026-09-14 반품 재판매 SKU 행 - 자기 재고가 0 이어도 판단은 공유재고 기준(기준 SKU 를 따름)
  if (d.resale_pool && d.resale_pool.role === "resale") {
    if (d.decision === "DATA_CHECK") return "확인 필요";
    return d.days_of_stock_now != null ? `공유재고 약 ${d.days_of_stock_now}일` : "기준 SKU 따름";
  }
  if (d.decision === "DATA_CHECK") return "확인 필요";
  if ((d.live_stock ?? 0) <= 0) return d.incoming_qty ? "품절 · 입고대기" : "품절";
  if (d.days_of_stock_now != null) return `약 ${d.days_of_stock_now}일`;
  return "-";
}

// 2026-09-18 [Codex 실측 지적 - 발판 480(그레이320/블랙160) 신청, 240 입고·240 미입고, 기대일
// 09-17 경과] wing_direct_review_qty/refs 는 이미 캐시에 있는데(compute_inventory_decision_for_row
// 참고) 목록 어디에도 안 보여서 - incoming_qty 는 검토 중인 WING 물량을 절대 안 셈(merge_with_po
// 참고 - 겹침·기대일 경과는 자동 반영 금지가 맞음), 그래서 예전엔 이 상품 목록 줄이 그냥 "-"만
// 보여서 "왜 입고예정이 안 떠?"가 됐다. 목록에서도(모달을 안 열어도) 최소한 "확인이 필요한 WING
// 물량이 있다"는 것만은 바로 보이게 한다 - 자동 반영은 여전히 안 함(표시만 추가). 이 판정 로직
// 자체는 inventoryIncomingText() 안에 inline 돼 있음(fixtures_inventory_decision_ui.mjs 가 그
// 함수 하나만 정규식으로 추출해 독립 실행하므로, 바깥 헬퍼를 참조하면 추출 실행에서 깨짐).

// data_quality_flags 는 그동안 원시 코드 그대로("WING_DIRECT_PO_OVERLAP_REVIEW" 등)만 나열됐다 -
// 사람이 읽을 문구로 바꾼다(모르는 코드는 원래 코드를 그대로 보여줘서 정보 손실 없음).
const DATA_QUALITY_FLAG_LABEL = {
  WING_DIRECT_PO_OVERLAP_REVIEW: "WING 직접입고가 최근 발주서와 겹칠 수 있어 자동 반영 보류(겹침 검토 필요)",
  WING_DIRECT_LONG_DELAYED_REVIEW: "WING 직접입고 기대일이 지났는데 아직 미입고 - 실제 출고·취소 여부 확인 필요",
  WING_DIRECT_STALE_RESUBMIT_REVIEW: "같은 상품에 오래된 WING 건과 새 WING 건이 함께 있어 재신청인지 확인 필요",
  WING_DIRECT_DUPLICATE_OR_MISSING_KEY: "WING 직접입고 원본 데이터에 중복/누락된 키가 있어 확인 필요",
  WING_DIRECT_STATUS_UNKNOWN: "WING 직접입고 상태값을 알 수 없어 확인 필요",
  WING_DIRECT_SOURCE_UNTRUSTED: "WING 직접입고 원본이 오래됐거나 신뢰할 수 없어 확인 필요(재수집 필요)",
  WING_DIRECT_DATE_MISSING: "WING 직접입고 기대일 정보가 없어 확인 필요",
};
function dataQualityFlagLabel(code) {
  if (DATA_QUALITY_FLAG_LABEL[code]) return DATA_QUALITY_FLAG_LABEL[code];
  if (String(code || "").startsWith("WING_DIRECT_QUERY_FAILED")) return `WING 직접입고 원본 조회 실패(${code})`;
  // 2026-09-18 [Codex 지적 - 최신 main 통합 대비] origin/main 은 이미 ErpUi.reasonText(f) 로
  // data_quality_flags 를 사람이 읽을 문구로 바꾸고 있다(이 로컬 브랜치와는 독립적으로 생김) - 이
  // 함수는 새로 생긴 WING_DIRECT_* 코드만 책임지고, 그 밖의 코드는(이 함수가 모르는 코드) 있으면
  // ErpUi.reasonText 로 넘겨서 두 표시 방식이 최신 main 위에서 충돌 없이 공존하게 한다.
  if (typeof ErpUi !== "undefined" && typeof ErpUi.reasonText === "function") return ErpUi.reasonText(code);
  return code;
}

function inventoryIncomingText(d) {
  if (!d.incoming_qty) {
    // 2026-09-18 [Codex 지적 - fixtures_inventory_decision_ui.mjs 는 이 함수 하나만 소스에서 정규식
    // 추출해 eval 로 독립 실행한다(파일 맨 위 주석 참고 - "미러 아님, 배포 코드와 절대 안 어긋남"이
    // 목적) - 그래서 바깥의 isWingDirectReviewFlag/WING_DIRECT_REVIEW_FLAG_PREFIXES 를 참조하면 그
    // 추출 실행에서 ReferenceError 가 난다(실제로 재현됨 - 기존 테스트 케이스들이 이 분기를 안 태워서
    // 그동안 안 잡혔을 뿐). 이 함수 자신 안에 그대로 inline 해서 어떤 추출 방식으로도 안전하게 만든다.
    // 2026-09-18 [Codex PM 교차검증 지적, 운영 실측: 그레이 review_qty=1360(과거 신청 여러 건 누적)
    // + 블랙 240(최신 shipment 요청480/수령240/미입고240)] "⚠️ WING 1,360 확인 필요" 문구가 이
    // 합계를 실제 입고예정 수량이나 물리적 미입고 수량으로 오해하게 만들 위험이 있었다 - 여러 건이
    // 누적된 합계일 뿐이고(신청ID별로 중복·재신청이 섞여 있을 수 있음), 이 함수 자체의 주석에도
    // 이미 "자동 반영은 여전히 안 함(표시만 추가)"라고 적혀 있었지만 정작 눈에 보이는 문구는 그
    // 구분을 못 전달했다. "미입고 기록"(집계일 뿐 확정 수량 아님) + "중복 확인"(왜 보류됐는지)으로
    // 바꿔 오해를 줄인다 - 신청ID별 정확한 수량은 이 요약이 아니라 상세 표(loadInvWingDirectSection,
    // WING 입고ID 단위)에서 그대로 유지되므로 여기서는 손대지 않는다.
    const reviewQty = Number(d.wing_direct_review_qty || 0);
    const wingReviewPrefixes = ["WING_DIRECT_PO_OVERLAP_REVIEW", "WING_DIRECT_LONG_DELAYED_REVIEW", "WING_DIRECT_STALE_RESUBMIT_REVIEW"];
    const hasWingReviewFlag = (d.data_quality_flags || []).some(f => wingReviewPrefixes.some(p => String(f || "").startsWith(p)));
    if (reviewQty > 0 && hasWingReviewFlag)
      return `<span style="color:var(--amber)" title="WING 에는 신청돼 있지만 겹침·기대일 경과 등으로 자동 반영을 보류함(신청ID별 여러 건 합계 - 실제 입고예정·미입고 확정 수량 아님) - 상세에서 신청ID별 수량·사유 확인">⚠️ WING 미입고 기록 ${fmt(reviewQty)}개 · 중복 확인</span>`;
    return "-";
  }
  const dateShort = d.incoming_date ? d.incoming_date.slice(5).replace("-", "/") : null;
  // 2026-09-08 [DATA_CHECK UX 정확한 원인 구분, 사용자 명시] "입고예정일이 지났는데
  // 아직 미입고"인 이 케이스만 별도 경고 문구("+200EA · 09/01 예정일 경과") - 다른
  // DATA_CHECK 사유는 이 표현을 안 씀(일괄 전환 금지).
  if (d.decision_reason_code === "PO_OVERDUE" && dateShort) {
    return `⚠️ +${fmt(d.incoming_qty)}${inventoryStockUnit(d) === "세트" ? "세트" : "EA"} · ${dateShort} 예정일 경과`;
  }
  if (dateShort) return `+${fmt(d.incoming_qty)} · ${dateShort}`;
  return `+${fmt(d.incoming_qty)} · 날짜 확인필요`;
}

// 2026-09-08 [공유재고(세트상품) 정합성, 사용자 명시] 아가드 1/2/3개처럼 같은
// 물리재고를 나눠 쓰는 옵션이 "처음 보는 사람에게도" 명확히 보이도록 - child는
// 별도 0개 재고 때문에 헷갈리지 않게, base는 "여기가 실제 재고 기준"임을 표시.
function inventorySharedInventoryBadge(d) {
  const s = d.shared_inventory;
  if (!s) return "";
  if (s.role === "child") {
    return `<br><span class="chip waiting" style="margin-top:4px;display:inline-block">🔗 ${esc(s.base_product_name || "기준 상품")}과 재고 공유(1개→${s.set_qty}개 소모)</span>`;
  }
  return `<br><span class="chip approved" style="margin-top:4px;display:inline-block">📦 공유재고 기준상품(다른 구성이 이 재고를 나눠 씀)</span>`;
}

async function viewInventoryDecisions() {
  const won = value => `₩${fmt(Math.round(Number(value) || 0))}`;
  // 원장↔실재고 차이 카드는 원장 재고(erpStock)가 있어야 하는데 이 화면은 그동안 안 불러왔어요.
  // 아래 판단 조회와 나란히 돌려서 기다리는 시간을 더하지 않습니다. 실패하면 카드만 빠지고 화면은 그대로.
  const erpBaseReady = loadErpBase().catch(e => { console.warn("[재고 차이] 원장 재고를 읽지 못했어요:", e); return null; });
  if (!inventoryDecisionsCache) {
    const forceRefresh = _inventoryDecisionsForceRefreshNext;
    _inventoryDecisionsForceRefreshNext = false;
    inventoryDecisionsCache = await fetchInventoryDecisions(forceRefresh);
  }
  const result = inventoryDecisionsCache;
  // 원장↔실재고 차이 카드가 쓰는 실재고 맵. 위에서 캐시를 이미 채웠으니 여기선 바로 끝나요(추가 요청 없음).
  await loadErpLiveStock();
  await erpBaseReady;
  const cacheHealthHtml = await inventoryCacheHealthHtml(result);
  if (!result.ok) {
    return `<div class="card">
      <div class="card-head"><h2>재고 · 발주</h2></div>
      <p role="alert">${ErpUi.badge("error", { text: "재고·발주 판단을 불러오지 못했어요", reason: result.error })}</p>
      <p class="erp-help">마지막 판단 결과를 지어내지 않아요. 잠시 뒤 다시 시도해 주세요.</p>
      <button class="btn sm secondary" onclick="stockFlowRefresh()">🔄 다시 시도</button>
    </div>`;
  }
  inventoryVatStatus = await ProcurementInput.fetchVatStatus(sb, result.decisions.map(d => d.product_id));
  // 2026-09-24 공유재고(1개·2개 세트·3개 세트)는 서버 display 기준 대표 1줄 · 요약 숫자도 묶음 기준(서버가 계산).
  // display 가 없거나 못 쓰면 예전처럼 SKU 마다 한 줄(InventoryDisplay.entries 가 null).
  const groupEntries = globalThis.InventoryDisplay ? InventoryDisplay.entries(result.decisions, result.display) : null;
  const entryByDecision = new Map((groupEntries || []).map(e => [e.d, e]));
  const listDecisions = groupEntries ? groupEntries.map(e => e.d) : result.decisions;
  const grouped = groupEntries ? InventoryDisplay.counts(result, groupEntries) : { summary: result.summary, blocked: null };
  const counts = { ORDER_NOW: 0, ORDER_SOON: 0, AWAITING_INBOUND: 0, OK: 0, DATA_CHECK: 0, RESTOCK_EXCLUDED: 0, ...grouped.summary };
  const filtered = inventoryDecisionFilter
    ? listDecisions.filter(d => d.decision === inventoryDecisionFilter)
    : listDecisions;
  // 2026-09-13 [ERP UI 정리] 위쪽 핵심 요약(누르면 그 상태만) · 재고 상태와 자동화 상태 분리 · 구역(재고/입고/상태/추천) ·
  // 상품 열 고정 · 720px 이하 카드. 숫자·판정은 서버 값 그대로(화면이 다시 계산하지 않음).
  const prodIndex = await loadInventoryProductIndex();
  const inventoryValue = await loadInventoryValueBreakdown();
  const valueByProduct = new Map(((inventoryValue && inventoryValue.items) || []).map(x => [String(x.product_id), x]));
  const sorted = sortInventoryDecisionsByBrand(filtered, prodIndex);
  const filterClick = key => `inventoryDecisionFilter = (inventoryDecisionFilter === '${key}' ? null : '${key}'); route()`;
  // 2026-09-28 [대표 지시] 의도적 보류(계절·입고 미정)는 '자동화 막힘'과 분리해서 센다 - 실제 조치 필요만 '자동화 막힘'.
  const blockedSplit = InventoryDisplay.blockedSplit(listDecisions, grouped.blocked);
  const heldCount = blockedSplit.held;
  const blockedCount = blockedSplit.actionable;
  const vatCount = listDecisions.filter(d => d.recommended_order_qty_ea && ProcurementInput.vatNeedsAck((invVatOf(d) || {}).status)).length;
  const summaryHtml = ErpUi.summaryHtml([
    ...Object.keys(INVENTORY_DECISION_META).filter(key => key !== "RESTOCK_EXCLUDED" || counts[key]).map(key => ({
      label: { ORDER_NOW: "지금 발주", ORDER_SOON: "곧 발주", AWAITING_INBOUND: "입고대기", OK: "정상", DATA_CHECK: "확인 필요", RESTOCK_EXCLUDED: "재입고 제외" }[key],
      value: counts[key] ?? 0, kind: ErpUi.DECISION_KIND[key], active: inventoryDecisionFilter === key, onclick: filterClick(key),
      title: "누르면 이 상태만 보여요(다시 누르면 전체)" })),
    { label: "보류", value: heldCount, kind: "hold", sub: "계절·입고 미정 - 의도적 보류", hidden: !heldCount,
      title: "사람이 계절 보류·입고 미정으로 정해 자동화에서 뺀 상품이에요 - 지금 조치할 필요는 없어요" },
    { label: "자동화 막힘", value: blockedCount, kind: "logistics", sub: "발주정보·물류정보 등 조치 필요", hidden: !blockedCount,
      title: "재고 판단과 별개로 정식 추천·자동 발주·WING 초안이 막힌 상품(의도적 보류는 제외한 실제 조치 필요분)" },
    { label: "VAT 미확인 추천", value: vatCount, kind: "check", sub: "참고용 · 자동 발주안 제외", hidden: !vatCount },
  ], { label: "재고 판단 요약" });

  const rowsHtml = sorted.map(d => {
    const stockText = inventoryStockText(d);
    const velocityText = inventoryVelocityText(d);
    const recoText = d.recommended_order_qty_ea ? `${fmt(d.recommended_order_qty_ea)}개${ProcurementInput.vatChipHtml(invVatOf(d))}`
      : inventoryReferenceShortageHtml(d);
    const p = prodIndex[d.product_id] || null;
    const money = valueByProduct.get(String(d.product_id || ""));
    const unitCostText = money && money.unit_cost != null ? won(money.unit_cost) : "확인 필요";
    const stockValueText = money && money.value != null ? won(money.value) : "확인 필요";
    const incomingValueText = money && money.incoming_qty && money.unit_cost != null
      ? `<div class="erp-sub">예정금액 ${won(Number(money.incoming_qty) * Number(money.unit_cost))}</div>` : "";
    const s = d.shared_inventory;
    const rel = s ? (s.role === "child" ? { role: "child", parentName: s.base_product_name, setQty: s.set_qty } : { role: "base" }) : null;
    const listing = [d.product_name, d.option_name].filter(Boolean).join(" · ");
    const skus = d.vendor_item_id ? [d.vendor_item_id] : [];
    const open = `openInventoryDecisionDetail('${esc(d.product_id || "")}','${esc(d.vendor_item_id || "")}')`;
    const membersLine = globalThis.InventoryDisplay ? InventoryDisplay.membersLineHtml(entryByDecision.get(d)) : "";
    const detailBtn = `${membersLine}<div class="erp-inline-act"><button type="button" class="erp-linkbtn" onclick="event.stopPropagation();${open}">상세 보기 ›</button></div>`;
    const nameCell = p
      ? ErpUi.nameCellHtml({ code: p.code, name: p.name, option: d.option_name, skus, extra: ErpUi.relationHtml(rel) + detailBtn,
          title: `쿠팡 상품: ${listing}${ErpUi.displayName(p.code, p.name) !== p.name ? ` · DB 상품명: ${p.name}` : ""}` })
      : ErpUi.nameCellHtml({ name: d.product_name || d.vendor_item_id, option: d.option_name, skus,
          extra: `<span class="erp-sub">ERP 상품 연결 없음(쿠팡 SKU 만)</span>${ErpUi.relationHtml(rel)}${detailBtn}` });
    return `
      <tr data-clickable onclick="${open}">
        <td class="erp-sticky erp-card-head">${nameCell}</td>
        <td class="num erp-sep" data-label="현재재고">${esc(stockText)}</td>
        <td class="num" data-label="개당 원가">${esc(unitCostText)}</td>
        <td class="num" data-label="현재 재고금액">${esc(stockValueText)}</td>
        <td class="num" data-label="판매속도(30일)">${velocityText}</td>
        <td class="erp-nowrap" data-label="재고전망">${esc(inventoryOutlookText(d))}</td>
        <td class="erp-sep erp-incoming" data-label="입고예정">${inventoryIncomingText(d)}${incomingValueText}</td>
        <td class="erp-sep erp-status" data-label="재고 상태">${ErpUi.decisionBadge(d)}</td>
        <td class="erp-status" data-label="자동화 상태">${ErpUi.automationBadge(d)}</td>
        <td class="num erp-sep erp-reco" data-label="추천발주"><div>${recoText}</div></td>
      </tr>`;
  }).join("");

  const inventoryMoneySummary = inventoryValue && inventoryValue.total != null ? `
    <div class="inventory-money-summary" aria-label="재고금액 합계">
      <div><span>현재 재고금액</span><b>${won(inventoryValue.total)}</b></div>
      <div><span>입고 예정금액</span><b>${won(inventoryValue.incoming_value || 0)}</b></div>
      <div><span>입고 후 예상금액</span><b>${won(Number(inventoryValue.total) + Number(inventoryValue.incoming_value || 0))}</b></div>
      <small>원가·부가세 제외 · 대시보드와 같은 계산${inventoryValue.complete === false ? " · 일부 원가/수량 확인 필요" : ""}</small>
    </div>` : `<p class="erp-help">재고금액 확인 필요${inventoryValue && inventoryValue.error ? ` · ${esc(inventoryValue.error)}` : ""}</p>`;

  const gapRows = coupangStockGaps({ stock: erpStock, live: erpLiveStockByProduct, products: erpProducts, stockCheck: erpStockCheck });
  const gapHtml = !gapRows.length ? "" : `
    <div class="card" style="border:1.5px solid var(--amber);margin-top:12px;padding:12px">
      <b style="font-size:14px">⚠️ 원장과 쿠팡 실재고가 안 맞아요 — ${fmt(gapRows.length)}종</b>
      <p style="font-size:12.5px;color:var(--text-sub);margin:6px 0 8px;line-height:1.7">
        <b>쿠팡에서 빠졌는데 기록 없음</b>은 입고 오류로 반출됐는데 재고 이동을 적지 않았을 때 생겨요(분실·쿠팡 조정일 수도 있어 단정하지 않아요).
        그 물건은 우리 창고에 있는데 <b>발주 판단에는 재고 0 으로 보여</b> 이미 가진 걸 또 발주할 수 있습니다.<br>
        확인하고 <b>재고 이동</b>으로 기록하면 사라집니다. 아래 버튼을 누르면 수량이 채워진 채로 열려요.</p>
      <div class="erp-table-wrap"><table class="erp-table erp-cards">
        <thead><tr><th class="erp-sticky">상품</th><th class="num">원장 쿠팡재고</th><th class="num">쿠팡 실재고</th>
          <th class="num">차이</th><th>무슨 일</th><th></th></tr></thead>
        <tbody>${gapRows.map(r => `
          <tr>
            <td class="erp-sticky erp-card-head">${ErpUi.nameCellHtml({ code: r.code, name: r.name })}</td>
            <td class="num" data-label="원장 쿠팡재고">${fmt(r.ledger)}</td>
            <td class="num" data-label="쿠팡 실재고">${fmt(r.live)}</td>
            <td class="num" data-label="차이"><b style="color:var(--amber)">${r.kind === "MISSING_OUT" ? "−" : "+"}${fmt(r.gap)}</b></td>
            <td data-label="무슨 일">${r.kind === "MISSING_OUT"
              ? "쿠팡에서 빠졌는데 기록 없음 <small style=\"color:var(--text-sub)\">(반출 등)</small>"
              : "들어왔는데 기록 없음 <small style=\"color:var(--text-sub)\">(입고·이동 누락)</small>"}</td>
            <td><button class="btn sm secondary" onclick="openTransferModal({ pid: '${esc(r.product_id)}', qty: ${r.gap}, kind: '${r.kind === "MISSING_OUT" ? "쿠팡회수" : "쿠팡입고"}' })">재고 이동으로 기록</button></td>
          </tr>`).join("")}</tbody>
      </table></div>
      <p style="font-size:11.5px;color:var(--text-sub);margin-top:8px">
        원장이 확정되지 않은 상품과 실재고를 못 읽은 상품은 비교하지 않아요(모르면 숫자를 내지 않습니다).
        차이가 꼭 반출만은 아니에요 — 매입 기록 누락이나 판매 동기화 지연으로도 납니다. 수량을 직접 확인하고 저장해 주세요.</p>
    </div>`;

  return `
    <div class="card">
      <div class="card-head">
        <h2>재고 · 발주${inventoryDecisionFilter ? ` <span class="erp-readonly">필터: ${esc((INVENTORY_DECISION_META[inventoryDecisionFilter] || {}).label || inventoryDecisionFilter)}</span>` : ""}</h2>
        <span style="font-size:11px;color:var(--text-sub)">
          브랜드명순 · ${result.calculatedAt ? "계산: " + new Date(result.calculatedAt).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}
        </span>
      </div>
      ${cacheHealthHtml}
      ${summaryHtml}
      ${inventoryMoneySummary}
      ${gapHtml}
      <details class="erp-help"><summary>표 보는 법</summary>
        <b>재고 상태</b>는 재고·판매·입고예정으로 낸 판단이고, <b>자동화 상태</b>는 정식 추천 발주수량·자동 발주·WING 입고 초안이
        막혔는지예요(예: 물류정보 입력 필요). 둘은 따로 판단해요. 판매속도는 최근 30일(오늘 제외) 로켓그로스 순판매수량 ÷ 30,
        판매자배송은 빼요. 행이나 [상세]를 누르면 라이브재고·판매이력·기존발주·입고예정·예측 근거를 볼 수 있어요.</details>
      <div class="erp-table-wrap"><table class="erp-table erp-cards inv-decision-grid">
        <thead>
          <tr class="erp-grp"><th class="erp-sticky"></th><th colspan="5" class="erp-grp-sep">재고</th><th class="erp-grp-sep">입고</th>
            <th colspan="2" class="erp-grp-sep">상태</th><th class="erp-grp-sep">추천</th></tr>
          <tr><th class="erp-sticky">상품</th><th class="num erp-sep">현재재고</th><th class="num">개당 원가</th><th class="num">현재 재고금액</th><th class="num" title="최근 30일(오늘 제외) 로켓그로스 순판매수량 ÷ 30 · 판매자배송 제외">판매속도(30일)</th>
            <th>재고전망</th><th class="erp-sep">입고예정</th><th class="erp-sep">재고 상태</th><th>자동화 상태</th><th class="num erp-sep">추천발주</th></tr>
        </thead>
        <tbody>${rowsHtml || `<tr><td colspan="10" class="empty">데이터 없음</td></tr>`}</tbody>
      </table></div>
    </div>`;
}

async function loadInventoryValueBreakdown() {
  try {
    const { data: { session } } = await sb.auth.getSession();
    if (!session?.access_token || !globalThis.ErpHome) return { total: null, error: "ERP 로그인이 필요합니다" };
    const home = await ErpHome.load({ base: WING_SUBMIT_API_BASE, token: session.access_token });
    return home.inventory || { total: null, error: "재고금액 자료 없음" };
  } catch (e) {
    return { total: null, error: String(e?.message || e) };
  }
}

// 2026-09-13 [ERP UI 정리] 상품 칸에 ERP 코드·이름을 보여주려고 제품 마스터를 읽어요(읽기만 · 새로고침 전까지 재사용).
let _inventoryProductIndex = null;
async function loadInventoryProductIndex() {
  if (_inventoryProductIndex) return _inventoryProductIndex;
  try {
    const { data, error } = await sb.from("products").select("id,code,name,set_parent_id,set_qty");
    if (error) return {};
    _inventoryProductIndex = Object.fromEntries((data || []).map(p => [p.id, p]));
  } catch (e) { return {}; }
  return _inventoryProductIndex;
}

// 2026-09-11 재고 캐시 갱신 실패를 숨기지 않아요 - 실패해도 화면은 마지막 정상 캐시를 보여주고,
// 그 사실과 마지막 정상 갱신시각을 알려요(sync_job_status: inventory_decisions_cache, 백엔드가 기록).
async function inventoryCacheHealthHtml(result) {
  const fmtT = t => t ? new Date(t).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "-";
  let st = null;
  try {
    const { data } = await sb.from("sync_job_status").select("last_success_at,last_attempt_at,last_error,error_kind,consecutive_failures")
      .eq("job_name", "inventory_decisions_cache").maybeSingle();
    st = data;
  } catch (e) { st = null; }
  const lines = [];
  if (result.refreshError) lines.push(`새로고침 계산이 실패해 마지막 정상 캐시(${fmtT(result.calculatedAt)} 계산)를 보여줘요.`);
  if (st && Number(st.consecutive_failures) > 0) {
    const kind = { SCHEMA: "데이터 형식 검증 실패", BUSY: "다른 갱신 진행 중", OTHER: "계산·조회 오류" }[st.error_kind] || "갱신 실패";
    lines.push(`최근 자동 갱신 ${fmt(st.consecutive_failures)}회 연속 실패(${esc(kind)}, ${fmtT(st.last_attempt_at)}) · 마지막 정상 갱신 ${fmtT(st.last_success_at)}`);
  }
  if (!lines.length) return "";
  return `<p role="alert" style="font-size:12.5px;color:var(--amber);background:var(--amber-bg);border-radius:8px;padding:8px 10px;margin:0 0 10px">⚠️ ${lines.join("<br>⚠️ ")}</p>`;
}

// 2026-09-13 [사용자 확정] 자동화 상태 배지 - 재고 판단(정상·입고대기 등)은 그대로 두고 옆에 따로 보여줘요.
// 물류정보 입력 필요·SKU 사용 보류·조회 불가면 정식 추천 발주수량·자동 발주·WING 입고 초안이 막혀요(서버가 판단, 화면은 표시만).
// 재입고 제외는 판정 칩 자체가 "⛔ 재입고 제외"라 배지를 또 붙이지 않아요.
function inventoryAutomationBadge(d) {
  if (!d.automation_blocked || !d.automation_label || d.decision === "RESTOCK_EXCLUDED") return "";
  return `<br><span class="chip automation" style="margin-top:4px;display:inline-block" title="${esc(d.automation_reason || "")}">자동화: ${esc(d.automation_label)}</span>`;
}

// 2026-09-13 물류정보가 없어 정식 추천을 내지 않는 상품의 참고 부족 EA - 참고값·정식 추천수량 아님·기본 리드타임 7일 기준을 함께 표시
function inventoryReferenceShortageHtml(d) {
  if (d.recommended_order_qty_ea || !(Number(d.reference_shortage_ea) > 0)) return "-";
  return `<span class="idt-ref" title="${esc(d.reference_shortage_note || "")}">참고값 ${fmt(d.reference_shortage_ea)}개</span>`
    + `<br><small style="color:var(--text-sub);font-weight:400">정식 추천수량 아님 · 기본 리드타임 ${fmt(d.reference_lead_time_days)}일 기준</small>`;
}

// SKU(vendor_item_id)로 먼저 찾아요 - 한 상품에 SKU 가 둘 이상인 경우(독서대 등)에도 누른 SKU 의 상세가 열림
function openInventoryDecisionDetail(productId, vendorItemId = "") {
  const all = inventoryDecisionsCache?.decisions || [];
  const d = (vendorItemId && all.find(x => String(x.vendor_item_id) === String(vendorItemId)))
    || (productId && all.find(x => x.product_id === productId));
  if (!d) return;
  const meta = INVENTORY_DECISION_META[d.decision] || { label: d.decision, chip: "waiting" };
  const rowLabel = inventoryDecisionLabel(d);
  const isChild = d.shared_inventory?.role === "child";
  const isBase = d.shared_inventory?.role === "base";
  const stockUnit = inventoryStockUnit(d);
  const poRows = (d.open_po_refs || []).map(r => `
    <tr><td>${esc(r.po_no || "-")}</td><td>${esc(r.status || "-")}</td>
      <td class="num">${fmt(r.qty)}</td><td class="num">${fmt(r.received_qty)}</td><td class="num">${fmt(r.remain)}</td></tr>`).join("");
  const stockUpdated = d.stock_updated_at ? new Date(d.stock_updated_at).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "-";
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal" style="max-width:640px;width:96vw">
        <div class="card-head">
          <h3>${esc(d.product_name || "")}</h3>
          <span class="chip ${meta.chip}">${esc(rowLabel)}</span>
        </div>
        ${d.option_name ? `<p style="color:var(--text-sub);margin:-6px 0 8px">${esc(d.option_name)}</p>` : ""}
        ${isChild ? `<p style="font-size:13px;background:var(--gray-bg);border-radius:8px;padding:8px 10px;margin:0 0 8px">
            🔗 <b>${esc(d.shared_inventory.base_product_name || "기준 상품")}</b>과 같은 물리재고를 공유해요(1세트 판매 시 기준재고 -${d.shared_inventory.set_qty}개로 계산돼요) — 이 옵션만의 별도 재고는 없어요.
            <a onclick="closeModal();openInventoryDecisionDetail('${d.shared_inventory.base_product_id}')" style="color:var(--brand);cursor:pointer;font-weight:600">기준 상품 보기 →</a>
          </p>` : ""}
        ${isBase ? `<p style="font-size:12.5px;color:var(--text-sub);margin:0 0 8px">📦 이 상품은 다른 구성(세트)과 재고를 나누는 공유재고 기준상품이에요.</p>` : ""}
        ${isBase && globalThis.InventoryDisplay ? InventoryDisplay.membersDetailHtml(InventoryDisplay.entryForDecision(inventoryDecisionsCache, d)) : ""}
        ${typeof ResaleReturn !== "undefined" ? ResaleReturn.resaleNoticeHtml(d) : ""}
        <p style="font-size:13px">${esc(globalThis.ErpUi?.reasonText ? ErpUi.reasonText(d.decision_reason) : (d.decision_reason || ""))}</p>
        ${d.decision === "RESTOCK_EXCLUDED" ? `<p style="font-size:12.5px;background:var(--gray-bg);border-radius:8px;padding:8px 10px;margin:0 0 8px">
            ⛔ 재입고 제외 SKU${d.vendor_item_id ? ` <code>${esc(d.vendor_item_id)}</code>` : ""} - 추천 발주수량을 내지 않고 자동 발주·입고 초안 대상에서 빠져요.
            상품과 과거 판매·재고·입고 이력은 그대로예요. 해제는 발주·물류 정보 화면에서 승인 권한자가 할 수 있어요.
            ${d.underlying_decision ? `<br><span style="color:var(--text-sub)">제외하지 않았다면: ${esc((INVENTORY_DECISION_META[d.underlying_decision] || { label: d.underlying_decision }).label)}</span>` : ""}</p>` : ""}
        ${d.automation_blocked && d.decision !== "RESTOCK_EXCLUDED" ? `<p style="font-size:12.5px;color:var(--amber);background:var(--amber-bg);border-radius:8px;padding:8px 10px;margin:0 0 8px">
            ⚠️ 자동화: ${esc(d.automation_label || "")} - ${esc(d.automation_reason || "")}<br>
            ${(d.automation_flags || []).length > 1 ? `함께 막힌 이유: ${(d.automation_flags || []).slice(1).map(f => esc(f.reason || f.status)).join(" · ")}<br>` : ""}
            <span style="color:var(--text-sub)">재고 판단(${esc(inventoryDecisionLabel(d))})은 그대로예요. 정식 추천 발주수량·자동 발주·WING 입고 초안만 막혀요.</span></p>` : ""}
        ${!d.automation_blocked && d.automation_ready === false && d.decision !== "RESTOCK_EXCLUDED" ? `<p style="font-size:12.5px;color:var(--amber);background:var(--amber-bg);border-radius:8px;padding:8px 10px;margin:0 0 8px">
            ⚠️ 자동화: ${esc(d.automation_ready_label || "자동화 확인 필요")} - 자동 발주 조건이 아직 갖춰지지 않아 자동 발주·WING 입고 초안을 만들지 않아요.</p>` : ""}

        <h4 style="font-size:13px;margin:14px 0 4px">현재</h4>
        <div class="table-wrap"><table class="items-table"><tbody>
          ${(typeof ResaleReturn !== "undefined" && ResaleReturn.detailRowsHtml(d))
            || `<tr><td>${isChild ? "판매가능 세트(기준상품 재고 환산)" : "쿠팡 live 재고"}</td><td class="num">${esc(inventoryStockDetailText(d))}</td></tr>`}
          <tr><td>재고 출처 / 갱신시각</td><td class="num">${esc(d.stock_source || "-")} · ${stockUpdated}</td></tr>
        </tbody></table></div>

        <h4 style="font-size:13px;margin:14px 0 4px">판매</h4>
        ${inventorySalesBasisHtml(d, stockUnit)}

        <h4 style="font-size:13px;margin:14px 0 4px">기존 발주 / 입고</h4>
        ${isChild ? `<p style="color:var(--text-sub);font-size:13px">이 옵션은 별도 발주를 등록하지 않아요 — 발주/입고는 기준 상품(${esc(d.shared_inventory.base_product_name || "-")})에서 관리돼요.</p>`
          : poRows ? `<div class="table-wrap"><table class="items-table">
          <thead><tr><th>발주서</th><th>상태</th><th class="num">발주</th><th class="num">입고</th><th class="num">미입고</th></tr></thead>
          <tbody>${poRows}</tbody></table></div>` : `<p style="color:var(--text-sub);font-size:13px">유효한 기존 발주 없음</p>`}
        <p style="font-size:13px;margin-top:6px">현재 예상 입고일: <b>${d.incoming_date || "확정 안 됨"}</b> ${d.incoming_source ? `(${esc(inventoryIncomingSourceLabel(d.incoming_source))})` : ""}</p>
        ${d.wing_slot_date ? `<p style="font-size:12.5px;color:var(--text-sub)">WING 예약 슬롯: ${d.wing_slot_date}${d.wing_slot_date !== d.incoming_date ? " (실제 ETA와 다름 — WING 제출 이력으로 그대로 보존)" : ""}</p>` : ""}
        ${!isChild && d.product_id ? `<button class="btn sm secondary" style="margin-top:6px" onclick="openIncomingRegisterModal('${d.product_id}')">📥 실제 발주/입고 정보 등록</button>` : ""}
        <div id="inv-wing-direct-section"></div>

        <h4 style="font-size:13px;margin:14px 0 4px">예측</h4>
        <div class="table-wrap"><table class="items-table"><tbody>
          <tr><td>현재 재고로 버티는 일수</td><td class="num">${d.days_of_stock_now ?? "-"}${d.days_of_stock_now != null ? "일" : ""}</td></tr>
          <tr><td>입고 전 예상재고</td><td class="num">${d.projected_stock_before_inbound ?? "-"}</td></tr>
          <tr><td>입고 후 예상재고</td><td class="num">${d.projected_stock_after_inbound ?? "-"}</td></tr>
          <tr><td>입고 후 예상 지속일</td><td class="num">${d.projected_days_after_inbound ?? "-"}${d.projected_days_after_inbound != null ? "일" : ""}</td></tr>
          <tr><td>다음 발주 예상일</td><td class="num">${d.next_reorder_date ?? "-"}</td></tr>
        </tbody></table></div>

        <h4 style="font-size:13px;margin:14px 0 4px">발주 기준</h4>
        <div class="table-wrap"><table class="items-table"><tbody>
          <tr><td>리드타임 / 안전재고</td><td class="num">${d.lead_time_days ?? "-"}일 / ${d.safety_stock_days ?? "-"}일</td></tr>
          <tr><td>재발주점</td><td class="num">${d.reorder_point_qty != null ? Number(d.reorder_point_qty).toFixed(1) : "-"}개</td></tr>
          <tr><td>추천 발주수량</td><td class="num">${isChild ? "- (기준 상품에서 1건만 추천)" : d.recommended_order_qty_ea ? fmt(d.recommended_order_qty_ea) + "EA" + (d.recommended_order_qty_box ? ` / ${d.recommended_order_qty_box}BOX` : "") + (d.recommended_order_qty_plt ? ` / ${d.recommended_order_qty_plt}PLT` : "") : "-"}</td></tr>
          ${d.reference_shortage_ea != null && !d.recommended_order_qty_ea ? `<tr><td>부족 예상(참고값)</td><td class="num">${fmt(d.reference_shortage_ea)}EA</td></tr>` : ""}
        </tbody></table></div>
        ${d.reference_shortage_ea != null && !d.recommended_order_qty_ea ? `<p style="font-size:12px;color:var(--text-sub);margin-top:4px">${esc(d.reference_shortage_note || "")}</p>` : ""}

        ${d.recommended_order_qty_ea && invVatOf(d) && ProcurementInput.vatNeedsAck(invVatOf(d).status) ? `<p style="font-size:12px;color:var(--amber);margin-top:8px">⚠️ 참고용 추천 - ${esc(invVatOf(d).reason)}. 자동 발주안에는 들어가지 않아요. 경고를 확인한 뒤 직접 넣고 결재를 올려야 해요.</p>` : ""}
        ${d.data_quality_flags && d.data_quality_flags.length ? `<p style="font-size:12px;color:var(--amber);margin-top:8px">⚠️ ${d.data_quality_flags.map(dataQualityFlagLabel).map(esc).join(" · ")}</p>` : ""}
        <p style="font-size:11px;color:var(--text-sub);margin-top:8px">계산시각: ${d.calculated_at || "-"}</p>

        <div class="modal-actions"><button class="btn secondary" onclick="closeModal()">닫기</button></div>
      </div>
    </div>`;
  // 2026-09-18 [Codex 지적 - 프론트 fixture 호환] fixtures_inventory_decision_ui.mjs 처럼
  // openInventoryDecisionDetail() 만 따로 추출해서 도는 테스트 하네스에는 이 헬퍼가 없을 수 있다 -
  // typeof 가드로 그런 환경에서도 ReferenceError 없이 조용히 건너뛴다(운영 화면은 app.js 전체가
  // 로드되니 항상 정의돼 있어 평소엔 그냥 호출됨).
  if (!isChild && d.product_id && typeof loadInvWingDirectSection === "function") loadInvWingDirectSection(d.product_id);
}

// 2026-09-18 [Codex 교차검증 지적 - 배포 차단, 재교차검증에서 표 성격 정정] wing_direct_inbounds 는
// product_id 로 매핑되는 WING 입고 shipment 전수 미러다(백엔드 wing_direct_inbound_collect.py 가
// WING inbound/search 를 필터 없이 전부 읽어 저장) - *** "ERP 발주서 없이 WING 에서 바로 신청된
// 것"만 걸러낸 표가 아니다 *** - ERP 에서 정상적으로 발주→WING 제출한 shipment 도 똑같이 이 표에
// 들어간다. 그래서 이 행이 실제 ERP 발주서 없는 직접입고인지, 이미 어떤 PO 에 연결된 정상 제출인지는
// 이 표만 보고는 알 수 없다(위 '기존 발주 / 입고' 섹션의 PO 목록과 사람이 직접 대조해야 함) - 지금까지
// 이 화면 어디에도 안 보였어서 "발판 240개 입고중" 같은 걸 사람이 볼 방법이 없었던 것 자체는 맞아서
// 보여주되, 제목·설명에서 "ERP 발주서 없이"라는 확정적 표현은 쓰지 않는다. *** 참고용 원본만 보여줌 ***
// - 재고·발주 겹침 계산 자체는 이미 서버 엔진(위 '현재 예상 입고일'/'기존 발주' 섹션)이
// get_open_po_and_inbound()→merge_with_po() 로 반영을 끝낸 값이라, 이 표는 그 계산에 관여하지 않고
// 오직 "WING 쪽에 실제로 뭐라고 찍혀 있나"를 사람이 눈으로 확인하는 용도.
// 2026-09-18 [PM 실측 확인 - WING shipment 1101728071683166209 ↔ 리버스-발주-2026-016(PO#016)
// purchase_orders.wing_direct_shipment_id 로 이미 연결 완료] 이 연결을 화면에서 아무도 못 보고
// 있었다 - PO#016 은 ERP 매입 원장에 received_qty=480(전량)으로 이미 완료 기록돼 있어(이 값은
// 이 작업에서 절대 건드리지 않음) 위 '기존 발주 / 입고' 표의 미입고 칸은 0으로 보인다. 그런데
// WING 자체 추적으로는 그 중 240개(그레이160/블랙80)가 아직 실제로 안 왔다(판매개시/입고확인은
// 240 뿐) - 매입 원장의 확정 수량과 WING 의 물리적 관측이 서로 다른 값이라, 그 차이 자체를
// 감추지 않고 "WING 기준 미입고 합계"로 별도 표시한다(발주 잔량·현재고 숫자에 더하거나 바꾸지
// 않음 - 참고용 표시만 추가). 연결된 발주서가 있으면 WING 입고ID 옆에 그 po_no 도 같이 보여줘서
// "이 WING 건이 어느 발주서와 연결됐는지"를 처음으로 화면에서 바로 확인할 수 있게 한다.
//
// 2026-09-18 [PM 교차검증 지적 - 1차 구현 버그] 처음엔 이 상품의 "죽지 않은 모든 WING 신청"의
// 미입고를 다 더해서 합계로 보여줬다 - 그런데 이 상품에 발주서로 연결 안 된 오래된(레거시) WING
// 신청이 여러 건 남아 있으면(실측: 그레이 1,360개) 그 전부가 "입고중"인 것처럼 보여 버린다 -
// 실제로 "입고중"이라고 확신할 수 있는 건 발주서와 이미 연결 확인된 shipment 뿐이다(예: #016 의
// 1101728071683166209 만 - 그레이160/블랙80). *** 그래서 합계는 연결된 shipment 만 더한다 ***.
// 미연결(레거시) 건은 합산에서 빼고 그 행 자체에 "검토 필요" 표시만 남겨 사람이 개별 확인하게
// 한다(자동으로 사라지거나 뭉개지지 않음). 그리고 연결 조회(purchase_orders) 자체가 실패하면
// "연결 없음"(집계 0)으로 조용히 넘기면 안 된다 - 그건 "진짜로 연결이 없다"와 "확인을 아예 못
// 했다"를 구분 못 해 위험하다(이 세션 전체의 fail-closed 원칙과 동일) - 그 경우 합계 배너 자체를
// "조회 실패"로 명확히 표시하고 숫자를 내지 않는다.
async function loadInvWingDirectSection(productId) {
  const box = document.getElementById("inv-wing-direct-section");
  if (!box) return;
  const { data, error } = await sb.from("wing_direct_inbounds")
    .select("wing_inbound_id,vendor_item_id,requested_qty,received_qty,expected_date,wing_status")
    .eq("product_id", productId).order("expected_date", { ascending: true });
  if (error) {
    if (!/does not exist|schema cache/i.test(error.message || "")) {
      box.innerHTML = `<p style="font-size:12px;color:var(--text-sub)">WING 직접 입고 조회 실패: ${esc(error.message || error.code)}</p>`;
    }
    return;   // 표가 아직 없으면(기능 미적용) 조용히 아무것도 안 보여줌
  }
  if (!data || !data.length) return;   // 없으면 조용히 - 억지로 빈 섹션 안 보여줌
  const DEAD = new Set(["CANCELLED", "FAILED"]);
  // purchase_orders.wing_direct_shipment_id 는 ERP_WING_DIRECT_INBOUND_ENABLED 스위치와 무관한
  // 평범한 컬럼 읽기 - 이 조회는 그 스위치를 켜지 않고도(꺼진 채로) 안전하게 할 수 있다.
  const shipmentIds = [...new Set(data.map(r => r.wing_inbound_id).filter(Boolean))];
  let linkedPoByShipment = {};
  let errorShipmentIds = new Set();
  let linkLookupFailed = false;
  if (shipmentIds.length) {
    const { data: linkedPos, error: linkErr } = await sb.from("purchase_orders")
      .select("po_no,wing_direct_shipment_id,memo").in("wing_direct_shipment_id", shipmentIds);
    if (linkErr) linkLookupFailed = true;
    else if (linkedPos) {
      linkedPoByShipment = Object.fromEntries(linkedPos.map(p => [p.wing_direct_shipment_id, p.po_no]));
      errorShipmentIds = new Set(linkedPos.filter(p => (p.memo || "").includes("[ERP_INBOUND_ERROR_CONFIRMED]")).map(p => p.wing_direct_shipment_id));
    }
  }
  // 2026-09-18 [WING 신청 취소 확인] WING 이 CANCELLED/FAILED 를 안 보내는(INIT_COMPLETED 로 남는)
  // 실제 취소 신청을 권한자가 신청 ID별로 확인·기록한 것 - linkLookupFailed 와 같은 원칙으로 조회
  // 실패는 "취소 확인 없음"으로 조용히 넘기지 않고 별도 경고로 표시한다(배지가 실제보다 적어 보일 수
  // 있다는 걸 사람이 알아야 함).
  let overridesByShipment = {};
  let overrideLookupFailed = false;
  if (shipmentIds.length) {
    const { data: overrides, error: overrideErr } = await sb.from("wing_direct_inbound_overrides")
      .select("wing_inbound_id,reason,confirmed_at").in("wing_inbound_id", shipmentIds).eq("status", "ACTIVE");
    if (overrideErr) overrideLookupFailed = true;
    else if (overrides) overridesByShipment = Object.fromEntries(overrides.map(o => [o.wing_inbound_id, o]));
  }
  let linkedPendingTotal = 0;
  const rows = data.map(r => {
    const inboundError = errorShipmentIds.has(r.wing_inbound_id);
    const dead = DEAD.has(r.wing_status) || inboundError;
    const pending = Math.max(0, Number(r.requested_qty || 0) - Number(r.received_qty || 0));
    const linkedPoNo = linkedPoByShipment[r.wing_inbound_id];
    const override = overridesByShipment[r.wing_inbound_id];
    const overrideConflict = !!override && Number(r.received_qty || 0) > 0;
    const cancelled = !!override && !overrideConflict;   // 취소 확인됐고 실입고와 안 겹침
    if (!dead && linkedPoNo && !cancelled) linkedPendingTotal += pending;   // *** 연결 확인 + 취소 확인 안 된 shipment 만 합산 ***
    const needsReview = !dead && pending > 0 && !linkedPoNo && !linkLookupFailed && !cancelled;
    const statusBadge = override
      ? `<br><span class="chip ${overrideConflict ? "waiting" : "approved"}" style="font-size:10px;margin-top:2px;display:inline-block">${overrideConflict ? "⚠️ 취소 확인·실입고 충돌" : "✓ 취소 확인"}</span>`
      : "";
    // 2026-09-18 [교차검증 지적 - onclick 인라인 핸들러의 이중 파싱 위험] esc() 는 HTML 속성값
    // 탈출(따옴표 등)만 막는다 - onclick="...('${esc(x)}')" 형태로 넣으면 브라우저가 속성값을
    // HTML 엔티티로 한 번 디코드한 뒤(예: &#39; -> ') 그 결과를 인라인 핸들러의 JS 소스로 다시
    // 파싱하므로, 디코드된 문자열 안에 홑따옴표가 되살아나 JS 문자열 리터럴을 조기 종료시키고
    // 뒤 내용이 코드로 실행될 수 있다(이중 파싱 - esc() 는 1차만 막음, 2차 JS 파싱은 못 막음).
    // 그래서 인라인 onclick 대신 data-* 속성(이스케이프는 여전히 필요 - 속성값 탈출 방지용)만
    // 쓰고, 실제 값 전달은 이벤트 리스너가 element.dataset 로 읽어서(디코드 1회로 끝, JS 소스로
    // 다시 파싱 안 됨) decideWingDirectCancellation() 을 직접 호출한다(아래 querySelectorAll 배선).
    const cancelButton = me?.approver
      ? `<br><button type="button" class="btn sm secondary wing-cancel-btn" style="font-size:10px;margin-top:2px"
          data-shipment-id="${esc(r.wing_inbound_id)}" data-action="${override ? "REVOKE" : "CONFIRM_CANCELLED"}"
          ${overrideLookupFailed ? `disabled title="취소 확인 이력 조회 실패 - 확정할 수 없어 비활성화됨"` : ""}
          >${override ? "취소 확인 철회" : "취소 확인"}</button>`
      : "";
    return `<tr>
      <td><code style="font-size:11.5px">${esc(r.wing_inbound_id)}</code>${linkedPoNo
        ? `<br><span class="chip approved" style="font-size:10.5px;margin-top:2px;display:inline-block">🔗 ${esc(linkedPoNo)} 연결</span>` : ""}</td>
      <td>${esc(inboundError ? (Number(r.received_qty || 0) > 0 ? "입고 오류·실입고 충돌 확인 필요" : "입고 오류 (사용자 확인)") : (!dead && pending > 0 && r.expected_date ? (r.expected_date < new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10) ? "입고 지연 · " : "입고 예정 · ") + r.expected_date : r.wing_status || "-"))}${statusBadge}</td>
      <td class="num">${fmt(r.requested_qty)}</td>
      <td class="num" style="color:var(--green)">${fmt(r.received_qty)}</td>
      <td class="num" style="color:${dead || cancelled ? "var(--text-sub)" : pending > 0 ? "var(--amber)" : "var(--text-sub)"}">${dead ? "—" : cancelled ? "취소 확인(제외)" : fmt(pending)}${needsReview
        ? `<br><span class="chip waiting" style="font-size:10px;margin-top:2px;display:inline-block">검토 필요</span>` : ""}</td>
      <td>${esc(r.expected_date || "-")}${cancelButton}</td>
    </tr>`;
  }).join("");
  const summaryHtml = linkLookupFailed
    ? `<p style="font-size:12.5px;font-weight:600;color:var(--red);margin:2px 0 6px">⚠️ 연결된 발주서 조회 실패 - 입고중 합계를 안전하게 계산할 수 없어요<br>
        <span style="font-weight:400;color:var(--text-sub)">발주서 연결 여부를 확인 못 해서 숫자를 안 냅니다(연결 없음과 다름) - 아래 표의 개별 미입고 수량을 직접 확인하세요.</span></p>`
    : linkedPendingTotal > 0
      ? `<p style="font-size:12.5px;font-weight:600;color:var(--amber);margin:2px 0 6px">⏳ WING 기준 미입고(입고중) 합계: ${fmt(linkedPendingTotal)}개
          <span style="font-weight:400">(발주서 연결이 확인된 건만 - 아래 🔗 표시된 행)</span><br>
          <span style="font-weight:400;color:var(--text-sub)">발주 잔량·매입 원장·현재고와는 별개의 숫자예요(자동으로 더해지지 않음) - 연결된 발주서가 이미 완료로 기록돼 있어도 WING 자체 추적으로는 아직 도착 확인 전일 수 있어요. 연결 안 된 행은 합산하지 않고 '검토 필요'로만 표시해요(레거시 신청일 수 있음).</span></p>`
      : "";
  const overrideWarningHtml = overrideLookupFailed
    ? `<p style="font-size:12.5px;font-weight:600;color:var(--red);margin:2px 0 6px">⚠️ 취소 확인 이력 조회 실패 - 취소 여부를 확정할 수 없어요<br>
        <span style="font-weight:400;color:var(--text-sub)">아래 표의 "✓ 취소 확인" 배지가 실제보다 적게 보일 수 있어요 - 개별 행을 직접 확인하세요.</span></p>`
    : "";
  box.innerHTML = `<h4 style="font-size:13px;margin:14px 0 4px">WING 입고 원본(ERP 연결 여부 확인 필요)</h4>
    ${summaryHtml}${overrideWarningHtml}
    <div class="table-wrap"><table class="items-table">
      <thead><tr><th>WING 입고ID</th><th>상태</th><th class="num">신청</th><th class="num">입고</th><th class="num">미입고</th><th>기대일</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <p style="font-size:11.5px;color:var(--text-sub);margin-top:4px">WING 에 실제로 신청된 입고 전체(ERP 발주 경유 여부와 무관)를 그대로 보여줘요 - 위 '기존 발주 / 입고' 목록과 대조해서 ERP 발주서 없이 들어온 건지 사람이 직접 확인해야 해요.
    이 표는 WING 원본 기록을 보여주는 참고 자료이며, 표의 미입고 수량을 재고·입고예정에 자동으로 더하지 않습니다. 실제 반영 여부는 위 재고판단 결과에서 확인하세요. WING이 취소 상태를 보내면 자동 제외되고, 상태가 남은 예약은 승인 권한자가 신청 ID별로 취소 확인할 수 있어요.</p>`;
  // innerHTML 문자열 안에 JS 를 안 심으므로(위 참고) 렌더링 뒤 리스너를 직접 붙인다 - dataset 값은
  // HTML 파싱 때 엔티티 디코드가 한 번만 일어나고 그대로 문자열로 전달되며 다시 JS 로 파싱되지 않는다.
  box.querySelectorAll(".wing-cancel-btn").forEach(btn => {
    btn.addEventListener("click", () => decideWingDirectCancellation(btn.dataset.shipmentId, btn.dataset.action, productId));
  });
}

async function decideWingDirectCancellation(shipmentId, action, productId) {
  if (!me?.approver) return toast("승인 권한이 필요합니다");
  const reason = window.prompt(action === "REVOKE"
    ? `WING 신청 ${shipmentId} 취소 확인을 철회하는 이유를 입력해 주세요.`
    : `WING 신청 ${shipmentId}가 실제로 취소됐는지 확인한 근거를 입력해 주세요.`);
  if (reason === null) return;
  if (reason.trim().length < 5) return toast("사유를 5자 이상 입력해 주세요");
  const { error } = await sb.rpc("fn_decide_wing_direct_cancel", {
    p_shipment_id: shipmentId, p_action: action, p_reason: reason.trim()
  });
  if (error) return toast(`처리하지 않았어요: ${error.message || error.code}`);
  toast(action === "REVOKE" ? "취소 확인을 철회했습니다" : "취소 확인을 기록했습니다");
  inventoryDecisionsCache = null;
  _inventoryDecisionsForceRefreshNext = true;
  await loadInvWingDirectSection(productId);
  route();
}

const INCOMING_SOURCE_LABEL = {
  PO_DUE_DATE: "발주서 예상입고일", INBOUND_PLAN: "WING 예약 슬롯", PO_ONLY: "발주만 있음(입고일 미확정)", NONE: "-",
  SHARED_POOL: "기준 상품 입고예정에서 환산",
};
const inventoryIncomingSourceLabel = s => INCOMING_SOURCE_LABEL[s] || s || "-";

const INCOMING_ORDER_SOURCES = ["ERP", "전화", "메신저", "기타"];

// 2026-09-08 [실제 발주/입고예정 canonical 기록 경로, 사용자 명시] "ERP 밖에서
// 이미 발주된 건"(또는 이미 있는 PO의 ETA가 실제로 바뀐 건)을 최소 입력으로
// 등록하는 경로. *** 새 화면/새 API 없이 재고·발주 상세 안 모달 하나로 처리 ***
// - 두 모드:
//  1) "기존 발주 예상입고일 수정": open_po_refs 중 하나를 골라 purchase_orders.
//     due_date만 갱신(WING 슬롯 inbound_plans.inbound_date는 절대 안 건드림 -
//     get_open_po_and_inbound가 그 값을 wing_slot_date로 항상 따로 보존함).
//  2) "새 발주 등록": 기존 PO가 하나도 없거나(블랙 사례) 그 발주와 무관한 별도
//     외부발주 - 새 purchase_orders/purchase_order_items를 status="ordered"로
//     바로 등록(전결 아님 - 이미 실제로 발주된 사실을 기록하는 것뿐이라 결재
//     라인 자체가 의미 없음). drafter_id는 null로 남김(실제 발주자가 아니라
//     ERP 밖 사실을 옮겨적는 것 - 사람을 지어내지 않음, PO-014 auto-draft와
//     동일 컨벤션).
// 두 모드 모두 저장 시 events(공용 일정, category="납품·입고")에 ETA 이력을
// 한 줄 남김 - 이미 이 팀이 수동으로 쓰던 방식 그대로 재사용(새 이력 테이블
// 만들지 않음).
function openIncomingRegisterModal(productId) {
  const d = (inventoryDecisionsCache?.decisions || []).find(x => x.product_id === productId);
  if (!d) return;
  const hasOpenPo = (d.open_po_refs || []).length > 0;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal" style="max-width:520px;width:96vw">
        <h3>📥 실제 발주/입고 정보 등록</h3>
        <p style="font-size:12.5px;color:var(--text-sub);margin:-6px 0 10px">${esc(d.product_name || "")}${d.option_name ? " · " + esc(d.option_name) : ""} — WING 예약 슬롯은 절대 덮어쓰지 않고, "현재 예상 입고일"만 갱신해요.</p>
        <div style="display:flex;gap:6px;margin-bottom:12px">
          <button id="ir-tab-existing" class="btn sm ${hasOpenPo ? "" : "secondary"}" ${hasOpenPo ? "" : "disabled"} onclick="irSetMode('existing')">기존 발주 ETA 수정</button>
          <button id="ir-tab-new" class="btn sm ${hasOpenPo ? "secondary" : ""}" onclick="irSetMode('new')">새 발주(ERP 밖 발주) 등록</button>
        </div>

        <div id="ir-mode-existing" class="${hasOpenPo ? "" : "hidden"}">
          <div class="form-grid">
            <div class="field full"><label>어떤 발주인가요?</label>
              <select id="ir-po-select" onchange="irPoSelected()">
                ${(d.open_po_refs || []).map(r => `<option value="${r.id}" data-due="${r.due_date || ""}">${esc(r.po_no)} (${esc(r.status)}, 미입고 ${fmt(r.remain)}개)</option>`).join("")}
              </select></div>
            <div class="field"><label>현재 예상 입고일 *</label><input id="ir-due" type="date"></div>
            <div class="field"><label>확인 경로</label>
              <select id="ir-source">${INCOMING_ORDER_SOURCES.map(s => `<option value="${s}">${s}</option>`).join("")}</select></div>
            <div class="field full"><label>메모</label><input id="ir-note" maxlength="150" placeholder="예) 물류 재조정으로 ETA 변경됐다고 확인함"></div>
          </div>
          <div class="modal-actions">
            <button class="btn secondary" onclick="closeModal()">취소</button>
            <button class="btn" id="btn-ir-existing" onclick="saveIncomingRegisterExisting('${productId}')">저장</button>
          </div>
        </div>

        <div id="ir-mode-new" class="${hasOpenPo ? "hidden" : ""}">
          <div class="form-grid">
            <div class="field"><label>발주수량 *</label><input id="ir-qty" type="number" min="1" step="1" placeholder="예) 80"></div>
            <div class="field"><label>발주일 *</label><input id="ir-date" type="date" value="${today()}"></div>
            <div class="field"><label>예상 입고일 *</label><input id="ir-due2" type="date"></div>
            <div class="field"><label>공급처 *</label>${supplierOptionsHtml(d.supplier_name).replace(/id="b-supplier"/, 'id="ir-supplier"')}</div>
            <div class="field"><label>발주 source</label>
              <select id="ir-source2">${INCOMING_ORDER_SOURCES.map(s => `<option value="${s}">${s}</option>`).join("")}</select></div>
            <div class="field full"><label>메모</label><input id="ir-note2" maxlength="150" placeholder="예) 전화로 리파코에 직접 발주함"></div>
          </div>
          <p style="font-size:12px;color:var(--text-sub);margin-top:4px">단가는 기준단가(₩${fmt(d.purchase_cost || 0)})를 자동 적용해요. 결재 없이 바로 "발주완료(ordered)"로 등록돼요 — 이미 실제로 일어난 발주라서요.</p>
          <div class="modal-actions">
            <button class="btn secondary" onclick="closeModal()">취소</button>
            <button class="btn" id="btn-ir-new" onclick="saveIncomingRegisterNew('${productId}')">저장</button>
          </div>
        </div>
      </div>
    </div>`;
  if (hasOpenPo) irPoSelected();
}

function irSetMode(mode) {
  document.getElementById("ir-mode-existing").classList.toggle("hidden", mode !== "existing");
  document.getElementById("ir-mode-new").classList.toggle("hidden", mode !== "new");
  document.getElementById("ir-tab-existing").classList.toggle("secondary", mode !== "existing");
  document.getElementById("ir-tab-new").classList.toggle("secondary", mode !== "new");
}

function irPoSelected() {
  const sel = document.getElementById("ir-po-select");
  const due = sel?.selectedOptions[0]?.dataset.due || "";
  const dueInput = document.getElementById("ir-due");
  if (dueInput) dueInput.value = due;
}

async function saveIncomingRegisterExisting(productId) {
  const d = (inventoryDecisionsCache?.decisions || []).find(x => x.product_id === productId);
  const poId = document.getElementById("ir-po-select").value;
  const due = document.getElementById("ir-due").value;
  if (!due) return toast("현재 예상 입고일을 선택해 주세요");
  const source = document.getElementById("ir-source").value;
  const note = document.getElementById("ir-note").value.trim();
  const ref = (d?.open_po_refs || []).find(r => String(r.id) === String(poId));
  const btn = document.getElementById("btn-ir-existing");
  btn.disabled = true;

  const stamp = `[${today()}] [${source}] 예상입고일 → ${due}${note ? ": " + note : ""}`;
  const newMemo = ref?.memo ? `${ref.memo}\n${stamp}` : stamp;
  const { error } = await sb.from("purchase_orders").update({ due_date: due, memo: newMemo }).eq("id", poId);
  if (error) { btn.disabled = false; return toast("저장에 실패했습니다"); }

  await sb.from("events").insert({
    title: `${d?.product_name || ""} 입고 ETA 갱신`, start_date: due, category: "납품·입고",
    memo: `${ref?.po_no || poId}: WING 예약 슬롯 ${d?.wing_slot_date || "-"} → 실제 ETA ${due} (${source})${note ? " - " + note : ""}`,
    creator_id: me.id, created_by: me.name,
  });

  toast("예상 입고일을 갱신했습니다");
  closeModal();
  inventoryDecisionsCache = null;
  route();
}

async function saveIncomingRegisterNew(productId) {
  const d = (inventoryDecisionsCache?.decisions || []).find(x => x.product_id === productId);
  const qty = numOf(document.getElementById("ir-qty").value);
  const date = document.getElementById("ir-date").value;
  const due = document.getElementById("ir-due2").value;
  const supplier = document.getElementById("ir-supplier")?.value.trim() || "";
  const source = document.getElementById("ir-source2").value;
  const note = document.getElementById("ir-note2").value.trim();
  if (qty <= 0 || !Number.isInteger(qty)) return toast("발주수량은 1 이상 정수로 입력해 주세요");
  if (!date) return toast("발주일을 선택해 주세요");
  if (!due) return toast("예상 입고일을 선택해 주세요");
  if (!supplier) return toast("공급처를 선택해 주세요");
  const unitCost = Number(d?.purchase_cost) || 0;
  const btn = document.getElementById("btn-ir-new");
  btn.disabled = true;

  const memo = `[${source}] ERP 밖 실제발주 등록${note ? " - " + note : ""}`;
  const { data: noData } = await sb.rpc("next_po_no");
  const { data: po, error } = await sb.from("purchase_orders").insert({
    po_no: noData || `리버스-발주-${today().slice(0, 4)}-${Date.now().toString().slice(-3)}`,
    date, supplier, due_date: due, deliver_to: "쿠팡", freight_est: 0,
    total: qty * unitCost, memo, status: "ordered",
    drafter_id: null, approval_line: [], current_step: 0, ordered_at: new Date().toISOString(),
  }).select("id").single();
  if (error || !po) { btn.disabled = false; return toast("발주서 등록에 실패했습니다"); }

  const { error: e2 } = await sb.from("purchase_order_items").insert({
    po_id: po.id, product_id: productId, qty, unit_cost: unitCost, amount: qty * unitCost,
  });
  if (e2) { await sb.from("purchase_orders").delete().eq("id", po.id); btn.disabled = false; return toast("품목 저장에 실패했습니다"); }

  await sb.from("events").insert({
    title: `${d?.product_name || ""} 외부발주 등록`, start_date: due, category: "납품·입고",
    memo: `${noData || po.id}: ERP 밖 실제발주 ${qty}EA, 발주일 ${date}, ETA ${due} (${source})${note ? " - " + note : ""}`,
    creator_id: me.id, created_by: me.name,
  });

  toast("실제 발주 정보를 등록했습니다");
  closeModal();
  inventoryDecisionsCache = null;
  route();
}

// 2026-09-08 [재고·발주 판단 엔진 통일, 사용자 명시] 기존 "재고현황"/"발주추천"
// 2개 탭(각자 다른 계산: ERP 장부재고 vs BigQuery snapshot)을 하나로 합침 -
// viewInventoryDecisions() 하나가 /api/inventory/decisions(단일 판단 엔진)만
// 표시함. "입고계획"/"쿠팡입고"는 이번 범위 밖(그대로 유지).
// 2026-09-08 [입고계획 HIDE, 사용자 명시] "plan" 탭 버튼만 목록에서 뺐어요 -
// production record 0건, PO승인->계산 trigger 없음, worker 없음, 멀티-SKU WING
// 제출 자체가 다른 곳(erp_inbound_bridge.build_preflight_input의 1개 상품
// 가드)에서 막혀 있어 완성된 운영기능처럼 보여줄 수 없다는 조사 결과에 따른
// 조치예요. viewStockFlow()의 "plan" 분기/viewShipmentPlans()/shipment_
// execution_planner.py/관련 DB 테이블은 전부 그대로 남겨뒀어요(코드/route 삭제
// 아님) - 이 배열에 한 줄만 다시 넣으면 즉시 복구됩니다.
const STOCKFLOW_TABS = [
  ["stock", "📦 재고 · 발주"],
  ["rginbound", "🚀 쿠팡입고"],
];

async function viewStockFlow(tab) {
  tab = STOCKFLOW_TABS.some(t => t[0] === tab) ? tab : "stock";
  let body;
  if (tab === "stock") {
    body = await viewInventoryDecisions();
  } else if (tab === "plan") {
    body = await viewShipmentPlans();
  } else {
    // 2026-09-08 [쿠팡입고 waterfall 소규모 개선, 사용자 명시] getStockFlowRgData()
    // (inbound_plans/inbound_plan_items)와 /api/truck-inbound-prep는 서로 독립이라
    // 순차로 기다릴 필요 없음 - 둘 다 동시에 시작만 해두고, plans/itemsByPlan이
    // 필요한 viewRgInbound()에서 합류시킴(/api/truck-inbound-prep 자체는 가벼워서
    // 이것 때문에 큰 리팩터링은 안 함 - 시작 시점만 앞당김).
    const rgDataPromise = getStockFlowRgData();
    const truckPrepCardPromise = renderTruckInboundPrepCard();
    body = await viewRgInbound(await rgDataPromise, truckPrepCardPromise);
  }
  return `
    <div class="stockflow-actions">
      <button class="btn sm secondary" onclick="stockFlowRefresh()" title="현재 영역을 새로 조회">🔄 새로고침</button>
    </div>
    ${body}`;
}

const PO_OPEN_STATUSES = ["ordered", "partial"];
const PO_PRE_STATUSES = ["progress", "approved"];

// 2026-09-07 [재고현황/발주추천 통합 표시, 사용자 명시] purchase_order_items
// ↔ purchase_orders를 vendor_item_id로 조인해서 (1) 대표 최신 PO 1건(기존
// prRecoPoStatusByVid와 동일한 방식) (2) 아직 결재대기/승인만 된 pending
// 수량 합(progress/approved) (3) 이미 발주 확정된 open 수량 합(ordered/
// partial)을 한 번에 계산 - purchase_recommendation.py의 PO_OPEN_STATUSES/
// PO_PRE_STATUSES와 정확히 동일한 상태값(그 계산 원칙을 그대로 재사용, 새
// 규칙을 만들지 않음). 재고현황/발주추천 두 탭이 이 함수 하나(getStockFlowPoInfo
// 캐시)를 공유해서 "이미 진행 중인 발주가 있는지" 판정이 두 화면에서 어긋나지
// 않게 함. READ-only(조회만, WRITE 없음).
async function loadPoInfoByVid() {
  const [poItemsRes, poRes] = await Promise.all([
    sb.from("purchase_order_items").select("po_id,vendor_item_id,qty"),
    sb.from("purchase_orders").select("id,po_no,status,created_at").order("created_at", { ascending: false }),
  ]);
  const poById = Object.fromEntries((poRes.data || []).map(p => [p.id, p]));
  const latestByVid = {};
  const pendingQtyByVid = {};
  const openQtyByVid = {};
  (poItemsRes.data || []).forEach(it => {
    const po = poById[it.po_id];
    if (!po || !it.vendor_item_id) return;
    const existing = latestByVid[it.vendor_item_id];
    if (!existing || (po.created_at || "") > (existing.created_at || "")) latestByVid[it.vendor_item_id] = po;
    if (PO_PRE_STATUSES.includes(po.status)) {
      pendingQtyByVid[it.vendor_item_id] = (pendingQtyByVid[it.vendor_item_id] || 0) + (Number(it.qty) || 0);
    }
    if (PO_OPEN_STATUSES.includes(po.status)) {
      openQtyByVid[it.vendor_item_id] = (openQtyByVid[it.vendor_item_id] || 0) + (Number(it.qty) || 0);
    }
  });
  return { latestByVid, pendingQtyByVid, openQtyByVid };
}

// 그레이/블랙 발판 구분(사용자 명시) - 이미 진행 중인 발주(결재대기/승인/
// 발주완료/부분입고)가 있는 vendor_item_id는 "실제 발주 후보"가 아니라
// "기존 발주 확인 필요" 상태로 봐야 함(중복 발주 방지). ORDER_REQUIRED
// 판정 자체(GCP 계산)는 안 바꾸고, 이 화면의 표시/선택 가능 여부만 조정.
function hasExistingPoInFlight(vid, poInfo) {
  return !!(poInfo?.pendingQtyByVid?.[vid] || poInfo?.openQtyByVid?.[vid]);
}

// 2026-09-07 [실시간 재고 최신성 UI, 사용자 명시] live_stock을 taltal-server
// (기존 API)에서 실제로 merge하도록 배선 완료 - r.stock_source는 이제 실제
// COUPANG_RG_LIVE 조회 성공분에서 real하게 채워짐(getStockFlowPurchaseReco/
// mergeLiveStockIntoRows 참고). stock_source가 없는 3가지 경우를 사용자
// 명시("live 조회 실패 시 fallback임을 명확히 표시")대로 구분해서 보여줌:
//   1) r._liveFetchOk===false - 이번 조회 자체가 실패함(로그인 세션 없음/
//      네트워크/timeout/서버 오류) - 주황 경고로 "실시간 조회 실패"를 명확히
//   2) r._liveFetchOk===true인데 이 vid만 map에 없음 - 조회는 성공했지만
//      이 SKU는 실시간 재고 데이터가 없음(정상적인 개별 케이스, 경고 아님)
//   3) r._liveFetchOk===undefined - 애초에 live 조회를 시도조차 안 한 경로
//      (예: renderStockVelocityTable을 merge 없이 직접 부르는 다른 호출부)
const STOCK_SOURCE_LABEL = {
  COUPANG_RG_LIVE: { chip: "mine", icon: "🟢", label: "실시간 재고" },
  BIGQUERY_SNAPSHOT: { chip: "waiting", icon: "🔵", label: "스냅샷 재고" },
};

// 2026-09-08 [PHASE 9 STEP 3, 사용자 명시 실측 지적] snapshot(purchase_
// recommendations.current_stock)이 live 실패 시 fallback으로 나올 때, 그
// 값이 "지금" 재고인 것처럼 보이면 안 됨 - calculated_at 기준 실제 나이를
// 항상 같이 보여줌. *** 임계값은 정답이 아니라 제안값 *** - 이 배치가
// 하루 1번(PURCHASE_RECOMMENDATION_SYNC_HOUR_KST=20, 저녁 8시경) 갱신되는
// 현재 주기를 근거로, "정상적으로 하루 안에 갱신됐다면 26시간을 넘을 리
// 없다"는 여유를 둔 값 - 배치 주기가 바뀌면 이 상수도 같이 조정해야 함
// (rg_live_inventory_helper.DEFAULT_CACHE_TTL_SECONDS와 동일한 "제안값"
// 관례를 그대로 따름).
const SNAPSHOT_STALE_WARNING_HOURS = 26;

// "3시간 전"/"2일 전" 형태로 사람이 읽기 좋게 - 분 단위까지는 안 내려감(재고
// 스냅샷 나이 표시 목적상 분 단위 정밀도는 의미 없음, 시간/일 단위면 충분).
function formatAgeKorean(isoTimestamp) {
  if (!isoTimestamp) return null;
  const then = new Date(isoTimestamp);
  if (isNaN(then)) return null;
  const hours = (Date.now() - then.getTime()) / 3600000;
  if (hours < 0) return "방금 전";
  if (hours < 1) return "1시간 이내";
  if (hours < 24) return `${Math.floor(hours)}시간 전`;
  return `${Math.floor(hours / 24)}일 전`;
}

function stockSourceBadgeHtml(r) {
  const updatedAt = r.stock_updated_at
    ? new Date(r.stock_updated_at).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : null;
  if (!r.stock_source) {
    // 2026-09-08 [PHASE 9 STEP 3] snapshot을 절대 🟢(실시간)처럼 안 보이게 하고,
    // calculated_at 기준 나이를 항상 같이 보여줌 - "16개 · 15시간 전"처럼
    // 숫자와 나이가 한 문장에 붙어야 실재고로 오인하지 않음.
    const age = formatAgeKorean(r.calculated_at);
    const qtyText = r.current_stock != null ? `${fmt(r.current_stock)}개` : "수량 미상";
    const veryStale = r.calculated_at
      && (Date.now() - new Date(r.calculated_at).getTime()) / 3600000 >= SNAPSHOT_STALE_WARNING_HOURS;
    const ageText = age ? ` · ${age}` : "";
    if (r._liveFetchOk === false) {
      return `<span class="chip ${veryStale ? "rejected" : "progress"}">${veryStale ? "🔴" : "⚠️"} 스냅샷 재고 ${qtyText}${ageText}</span>` +
        `<br><small style="color:var(--text-sub)">실시간 조회 실패 - 자동 대체${veryStale ? " (오래된 값 - 확인 필요)" : ""}</small>`;
    }
    if (r._liveFetchOk === true) {
      return `<span class="chip ${veryStale ? "rejected" : "waiting"}">${veryStale ? "🔴" : ""} 스냅샷 재고 ${qtyText}${ageText}</span>` +
        `<br><small style="color:var(--text-sub)">이 상품은 실시간 재고 데이터 없음</small>`;
    }
    return `<span class="chip waiting">스냅샷 재고 ${qtyText}${ageText}</span><br><small style="color:var(--text-sub)">실시간 연동 예정</small>`;
  }
  const t = STOCK_SOURCE_LABEL[r.stock_source] || { chip: "waiting", icon: "❓", label: r.stock_source };
  // 2026-09-07 [사용자 명시 - live_stock/snapshot_stock 둘 다 한눈에] 실시간
  // 값(live_stock, 이미 current_stock으로 화면에 표시됨)과 별개로 BigQuery
  // snapshot_stock도 참고용으로 같이 보여줌 - 두 값이 다르면(실시간 재고가
  // 최근 스냅샷과 얼마나 차이 나는지) 사용자가 바로 알 수 있게 함(비교/판단은
  // 사람 몫 - 이 함수는 계산 없이 두 값을 나란히 보여주기만 함).
  const snapshotNote = (r.stock_source === "COUPANG_RG_LIVE" && r.snapshot_stock != null && r.snapshot_stock !== r.live_stock)
    ? `<br><small style="color:var(--text-sub)">스냅샷 ${fmt(r.snapshot_stock)}개</small>` : "";
  return `<span class="chip ${t.chip}">${t.icon} ${t.label}</span>${updatedAt ? `<br><small style="color:var(--text-sub)">${updatedAt}</small>` : ""}${snapshotNote}`;
}

// 2026-09-07 [ERP 재고현황 UI 완전 분리, 사용자 명시 실측 사고 - "39" 오인]
// "제품별 재고" 표(매입-판매 장부 기반, viewInventory 소관)의 "쿠팡 실재고"
// 전용 셀 - *** ERP 장부재고를 절대 이 칸에 대신 표시하지 않음(사용자 명시)
// *** - 로켓그로스 매핑 자체가 없는 상품(마켓플레이스/미매핑)은 "-", 매핑은
// 있지만 값을 하나도 못 구한 경우(NO_INVENTORY 등)는 "조회 실패"로 명확히
// 구분해서 보여줌(추측/대체 없음). 성공(live)이면 "4 🟢" + 조회시각,
// live 실패로 스냅샷 대체면 "16 🔵 스냅샷"으로 출처를 항상 명시함.
function rgLiveStockCellHtml(rgRow) {
  if (!rgRow) return `<span style="color:var(--text-sub)">-</span>`;
  if (rgRow.current_stock == null) return `<span style="color:var(--red)">조회 실패</span>`;
  const isLive = rgRow.stock_source === "COUPANG_RG_LIVE";
  // 2026-09-08 [PHASE 9 STEP 3, 사용자 명시] 스냅샷일 땐 🟢을 절대 안 쓰고,
  // calculated_at 기준 나이를 같이 표시 - "16개 🔵 스냅샷 · 15시간 전"처럼.
  const icon = isLive ? "🟢" : (
    rgRow.calculated_at && (Date.now() - new Date(rgRow.calculated_at).getTime()) / 3600000 >= SNAPSHOT_STALE_WARNING_HOURS
      ? "🔴" : "🔵"
  );
  const label = isLive ? "" : " 스냅샷";
  const updatedAt = rgRow.stock_updated_at
    ? new Date(rgRow.stock_updated_at).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : null;
  const snapshotAge = !isLive ? formatAgeKorean(rgRow.calculated_at) : null;
  return `<b style="font-size:14px">${fmt(rgRow.current_stock)}</b> ${icon}${label}` +
    (updatedAt ? `<br><small style="color:var(--text-sub)">${updatedAt}</small>` : "") +
    (snapshotAge ? `<br><small style="color:var(--text-sub)">${snapshotAge}</small>` : "");
}

/* 판매속도·발주예상 표 - purchase_recommendations를 그대로 재사용(계산은
   GCP가 이미 끝냄, 여기서는 조회+표시만). preloaded를 안 주면 직접 조회.
   2026-09-07: 현재재고/재고출처(live·snapshot)/incoming_qty/pending_qty/
   available_stock 5칸을 앞에 추가(사용자 명시 - 재고현황 탭이 "현재재고"
   전체 그림을 한눈에 보여주는 자리). poInfo를 안 주면 pending_qty는 "-"로
   표시(회귀 없음 - 기존 #/inventory 단독 라우트처럼 poInfo 없이 부르는
   경우도 안전하게 동작). */
async function renderStockVelocityTable(preloaded, poInfo) {
  const { data, error } = preloaded || await sb.from("purchase_recommendations").select("*");
  if (error) {
    return `<div class="card"><p class="empty">판매속도·발주예상 데이터를 불러오지 못했습니다.</p></div>`;
  }
  const rows = (data || []).filter(r => r.is_active !== false);
  const sorted = [...rows].sort((a, b) => {
    const da = a.stock_days ?? Infinity, db = b.stock_days ?? Infinity;
    if (da !== db) return da - db;
    return (a.product_name || "").localeCompare(b.product_name || "", "ko");
  });
  return `
    <div class="card">
      <div class="card-head"><h2>판매속도 · 발주 예상</h2>
        <span style="font-size:12px;color:var(--text-sub)">"무엇이 언제 부족해지는가" — 발주 의사결정(추천수량 등)은 <a onclick="location.hash='#/stockflow/reco'" style="color:var(--brand);cursor:pointer">발주 추천 탭</a>에서</span></div>
      <div class="table-wrap rtable"><table>
        <thead><tr>
          <th>상품</th><th class="num">현재재고</th><th>재고출처</th>
          <th class="num">입고예정</th><th class="num">결재중 수량</th><th class="num">가용재고</th>
          <th class="num">최근7일</th><th class="num">최근30일</th><th class="num">일평균</th>
          <th class="num">예상소진일</th><th>발주예상일</th><th class="num">안전재고일</th><th>재고상태</th>
        </tr></thead>
        <tbody>${sorted.length ? sorted.map(r => {
          const [cls, label] = PR_STATUS_CHIP[r.status] || ["waiting", r.status];
          const isChild = r.shared_inventory?.role === "child";
          const pendingQty = poInfo?.pendingQtyByVid?.[r.vendor_item_id];
          // 세트상품(child)은 물리재고가 없고 base와 공유하므로(SSOT는
          // products.set_parent_id/set_qty), current_stock=0 기준으로 계산된
          // 예상소진일/발주예상일/안전재고일/재고상태를 그대로 보여주면 "진짜
          // 재고 0"처럼 오인시킬 수 있어요 - 이 4칸을 공유재고 안내 1칸으로
          // 합쳐요(최근7일/최근30일/일평균/현재재고 블록은 이 SKU 자신의 실제
          // 값이라 그대로 유지, colspan=4로 헤더 12칸과 정확히 맞춤: 1+5+3+4=13
          // → 마지막 4칸만 병합이므로 colspan=4 그대로).
          const tailCells = isChild
            ? `<td colspan="4" class="rt-block" style="order:-1">${sharedInventoryBadgeHtml(r.shared_inventory)}</td>`
            : `
            <td class="num" data-label="예상소진일">${r.stock_days != null ? fmt(r.stock_days) + "일" : "-"}</td>
            <td class="rt-block" data-label="발주예상일">${prOrderByDateChip(r.order_by_date)}</td>
            <td class="num" data-label="안전재고일">${r.safety_stock_days != null ? r.safety_stock_days + "일" : "-"}</td>
            <td class="rt-block" data-label="재고상태" style="order:-1"><span class="chip ${cls}">${label}</span></td>`;
          return `
          <tr>
            <td class="rt-title"><b>${esc(r.product_name || r.vendor_item_id)}</b>${r.option_name ? `<br><small style="color:var(--text-sub)">${esc(r.option_name)}</small>` : ""}${!isChild ? sharedInventoryBadgeHtml(r.shared_inventory) : ""}</td>
            <td class="num" data-label="현재재고" style="order:-6">${r.current_stock != null ? fmt(r.current_stock) : "-"}</td>
            <td class="rt-block" data-label="재고출처" style="order:-5">${stockSourceBadgeHtml(r)}</td>
            <td class="num" data-label="최근7일" style="order:-3">${r.sales_qty_7d != null ? fmt(r.sales_qty_7d) : "-"}</td>
            <td class="num" data-label="최근30일" style="order:-2">${r.sales_qty_30d != null ? fmt(r.sales_qty_30d) : "-"}</td>
            <td class="num" data-label="입고예정">${r.incoming_qty != null ? fmt(r.incoming_qty) : "-"}</td>
            <td class="num" data-label="결재중 수량">${pendingQty ? fmt(pendingQty) : "-"}</td>
            <td class="num" data-label="가용재고">${r.available_stock != null ? fmt(r.available_stock) : "-"}</td>
            <td class="num" data-label="일평균">${r.avg_daily_sales != null ? Number(r.avg_daily_sales).toFixed(2) : "-"}</td>
            ${tailCells}
          </tr>`;
        }).join("") : `<tr><td colspan="13" class="empty rt-empty">데이터가 없습니다</td></tr>`}
        </tbody>
      </table></div>
      <p style="color:var(--text-sub);font-size:12px;margin-top:10px">
        ※ <b>현재재고/재고출처</b> — 🟢 실시간 재고(쿠팡 로켓그로스 API 직접 조회)가 가능하면 그 값을, 안 되면 자동으로 🔵 스냅샷 재고(BigQuery 최근 계산값)로 대체돼요.<br>
        ※ <b>결재중 수량</b> — 아직 승인 전(결재대기/승인만 됨)인 발주서 수량이에요. 이미 실제로 발주 확정(발주완료/부분입고)된 수량은 <b>입고예정</b>에 포함돼요.<br>
        ※ <b>가용재고</b> = 현재재고 + 입고예정(실제 발주 확정분만, 결재중 수량은 미포함).
      </p>
    </div>`;
}

// pre = { pid, qty, kind } - 재고 차이 줄에서 '재고 이동으로 기록'을 누르면 채워진 채로 열려요.
//   채워 주기만 하고 저장하지는 않아요 - 추정한 수량이라 사람이 실물을 확인하고 눌러야 합니다.
function openTransferModal(pre = {}) {
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>🚚 쿠팡 재고 이동</h3>
        <div class="form-grid">
          <div class="field"><label>일자</label><input id="tr-date" type="date" value="${today()}"></div>
          <div class="field"><label>구분</label>
            <select id="tr-kind">
              <option value="쿠팡입고" ${pre.kind === "쿠팡회수" ? "" : "selected"}>창고 → 쿠팡 (입고)</option>
              <option value="쿠팡회수" ${pre.kind === "쿠팡회수" ? "selected" : ""}>쿠팡 → 창고 (회수)</option>
            </select></div>
          <div class="field full"><label>품목 *</label><select id="tr-prod">${productOptions(pre.pid || "", "buy")}</select></div>
          <div class="field"><label>수량 *</label><input id="tr-qty" type="number" min="1" value="${Number(pre.qty) > 0 ? Number(pre.qty) : 1}"></div>
          ${pre.pid ? `<div class="field full" style="font-size:12.5px;color:var(--amber);line-height:1.6">
            원장과 쿠팡 실재고의 차이만큼 채워 뒀어요 — <b>추정값입니다.</b> 실물을 확인하고 수량을 고친 뒤 저장해 주세요.</div>` : ""}
          <div class="field"><label>메모</label><input id="tr-memo" placeholder="송장번호 등" maxlength="100"></div>
        </div>
        <div id="tr-freight-box" class="form-grid" style="margin-top:4px">
          <div class="field full" style="font-size:12.5px;color:var(--text-sub);line-height:1.6">
            반출됐다 다시 들여보내는 거라면 <b>트럭값이 또 듭니다</b>. 여기 넣으면 그 수량의 재고원가에 얹히고,
            팔릴 때 공헌이익에서 빠져요. 처음 들어올 때 운임도 같이 따라옵니다. 모르면 비워 두세요.</div>
          <div class="field"><label>입고 PLT <small style="color:var(--text-sub);font-weight:400">— 운반비 넣으려면 필요</small></label>
            <input id="tr-plt" type="number" min="1" step="1" placeholder="예) 18" oninput="renderFreightPicker()">
            <p id="tr-plt-hint" style="font-size:12px;color:var(--text-sub);margin-top:4px">입고 PLT 를 넣으면 차종과 과거 운반비를 찾아 드려요.</p></div>
          <div class="field"><label>재입고 운송비(원) <small style="color:var(--text-sub);font-weight:400">— VAT 포함</small></label>
            <input id="tr-freight" type="text" inputmode="numeric" class="comma" placeholder="0"></div>
          <div class="field full" id="tr-freight-pick"></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-tr-save" onclick="saveTransfer()">저장</button>
        </div>
      </div>
    </div>`;
  syncTransferFreightBox();
  // 창고 → 쿠팡 입고일 때만 운반비를 받아요(회수는 나가는 쪽이라 이 트럭값이 아니에요).
  document.getElementById("tr-kind").addEventListener("change", syncTransferFreightBox);
}

function syncTransferFreightBox() {
  const box = document.getElementById("tr-freight-box");
  if (!box) return;
  const show = document.getElementById("tr-kind")?.value === "쿠팡입고";
  box.hidden = !show;
  // 앞서 다른 모달(발주서 작성·입고 확정)에서 쓰던 설정이 남아 있을 수 있어 이 모달 것인지로 확인해요.
  if (show && freightPick.cfg?.boxId !== "tr-freight-pick") {
    initFreightPicker({ pltId: "tr-plt", hintId: "tr-plt-hint", boxId: "tr-freight-pick",
      amountId: "tr-freight", memoId: "tr-memo" });
  }
}

async function saveTransfer() {
  const pid = document.getElementById("tr-prod").value;
  const qty = numOf(document.getElementById("tr-qty").value) || 0;
  const date = document.getElementById("tr-date").value;
  if (!pid) return toast("품목을 선택해 주세요");
  if (qty <= 0) return toast("수량을 입력해 주세요");
  if (!date) return toast("일자를 선택해 주세요");
  const kind = document.getElementById("tr-kind").value;
  if (kind === "쿠팡입고" && qty > (erpStock[pid]?.inHouse ?? 0)) {
    if (!confirm(`자사창고 재고(${fmt(erpStock[pid]?.inHouse ?? 0)})보다 많은 수량입니다.\n그래도 저장할까요?`)) return;
  }
  // 재입고 트럭값(운임②) - 창고 → 쿠팡 입고일 때만. 넣으면 그 수량의 재고원가에 얹히고 팔릴 때 공헌이익에서 빠져요.
  const gross = kind === "쿠팡입고" ? (numOf(document.getElementById("tr-freight")?.value) || 0) : 0;
  const plt = kind === "쿠팡입고" ? (numOf(document.getElementById("tr-plt")?.value) || 0) : 0;
  if (gross > 0 && (!Number.isInteger(plt) || plt <= 0))
    return toast("운반비를 넣으려면 입고 PLT 를 1 이상 정수로 입력해 주세요");
  if (gross > 0 && !Number.isInteger(gross))
    return toast("운반비는 원 단위 정수로 입력해 주세요");
  if (plt > 0 && gross <= 0)
    return toast("입고 PLT 만 넣고 운반비를 비워 두면 운송비가 기록되지 않아요 - 금액을 넣거나 PLT 를 비워 주세요");

  const btn = document.getElementById("btn-tr-save");
  if (btn) btn.disabled = true;
  const { data: tr, error } = await sb.from("stock_transfers").insert({
    date, product_id: pid, qty, kind,
    memo: document.getElementById("tr-memo").value.trim(),
    created_by: me.name,
  }).select("id").single();
  if (error || !tr) { if (btn) btn.disabled = false; return toast("저장에 실패했습니다"); }

  if (gross > 0) {
    // 기존 기록과 같은 방식: 공급가액 = 결제 총액 ÷ 1.1 (원 단위 반올림), VAT 는 나머지 - 합이 총액과 정확히 맞아요.
    const supply = Math.round(gross / 1.1);
    const { error: fe } = await sb.rpc("fn_add_reinbound_freight", {
      p_transfer_id: tr.id, p_gross: gross, p_vat: gross - supply,
      p_pallet_count: plt, p_basis: "ESTIMATE", p_invoice_ref: null, p_invoice_date: null });
    // 이동은 이미 기록됐어요 - 조용히 넘기지 않고 운송비만 안 들어갔다고 또렷이 알립니다.
    if (fe) {
      if (btn) btn.disabled = false;
      closeModal();
      route();
      return toast(`이동은 기록됐지만 운반비는 저장하지 못했어요: ${fe.message || fe.code || ""}`);
    }
  }
  toast(gross > 0 ? `이동과 재입고 운반비 ₩${fmt(gross)}이 기록되었습니다` : "이동이 기록되었습니다");
  closeModal();
  route();
}

/* ==================== 발주 추천 (READ-only, 2026-09-02) ====================
   GCP taltal-app의 purchase_recommendation_batch.get_batch_recommendations()가
   계산해서 Supabase purchase_recommendations 테이블에 저장해둔 "마지막 계산
   결과 스냅샷"을 그대로 읽어서 보여줘요(재고/판매속도/리드타임/재발주점/
   추천수량/BOX·PLT 환산 전부 GCP가 이미 계산 완료한 값 - 이 화면은 그 계산을
   프론트에서 다시 하지 않고 조회+필터/정렬만 해요).

   PURCHASE_RECOMMENDATION_SYNC_ENABLED가 꺼져 있어서(2026-09-02 현재) 이 테이블은
   주기적으로 자동 최신화되지 않아요 - calculated_at을 화면에 그대로 보여줘서
   "언제 계산된 값인지" 항상 알 수 있게 해요(자동 갱신 여부는 별도 결정 필요).

   2026-09-02 추가: option_name/sales_qty_7d/sales_qty_30d/order_by_date 4개
   필드를 실제 DB 값으로 연결했어요(수동 sync 1회로 87개 상품에 채워짐 - 이
   화면은 여전히 계산을 새로 하지 않고 그 값을 그대로 보여줄 뿐이에요). */
function prOrderByDateChip(dateStr) {
  // 발주 예상일을 기존 chip 스타일 안에서 눈에 바로 들어오게: 미래(여유)=회색,
  // 오늘=주황(주의), 과거(이미 늦음)=빨강 - 새 CSS 없이 기존 .chip 클래스만 재사용해요.
  if (!dateStr) return `<span style="color:var(--text-sub)">-</span>`;
  const todayD = new Date(); todayD.setHours(0, 0, 0, 0);
  const d = new Date(dateStr + "T00:00:00");
  const diffDays = Math.round((d - todayD) / 86400000);
  const label = `${d.getMonth() + 1}/${d.getDate()}`;
  if (diffDays > 0) return `<span class="chip waiting">${label}까지 발주</span>`;
  if (diffDays === 0) return `<span class="chip progress">오늘 발주</span>`;
  return `<span class="chip rejected">발주 지연</span>`;
}
const PR_STATUS_GROUP = {
  ORDER_REQUIRED: "발주필요", STOCK_SUFFICIENT: "재고충분",
  NO_INVENTORY: "데이터부족", NO_SALES_HISTORY: "데이터부족",
  UNMAPPED: "데이터부족", MISSING_PROCUREMENT_DATA: "데이터부족", ERROR: "데이터부족",
};
const PR_STATUS_CHIP = {
  ORDER_REQUIRED: ["rejected", "발주 필요"],
  STOCK_SUFFICIENT: ["approved", "재고 충분"],
  NO_INVENTORY: ["waiting", "재고데이터 없음"],
  NO_SALES_HISTORY: ["waiting", "판매이력 부족"],
  UNMAPPED: ["waiting", "ERP 매핑 없음"],
  MISSING_PROCUREMENT_DATA: ["waiting", "발주정보 없음"],
  ERROR: ["rejected", "계산 오류"],
};

/* 공유재고(세트상품) 표시 - 2026-09-04. purchase_recommendations.shared_inventory
   (GCP가 이미 계산해서 저장한 jsonb)를 그대로 포맷팅만 해요 - 프론트에서 풀링을
   다시 계산하지 않습니다(SSOT는 products.set_parent_id/set_qty, 계산은
   purchase_recommendation_batch.py._apply_inventory_pools()가 전담).
   재고현황/발주추천 두 화면이 이 함수 하나를 공유해서 표시 방식이 갈리지 않게 해요. */
function sharedInventoryBadgeHtml(shared) {
  if (!shared) return "";
  if (shared.role === "base") {
    const labels = (shared.velocity_breakdown || [])
      .slice().sort((a, b) => (a.set_qty || 0) - (b.set_qty || 0))
      .map(b => b.set_qty === 1 ? "단품(1개)" : `${b.set_qty}개세트`);
    return `
      <div class="chip mine" style="display:inline-block;margin-top:4px;padding:4px 8px;font-size:12px;line-height:1.6;text-align:left;white-space:normal">
        🔗 공유재고<br>
        실재고 ${fmt(shared.pool_stock)}EA<br>
        ${esc(labels.join(" / "))}가 이 재고를 공유<br>
        환산 일평균 판매량 ${Number(shared.pool_velocity).toFixed(3)}EA/일
      </div>`;
  }
  if (shared.role === "child") {
    return `
      <div class="chip waiting" style="display:inline-block;margin-top:4px;padding:4px 8px;font-size:12px;line-height:1.6;text-align:left;white-space:normal">
        🔗 원상품 재고 공유<br>
        ${shared.set_qty}개세트 → 현재 base 재고 기준 최대 ${fmt(shared.available_sets)}세트 판매 가능<br>
        독립 발주추천은 하지 않음
      </div>`;
  }
  return "";
}

let prRecoCache = [];
let prRecoFilter = { group: "", q: "" };
let prRecoSelected = new Set();   // 선택된 vendor_item_id(발주필요만) - 발주서 초안 미리보기용
let podDraftGroups = [];          // openPODraftModal()이 만든 공급처별 그룹(미리보기용 상태)
// vendor_item_id -> {po_no, status} - 이 추천과 관련된 가장 최근 발주서(있으면).
// purchase_order_items.vendor_item_id를 그대로 재사용한 조회라 새 컬럼/스키마 변경 없음.
let prRecoPoStatusByVid = {};
// 2026-09-07 - loadPoInfoByVid()의 전체 반환값({latestByVid/pendingQtyByVid/
// openQtyByVid}) - prRecoIsDraftSelectable()이 "이미 진행 중인 발주가 있는지"
// 판정할 때 씀(그레이/블랙 발판 구분, 사용자 명시).
let prRecoPoInfo = null;

// 2026-09-03 강화: 발주서 초안 선택 가능 조건 = is_active===true AND
// status==='ORDER_REQUIRED' AND recommended_units>0. recommended_units가
// 0/null인 상품은(추천수량이 없는데도 화면 표시상 발주필요로 보이는 예외 케이스)
// 체크박스 자체를 아예 못 누르게 막아요 - 서버(RPC)의 qty>0 검증과 별개로
// 프론트에서 먼저 막는 이중 방어예요.
// 2026-09-07 [그레이/블랙 발판 구분, 사용자 명시] 이미 진행 중인 발주
// (결재대기/승인/발주완료/부분입고)가 있는 vendor_item_id는 "실제 발주
// 후보"에서 제외 - 중복 발주 방지, 그런 경우는 체크박스 대신 "기존 발주
// 확인 필요" 그레이 chip만 보여줌(prRecoTableHtml 참고).
function prRecoIsDraftSelectable(r) {
  return r.is_active === true && r.status === "ORDER_REQUIRED" && Number(r.recommended_units) > 0
    && !hasExistingPoInFlight(r.vendor_item_id, prRecoPoInfo);
}

// ==================== 입고 물류 최적화(shipment_plans, READ-only 연결) ====================
// 2026-09-04: migrations/20260904_shipment_optimization_draft.sql이 실제 운영
// DB에 적용됨(MIGRATION VERIFIED 확인 완료). 이 화면은 이제 그 3개 테이블
// (shipment_optimization_runs/shipment_plans/shipment_plan_items)을 실제로
// 조회해서 보여줘요 - 하드코딩 mock 데이터는 전부 제거했습니다.
//
// 아직 안 하는 것(승인/거절/재계산/실행 버튼은 여전히 DB WRITE 없이 toast만):
// shipment row를 실제로 만드는 건 shipment_execution_planner.py가 poll
// 루프에 연결된 뒤의 별도 단계라서, 지금은 순수 조회 화면입니다 - 지금
// row가 0건인 게 정상이고(그래서 빈 상태 UI를 명시적으로 다뤄요).
function shipmentPlansWriteNotConnected(label) {
  toast(`${label} - 아직 실제 DB WRITE에 연결되지 않았습니다(조회 전용 단계)`);
}

const RUN_STATUS_CHIP = {
  PENDING_REVIEW: "progress", APPROVED: "approved", REJECTED: "rejected", BLOCKED: "rejected",
};
const EXECUTION_STATUS_CHIP = {
  PENDING: "waiting", EXECUTING: "progress", PLAN_CREATED: "approved",
  REPLAN_REQUIRED: "rejected", FAILED: "rejected",
};

async function viewShipmentPlans() {
  const [runsRes, plansRes, itemsRes, poRes, poItemsRes, centersRes, productsRes] = await Promise.all([
    sb.from("shipment_optimization_runs").select("*").order("created_at", { ascending: false }),
    sb.from("shipment_plans").select("*"),
    sb.from("shipment_plan_items").select("*"),
    sb.from("purchase_orders").select("id,po_no"),
    sb.from("purchase_order_items").select("id,product_id"),
    sb.from("coupang_centers").select("id,center_name,center_code"),
    sb.from("products").select("id,name"),
  ]);

  // === 2. 조회 에러 처리 - 하나라도 실패하면 원인을 그대로 보여주고 재시도 버튼만 제공 ===
  const firstError = [runsRes, plansRes, itemsRes, poRes, poItemsRes, centersRes, productsRes].find(r => r.error);
  if (firstError) {
    return `
      <div class="card" style="border:2px solid var(--red)">
        <h2 style="color:var(--red)">입고 물류 최적화 데이터를 불러오지 못했습니다</h2>
        <p style="font-size:13px;color:var(--text-sub);margin:8px 0 14px">${esc(firstError.error.message)}</p>
        <button class="btn" onclick="route()">다시 시도</button>
      </div>`;
  }

  const runs = runsRes.data || [];
  const plans = plansRes.data || [];
  const items = itemsRes.data || [];
  const poById = Object.fromEntries((poRes.data || []).map(p => [p.id, p]));
  const poItemById = Object.fromEntries((poItemsRes.data || []).map(p => [p.id, p]));
  const centerById = Object.fromEntries((centersRes.data || []).map(c => [c.id, c]));
  CoupangCenters.setRows(centersRes.data || []);
  const productById = Object.fromEntries((productsRes.data || []).map(p => [p.id, p]));

  // === 1. 빈 상태 화면 - 지금 실제로 이 상태(row 0건)라 반드시 필요 ===
  if (runs.length === 0) {
    return `
      <div class="card">
        <h2>아직 계산된 입고 물류 최적화 결과가 없습니다</h2>
        <p style="font-size:13px;color:var(--text-sub);margin-top:8px;line-height:1.6">
          shipment_optimization_runs 테이블은 준비돼 있지만(migration 적용 완료),
          아직 PO 승인 → 물류 최적화 자동 실행이 연결되지 않아서 실제 계산 결과가
          없습니다. 이 화면은 그 계산 결과가 생기면 자동으로 표시됩니다.
        </p>
      </div>`;
  }

  // === 4. run -> plan -> item 계층 표시 ===
  return runs.map(run => {
    const runPlans = plans.filter(p => p.optimization_run_id === run.id);
    const po = poById[run.purchase_order_id];
    const runChip = RUN_STATUS_CHIP[run.run_status] || "waiting";
    return `
      <div class="card">
        <div class="card-head">
          <h2>PO 입고 추천안 - ${esc(po ? po.po_no : run.purchase_order_id)}</h2>
          <span class="chip ${runChip}">${esc(run.run_status)}</span>
        </div>
        <p style="font-size:13px;color:var(--text-sub);margin-bottom:10px">
          공급처: ${esc(run.supplier_name)} · min_edd: ${esc(run.min_edd)}
          ${run.blocking_reason ? `<br><span style="color:var(--red)">차단 사유: ${esc(run.blocking_reason)}</span>` : ""}
        </p>
        <div class="grid-stats" style="margin-bottom:14px">
          <div class="stat"><div class="stat-label">확정 계획 PLT</div><div class="stat-value">${run.total_pallet_count}</div></div>
          <div class="stat"><div class="stat-label">차량 대수</div><div class="stat-value">${run.vehicle_count}대</div></div>
          <div class="stat"><div class="stat-label">총 예상운임</div><div class="stat-value">${fmt(run.total_transport_cost)}원</div></div>
        </div>
        ${runPlans.map((p, i) => {
          const planItems = items.filter(it => it.shipment_plan_id === p.id);
          const center = centerById[p.destination_center_id];
          const execChip = EXECUTION_STATUS_CHIP[p.execution_status] || "waiting";
          return `
            <div style="border:1px solid var(--border);border-radius:8px;padding:12px;margin-bottom:10px">
              <div style="display:flex;justify-content:space-between;font-weight:600">
                <span>차량 ${i + 1} — ${p.total_pallet_count}PLT(확정 계획 PLT) / ${CoupangCenters.html({ id: p.destination_center_id, code: center?.center_code })} / ${fmt(p.total_transport_cost)}원</span>
                <span class="chip ${execChip}">${esc(p.execution_status)}</span>
              </div>
              <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px">
                입고 예정: ${esc(p.slot_date)} ${esc(p.slot_time)} · 차종: ${esc(p.vehicle_type)}
                ${p.selection_reason ? `<br>${esc(p.selection_reason)}` : ""}
              </div>
              <ul style="margin:8px 0 0 18px;font-size:13px">
                ${planItems.map(it => {
                  const poItem = poItemById[it.purchase_order_item_id];
                  const product = poItem ? productById[poItem.product_id] : null;
                  const name = product ? product.name : `PO item ${it.purchase_order_item_id}`;
                  return `<li>${esc(name)} ${fmt(it.qty)}개(${it.pallet_count}PLT)</li>`;
                }).join("") || `<li style="color:var(--text-sub)">SKU 정보 없음</li>`}
              </ul>
            </div>`;
        }).join("")}
        <details style="margin-top:8px">
          <summary style="cursor:pointer;font-size:13px;color:var(--brand)">계산 근거 보기(evaluation_snapshot)</summary>
          <pre style="font-size:11.5px;background:#f7f7f7;padding:10px;border-radius:6px;overflow-x:auto;margin-top:8px">${esc(JSON.stringify(run.evaluation_snapshot, null, 2))}</pre>
        </details>
        <div style="display:flex;gap:8px;margin-top:10px">
          <button class="btn" onclick="shipmentPlansWriteNotConnected('전체 승인')">전체 승인</button>
          <button class="btn secondary" onclick="shipmentPlansWriteNotConnected('거절')">거절</button>
          <button class="btn secondary" onclick="shipmentPlansWriteNotConnected('재계산')">재계산</button>
        </div>
      </div>`;
  }).join("");
}

function filteredPrReco() {
  let list;
  if (prRecoFilter.group === "비활성제외") {
    list = prRecoCache.filter(r => r.is_active === false);
  } else {
    list = prRecoCache.filter(r => r.is_active !== false);
    if (prRecoFilter.group) list = list.filter(r => PR_STATUS_GROUP[r.status] === prRecoFilter.group);
  }
  if (prRecoFilter.q) {
    const q = prRecoFilter.q.toLowerCase();
    list = list.filter(r => (r.product_name || "").toLowerCase().includes(q));
  }
  return list;
}

function refreshPrRecoTable() {
  document.getElementById("pr-reco-table").innerHTML = prRecoTableHtml(filteredPrReco());
}

function prRecoTableHtml(list) {
  // 발주필요를 예상소진일 오름차순(급한 순)으로 먼저, 그 다음 재고충분, 그 다음 데이터부족
  const groupOrder = { "발주필요": 0, "재고충분": 1, "데이터부족": 2 };
  const sorted = [...list].sort((a, b) => {
    const ga = groupOrder[PR_STATUS_GROUP[a.status]] ?? 3;
    const gb = groupOrder[PR_STATUS_GROUP[b.status]] ?? 3;
    if (ga !== gb) return ga - gb;
    if (ga === 0) {
      const da = a.stock_days ?? Infinity, db = b.stock_days ?? Infinity;
      if (da !== db) return da - db;
    }
    return (a.product_name || "").localeCompare(b.product_name || "", "ko");
  });
  const selectableVids = sorted.filter(prRecoIsDraftSelectable).map(r => r.vendor_item_id);
  const allSelected = selectableVids.length > 0 && selectableVids.every(v => prRecoSelected.has(v));
  // 2026-09-04: 컬럼을 "발주 의사결정"에 필요한 것만 남겼어요(중복 정리 -
  // 재고/판매속도 컬럼은 renderStockVelocityTable로 이동). PLT는 아직 확정이
  // 아니라 "예상 PLT"로 라벨을 명확히 구분했어요(입고계획의 "확정 계획 PLT",
  // 쿠팡입고의 "WING 실행 PLT"와 혼동 방지).
  return `
    <div class="table-wrap rtable"><table>
      <thead><tr>
        <th>${selectableVids.length ? `<input type="checkbox" id="pr-select-all" ${allSelected ? "checked" : ""} onchange="togglePrRecoSelectAll(this.checked)" title="발주필요 상품 전체 선택">` : ""}</th>
        <th>상품</th><th>공급처</th>
        <th class="num">추천수량</th><th class="num">BOX</th><th class="num">예상 PLT</th>
        <th>발주 근거 · 상태</th><th>PO 상태</th>
      </tr></thead>
      <tbody>${sorted.length ? sorted.map(r => {
        // 2026-09-07 [그레이/블랙 발판 구분, 사용자 명시] ORDER_REQUIRED인데
        // 이미 진행 중인 발주(결재대기/승인/발주완료/부분입고)가 있으면 -
        // "실제 발주 후보"(블랙, 기존 빨간 칩 그대로)가 아니라 "기존 발주
        // 확인 필요"(그레이 chip waiting)로 바꿔서 보여줌. GCP가 계산한
        // status 값 자체(r.status)는 절대 안 바꿈 - 이 화면의 표시만 조정.
        const inFlight = r.status === "ORDER_REQUIRED" && hasExistingPoInFlight(r.vendor_item_id, prRecoPoInfo);
        const [cls, label] = inFlight ? ["waiting", "⚠️ 기존 발주 확인 필요"] : (PR_STATUS_CHIP[r.status] || ["waiting", r.status]);
        const selectable = prRecoIsDraftSelectable(r);
        const po = prRecoPoStatusByVid[r.vendor_item_id];
        const pendingQty = prRecoPoInfo?.pendingQtyByVid?.[r.vendor_item_id];
        const openQty = prRecoPoInfo?.openQtyByVid?.[r.vendor_item_id];
        return `
        <tr>
          <td>${selectable ? `<input type="checkbox" class="pr-reco-chk" ${prRecoSelected.has(r.vendor_item_id) ? "checked" : ""} onchange="togglePrRecoSelect('${esc(r.vendor_item_id)}', this.checked)">` : ""}</td>
          <td class="rt-title"><b>${esc(r.product_name || r.vendor_item_id)}</b>${r.option_name ? `<br><small style="color:var(--text-sub)">${esc(r.option_name)}</small>` : ""}${r.is_active === false ? `<br><span class="chip waiting" style="padding:1px 6px;margin-top:2px;display:inline-block">⚫ 비활성${r.stale_at ? "(" + new Date(r.stale_at).toLocaleDateString("ko-KR", { month: "numeric", day: "numeric" }) + "부터)" : ""}</span>` : ""}${sharedInventoryBadgeHtml(r.shared_inventory)}</td>
          <td class="num" data-label="추천수량" style="order:-4"><b>${r.recommended_units != null ? fmt(r.recommended_units) : "-"}</b></td>
          <td class="num" data-label="BOX" style="order:-3">${r.recommended_boxes != null ? fmt(r.recommended_boxes) : "-"}</td>
          <td class="num" data-label="예상 PLT" style="order:-2">${r.recommended_plts != null ? fmt(r.recommended_plts) : "-"}</td>
          <td class="rt-block" data-label="PO 상태" style="order:-1">${po ? `<a onclick="location.hash='#/podoc/${esc(po.id)}'" style="color:var(--brand);cursor:pointer">${esc(po.po_no)}</a><br>${poChip(po.status)}` : `<span style="color:var(--text-sub)">-</span>`}</td>
          <td class="rt-block" data-label="발주 근거 · 상태"><span class="chip ${cls}">${label}</span>${r.reason ? `<br><small style="color:var(--text-sub)">${esc(r.reason)}</small>` : ""}${inFlight ? `<br><small style="color:var(--text-sub)">${pendingQty ? `결재중 ${fmt(pendingQty)}개` : ""}${pendingQty && openQty ? " · " : ""}${openQty ? `발주확정 ${fmt(openQty)}개` : ""}</small>` : ""}</td>
          <td class="rt-block" data-label="공급처">${esc(r.supplier_name || "-")}</td>
        </tr>`;
      }).join("") : `<tr><td colspan="8" class="empty rt-empty">조건에 맞는 상품이 없습니다</td></tr>`}
      </tbody>
    </table></div>`;
}

/* ---------- 발주추천 -> 발주서 초안 미리보기(dry-run) ---------- */
// 2026-09-03: 실제 발주서 row는 아직 안 만듦(p_dry_run=true 미리보기까지만).
// 실제 생성/WING/공급처 발송은 전부 다음 단계에서 별도로 활성화 예정.

function togglePrRecoSelect(vid, checked) {
  if (checked) prRecoSelected.add(vid); else prRecoSelected.delete(vid);
  updatePrRecoSelectionUI();
}

function togglePrRecoSelectAll(checked) {
  filteredPrReco()
    .filter(prRecoIsDraftSelectable)
    .forEach(r => { if (checked) prRecoSelected.add(r.vendor_item_id); else prRecoSelected.delete(r.vendor_item_id); });
  refreshPrRecoTable();
  updatePrRecoSelectionUI();
}

function updatePrRecoSelectionUI() {
  const btn = document.getElementById("pr-draft-btn");
  if (!btn) return;
  btn.disabled = prRecoSelected.size === 0;
  btn.textContent = `📝 발주서 초안 만들기 (${prRecoSelected.size}건 선택)`;
}

function openPODraftModal() {
  const selected = prRecoCache.filter(r => prRecoSelected.has(r.vendor_item_id));
  if (!selected.length) return toast("선택된 상품이 없습니다");
  const byGroup = {};
  selected.forEach(r => {
    const key = r.supplier_name || "(공급처 미지정)";
    (byGroup[key] = byGroup[key] || []).push(r);
  });
  podDraftGroups = Object.entries(byGroup).map(([supplier, rows]) => ({ supplier, rows }));
  const approvers = USERS.filter(u => u.id !== me.id).sort((a, b) => (a.name || "").localeCompare(b.name || "", "ko"));
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal" style="max-width:920px;width:96vw;max-height:88vh;overflow:auto">
        <h3>📝 발주서 초안 미리보기</h3>
        <p style="font-size:12.5px;color:var(--text-sub);margin-bottom:14px">
          선택한 ${selected.length}개 상품을 공급처별로 나눴어요(${podDraftGroups.length}개 그룹) - 발주서는 공급처마다 따로 만들어져요.
          지금은 <b>미리보기(dry-run)</b>까지만 가능합니다 - 실제 발주서 생성은 검토 후 다음 단계에서 활성화돼요.
          수량은 추천수량이 기본값이고 직접 수정할 수 있어요.
        </p>
        ${podDraftGroups.map((g, gi) => poDraftGroupHtml(g, gi, approvers)).join("")}
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">닫기</button>
        </div>
      </div>
    </div>`;
  podDraftGroups.forEach((g, gi) => calcPODraftGroupTotal(gi));   // 초기 수량 유효성도 렌더 직후 한 번 검사
}

function poDraftGroupHtml(g, gi, approvers) {
  const groupTotal = g.rows.reduce((s, r) => s + (r.purchase_cost || 0) * (r.recommended_units || 0), 0);
  const rowsHtml = g.rows.map((r, ri) => `
    <tr>
      <td><b>${esc(r.product_name || r.vendor_item_id)}</b>${r.option_name ? `<br><small style="color:var(--text-sub)">${esc(r.option_name)}</small>` : ""}</td>
      <td class="num">${r.recommended_units != null ? fmt(r.recommended_units) : "-"}</td>
      <td class="num"><input type="number" min="1" class="pod-qty" data-gi="${gi}" data-ri="${ri}"
          value="${r.recommended_units != null ? r.recommended_units : 1}" style="width:80px" oninput="calcPODraftGroupTotal(${gi})"></td>
      <td class="num">${r.purchase_cost != null ? "₩" + fmt(r.purchase_cost) : "-"}</td>
      <td class="num pod-amt" data-gi="${gi}" data-ri="${ri}">${r.purchase_cost != null && r.recommended_units != null ? "₩" + fmt(r.purchase_cost * r.recommended_units) : "-"}</td>
    </tr>`).join("");
  return `
    <div class="card" style="margin-bottom:14px;padding:14px">
      <h4 style="margin:0 0 8px">🏭 ${esc(g.supplier)} <span style="color:var(--text-sub);font-weight:400;font-size:12.5px">(${g.rows.length}건)</span></h4>
      <div class="table-wrap"><table>
        <thead><tr><th>상품</th><th class="num">추천수량</th><th class="num">발주수량</th><th class="num">단가</th><th class="num">예상금액</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table></div>
      <div class="total-line">그룹 합계 <b id="pod-total-${gi}">₩${fmt(groupTotal)}</b></div>
      <div class="form-grid" style="margin-top:10px">
        <div class="field"><label>입고처</label>
          <select id="pod-deliver-${gi}">
            <option value="쿠팡" selected>쿠팡 (로켓그로스) — 공급처에서 바로 입고</option>
            <option value="자사창고">자사창고</option>
          </select></div>
        <div class="field"><label>결재자 *</label>
          ${approvers.length ? `<select id="pod-appr-${gi}">${approvers.map(u => `<option value="${u.id}">${esc(u.name)} ${esc(u.role || "")}</option>`).join("")}</select>`
            : `<p style="color:var(--red);font-size:12.5px;margin:0">지정 가능한 결재자가 없습니다</p>`}</div>
        <div class="field full"><label>메모</label><input id="pod-memo-${gi}" maxlength="100" placeholder="예) 발주추천 자동 생성"></div>
      </div>
      <p id="pod-qty-warn-${gi}" class="hidden" style="color:var(--red);font-size:12.5px;margin:6px 0 0">수량은 1 이상 정수로 입력해 주세요 - 잘못된 항목이 있으면 미리보기를 실행할 수 없어요.</p>
      <button class="btn sm" id="pod-preview-btn-${gi}" style="margin-top:10px" ${approvers.length ? "" : "disabled"} onclick="previewPODraft(${gi})">🔍 미리보기 실행 (dry-run)</button>
      <div id="pod-result-${gi}" style="margin-top:10px"></div>
    </div>`;
}

function calcPODraftGroupTotal(gi) {
  const g = podDraftGroups[gi];
  if (!g) return;
  let total = 0;
  let allQtyValid = true;
  document.querySelectorAll(`.pod-qty[data-gi="${gi}"]`).forEach(inp => {
    const ri = Number(inp.dataset.ri);
    const r = g.rows[ri];
    const n = Number(inp.value);
    // 프론트 1차 방어: 0/음수/소수/NaN은 미리보기 버튼 자체를 막아요(서버 RPC의
    // qty>0 검증은 그대로 유지 - 이중 방어).
    const validQty = inp.value !== "" && Number.isInteger(n) && n > 0;
    inp.style.borderColor = validQty ? "" : "var(--red)";
    if (!validQty) allQtyValid = false;
    const qty = validQty ? n : 0;
    const amt = qty * (r.purchase_cost || 0);
    const amtCell = document.querySelector(`.pod-amt[data-gi="${gi}"][data-ri="${ri}"]`);
    if (amtCell) amtCell.textContent = "₩" + fmt(amt);
    total += amt;
  });
  const totalEl = document.getElementById(`pod-total-${gi}`);
  if (totalEl) totalEl.textContent = "₩" + fmt(total);
  const warnEl = document.getElementById(`pod-qty-warn-${gi}`);
  if (warnEl) warnEl.classList.toggle("hidden", allQtyValid);
  const btn = document.getElementById(`pod-preview-btn-${gi}`);
  const hasApprover = !!document.getElementById(`pod-appr-${gi}`);
  if (btn) btn.disabled = !allQtyValid || !hasApprover;
}

async function previewPODraft(gi) {
  const g = podDraftGroups[gi];
  if (!g) return;
  const apprSel = document.getElementById(`pod-appr-${gi}`);
  if (!apprSel || !apprSel.value) return toast("결재자를 선택해 주세요");
  const items = [];
  for (let ri = 0; ri < g.rows.length; ri++) {
    const inp = document.querySelector(`.pod-qty[data-gi="${gi}"][data-ri="${ri}"]`);
    const qty = numOf(inp?.value) || 0;
    if (qty <= 0 || !Number.isInteger(qty)) return toast(`'${g.rows[ri].product_name || g.rows[ri].vendor_item_id}'의 수량을 1 이상 정수로 입력해 주세요`);
    items.push({
      vendor_item_id: g.rows[ri].vendor_item_id,
      qty,
      client_calculated_at: g.rows[ri].calculated_at || null,
    });
  }
  const resultEl = document.getElementById(`pod-result-${gi}`);
  if (resultEl) resultEl.innerHTML = `<p style="color:var(--text-sub);font-size:13px">확인 중...</p>`;
  const { data, error } = await sb.rpc("create_purchase_order_draft", {
    p_supplier: g.supplier,
    p_deliver_to: document.getElementById(`pod-deliver-${gi}`).value,
    p_memo: document.getElementById(`pod-memo-${gi}`).value.trim(),
    p_approver_id: apprSel.value,
    p_items: items,
    p_dry_run: true,
  });
  if (!resultEl) return;
  if (error) {
    resultEl.innerHTML = `<div style="background:var(--red-bg);border:1px solid var(--red);border-radius:8px;padding:10px 12px;font-size:13px;color:var(--red)">
      ⚠️ ${esc(error.message || "미리보기에 실패했습니다")}</div>`;
    return;
  }
  resultEl.innerHTML = poDraftPreviewHtml(gi, data);
}

function poDraftPreviewHtml(gi, data) {
  const g = podDraftGroups[gi];
  const po = data?.would_create_po || {};
  const items = data?.would_create_items || [];
  const nameOf = vid => { const r = g?.rows.find(x => x.vendor_item_id === vid); return r ? (r.product_name || vid) : vid; };
  const apprName = u => { const u2 = USERS.find(x => x.id === u); return u2 ? u2.name : u; };
  return `
    <div style="background:var(--green-bg);border:1px solid var(--green);border-radius:8px;padding:10px 12px;font-size:13px">
      ✅ 검증 통과 — 이대로 만들면 <b>${fmt(items.length)}개 품목</b>, 합계 <b>₩${fmt(po.total)}</b>인 발주서가 생성됩니다
      (결재자: <b>${esc(apprName(po.approver_id))}</b> · 입고처: ${esc(po.deliver_to || "-")}) — <b>아직 실제로 생성하지 않았습니다.</b>
      <div class="table-wrap" style="margin-top:8px"><table>
        <thead><tr><th>상품</th><th class="num">수량</th><th class="num">단가</th><th class="num">금액</th></tr></thead>
        <tbody>${items.map(it => `
          <tr><td><b>${esc(nameOf(it.vendor_item_id))}</b>${it.option_name ? `<br><small style="color:var(--text-sub)">${esc(it.option_name)}</small>` : ""}</td>
            <td class="num">${fmt(it.qty)}</td><td class="num">₩${fmt(it.unit_cost)}</td><td class="num">₩${fmt(it.amount)}</td></tr>`).join("")}
        </tbody>
      </table></div>
    </div>`;
}

/* ---------- 월별 리포트 ---------- */
/* ---------- 공헌이익 (매출 − 변동비) ---------- */
// 변동비 = 상품원가 + 판매수수료 + 출고배송비 + 광고비
// 공헌이익이 고정비를 넘어서는 순간부터 회사가 흑자입니다.

function channelSetting(name) {
  const c = erpChannelList.find(x => x.name === name);
  return {
    fee: Number(c?.fee_rate) || 0,        // 판매수수료 %
    ship: Number(c?.ship_fee) || 0,       // 주문 1건당 배송비 (직접 배송)
    unit: Number(c?.unit_fee) || 0,       // 개당 물류비 (로켓그로스 등 풀필먼트 입출고비)
    type: c?.ship_type || "직접배송",
  };
}

// 매출 1줄의 공헌이익 계산 (광고비 제외 — 광고비는 기간 단위로 배분)
// 배송비는 '주문 1건당 1회'. 같은 날·같은 채널·같은 적요(주문번호)면 한 주문으로 묶는다.
// 적요가 비어 있으면 묶을 근거가 없으므로 그 줄만 1회 부과.
function shipKeyOf(r) {
  const memo = (r.memo || "").trim();
  return memo ? `${r.date}|${r.channel}|${memo}` : `row:${r.id || Math.random()}`;
}
function shipChargedRows(rows) {
  const seen = new Set(), charged = new Set();
  for (const r of rows) {
    const k = shipKeyOf(r);
    if (!seen.has(k)) { seen.add(k); charged.add(r); }
  }
  return charged; // 주문의 첫 줄에만 배송비를 매김
}

function cmOfSale(r, shipCharged) {
  const gross = Number(r.amount) || 0;              // 고객이 낸 돈 (부가세 포함)
  const qty = Number(r.qty) || 0;
  const p = erpProducts.find(x => x.id === r.product_id);
  // 이익은 전부 공급가액(부가세 뺀 금액) 기준 — 부가세는 우리 돈이 아니라 나중에 내야 할 돈
  const revenue = saleNet(gross, p);
  const outVat = saleVat(gross, p);
  // 판매 시점 원가 스냅샷 우선, 없으면 현재 제품 마스터 원가 (연동 세트는 낱개 원가 × 구성 수량)
  const unitCost = Number(r.unit_cost ?? effCost(p)) || 0;
  const cost = buyNet(unitCost * qty, p);
  const st = channelSetting(r.channel);
  // 수수료율·물류비·배송비는 모두 상품별 값 우선(카테고리·상품마다 다름), 세트는 기본제품 값, 없으면 채널 기본값
  const base = isSetProd(p) ? setBaseOf(p) : null;
  const pick = (own, baseVal, chVal) => {
    const v = own ?? baseVal;
    return v != null ? Number(v) : chVal;
  };
  const feePct = pick(p?.fee_rate, base?.fee_rate, st.fee);
  const unitFee = pick(p?.unit_fee, base?.unit_fee, st.unit);
  const shipFee = pick(p?.ship_fee, base?.ship_fee, st.ship);
  // 수수료는 '고객이 실제로 결제한 금액'(부가세 포함)에 붙는다
  const feeGross = Math.round((revenue + outVat) * feePct / 100);
  // 배송 방식에 따라 둘 중 하나만 붙는다 — 직접배송은 주문 1건당 택배비,
  // 풀필먼트(로켓그로스 등)는 개당 물류비. 채널 설정에 두 값이 모두 남아 있어도 이중으로 계산하지 않는다.
  const isFulfill = st.type === "풀필먼트";
  const shipGross = (!isFulfill && (!shipCharged || shipCharged.has(r))) ? shipFee : 0;
  const logiGross = isFulfill ? unitFee * qty : 0;
  const fee = expNet(feeGross), ship = expNet(shipGross), logi = expNet(logiGross);
  // 2026-09-11 입고 트럭 운송비 - 이 판매가 소진한 입고분(선입선출)에 배부된 공급가액만(소수 그대로, VAT 는 부가세 화면).
  // 입고 전·미판매 재고분은 여기 오지 않아요. 상품원가(unit_cost)와는 별도 항목이라 겹치지 않음.
  const frt = erpFreight.bySale.get(r.id);
  const inFreight = frt ? frt.supply : 0;
  return {
    // 고객이 실제로 낸 돈 = 공급가액 + 부가세 (판매가를 부가세 별도로 적는 경우도 맞음)
    gross: revenue + outVat, revenue, outVat, qty, cost, fee, ship, logi, inFreight,
    freightBasis: frt ? frt.basis : null,
    // 수수료·배송비·물류비에 붙은 부가세 — 부가세 신고 시 공제받는 매입세액
    feeShipVat: expVat(feeGross) + expVat(shipGross) + expVat(logiGross),
    inVat: buyVat(unitCost * qty, p) + expVat(feeGross) + expVat(shipGross) + expVat(logiGross),
    cm: revenue - cost - fee - ship - logi - inFreight,
    noCost: !unitCost,
    noChannel: !!r.channel && !erpChannelList.some(c => c.name === r.channel),
  };
}

function sumCM(rows) {
  const shipCharged = shipChargedRows(rows);
  return rows.reduce((s, r) => {
    const c = cmOfSale(r, shipCharged);
    s.gross += c.gross; s.revenue += c.revenue; s.outVat += c.outVat; s.inVat += c.inVat;
    s.qty += c.qty; s.cost += c.cost;
    s.fee += c.fee; s.ship += c.ship; s.logi += c.logi; s.inFreight += c.inFreight; s.cm += c.cm;
    if (c.freightBasis) s.freightBases.add(c.freightBasis);
    if (c.noCost) { s.noCostRows++; s.noCostRevenue += c.revenue; }
    if (c.noChannel) s.unknownChannels.add(r.channel);
    return s;
  }, { gross: 0, revenue: 0, outVat: 0, inVat: 0, qty: 0, cost: 0, fee: 0, ship: 0, logi: 0, inFreight: 0, cm: 0,
       freightBases: new Set(), noCostRows: 0, noCostRevenue: 0, unknownChannels: new Set() });
}

/* ---------- 광고비 원천 (2026-09-11 쿠팡 광고비 자동수집) ----------
   자동수집(ad_cost_collections 의 날짜별 정상 수집 합계)이 기본 원천이고, 수동 입력(ad_costs)은
   자동수집 시작 전 날짜이거나 보정 사유가 있을 때만 계산에 들어갑니다(판정: js/ad_costs.js).
   공헌이익·팀 목표·부가세 화면이 모두 이 목록을 써서 서로 숫자가 어긋나지 않아요. */
async function loadAdSources() {
  const [manRes, collRes, refRes] = await Promise.all([
    sb.from("ad_costs").select("*").order("date", { ascending: false }),
    sb.from("ad_cost_collections")
      .select("expense_date,status,outcome,error,total_amount,vat_included,row_count,collected_at,source_type")
      .gte("expense_date", AdCosts.AUTO_START_DATE)
      .order("collected_at", { ascending: false }).limit(5000),
    // 월 대사(WING 구간 합계)·캠페인 상세(로켓그로스 정산 광고비 내역) - 최신 행만 쓰므로 최근 것만
    sb.from("ad_cost_monthly_refs")
      .select("month,ref_type,period_start,period_end,amount,billable_amount,vat_amount,billed_amount,vat_included,campaigns,collected_at")
      .order("collected_at", { ascending: false }).limit(200),
  ]);
  return { manualRows: manRes.data || [], manualError: manRes.error || null,
           collections: collRes.data || [], refs: refRes.data || [],
           autoError: collRes.error || refRes.error || null };
}
function adMonthState(src, month) {
  return AdCosts.monthAds({ month, today: today(), collections: src.collections, manualRows: src.manualRows,
                            refs: src.refs, vatEnabled: vatCfg.enabled, manualVatIncluded: vatCfg.expenseIncludesVat });
}
function adRowsAll(src) {
  const months = new Set([...src.manualRows.map(a => String(a.date).slice(0, 7)),
                          ...src.collections.map(c => String(c.expense_date).slice(0, 7))]);
  return [...months].sort().flatMap(m => adMonthState(src, m).rows);
}
function adNetOf(a) { return a.net != null ? Number(a.net) : expNet(a.amount); }
function adVatOf(a) { return a.vat != null ? Number(a.vat) : expVat(a.amount); }

/* 한 달치 공헌이익 계산 — 공헌이익 화면과 팀 목표 화면이 같은 숫자를 쓰도록 공용화.
   두 화면의 값이 어긋나면 사용자가 어느 쪽도 믿지 않게 된다. */
function computeCmOfMonth(month, sales, ads, fixed) {
  // 아직 오지 않은 날짜는 실적이 아니므로 제외 (미래 매출을 미리 입력해도 이익이 부풀지 않도록)
  const td = today();
  const rows = sales.filter(r => monthOf(r) === month && (r.date || "") <= td);
  const monthAds = ads.filter(a => String(a.date).slice(0, 7) === month && String(a.date) <= td);
  // 2026-09-11 광고비 행은 원천 기준 공급가액(net)·부가세(vat)를 가지고 와요(자동수집은
  // 쿠팡 원천의 부가세 포함 여부, 수동 입력은 설정 기준). 옛 형태 행은 설정 기준으로 나눕니다.
  const adTotal = monthAds.reduce((s, a) => s + adNetOf(a), 0);   // 광고비도 공급가액 기준으로
  const adVatSum = monthAds.reduce((s, a) => s + adVatOf(a), 0);
  const adGross = adTotal + adVatSum;
  const fixTotal = fixed.reduce((s, f) => s + Number(f.amount), 0);

  const t = sumCM(rows);
  const shipCharged = shipChargedRows(rows);
  const cmNet = t.cm - adTotal;                       // 광고비까지 뺀 최종 공헌이익
  const cmRate = t.revenue ? (cmNet / t.revenue) * 100 : 0;
  const op = cmNet - fixTotal;                        // 영업이익 (고정비 차감)
  const bepRate = fixTotal ? Math.max(0, Math.min(100, Math.round((cmNet / fixTotal) * 100))) : null;

  // 일별 누적 (쌓여가는 구조)
  const dayMap = {};
  rows.forEach(r => {
    const d = r.date;
    if (!dayMap[d]) dayMap[d] = { revenue: 0, gross: 0, cm: 0 };
    const c = cmOfSale(r, shipCharged);
    dayMap[d].revenue += c.revenue;
    dayMap[d].gross += c.gross;      // 고객이 실제로 낸 금액 (일간 매출 목표는 이 기준)
    dayMap[d].cm += c.cm;
  });
  monthAds.forEach(a => {
    const d = String(a.date);
    if (!dayMap[d]) dayMap[d] = { revenue: 0, gross: 0, cm: 0 };
    dayMap[d].cm -= adNetOf(a);
  });
  let acc = 0;
  const dayRows = Object.keys(dayMap).sort().map(d => { acc += dayMap[d].cm; return { d, ...dayMap[d], acc }; });

  return { td, rows, monthAds, adGross, adTotal, adVat: adVatSum, fixTotal,
           t, shipCharged, cmNet, cmRate, op, bepRate, dayRows, acc };
}

/* 2026-09-14 정산자료 기준 새 공헌이익(js/cm_settlement.js) - settings 'cm_settlement_v2' 가 {"enabled": true} 일 때만.
   켜져 있으면 주 결과 = 최신 성공 MAIN(정산자료 계산).
   반환 mode: "OFF"(꺼짐 - 운영 화면 그대로) · "PRIMARY"(주 결과 있음) · "EMPTY"(이 달 결과 없음) · "ERROR"(스위치·결과 조회 실패).
   ERROR·EMPTY 에서도 기존 계산을 주 결과로 대신 쓰지 않아요. 예외는 여기서 받아 ERROR 로 돌려요(꺼짐으로 바꾸지 않음). */
async function cmSettlementState(month, sales, ads, fixed, { withRecovery = false } = {}) {
  if (!globalThis.CmSettlement) return { mode: "OFF" };
  try {
    const sw = await CmSettlement.switchState(sb);
    if (sw === "OFF") return { mode: "OFF" };
    if (sw !== "ON") return { mode: "ERROR", error: "화면 스위치 설정을 읽지 못했어요" };
    const cur = await CmSettlement.loadCurrent(sb, month);
    if (cur && cur.error) return { mode: "ERROR", error: cur.error };
    // 2026-09-16 최신 자료 기여액(월 공통비 차감 전) - 확정 공헌이익과 *다른 숫자*라 따로 싣고, 확정값을 덮지 않아요.
    // 2026-10-22 [대표 지시] 그 달 '정산자료 기준' 확정 결과가 아직 없어도 최신 잠정 스냅샷은 조회해요.
    //   예전엔 여기서 바로 EMPTY 로 돌려보내 잠정 공헌이익이 있어도 화면이 '결과 없음'만 보여 줬습니다.
    //   확정으로 둔갑시키지 않고(잠정·자료일 표시 그대로) 없는 값을 0원으로 채우지도 않아요.
    const contribution = CmSettlement.loadContribution ? await CmSettlement.loadContribution(sb) : null;
    if (!cur || !cur.MAIN) return { mode: "EMPTY", cur, contribution };
    return { mode: "PRIMARY", cur, contribution, recovery: withRecovery ? await cmRecoveryState(month, cur) : null };
  } catch (e) {
    return { mode: "ERROR", error: String(e && e.message || e) };
  }
}

// 2026-09-16 반품 원가환입 제안·승인 칸(js/cm_recovery.js) - 스위치가 켜졌을 때만, 기록은 읽기만 하고 쓰기는 RPC 3개로만
async function cmRecoveryState(month, cur) {
  let recovery = null;
  if (globalThis.CmRecovery && cur && cur.MAIN && cur.MAIN.result) {
    const got = await CmRecovery.load(sb, month);
    recovery = { month, candidates: (cur.MAIN.result.cost_recovery || {}).refund_candidates || [], records: got.records, events: got.events,
                 meta: got.meta, error: got.error, isApprover: !!(me && me.approver), userName,
                 productCode: Object.fromEntries(erpProducts.map(p => [p.id, p.code])) };
    CmRecovery.set(recovery, { sb, doc: document, toast, prompt: q => window.prompt(q), confirm: q => window.confirm(q), close: closeModal,
                               modal: html => { document.getElementById("modal-root").innerHTML = html; }, sha: CmRecovery.fileSha256,
                               b64: CmRecovery.fileBase64, rerender: () => route(),
                               save: (blob, name) => { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name || "wing_evidence";
                                                       document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); } });
  }
  return recovery;
}

// 월 선택·수동 광고비·고정비 버튼 - 정상 화면과 '원장 차단' 화면이 같은 것을 쓰도록 한 곳에 둬요.
function profitControlsHtml() {
  return `${monthPicker()}
          <button class="btn sm secondary" onclick="openAdModal()">＋ 수동 광고비</button>
          <button class="btn sm secondary" onclick="openFixedModal()">고정비 설정</button>`;
}

// 2026-11-07 [대표 승인 "살려두자"] 매출을 끝까지 못 읽었을 때의 알림.
// *원장에서 계산하는 숫자만* 막혔다는 것과, 정산자료 기준 공헌이익은 그와 무관하게 쓸 수 있다는 것을
// 분명히 말해 줘요. 못 읽은 것을 0 으로 보여 주지 않아요.
function ledgerBlockedNoticeHtml(reason, { hasSettlement = false, compact = false } = {}) {
  const why = `<code style="font-size:12px">${esc(String(reason))}</code>`;
  if (compact) {
    return `<p class="dash-empty" role="alert" style="color:var(--amber)">⚠️ <b>원장 기반 계산을 멈췄습니다</b> —
      매출 자료를 끝까지 읽지 못했어요. 매출·원가·수수료 표는 <b>0 이 아니라 확인하지 못한 상태</b>라 보여 주지 않습니다.
      아래 정산자료 기준 공헌이익은 이 자료와 무관하게 서버가 계산한 값이에요.<br>${why}</p>`;
  }
  return `<div class="card" style="border:2px solid var(--amber)">
      <div class="card-head"><h2>원장 기반 계산을 멈췄습니다</h2></div>
      <p role="alert" style="font-size:13.5px;line-height:1.75;margin:8px 0">
        매출 자료를 끝까지 읽지 못해 <b>원장에서 계산하는 숫자</b>(기존 운영 계산 · 일별 누적 · 상품별 이익)는
        보여 주지 않습니다. <b>0 이 아니라 확인하지 못한 상태</b>입니다.<br>${why}</p>
      ${hasSettlement ? `<p style="font-size:13px;color:var(--text-sub);margin:0 0 12px">
        아래 <b>정산자료 기준 공헌이익</b>은 이 매출 자료를 쓰지 않고 서버가 계산한 값이라 그대로 보시면 됩니다.
        회수·원가환입 승인 칸은 상품 목록을 믿을 수 없어 이번에는 숨겼어요.</p>`
      : `<p style="font-size:13px;color:var(--text-sub);margin:0 0 12px">
        정산자료 기준 계산도 지금은 쓸 수 없어 보여 줄 공헌이익이 없습니다.</p>`}
      <button class="btn" onclick="route()">다시 시도</button>
      <button class="btn secondary" onclick="location.hash='#/briefing'">아침 보고서로</button>
    </div>`;
}

async function viewProfit() {
  // 2026-11-07 [대표 승인 "살려두자"] 매출을 끝까지 못 읽어도 *정산자료 기준 공헌이익은 그 매출과
  // 무관하게 서버가 계산한 값*이에요 - cmSettlementState 는 넘겨받은 매출을 쓰지 않고 서버 표만 읽어요.
  // 예전에는 여기서 그대로 던져 화면 전체가 오류 카드가 되고 멀쩡한 서버 숫자까지 같이 가려졌습니다.
  // 이제 원장에서 계산하는 숫자만 막고(0 으로 채우지 않음) 서버 카드는 살려 둬요.
  let sales = null, ledgerBlocked = null;
  try { ({ sales } = await loadErpBase()); }
  catch (e) { ledgerBlocked = String((e && e.message) || e); }
  const [adSrc, fixRes] = await Promise.all([
    loadAdSources(),
    sb.from("fixed_costs").select("*").order("created_at"),
  ]);
  // 2026-09-11 광고비 = 쿠팡 자동수집 + 계산에 포함된 수동 입력 (js/ad_costs.js)
  const ads = adRowsAll(adSrc);
  const adInfo = adMonthState(adSrc, erpMonth);
  // 정상 수집이 없는 날이 있으면(미확정) 공헌이익을 확정값으로 보이지 않게. 2026-09-11 A안: 쿠팡 기간 합계와의
  // 반올림 차이(ROUNDING_DIFFERENCE)는 일별 합계를 그대로 반영하고 "잠정 · N원 차이"만 표시해요.
  const adUndet = adInfo.state === AdCosts.STATE.UNDETERMINED;
  const fixed = (fixRes.data || []).filter(f => f.active !== false);
  profitAdsCache = adSrc.manualRows;                  // 삭제 버튼은 수동 입력 행에만
  profitFixedCache = fixed;

  // 매출을 못 읽었으면 원장 기반 계산은 아예 하지 않고(숫자를 내지 않음) 서버 정산자료 카드만 보여 줘요.
  // withRecovery:false - 회수·원가환입 승인 칸은 상품 목록(erpProducts)이 필요하고 그 목록을 믿을 수
  // 없는 상태라, 승인 화면을 그리지 않아요(승인은 돈이 걸린 쓰기 동작이에요).
  if (ledgerBlocked) {
    const cms = await cmSettlementState(erpMonth, [], ads, fixed, { withRecovery: false });
    // 금액을 실제로 보여 줄 수 있는 경우 = 확정 결과(PRIMARY) 또는 확정 전이어도 잠정 기여액 자료가 있는 경우(EMPTY).
    // 자료가 없거나 조회 실패면 금액 대신 '상태만' 보여 줘요(0원을 만들지 않음).
    const hasServerAmount = cms.mode === "PRIMARY"
      || !!(cms.mode === "EMPTY" && cms.contribution && !cms.contribution.error && cms.contribution.detail);
    const notice = ledgerBlockedNoticeHtml(ledgerBlocked, { hasSettlement: hasServerAmount });
    if (cms.mode === "OFF") return notice;          // 정산자료 계산이 꺼져 있으면 보여 줄 것이 없어요
    const blockedTail = `
    ${inboundFreightCardHtml(erpMonth)}

    ${AdCosts.cardHtml(adInfo, [], { autoError: adSrc.autoError })}`;
    return notice + profitSettlementHtml(cms, { adInfo, adSrc, tail: blockedTail, controls: profitControlsHtml() });
  }

  const m = computeCmOfMonth(erpMonth, sales, ads, fixed);
  const { td, rows, monthAds, adTotal, fixTotal, t, shipCharged, cmNet, cmRate, op, bepRate, dayRows, acc } = m;
  // 광고비가 미확정이면 공헌이익·영업이익을 확정값처럼 보이지 않게 - 숫자 대신 "미확정"과 근거를 보여줘요
  const cmShown = v => adUndet ? "미확정" : `₩${fmt(v)}`;
  const maxAcc = Math.max(fixTotal, ...dayRows.map(x => Math.abs(x.acc)), 1);

  // BEP 달성 예상일
  let bepMsg = "";
  if (fixTotal > 0) {
    const hit = dayRows.find(x => x.acc >= fixTotal);
    if (hit) {
      bepMsg = `🎉 <b>${hit.d.slice(5)}에 손익분기 돌파</b> — 이후 공헌이익은 그대로 이익입니다`;
    } else if (acc > 0) {
      // '거래가 있었던 날 수'가 아니라 '실제 경과 일수'로 나눠야 속도가 부풀지 않음
      const isThisMonth = erpMonth === td.slice(0, 7);
      const lastDay = new Date(Number(erpMonth.slice(0, 4)), Number(erpMonth.slice(5, 7)), 0).getDate();
      const elapsed = isThisMonth ? Number(td.slice(8, 10)) : lastDay;
      const remain = isThisMonth ? lastDay - elapsed : 0;
      const perDay = acc / Math.max(1, elapsed);
      const need = Math.ceil((fixTotal - acc) / perDay);
      bepMsg = `현재 속도(하루 평균 ₩${fmt(Math.round(perDay))})면 <b>약 ${need}일 더</b> 필요합니다`
        + (isThisMonth
            ? (need > remain
                ? ` — 이번 달 남은 ${remain}일로는 <b style="color:var(--red)">도달이 어렵습니다</b>`
                : ` (이번 달 ${remain}일 남음)`)
            : "");
    } else {
      bepMsg = `손익분기까지 <b>₩${fmt(fixTotal - cmNet)}</b> 남았습니다`;
    }
  }

  // 채널별
  const byCh = {};
  rows.forEach(r => {
    const k = r.channel || "기타";
    if (!byCh[k]) byCh[k] = { revenue: 0, cost: 0, fee: 0, ship: 0, logi: 0, inFreight: 0, cm: 0, ad: 0 };
    const c = cmOfSale(r, shipCharged);
    byCh[k].revenue += c.revenue; byCh[k].cost += c.cost;
    byCh[k].fee += c.fee; byCh[k].ship += c.ship; byCh[k].logi += c.logi; byCh[k].inFreight += c.inFreight; byCh[k].cm += c.cm;
  });
  monthAds.forEach(a => {
    const k = a.channel || "기타";
    if (!byCh[k]) byCh[k] = { revenue: 0, cost: 0, fee: 0, ship: 0, logi: 0, inFreight: 0, cm: 0, ad: 0 };
    // 상단 합계와 같은 기준(부가세 제외)으로 차감해야 두 숫자가 어긋나지 않음
    const net = adNetOf(a);
    byCh[k].ad += net;
    byCh[k].cm -= net;
  });

  // 품목별
  const byProd = {};
  rows.forEach(r => {
    if (!byProd[r.product_id]) byProd[r.product_id] = { qty: 0, revenue: 0, cm: 0, inFreight: 0, freightUnits: 0, bases: new Set() };
    const c = cmOfSale(r, shipCharged);
    byProd[r.product_id].qty += c.qty;
    byProd[r.product_id].revenue += c.revenue;
    byProd[r.product_id].cm += c.cm;
    byProd[r.product_id].inFreight += c.inFreight;
    if (c.freightBasis) {
      byProd[r.product_id].freightUnits += erpFreight.bySale.get(r.id)?.units || 0;
      byProd[r.product_id].bases.add(c.freightBasis);
    }
  });
  const prodList = Object.entries(byProd).sort((a, b) => b[1].cm - a[1].cm);
  const hasFreight = erpFreight.records.length > 0 || t.inFreight > 0;
  const freightBasisTag = bases => bases.size
    ? ` <small style="color:var(--text-sub)">${[...bases].map(InboundFreight.basisLabel).join("·")}</small>` : "";

  const noSetting = erpChannelList.filter(c => !Number(c.fee_rate)).map(c => c.name);
  // 2026-09-15 정산자료 계산이 켜져 있으면 그 결과가 주 결과(맨 위). 기존 운영 계산은 '기존 계산과 비교'(기본 접힘) 안 참고값 -
  // 초록색으로 강조하지 않아요. 꺼져 있으면(OFF) 아래 기존 화면 그대로.
  const cms = await cmSettlementState(erpMonth, sales, ads, fixed, { withRecovery: true });
  const REF = cms.mode !== "OFF";
  const cmCol = v => (REF ? "inherit" : v >= 0 ? "var(--green)" : "var(--red)");
  const refTag = REF ? ` <small class="cm-ref-tag">기존 운영 계산(참고)</small>` : "";
  const controls = profitControlsHtml();

  const legacyTop = `
    <div class="card">
      <div class="card-head">
        ${REF ? `<h2>기존 운영 계산(참고) <small class="cm-ref-sub">${erpMonth} · 이번 달 1일~오늘 · 주문 기준 · 최종값 아님</small></h2>` : `<h2>${erpMonth} 공헌이익</h2>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          ${controls}
        </div>`}
      </div>
      <div class="grid-stats">
        <div class="stat"><div class="stat-label">매출 (부가세 제외)</div>
          <div class="stat-value">₩${fmt(t.revenue)}</div>
          ${vatCfg.enabled && t.outVat ? `<div style="font-size:12px;color:var(--text-sub);margin-top:2px">
            고객이 낸 돈 ₩${fmt(t.gross)} − 부가세 ₩${fmt(t.outVat)}</div>` : ""}</div>
        <div class="stat"><div class="stat-label">변동비 합계</div>
          <div class="stat-value amber">₩${fmt(t.cost + t.fee + t.ship + t.logi + t.inFreight + adTotal)}${adUndet ? " <small>+ 광고비 미확정</small>" : ""}</div></div>
        <div class="stat"><div class="stat-label">${REF ? "공헌이익(참고)" : "공헌이익"}</div>
          <div class="stat-value" style="color:${adUndet ? "var(--amber)" : cmCol(cmNet)}">${cmShown(cmNet)}</div>
          ${adUndet ? `<div style="font-size:12px;color:var(--text-sub);margin-top:2px">확인된 광고비까지 뺀 잠정 ₩${fmt(cmNet)}</div>` : ""}
          ${AdCosts.cmBadge(adInfo)}</div>
        <div class="stat"><div class="stat-label">${REF ? "공헌이익률(참고)" : "공헌이익률"}</div>
          <div class="stat-value ${adUndet ? "amber" : REF ? "" : cmRate >= 30 ? "blue" : "amber"}">${adUndet ? "미확정" : cmRate.toFixed(1) + "%"}</div></div>
      </div>
      ${vatCfg.enabled ? `<p style="font-size:12.5px;color:var(--text-sub);margin-top:10px">
        🧾 모든 금액은 <b>부가세를 뺀 공급가액</b> 기준입니다. 고객이 낸 부가세는 우리 이익이 아니라
        <a onclick="location.hash='#/vat'" style="color:var(--brand);cursor:pointer">나중에 내야 할 돈</a>이라 이익에서 제외합니다.
        (${vatCfg.salePriceIncludesVat ? "판매가=부가세 포함" : "판매가=부가세 별도"} ·
         ${vatCfg.purchaseCostIncludesVat ? "매입원가=부가세 포함" : "매입원가=부가세 별도"} —
        <a onclick="location.hash='#/settings'" style="color:var(--brand);cursor:pointer">설정 변경</a>)</p>` : ""}
      ${t.noCostRows ? `<div style="background:#fff4e6;border:1px solid #ffa94d;border-radius:9px;padding:12px;margin-top:12px;font-size:13px">
        <b style="color:#d9480f">⚠️ 위 공헌이익은 실제보다 부풀려져 있습니다</b><br>
        원가가 등록되지 않은 매출이 <b>${t.noCostRows}줄 (₩${fmt(t.noCostRevenue)})</b> 있습니다.
        이 매출은 원가를 0원으로 계산하므로, 실제 이익은 표시된 금액보다 <b>최소 ₩${fmt(Math.round(t.noCostRevenue * 0.5))} 이상 적습니다</b>.<br>
        <a onclick="location.hash='#/products'" style="color:var(--brand);cursor:pointer;font-weight:600">제품 마스터에서 원가 입력하기 →</a>
      </div>` : ""}
      ${t.unknownChannels.size ? `<div style="background:#fff4e6;border:1px solid #ffa94d;border-radius:9px;padding:12px;margin-top:10px;font-size:13px">
        <b style="color:#d9480f">⚠️ 채널 목록에 없는 이름으로 기록된 매출이 있습니다</b>: ${[...t.unknownChannels].map(esc).join(", ")}<br>
        이 매출들은 수수료·배송비가 0원으로 계산됩니다. 판매채널 화면에서 같은 이름으로 등록하거나, 매출의 채널명을 맞춰 주세요.
      </div>` : ""}
      ${noSetting.length ? `<p style="color:var(--text-sub);font-size:13px;margin-top:8px">
        ℹ️ 수수료율 0%: ${noSetting.map(esc).join(", ")} — 오픈마켓이라면
        <a onclick="location.hash='#/channels'" style="color:var(--brand);cursor:pointer">수수료율을 입력하세요</a>.</p>` : ""}
    </div>`;

  const legacyRest = `
    <div class="card">
      <h2>변동비 구성${refTag}</h2>
      <div class="table-wrap"><table class="cm-list">
        <thead><tr><th>항목</th><th class="num">금액</th><th class="num">매출 대비</th></tr></thead>
        <tbody>
          <tr><td>매출액</td><td class="num"><b>₩${fmt(t.revenue)}</b></td><td class="num">100%</td></tr>
          ${[["상품원가", t.cost], ["판매수수료", t.fee], ["출고배송비", t.ship],
             ["물류비 (로켓그로스 등)", t.logi], ["입고 트럭 운송비", t.inFreight], ["쿠팡 광고비", adTotal]]
            .filter(([label, v]) => v > 0 || !(label.startsWith("물류비") || (label.startsWith("입고") && !hasFreight))).map(([label, v]) => {
              const undet = adUndet && label === "쿠팡 광고비";
              return `
            <tr><td style="padding-left:18px;color:var(--text-sub)">− ${label}${undet
                ? ` <small style="color:var(--amber)">미확정 ${adInfo.undeterminedDays.length}일 제외</small>`
                : label === "쿠팡 광고비" && adInfo.state === AdCosts.STATE.ROUNDING_DIFFERENCE
                ? ` <small style="color:var(--amber)">잠정 · 쿠팡 기간 합계와 ${fmt(Math.abs(adInfo.recon.diff))}원 차이</small>`
                : label === "입고 트럭 운송비"
                ? ` <small>판매 수량에 배부된 공급가액만${freightBasisTag(t.freightBases)}</small>` : ""}</td>
              <td class="num">${undet ? `미확정 (확인된 ₩${fmt(v)})` : `₩${fmt(v)}`}</td>
              <td class="num">${t.revenue ? (v / t.revenue * 100).toFixed(1) : 0}%</td></tr>`; }).join("")}
          <tr style="border-top:2px solid var(--line)">
            <td><b>= 공헌이익${REF ? " (기존 운영 계산 · 참고)" : ""}</b></td>
            <td class="num"><b style="color:${adUndet ? "var(--amber)" : cmCol(cmNet)}">${cmShown(cmNet)}</b>${adUndet
              ? `<div style="font-size:12px;color:var(--text-sub)">잠정 ₩${fmt(cmNet)}</div>` : ""}</td>
            <td class="num"><b>${adUndet ? "—" : cmRate.toFixed(1) + "%"}</b></td></tr>
          <tr><td style="padding-left:18px;color:var(--text-sub)">− 고정비 (월)</td>
            <td class="num">₩${fmt(fixTotal)}</td><td class="num">—</td></tr>
          <tr style="border-top:2px solid var(--line)">
            <td><b>= 영업이익</b></td>
            <td class="num"><b style="color:${adUndet ? "var(--amber)" : cmCol(op)}">${cmShown(op)}</b></td>
            <td class="num">${adUndet ? "—" : t.revenue ? (op / t.revenue * 100).toFixed(1) + "%" : "—"}</td></tr>
        </tbody>
      </table></div>
      ${fixTotal ? `
        <div style="margin-top:16px">
          <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:6px">
            <span>손익분기 달성률</span><b>${bepRate}%</b></div>
          <div class="bar bar-lg">
            <div class="bar-fill ${bepRate >= 100 ? "green" : ""}" style="width:${Math.max(0, bepRate)}%"></div>
          </div>
          <p style="font-size:13px;color:var(--text-sub);margin-top:8px">${bepMsg}</p>
        </div>` : `
        <p style="color:var(--text-sub);font-size:13px;margin-top:12px">
          ※ 고정비를 등록하면 손익분기가 표시됩니다.</p>`}
    </div>

    <div class="card">
      <h2>일별 공헌이익 누적${refTag}</h2>
      ${dayRows.length ? `
      <div class="table-wrap"><table class="cm-days">
        <thead><tr><th>일자</th><th class="num">매출</th><th class="num">공헌이익</th><th class="num">누적</th><th style="min-width:120px">누적 추이</th></tr></thead>
        <tbody>${dayRows.map(x => {
          const w = Math.min(100, Math.round(Math.abs(x.acc) / maxAcc * 100));
          const over = fixTotal && x.acc >= fixTotal;
          return `<tr>
            <td class="cm-d">${esc(x.d.slice(5))}</td>
            <td class="num cm-rev" data-label="매출">₩${fmt(x.revenue)}</td>
            <td class="num cm-cm" data-label="공헌이익" style="color:${cmCol(x.cm)}">₩${fmt(x.cm)}</td>
            <td class="num cm-acc" data-label="누적"><b>₩${fmt(x.acc)}</b></td>
            <td class="cm-bar"><div class="bar" style="height:10px">
              <div class="bar-fill ${x.acc < 0 ? "red" : over && !REF ? "green" : ""}" style="width:${w}%"></div></div></td>
          </tr>`; }).join("")}
        </tbody>
      </table></div>
      ${fixTotal ? `<p style="font-size:12px;color:var(--text-sub);margin-top:8px">
        막대는 월 고정비 ₩${fmt(fixTotal)} 기준입니다. 초록색이면 그 날짜에 손익분기를 넘긴 상태입니다.</p>` : ""}
      ` : `<div class="table-wrap"><table><tbody><tr><td class="empty">${erpMonth} 매출이 없습니다</td></tr></tbody></table></div>`}
    </div>

    <div class="card">
      <h2>채널별 공헌이익${refTag}</h2>
      <div class="table-wrap"><table class="erp-cards cm-cards">
        <thead><tr><th>채널</th><th class="num">매출</th><th class="num">원가</th><th class="num">수수료</th><th class="num">배송비</th><th class="num">물류비</th>${hasFreight ? '<th class="num">입고 운송비</th>' : ""}<th class="num">광고비</th><th class="num">공헌이익</th><th class="num">이익률</th></tr></thead>
        <tbody>${Object.keys(byCh).length ? Object.entries(byCh)
          .sort((a, b) => b[1].cm - a[1].cm).map(([k, v]) => `
          <tr>
            <td class="erp-card-head"><b>${esc(k)}</b><button type="button" class="erp-m-toggle" aria-expanded="false" onclick="ErpUi.toggleCard(this)">세부 보기</button></td>
            <td class="num" data-label="매출">₩${fmt(v.revenue)}</td>
            <td class="num" data-label="원가">₩${fmt(v.cost)}</td>
            <td class="num" data-label="수수료">₩${fmt(v.fee)}</td>
            <td class="num erp-m-detail" data-label="배송비">₩${fmt(v.ship)}</td>
            <td class="num" data-label="물류비">${v.logi ? "₩" + fmt(v.logi) : '<span style="color:var(--text-sub)">—</span>'}</td>
            ${hasFreight ? `<td class="num erp-m-detail" data-label="입고 운송비">${v.inFreight ? "₩" + fmt(Math.round(v.inFreight)) : '<span style="color:var(--text-sub)">—</span>'}</td>` : ""}
            <td class="num" data-label="광고비">₩${fmt(v.ad)}</td>
            <td class="num cm-key" data-label="공헌이익"><b style="color:${cmCol(v.cm)}">₩${fmt(v.cm)}</b></td>
            <td class="num" data-label="이익률">${v.revenue ? (v.cm / v.revenue * 100).toFixed(1) + "%" : "—"}</td>
          </tr>`).join("") : `<tr><td colspan="${hasFreight ? 10 : 9}" class="empty">데이터가 없습니다</td></tr>`}
        </tbody>
      </table></div>
    </div>

    <div class="card">
      <h2>품목별 공헌이익${refTag}</h2>
      <div class="table-wrap"><table class="erp-cards cm-cards">
        <thead><tr><th>품목</th><th class="num">수량</th><th class="num">매출</th>${hasFreight ? '<th class="num">입고 운송비<br><small>판매분 배부</small></th>' : ""}<th class="num">공헌이익</th><th class="num">이익률</th><th class="num">개당 이익</th></tr></thead>
        <tbody>${prodList.length ? prodList.map(([pid, v]) => {
          const rate = v.revenue ? (v.cm / v.revenue * 100) : 0;
          return `<tr>
            <td class="erp-card-head"><b>${esc(prodName(pid))}</b><button type="button" class="erp-m-toggle" aria-expanded="false" onclick="ErpUi.toggleCard(this)">세부 보기</button></td>
            <td class="num" data-label="수량">${fmt(v.qty)}</td>
            <td class="num" data-label="매출">₩${fmt(v.revenue)}</td>
            ${hasFreight ? `<td class="num erp-m-detail" data-label="입고 운송비">${v.inFreight ? `<div>₩${fmt(Math.round(v.inFreight))}${freightBasisTag(v.bases)}
              <div style="font-size:11.5px;color:var(--text-sub)">${fmt(v.freightUnits)}개 × ₩${fmt(Math.round(v.inFreight / v.freightUnits))}</div></div>`
              : '<span style="color:var(--text-sub)">—</span>'}</td>` : ""}
            <td class="num cm-key" data-label="공헌이익"><b style="color:${cmCol(v.cm)}">₩${fmt(v.cm)}</b></td>
            <td class="num" data-label="이익률" style="color:${rate < 15 ? "#d9480f" : "inherit"}">${rate.toFixed(1)}%</td>
            <td class="num erp-m-detail" data-label="개당 이익">₩${fmt(v.qty ? Math.round(v.cm / v.qty) : 0)}</td>
          </tr>`; }).join("") : `<tr><td colspan="${hasFreight ? 7 : 6}" class="empty">데이터가 없습니다</td></tr>`}
        </tbody>
      </table></div>
      <p style="font-size:12px;color:var(--text-sub);margin-top:10px">
        ※ 이익률 15% 미만은 주황색입니다. 많이 팔릴수록 손해인 상품을 여기서 잡아냅니다.</p>
    </div>`;

  const tail = `
    ${inboundFreightCardHtml(erpMonth)}

    ${AdCosts.cardHtml(adInfo, [], { autoError: adSrc.autoError })}`;
  if (!REF) return legacyTop + legacyRest + tail;
  return profitSettlementHtml(cms, { adInfo, adSrc, tail, controls });
}

// 정산자료 기준 공헌이익(서버 계산) 부분만 그린다. 정상 화면과 '원장 차단' 화면이 *같은 코드*를
// 쓰도록 떼어냈어요 - 한쪽만 고쳐져 서로 달라지는 일을 막습니다. 원장에서 온 값은 하나도 안 씁니다.
function profitSettlementHtml(cms, { adInfo, adSrc, tail, controls }) {
  // 2026-10-01 저장 스냅샷이 같은 달 최신 계산보다 앞선 중간값이면 '이전 중간 스냅샷' 표시 · 이미 해결된 세이버 VAT 경고 제외(금액 그대로)
  const curView = cms.mode === "PRIMARY" && CmSettlement.snapshotView
    ? CmSettlement.snapshotView(cms.cur, cms.contribution && !cms.contribution.error && cms.contribution.detail, erpMonth) : cms.cur;
  const mainHtml = cms.mode === "PRIMARY"
    ? CmSettlement.primaryHtml(curView, { month: erpMonth, recovery: cms.recovery, controls })
    : CmSettlement.noticeHtml(cms.mode, { month: erpMonth, error: cms.error, controls });
  // 2026-09-16 최신 자료 기여액(월 공통비 차감 전) - 확정 공헌이익 카드 아래 별도 카드. 이름·표를 섞지 않아요.
  // 2026-10-22 확정 결과가 없는 달에도 최신 잠정 카드를 보여 줘요(확정값이 없으면 '없음'으로 두고 0원으로 만들지 않아요).
  const confirmedMain = (cms.cur && cms.cur.MAIN) || null;
  const contribHtml = cms.mode !== "OFF" && cms.mode !== "ERROR" && cms.contribution && CmSettlement.contributionHtml
    ? CmSettlement.contributionHtml(cms.contribution, { confirmed: confirmedMain }) : "";
  const newestFirst = cms.contribution && cms.contribution.detail
    && cms.contribution.detail.provisional_cm && cms.contribution.detail.provisional_cm.is_confirmed === false
    && (!confirmedMain || String(cms.contribution.detail.period_end) > String(confirmedMain.period_end));
  // 2026-09-30 공헌이익 화면 단순 보기(사용자 승인 목업): 이 달 최신 잠정 공헌이익이 있으면 4칸 + 한 줄 흐름 + 확인할 일만 먼저,
  // 계산표·광고비·반품·운송비·출처는 '상세보기', 저장된 스냅샷은 '이전 계산 보기'로 접어요. 숫자·계산은 그대로(표현만).
  // 검산이 맞지 않거나 다른 달이면 아래 기존 화면 그대로.
  const simple = profitSimpleHtml(cms, { adInfo, mainHtml, tail: { ad: AdCosts.cardHtml(adInfo, [], { autoError: adSrc.autoError }), freight: inboundFreightCardHtml(erpMonth) } });
  if (simple) return simple;
  return `${newestFirst ? contribHtml : mainHtml}
    ${newestFirst ? mainHtml : contribHtml}
    ${tail}`;
}

function profitSimpleHtml(cms, { adInfo, mainHtml, tail }) {
  const c = cms.contribution;
  const d = c && !c.error && c.detail;
  // 2026-10-22 확정 결과가 없는 달(EMPTY)에도 최신 잠정 계산이 있으면 단순 보기를 그려요 - 제목·배지는 '잠정' 그대로.
  if (!["PRIMARY", "EMPTY"].includes(cms.mode) || !globalThis.CmSimple || !d || d.month !== erpMonth) return "";
  const m = CmSimple.model(d);
  if (!m.ok) { console.warn("공헌이익 단순 보기 생략:", m.why); return ""; }
  const updated = CmSettlement.kstTime(c.lastSuccessAt);
  const stale = CmSettlement.contribStale && CmSettlement.contribStale(c);
  const settingsHtml = `<label class="cms-mi">월 선택 ${monthPicker()}</label>
    <button type="button" class="cms-mi" onclick="openAdModal()">＋ 수동 광고비 입력 <span>›</span></button>
    <button type="button" class="cms-mi" onclick="openFixedModal()">고정비 설정 <span>›</span></button>
    <div class="cms-mi">${AdCosts.refreshButtonHtml ? AdCosts.refreshButtonHtml(erpMonth) : ""}</div>
    <button type="button" class="cms-mi" onclick="downloadMonthlySettlement('${prevMonthOf(erpMonth)}')">${Number(prevMonthOf(erpMonth).slice(5))}월 최종 정산서 PNG <span>›</span></button>
    <button type="button" class="cms-mi" onclick="downloadMonthlySettlement('${erpMonth}')">${Number(String(erpMonth).slice(5))}월 최종 정산서 PNG <span>›</span></button>`;
  const top = CmSimple.topHtml(m, d, { settingsHtml, updated: updated.replace(/^\d{4}-/, "").replace(/ KST$/, ""),
    staleHtml: stale ? `<p class="cmv2-fail" role="alert">${esc(stale)}</p>` : "" });
  return top.replace("<!--cms-more-->", CmSimple.moreHtml(d, m, { adInfo, adCardHtml: tail.ad, freightCardHtml: tail.freight,
    previousHtml: mainHtml, updatedAt: updated,
    previousLabel: CmSettlement.snapshotLabel ? CmSettlement.snapshotLabel(cms.cur, d, erpMonth) : "" }));
}

let profitAdsCache = [], profitFixedCache = [];

// 2026-09-11 입고 트럭 운송비 카드 - 운송 묶음 ID·배분 근거(총 PLT, PLT 비율)·예상/실제·판매분/재고원가/입고 전 구분.
// 단위당 금액은 내부에서 소수 그대로 계산하고 여기서만 반올림해 보여줘요.
function inboundFreightCardHtml(month) {
  if (erpFreight.error) {
    return `<div class="card"><h2>입고 트럭 운송비</h2><p role="alert" style="font-size:13px;color:var(--amber)">
      ${ErpUi.badge("error", { text: "운송비 기록 조회 실패" })}
      입고 운송비 기록을 읽지 못해 이번 공헌이익에는 입고 운송비가 빠져 있어요 (${esc(erpFreight.error)}).</p></div>`;
  }
  const hist = erpFreight.history || [];
  if (!erpFreight.records.length && !hist.length) return "";
  const won = v => `₩${fmt(Math.round(v))}`;
  // 2026-09-13 [ERP UI 정리] 위쪽 요약(기록별 계산값을 더하기만 - 새 계산 없음) · 기록마다 예상/실제·단계 배지 · 배분 표는 펼쳐보기
  const recs = erpFreight.records;
  const sum = f => recs.reduce((a, r) => a + f(r), 0);
  const STAGE_KIND = { BEFORE_RECEIPT: "awaiting", PARTIAL_RECEIPT: "awaiting", RECEIVED: "ok" };
  const summary = ErpUi.summaryHtml([
    { label: "신규 운송 기록", value: `${recs.length}건`, kind: "info", sub: "이 카드의 운송 묶음 기록만" },
    { label: "실제 청구", value: `${recs.filter(r => r.basis === "ACTUAL").length}건`, kind: "ok" },
    { label: "예상", value: `${recs.filter(r => r.basis !== "ACTUAL").length}건`, kind: "pending", sub: "청구금액 등록 전" },
    { label: `${month} 신규 기록 판매분`, value: won(sum(r => InboundFreight.soldInMonth(r, month))), kind: "info", sub: "과거 청구서 배분은 위 최신 공헌이익 카드에 별도 표시" },
    { label: "재고원가로 남음", value: won(sum(r => r.inventorySupply)), kind: "muted" },
    { label: "입고 전(예상)", value: won(sum(r => r.pendingSupply)), kind: "awaiting", sub: "공헌이익 차감 없음" },
    { label: "이력(합산 안 함)", value: `${hist.length}건`, kind: "muted", hidden: !hist.length },
  ], { compact: true, label: "입고 트럭 운송비 요약" });
  const rows = recs.map(r => {
    const c = r.cost;
    const po = c.purchase_orders?.po_no || "";
    const basis = r.basis === "ACTUAL"
      ? `${ErpUi.badge("ok", { text: "실제 청구" })}${c.carrier_invoice_ref ? ` <small>${esc(c.carrier_invoice_ref)}</small>` : ""}${c.invoice_date ? ` <small>${esc(c.invoice_date)}</small>` : ""}`
        + (r.estimate ? ` <small style="color:var(--text-sub)">예상 ${won(r.estimate.gross)}은 교체됨(중복 반영 없음)</small>` : "")
      : `${ErpUi.badge("pending", { text: "예상" })} <small style="color:var(--text-sub)">운송업체 청구금액 등록 전</small>`;
    return `
      <div class="erp-fr-rec" style="border-top:1px solid var(--line);padding-top:12px;margin-top:12px">
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-size:13.5px">
          <b>${esc(po)}</b> ${basis}
          ${ErpUi.badge(STAGE_KIND[r.stage] || "info", { text: InboundFreight.STAGE_LABEL[r.stage] || r.stage })}
        </div>
        <div style="font-size:13px;margin:6px 0 2px"><b>결제 총액</b> ${won(r.gross)} (VAT 포함) = 공급가액 ${won(r.supply)} + 매입 VAT ${won(r.vat)}
          · ${esc(month)} 판매분 차감 <b>${won(InboundFreight.soldInMonth(r, month))}</b> · 재고원가로 남음 ${won(r.inventorySupply)}</div>
        <details class="erp-fr-detail">
          <summary style="cursor:pointer;font-size:12.5px;color:var(--text-sub);line-height:1.7">
            운송 묶음 ID <code title="${esc(c.shipment_group_id)}">${esc(String(c.shipment_group_id).slice(0, 8))}</code> ·
            배분 근거 총 ${fmt(r.totalPlt)}PLT, ${esc(r.ratio)} (PLT 비율, 마지막 행이 원 단위 차이 흡수) · 상품 ${r.allocs.length}개 배분 보기 ›</summary>
          <p style="font-size:12px;color:var(--text-sub);margin:4px 0 6px">공헌이익에는 공급가액만, VAT 는 부가세 화면으로</p>
          <div class="erp-table-wrap"><table class="erp-table erp-cards">
            <thead><tr><th class="erp-sticky">상품</th><th class="num">PLT</th><th class="num">수량</th><th class="num">배분 공급가액</th><th class="num">개당</th>
              <th class="num">입고</th><th class="num">${esc(month)} 판매분 차감</th><th class="num">누적 판매분 차감</th>
              <th class="num">재고원가로 남음</th><th class="num">입고 전(예상)</th></tr></thead>
            <tbody>${r.allocs.map(a => `
              <tr>
                <td class="erp-sticky erp-card-head"><b>${esc(prodName(a.product_id))}</b>${a.rounding_adjusted ? ' <small style="color:var(--text-sub)">원 단위 조정</small>' : ""}</td>
                <td class="num" data-label="PLT">${fmt(a.pallet_count)}</td>
                <td class="num" data-label="수량">${fmt(a.qty)}</td>
                <td class="num" data-label="배분 공급가액">${won(a.allocated_supply)}</td>
                <td class="num" data-label="개당">${won(a.perUnit)}</td>
                <td class="num" data-label="입고">${fmt(a.receivedQty)}</td>
                <td class="num" data-label="${esc(month)} 판매분 차감">${a.soldByMonth[month] ? won(a.soldByMonth[month]) : "—"}</td>
                <td class="num" data-label="누적 판매분 차감">${a.soldSupply ? `<span>${won(a.soldSupply)} <small>(${fmt(a.soldQty)}개)</small></span>` : "—"}</td>
                <td class="num" data-label="재고원가로 남음">${a.inventorySupply ? won(a.inventorySupply) : "—"}</td>
                <td class="num" data-label="입고 전(예상)">${a.pendingSupply ? won(a.pendingSupply) : "—"}</td>
              </tr>`).join("")}
            </tbody>
            <tfoot><tr><td class="erp-sticky"><b>합계</b></td><td class="num" data-label="PLT">${fmt(r.totalPlt)}</td><td class="num" data-label="수량">${fmt(r.allocs.reduce((s, a) => s + a.qty, 0))}</td>
              <td class="num" data-label="배분 공급가액"><b>${won(r.supply)}</b></td><td></td><td class="num" data-label="입고">${fmt(r.receivedQty)}</td>
              <td class="num" data-label="${esc(month)} 판매분 차감">${won(InboundFreight.soldInMonth(r, month))}</td><td class="num" data-label="누적 판매분 차감">${won(r.soldSupply)}</td>
              <td class="num" data-label="재고원가로 남음">${won(r.inventorySupply)}</td><td class="num" data-label="입고 전(예상)">${won(r.pendingSupply)}</td></tr></tfoot>
          </table></div>
        </details>
      </div>`;
  }).join("");
  const HIST_KIND = { NEEDS_REVIEW: "check" };
  return `
    <div class="card">
      <div class="card-head"><h2>입고 트럭 운송비</h2></div>
      <p class="cmv2-note">이 카드는 신규 운송 묶음 기록만 집계해요. 8월 리파코→쿠팡 운반비 6건 중 ${esc(month)} 판매분은 위 최신 잠정 공헌이익 카드의 ‘판매분 입고 운반비’에 반영돼요.</p>
      ${summary}
      <details class="erp-help"><summary>운송비는 언제 공헌이익에서 빠지나요?</summary>
        운송 묶음(트럭 1대)마다 한 번만 기록해요. 입고 전에는 예상 원가로만 보이고 공헌이익에서 빼지 않아요.
        입고되면 그 수량의 재고원가에 얹고, 쿠팡 재고에서 먼저 들어온 것부터 팔린 것으로 보고
        <b>실제 판매된 수량만큼만</b> 상품별 공헌이익에서 빼요. 안 팔린 재고분은 재고원가로 남아요.</details>
      ${rows}
      ${hist.length ? `<details class="erp-fr-hist" style="border-top:1px dashed var(--line);margin-top:12px;padding-top:8px;font-size:12.5px;color:var(--text-sub);line-height:1.7">
        <summary style="cursor:pointer"><b>이력 (합산 안 함)</b> ${hist.length}건</summary>${hist.map(c => `<div>${esc(c.purchase_orders?.po_no || "")} · 운송 묶음 <code title="${esc(c.shipment_group_id)}">${esc(String(c.shipment_group_id).slice(0, 8))}</code>
          · ${won(c.gross_amount)} (VAT 포함) · ${ErpUi.badge(HIST_KIND[c.status] || "muted", { text: InboundFreight.STATUS_LABEL[c.status] || c.status, small: true })}${c.superseded_by_freight_id ? ` → 새 기록 <code>${esc(String(c.superseded_by_freight_id).slice(0, 8))}</code>` : ""}</div>`).join("")}</details>` : ""}
    </div>`;
}

/* ---------- 부가세 ---------- */
// 부가세 신고는 분기 단위. 1기 예정(1~3월)·확정(4~6월), 2기 예정(7~9월)·확정(10~12월)
const VAT_PERIODS = [
  { key: "1", label: "1~3월", months: ["01", "02", "03"], due: "4월 25일" },
  { key: "2", label: "4~6월", months: ["04", "05", "06"], due: "7월 25일" },
  { key: "3", label: "7~9월", months: ["07", "08", "09"], due: "10월 25일" },
  { key: "4", label: "10~12월", months: ["10", "11", "12"], due: "1월 25일" },
];
function vatPeriodOf(dateStr) {
  const m = String(dateStr).slice(5, 7);
  return VAT_PERIODS.find(p => p.months.includes(m));
}

async function viewVat() {
  const { sales, buys, costs } = await loadErpBase();
  const ads = adRowsAll(await loadAdSources());
  const td = today();
  const year = erpMonth.slice(0, 4);

  const calc = period => {
    const inRange = d => String(d).slice(0, 4) === year && period.months.includes(String(d).slice(5, 7)) && String(d) <= td;
    const s = sales.filter(r => inRange(r.date));
    const b = buys.filter(r => inRange(r.date));
    const c = costs.filter(r => inRange(r.date));
    const a = ads.filter(r => inRange(r.date));
    const prodOf = id => erpProducts.find(p => p.id === id);
    // 매출세액 = 고객에게 받은 부가세 (면세 상품은 0)
    const outVat = s.reduce((sum, r) => sum + saleVat(r.amount, prodOf(r.product_id)), 0);
    // 과세표준은 과세 매출만. 면세 매출은 신고서의 별도 칸이라 나눠서 보여줘야 함
    const taxableNet = s.filter(r => isTaxable(prodOf(r.product_id)))
      .reduce((sum, r) => sum + saleNet(r.amount, prodOf(r.product_id)), 0);
    const freeNet = s.filter(r => !isTaxable(prodOf(r.product_id)))
      .reduce((sum, r) => sum + Number(r.amount), 0);
    // 매입세액 = 우리가 낸 부가세 (공제받음)
    const buyVatSum = b.reduce((sum, r) => sum + buyVat(r.amount, prodOf(r.product_id)), 0);
    const buyNetSum = b.reduce((sum, r) => sum + buyNet(r.amount, prodOf(r.product_id)), 0);
    const costVat = c.reduce((sum, r) => sum + expVat(r.amount), 0);
    const adVat = a.reduce((sum, r) => sum + adVatOf(r), 0);
    // 판매수수료·출고배송비에 붙은 부가세도 공제 대상 — 커머스에서 금액이 가장 큰 항목
    const shipCharged = shipChargedRows(s);
    const feeShipVat = s.reduce((sum, r) => sum + cmOfSale(r, shipCharged).feeShipVat, 0);
    // 2026-09-11 입고 트럭 운송비 매입 VAT - 운송업체 실제 청구(ACTUAL)만 청구일 분기에. 예상은 아래에 따로.
    const fr = InboundFreight.vatRows(erpFreight.costs, inRange);
    const freightVat = fr.actualVat;
    const inVat = buyVatSum + costVat + adVat + feeShipVat + freightVat;
    return { period, outVat, inVat, pay: outVat - inVat, taxableNet, freeNet, buyNetSum,
             costVat, adVat, buyVatSum, feeShipVat, freightVat, freightSupply: fr.actualSupply,
             saleCnt: s.length, buyCnt: b.length };
  };
  const frEst = InboundFreight.vatRows(erpFreight.costs, () => false);
  const periods = VAT_PERIODS.map(calc);
  // 선택한 연도가 올해가 아니면 '진행 중' 분기가 없음 (지난 해는 전 분기가 확정)
  const isThisYear = year === td.slice(0, 4);
  const nowP = isThisYear ? vatPeriodOf(td) : null;
  const cur = nowP ? periods.find(p => p.period.key === nowP.key) : periods[periods.length - 1];
  const yearPay = periods.reduce((s, p) => s + p.pay, 0);

  return `
    <div class="card">
      <div class="card-head"><h2>${year}년 부가세</h2>${monthPicker()}</div>
      ${vatCfgWarning()}
      ${!vatCfg.enabled ? `<p style="color:var(--text-sub);font-size:13.5px">
        부가세 계산이 <b>꺼져 있습니다</b>.
        일반과세자라면 <a onclick="location.hash='#/settings'" style="color:var(--brand);cursor:pointer">설정에서 켜 주세요</a>.</p>` : `
      <div class="grid-stats">
        <div class="stat"><div class="stat-label">${isThisYear ? "이번 분기" : "마지막 분기"} (${cur.period.label}) 낼 세금</div>
          <div class="stat-value ${cur.pay >= 0 ? "red" : "green"}">₩${fmt(Math.abs(cur.pay))}</div>
          <div style="font-size:12px;color:var(--text-sub);margin-top:2px">
            ${cur.pay >= 0 ? `${cur.period.due}까지 납부` : "환급 예상"}</div></div>
        <div class="stat"><div class="stat-label">받은 부가세 (매출세액)</div>
          <div class="stat-value">₩${fmt(cur.outVat)}</div></div>
        <div class="stat"><div class="stat-label">낸 부가세 (매입세액)</div>
          <div class="stat-value">₩${fmt(cur.inVat)}</div></div>
        <div class="stat"><div class="stat-label">${year}년 전체 예상</div>
          <div class="stat-value">₩${fmt(yearPay)}</div></div>
      </div>
      <div style="background:var(--brand-light);border-radius:9px;padding:14px;margin-top:14px;font-size:13.5px;line-height:1.7">
        <b>부가세는 우리 돈이 아닙니다.</b><br>
        물건을 팔 때 고객에게서 <b>부가세를 대신 받아 두었다가</b>, 분기마다 나라에 냅니다.
        대신 우리가 물건을 사면서 낸 부가세는 빼 줍니다.<br><br>
        <b>낼 세금 = 받은 부가세 − 낸 부가세</b><br>
        ${cur.period.label} = ₩${fmt(cur.outVat)} − ₩${fmt(cur.inVat)} = <b style="color:${cur.pay >= 0 ? "var(--red)" : "var(--green)"}">₩${fmt(cur.pay)}</b>
        ${cur.pay < 0 ? " (마이너스면 돌려받습니다)" : ""}<br><br>
        <span style="color:var(--text-sub)">낸 부가세에는 상품 매입 ₩${fmt(cur.buyVatSum)},
        판매수수료·배송비 ₩${fmt(cur.feeShipVat)}, 택배·운송비 ₩${fmt(cur.costVat)}, 광고비 ₩${fmt(cur.adVat)}${
        cur.freightVat ? `, 입고 트럭 운송비 ₩${fmt(cur.freightVat)} (공급가액 ₩${fmt(cur.freightSupply)}, 실제 청구)` : ""}가 들어 있습니다.</span>
      </div>
      ${frEst.estimateCount ? `<div style="border:1px dashed var(--line);border-radius:9px;padding:12px;margin-top:10px;font-size:13px;line-height:1.7">
        <b>입고 트럭 운송비 (예상 ${frEst.estimateCount}건)</b> — 공급가액 ₩${fmt(frEst.estimateSupply)} / 매입 VAT ₩${fmt(frEst.estimateVat)}<br>
        <span style="color:var(--text-sub)">운송업체 실제 청구금액(세금계산서)이 등록되면 그 청구일 분기의 낸 부가세에 들어가요.
        지금은 예상값이라 위 합계에 넣지 않았어요.</span></div>` : ""}`}
    </div>

    ${!vatCfg.enabled ? "" : `
    <div class="card">
      <h2>분기별 내역</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>분기</th><th class="num">과세 매출<br><small>부가세 제외</small></th><th class="num">면세 매출</th>
          <th class="num">받은 부가세</th><th class="num">매입<br><small>부가세 제외</small></th><th class="num">낸 부가세</th>
          <th class="num">낼 세금</th><th>납부기한</th><th></th></tr></thead>
        <tbody>${periods.map(p => {
          const isNow = nowP && p.period.key === nowP.key;
          return `
          <tr ${isNow ? 'style="background:var(--brand-light)"' : ""}>
            <td><b>${p.period.label}</b>${isNow ? ' <span class="chip mine">진행 중</span>' : ""}</td>
            <td class="num">₩${fmt(p.taxableNet)}</td>
            <td class="num">${p.freeNet ? "₩" + fmt(p.freeNet) : '<span style="color:var(--text-sub)">—</span>'}</td>
            <td class="num">₩${fmt(p.outVat)}</td>
            <td class="num">₩${fmt(p.buyNetSum)}</td>
            <td class="num">₩${fmt(p.inVat)}</td>
            <td class="num"><b style="color:${p.pay >= 0 ? "var(--red)" : "var(--green)"}">₩${fmt(p.pay)}</b></td>
            <td>${p.period.due}</td>
            <td>${p.pay > 0
              ? `<button class="btn sm secondary" onclick="registerVatPlan(${p.pay}, '${p.period.label}', '${p.period.due}', '${year}')">나갈 돈 등록</button>`
              : ""}</td>
          </tr>`; }).join("")}
        </tbody>
      </table></div>
      <p style="font-size:12px;color:var(--text-sub);margin-top:10px">
        ※ <b>낸 부가세</b> = 상품 매입 + 판매수수료 + 출고배송비 + 택배·운송비 + 입고 트럭 운송비(실제 청구) + 광고비에 붙은 부가세를 모두 합한 금액입니다.<br>
        ※ 과세표준(과세 매출)과 면세 매출은 신고서에서 칸이 다르므로 나눠서 표시합니다.<br>
        ※ 실제 신고는 세무대리인을 통해 하시고, 이 화면은 <b>미리 준비하고 자금을 확보하기 위한 참고용</b>입니다.
      </p>
    </div>

    <div class="card">
      <h2>💰 세금 낼 돈 미리 챙겨두기</h2>
      <p style="font-size:13.5px;color:var(--text-sub);margin-bottom:12px">
        부가세는 통장에 있는 돈처럼 보이지만 <b>나중에 나갈 돈</b>입니다.
        미리 '나갈 돈'으로 등록해 두면 자금 예측에 반영되어, 납부일에 당황하지 않습니다.
        위 표에서 분기마다 <b>[나갈 돈 등록]</b>을 누르면 납부기한 날짜로 등록됩니다.</p>
      ${cur.pay > 0 ? `
        <button class="btn" onclick="registerVatPlan(${cur.pay}, '${cur.period.label}', '${cur.period.due}', '${year}')">
          ${cur.period.label} 부가세 ₩${fmt(cur.pay)}을(를) 나갈 돈으로 등록</button>
        ${isThisYear ? `<p style="font-size:12px;color:var(--text-sub);margin-top:8px">
          ※ 분기가 끝나기 전이라 금액은 계속 늘어납니다. 분기 마감 후 다시 등록하면 정확합니다.</p>` : ""}
      ` : `<p style="color:var(--text-sub);font-size:13px">${cur.period.label}은 낼 세금이 없습니다 (환급 또는 0원).</p>`}
    </div>`}`;
}

async function registerVatPlan(amount, label, due, year) {
  // 납부일은 '그 분기가 속한 연도' 기준. 4분기(10~12월)만 다음 해 1월 25일
  const y = Number(year || today().slice(0, 4));
  const mm = { "4월 25일": "04", "7월 25일": "07", "10월 25일": "10", "1월 25일": "01" }[due];
  const yy = mm === "01" ? y + 1 : y;
  const date = `${yy}-${mm}-25`;
  if (date < today() && !confirm(
    `${date}은 이미 지난 날짜입니다.\n(${label} 부가세 납부기한)\n\n그래도 등록할까요?`)) return;
  if (!confirm(`${label} 부가세 ₩${fmt(amount)}을(를)\n${date} 나갈 돈으로 등록할까요?`)) return;
  const { error } = await sb.from("cash_plans").insert({
    date, kind: "출금", title: `부가세 납부 (${label})`, amount, repeat: "없음", created_by: me.name,
  });
  if (error) return toast("등록에 실패했습니다");
  toast("자금일보의 '나갈 돈'에 등록되었습니다");
  location.hash = "#/cash";
}

function openAdModal() {
  const chOpts = erpChannels.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>수동 광고비 입력</h3>
        <p style="font-size:12.5px;color:var(--text-sub);margin:-4px 0 10px">
          쿠팡 광고비는 ${AdCosts.AUTO_START_DATE}부터 GCP가 자동수집해요. 그 이후 날짜에 수동으로 넣은 금액은
          자동수집과 중복될 수 있어 <b>보정 사유를 적은 경우에만</b> 공헌이익에 더해지고,
          사유가 없으면 "중복 확인 필요"로 표시되고 계산에서 빠집니다.</p>
        <div class="form-grid">
          <div class="field"><label>일자 *</label><input id="ad-date" type="date" value="${today()}"></div>
          <div class="field"><label>채널</label>
            <select id="ad-ch"><option value="">전체 (공통)</option>${chOpts}</select></div>
          <div class="field full"><label>금액(원) *${vatTag("exp")}</label><input id="ad-amt" type="text" inputmode="numeric" class="comma" placeholder="0">
            <p style="font-size:12px;color:var(--text-sub);margin-top:4px">
              ${vatCfg.expenseIncludesVat ? "광고비 청구서에 적힌 금액 그대로 입력하세요 (부가세 포함)." : "부가세를 뺀 금액으로 입력하세요."}</p></div>
          <div class="field full"><label>메모</label><input id="ad-memo" maxlength="100" placeholder="예) 쿠팡 광고 8월 1주차"></div>
          <div class="field full"><label>보정 사유 (자동수집 기간에 별도로 더할 때만)</label>
            <input id="ad-reason" maxlength="200" placeholder="예) 쿠팡 광고 크레딧 환급 - 9월 청구서 기준"></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-ad-save" onclick="saveAd()">저장</button>
        </div>
      </div>
    </div>`;
}

async function saveAd() {
  const date = document.getElementById("ad-date").value;
  const amount = numOf(document.getElementById("ad-amt").value) || 0;
  if (!date) return toast("일자를 선택해 주세요");
  if (amount <= 0) return toast("금액을 입력해 주세요");
  const btn = document.getElementById("btn-ad-save");
  btn.disabled = true;
  const reason = (document.getElementById("ad-reason")?.value || "").trim();
  const row = {
    date, amount,
    channel: document.getElementById("ad-ch").value || null,
    memo: document.getElementById("ad-memo").value.trim(),
    created_by: me.name,
  };
  // 보정 사유는 적었을 때만 보내요(비워 두면 기존 입력과 똑같은 행).
  if (reason) row.adjustment_reason = reason;
  const { error } = await sb.from("ad_costs").insert(row);
  if (error) { btn.disabled = false; return toast("저장에 실패했습니다"); }
  toast("광고비가 저장되었습니다");
  closeModal();
  erpMonth = date.slice(0, 7);
  route();
}

function openFixedModal() {
  const list = profitFixedCache;
  const total = list.reduce((s, f) => s + Number(f.amount), 0);
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal" style="max-width:560px">
        <h3>월 고정비 설정</h3>
        <p style="font-size:13px;color:var(--text-sub);margin:4px 0 12px">
          매달 고정 지출 (임대료·급여 등). 공헌이익이 이걸 넘으면 흑자입니다.</p>
        <div class="table-wrap"><table>
          <thead><tr><th>항목</th><th class="num">월 금액</th><th></th></tr></thead>
          <tbody>${list.length ? list.map(f => `
            <tr><td>${esc(f.title)}</td><td class="num">₩${fmt(f.amount)}</td>
              <td><button class="btn sm danger" onclick="deleteFixed('${f.id}')">삭제</button></td></tr>`).join("")
            : `<tr><td colspan="3" class="empty">등록된 고정비가 없습니다</td></tr>`}
          </tbody>
          ${list.length ? `<tfoot><tr><td><b>합계</b></td><td class="num"><b>₩${fmt(total)}</b></td><td></td></tr></tfoot>` : ""}
        </table></div>
        <div class="form-grid" style="margin-top:14px">
          <div class="field"><label>항목명</label><input id="fx-title" maxlength="40" placeholder="예) 사무실 임대료"></div>
          <div class="field"><label>월 금액(원)</label><input id="fx-amt" type="text" inputmode="numeric" class="comma" placeholder="0"></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">닫기</button>
          <button class="btn" id="btn-fx-save" onclick="saveFixed()">추가</button>
        </div>
      </div>
    </div>`;
}

async function saveFixed() {
  const title = document.getElementById("fx-title").value.trim();
  const amount = numOf(document.getElementById("fx-amt").value) || 0;
  if (!title) return toast("항목명을 입력해 주세요");
  if (amount <= 0) return toast("금액을 입력해 주세요");
  const btn = document.getElementById("btn-fx-save");
  btn.disabled = true;
  const { error } = await sb.from("fixed_costs").insert({ title, amount });
  if (error) { btn.disabled = false; return toast("저장에 실패했습니다"); }
  toast("고정비가 추가되었습니다");
  closeModal();
  route();
}

async function deleteFixed(id) {
  if (!confirm("이 고정비 항목을 삭제할까요?")) return;
  const { error } = await sb.from("fixed_costs").delete().eq("id", id);
  if (error) return toast("삭제에 실패했습니다");
  toast("삭제되었습니다");
  closeModal();
  route();
}

async function viewReport() {
  const { buys, sales, costs } = await loadErpBase();

  // 최근 6개월 매출/매입/차액 (매입 = 상품 + 택배·운송비)
  const months = [];
  const now = new Date();
  for (let i = 0; i < 6; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push(`${d.getFullYear()}-${pad2(d.getMonth() + 1)}`);
  }
  const summaries = await Promise.all(months.map(m => buildMonthlyNetSales(m, sales)));
  const monthRows = months.map((m, index) => {
    const summary = summaries[index].summary;
    const sale = summary?.has_rg_statistics ? summary.total.net_amount : null;
    const goods = buys.filter(r => monthOf(r) === m).reduce((s, r) => s + Number(r.amount), 0);
    // 2026-09-11 입고 트럭 운송비(운송 묶음 기록)는 입고 처리 때 purchase_costs 에 따로 넣지 않으므로 입고한 달에 한 번 더해요.
    const extra = costs.filter(r => monthOf(r) === m).reduce((s, r) => s + Number(r.amount), 0)
      + erpFreight.records.filter(r => (r.firstReceiptDate || "").slice(0, 7) === m).reduce((s, r) => s + r.gross, 0);
    const buy = goods + extra;
    return { m, sale, buy, goods, extra, diff: sale == null ? null : sale - buy };
  });

  // 이번 달 채널별 / 품목별
  const nowMonth = months[0];
  const currentSummary = summaries[0].summary?.has_rg_statistics ? summaries[0].summary : null;
  const monthSales = currentSummary?.entries || [];
  const byChannel = {};
  monthSales.forEach(r => {
    const c = r.channel || "기타";
    byChannel[c] = (byChannel[c] || 0) + Number(r.net_amount);
  });
  const byProduct = {};
  monthSales.forEach(r => {
    const key = r.product_id || `unmatched:${r.product_name}`;
    if (!byProduct[key]) byProduct[key] = { qty: 0, amount: 0, name: r.product_name };
    byProduct[key].qty += Number(r.net_qty);
    byProduct[key].amount += Number(r.net_amount);
  });
  const topProducts = Object.entries(byProduct)
    .sort((a, b) => b[1].amount - a[1].amount).slice(0, 5);

  // 이번 달 사입/위탁 매출 분리
  const classifiedSales = monthSales.filter(r => r.product_id);
  const saipSales = classifiedSales.filter(r => tradeTypeOfId(r.product_id) === "사입")
    .reduce((s, r) => s + Number(r.net_amount), 0);
  const witakSales = classifiedSales.filter(r => tradeTypeOfId(r.product_id) === "위탁")
    .reduce((s, r) => s + Number(r.net_amount), 0);
  const unclassifiedSales = monthSales.filter(r => !r.product_id)
    .reduce((s, r) => s + Number(r.net_amount), 0);

  return `
    <div class="grid-stats">
      <div class="stat"><div class="stat-label">${nowMonth} 사입 순매출</div>
        <div class="stat-value blue">${currentSummary ? `₩${fmt(saipSales)}` : "수집 대기"}</div></div>
      <div class="stat"><div class="stat-label">${nowMonth} 위탁 순매출</div>
        <div class="stat-value amber">${currentSummary ? `₩${fmt(witakSales)}` : "수집 대기"}</div></div>
      ${unclassifiedSales ? `<div class="stat"><div class="stat-label">${nowMonth} 미매핑 순매출</div>
        <div class="stat-value">₩${fmt(unclassifiedSales)}</div></div>` : ""}
    </div>
    <div class="card">
      <h2>최근 6개월 매출 · 매입</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>월</th><th class="num">매출</th><th class="num">매입</th><th class="num">차액 (매출−매입)</th></tr></thead>
        <tbody>${monthRows.map(r => `
          <tr>
            <td><b>${r.m}</b></td>
            <td class="num">${r.sale == null ? "수집 대기" : `₩${fmt(r.sale)}`}</td>
            <td class="num">₩${fmt(r.buy)}${r.extra ? `<br><small style="color:var(--text-sub)">상품 ₩${fmt(r.goods)} + 택배·운송 ₩${fmt(r.extra)}</small>` : ""}</td>
            <td class="num" style="font-weight:700;color:${r.diff == null ? "var(--text-sub)" : r.diff >= 0 ? "var(--green)" : "var(--red)"}">${r.diff == null ? "—" : `₩${fmt(r.diff)}`}</td>
          </tr>`).join("")}
        </tbody>
      </table></div>
      <p style="color:var(--text-sub);font-size:12px;margin-top:10px">
        ※ 매출은 로켓그로스 판매통계 NET + 판매자배송 주문−취소·반품 기준입니다. 판매통계 미수집 월은 주문 합계로 대신하지 않습니다.<br>
        ※ 매입 = 상품 매입 + 택배비·운송비. 차액은 단순 순매출−매입입니다. (기간 내 재고 변동·경비 미반영)
      </p>
    </div>

    <div class="card">
      <h2>${nowMonth} 채널별 순매출</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>채널</th><th class="num">매출액</th><th class="num">비중</th></tr></thead>
        <tbody>${Object.keys(byChannel).length ? Object.entries(byChannel)
          .sort((a, b) => b[1] - a[1]).map(([c, v]) => {
            const total = Object.values(byChannel).reduce((s, x) => s + x, 0);
            return `<tr><td><b>${esc(c)}</b></td><td class="num">₩${fmt(v)}</td>
              <td class="num">${total ? Math.round(v / total * 100) : 0}%</td></tr>`;
          }).join("") : `<tr><td colspan="3" class="empty">이번 달 매출이 없습니다</td></tr>`}
        </tbody>
      </table></div>
    </div>

    <div class="card">
      <h2>${nowMonth} 품목별 순매출 TOP 5</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>품목</th><th class="num">판매 수량</th><th class="num">매출액</th></tr></thead>
        <tbody>${topProducts.length ? topProducts.map(([pid, v]) => `
          <tr><td><b>${esc(v.name || prodName(pid))}</b></td>
            <td class="num">${fmt(v.qty)}</td><td class="num">₩${fmt(v.amount)}</td></tr>`).join("")
          : `<tr><td colspan="3" class="empty">이번 달 매출이 없습니다</td></tr>`}
        </tbody>
      </table></div>
    </div>`;
}

/* ==================== 발주서 ====================
   발주(예정) 과 매입(실적)은 분리한다. 발주만 하고 안 들어온 물건이 재고로 잡히면 안 되기 때문.
   흐름: 작성 → 결재 → 발주 완료 → 입고 처리(부분 가능) → 매입 자동 생성 */
let poCache = [], poItemCache = {};
// 2026-09-12 [PO-016 취소] 발주서 자동입고 보류(po_inbound_holds, held=true 행만) - 제출 뒤 WING 취소가 확인되면
// 입고 대사 폴러가 "재입고 승인 필요"로 자동 보류해요. 테이블이 아직 없으면(DB 적용 전) 조용히 빈 값.
let poHoldById = {};
async function loadPoHolds(poIds = null) {
  try {
    let q = sb.from("po_inbound_holds").select("purchase_order_id,held,reason,held_by,held_at,released_by,released_at").eq("held", true);
    if (poIds) q = q.in("purchase_order_id", poIds);
    const { data, error } = await q;
    if (error) return {};
    return Object.fromEntries((data || []).map(h => [h.purchase_order_id, h]));
  } catch (e) { return {}; }
}

// 2026-09-19 [대표 지시 - WING 취소 후 연결 PO 정리, "입고 취소" 배지 + 사유·시각 표시] Rebirth-ops
// 레포의 wing_direct_po_cancellations(fn_cancel_wing_direct_po 가 취소할 때만 쓰는 이력 테이블,
// 마이그레이션 미적용 상태일 수 있음)을 읽어서 po_id -> 이력 매핑을 만든다.
//
// 2026-09-19 [대표 재지적 - 2차 보완] "테이블이 아직 없음"(마이그레이션 미적용 - 정상적인 배포 전
// 상태)과 "다른 이유로 조회 자체가 실패함"(네트워크·권한·RLS 등 - 이력이 있는데도 화면에 조용히
// 안 보일 위험)을 구분한다. 예전엔 둘 다 조용히 {} 로 묶었는데, 후자의 경우 "이 PO는 취소 이력이
// 없다"로 잘못 보여서(배지가 안 붙음) WING이 이미 취소한 PO 를 놓칠 위험이 있었다 - 이제 후자는
// 경고로 화면에 명시한다(viewPurchaseOrders() 가 wingDirectCancellationsWarning 을 표시).
// "테이블 없음" 판정은 이 저장소의 기존 관례(viewUnmatchedSales() 등)와 동일한 정규식을 그대로 씀.
let wingDirectCancellationById = {};
let wingDirectCancellationsWarning = null;
async function loadWingDirectCancellations(poIds = null) {
  try {
    let q = sb.from("wing_direct_po_cancellations").select("po_id,wing_shipment_id,reason,previous_status,confirmed_by,confirmed_at");
    if (poIds) q = q.in("po_id", poIds);
    const { data, error } = await q;
    if (error) {
      const missingTable = /PGRST205|Could not find the table|does not exist|schema cache/i.test(error.message || "");
      if (missingTable) return { map: {}, warning: null };   // 마이그레이션 미적용 - 정상 상태, 조용히 빈 값
      return { map: {}, warning: `입고 취소 이력을 확인하지 못했습니다: ${error.message || error.code}` };
    }
    return { map: Object.fromEntries((data || []).map(c => [c.po_id, c])), warning: null };
  } catch (e) {
    return { map: {}, warning: `입고 취소 이력을 확인하지 못했습니다: ${e?.message || e}` };
  }
}

// "입고 취소" 배지 - wing_direct_po_cancellations 에 이력이 있는 PO(=fn_cancel_wing_direct_po 로
// 실제 취소된 PO)에만 붙는다. 일반 cancelPO() 로 취소된 PO(WING 직접입고와 무관)는 이 이력이 없어서
// 이 배지가 안 붙는다(기존 "취소" 상태 칩과는 다른, WING 재검증을 통과했다는 더 구체적인 표시).
const wingCancelChipHtml = c => c
  ? `<small class="erp-sub">${ErpUi.badge("rejected", {
      text: "🚫 입고 취소(WING)", small: true,
      title: `사유: ${c.reason}\n확인 시각: ${c.confirmed_at}\nWING shipment: ${c.wing_shipment_id}`,
    })}</small>`
  : "";

const PO_STATUS = {
  progress: { label: "결재 대기", chip: "progress" },
  approved: { label: "승인 완료", chip: "approved" },
  rejected: { label: "반려", chip: "rejected" },
  ordered:  { label: "발주 완료", chip: "mine" },
  partial:  { label: "부분 입고", chip: "progress" },
  done:     { label: "입고 완료", chip: "approved" },
  canceled: { label: "취소", chip: "waiting" },
  // 2026-09-18 [Codex 교차검증 지적 - 배포 차단] 이 항목이 없으면 poChip() 이 기본값(progress)으로
  // 빠져서 "결재 대기"로 잘못 보였다 - WING 직접입고 검토 초안은 결재선이 비어 있어 결재 대기와
  // 전혀 다른 상태(아직 아무도 결재 절차를 시작하지 않음, promoteWingDirectDraft() 로 사람이 직접
  // 전환해야만 결재 대기로 넘어감).
  wing_direct_review: { label: "WING 직접입고 검토", chip: "wing-review" },
};
const poChip = s => { const t = PO_STATUS[s] || PO_STATUS.progress;
  return `<span class="chip ${t.chip}">${t.label}</span>`; };

async function loadPOs() {
  const [poRes, itRes, holds, wingCancellations] = await Promise.all([
    sb.from("purchase_orders").select("*").order("date", { ascending: false }).order("created_at", { ascending: false }),
    sb.from("purchase_order_items").select("*"),
    loadPoHolds(),
    loadWingDirectCancellations(),
  ]);
  poCache = poRes.data || [];
  poHoldById = holds;
  wingDirectCancellationById = wingCancellations.map;
  wingDirectCancellationsWarning = wingCancellations.warning;
  poItemCache = {};
  (itRes.data || []).forEach(it => { (poItemCache[it.po_id] ||= []).push(it); });
  return poCache;
}

const poRemain = id => (poItemCache[id] || []).reduce((s, it) => s + (Number(it.qty) - Number(it.received_qty)), 0);
const poOrdered = id => (poItemCache[id] || []).reduce((s, it) => s + Number(it.qty), 0);
// 2026-09-19 [대표 지적 - "발주서 목록/상세 모달에 기한이 ? 로 보인다"를 추적한 결과] 실제로는
// due_date 가 아니라 기안(drafter) 표시였다 - userName(null) 이 "?"를 돌려주는데, WING 직접입고
// 자동 생성 검토 초안(status=wing_direct_review)은 사람이 안 만들어서 drafter_id 가 항상 null 이라
// 그 칸이 "?" 로 보였다(due_date 는 애초에 목록·모달 어디에도 표시하는 칸이 없었음 - 값이 사라진
// 버그가 아니라 표시 자체가 없던 누락). 그 자동 생성 초안만 "?" 대신 "자동생성"으로 명시하고
// (다른 이유로 drafter_id 가 비어 있을 수 있는 기존 케이스는 기존 동작 그대로 "?" 유지 - 회귀 없음),
// due_date 는 따로 "납품희망일"로 노출한다(아래 openPODetail()/viewPurchaseOrders() 참고).
const poDrafterLabel = p => p.drafter_id ? userName(p.drafter_id) : (p.status === "wing_direct_review" ? "자동생성" : userName(p.drafter_id));

async function viewPurchaseOrders() {
  await loadErpBase();
  await loadPOs();
  const reinbound = await loadReinboundRows();   // 2026-09-13 재입고 승인 필요 목록(읽기만)
  // 2026-10-22 [대표 승인] 발주·입고·지급을 한 줄로(js/purchase_payments.js) - 읽기만 하고 발주 전송·입고 신청·송금은 없어요.
  let payHtml = "";
  if (globalThis.PurchasePayments) {
    try {
      const pay = await PurchasePayments.load(sb, { today: today() });
      payHtml = pay && pay.error
        ? `<div class="card"><h2>💳 발주 · 입고 · 지급</h2><p class="pp-note">자료를 불러오지 못했어요 (${esc(pay.error)}).</p></div>`
        : PurchasePayments.cardHtml(pay);
    } catch (e) {
      payHtml = `<div class="card"><h2>💳 발주 · 입고 · 지급</h2><p class="pp-note">자료를 불러오지 못했어요 (${esc(String(e && e.message || e))}).</p></div>`;
    }
  }
  const waiting = poCache.filter(p => p.status === "progress" &&
    p.approval_line?.[p.current_step]?.userId === me.id).length;
  const open = poCache.filter(p => ["ordered", "partial"].includes(p.status));
  // 2026-09-18 [Codex 교차검증 지적] 검토 초안은 목록엔 보여도(전체 발주 내역) 눈에 띄는 안내가
  // 없으면 아무도 처리 안 하고 방치될 수 있어요 - waiting 배너와 같은 자리에 승인 권한자에게만.
  const wingReviewCount = poCache.filter(p => p.status === "wing_direct_review").length;

  return `
    ${payHtml}
    <div class="card">
      <div class="card-head"><h2>📦 발주서</h2>
        <div><button class="btn secondary" id="btn-po-assist" onclick="openInventoryPOModal()">판매·재고로 발주서 작성</button> <button class="btn" onclick="openPOModal()">＋ 발주서 작성</button></div>
      <p style="font-size:13px;color:var(--text-sub)">
        발주 = 주문. <b>[입고 처리]</b>를 눌러야 재고에 반영됩니다.</p>
      ${waiting ? `<div style="background:var(--amber-bg);border:1px solid var(--amber);border-radius:9px;padding:10px 12px;margin-top:12px;font-size:13.5px">
        ⏳ 내 결재를 기다리는 발주서가 <b>${waiting}건</b> 있습니다.</div>` : ""}
      ${wingReviewCount && me?.approver ? `<div style="background:var(--purple-bg);border:1px solid var(--purple);border-radius:9px;padding:10px 12px;margin-top:12px;font-size:13.5px">
        🔎 WING 직접입고에서 자동 생성된 검토 초안이 <b>${wingReviewCount}건</b> 있습니다 - 겹침·공급처·원가를 확인하고 정식 발주로 전환하거나 취소해 주세요.</div>` : ""}
      ${wingDirectCancellationsWarning ? `<div style="background:var(--red-bg,#fdecea);border:1px solid var(--red,#e11d48);border-radius:9px;padding:10px 12px;margin-top:12px;font-size:13.5px">
        ⚠️ ${esc(wingDirectCancellationsWarning)} - 아래 "🚫 입고 취소(WING)" 배지가 실제와 다를 수 있어요(조회 실패로 일부 이력이 안 보일 수 있음).</div>` : ""}
    </div>
    ${InboundApproval.reinboundCardHtml(reinbound.rows, { me, error: reinbound.error, refreshOnclick: "route()" })}

    ${open.length ? `
    <div class="card">
      <h2>🚚 입고 대기 중 (${open.length}건)</h2>
      <div class="erp-table-wrap"><table class="erp-table erp-cards po-list">
        <thead><tr><th>발주번호</th><th>거래처 · 입고처</th><th class="num">발주 수량</th><th class="num">미입고</th><th>상태</th><th></th></tr></thead>
        <tbody>${open.map(p => `
          <tr>
            <td class="erp-card-head"><b>${esc(p.po_no)}</b><small class="erp-sub">${esc(p.date)}</small></td>
            <td data-label="거래처 · 입고처"><div>${esc(p.supplier)}<small class="erp-sub">${p.deliver_to === "쿠팡" ? "쿠팡 직송" : "자사창고"}</small></div></td>
            <td class="num" data-label="발주 수량">${fmt(poOrdered(p.id))}</td>
            <td class="num" data-label="미입고"><b style="color:var(--amber)">${fmt(poRemain(p.id))}</b></td>
            <td data-label="상태"><div class="erp-stack">${poChip(p.status)}${InboundApproval.poHoldChipHtml(poHoldById[p.id], { short: true })}</div></td>
            <td class="erp-actions"><button class="btn sm" onclick="openReceiveModal('${p.id}')">입고 처리</button></td>
          </tr>`).join("")}
        </tbody>
      </table></div>
    </div>` : ""}

    <div class="card">
      <h2>전체 발주 내역 (${poCache.length}건)</h2>
      ${poCache.some(p => poHoldById[p.id]) ? `<p class="erp-sub" style="margin:-4px 0 8px">⏸ 표시는 자동입고 보류(재입고 승인 필요 등)예요 - 사유는 위 '재입고 승인 필요' 카드나 [열기]에서 볼 수 있어요.</p>` : ""}
      <div class="erp-table-wrap"><table class="erp-table erp-cards po-list">
        <thead><tr><th>발주번호 · 발주일 · 기안</th><th>거래처 · 입고처</th><th class="num">금액</th><th class="num">운송비(예상)</th><th>상태</th><th></th></tr></thead>
        <tbody>${poCache.length ? poCache.map(p => `
          <tr class="clickable" onclick="openPODetail('${p.id}')">
            <td class="erp-card-head"><b>${esc(p.po_no)}</b><small class="erp-sub">${esc(p.date)}${p.due_date ? ` · 희망 ${esc(p.due_date)}` : ""} · ${esc(poDrafterLabel(p))}</small></td>
            <td data-label="거래처 · 입고처"><div>${esc(p.supplier)}<small class="erp-sub">${p.deliver_to === "쿠팡" ? "쿠팡 직송" : "자사창고"}</small></div></td>
            <td class="num" data-label="금액">₩${fmt(p.total)}</td>
            <td class="num" data-label="운송비(예상)">${p.freight_est ? `<div>₩${fmt(p.freight_est)}${poFreightInactiveOnly(p.id)
              ? `<small class="erp-sub">${ErpUi.badge("muted", { text: "현재 비용 아님", small: true, title: "취소된 운송 묶음 기준 금액이라 현재 비용으로 쓰지 않아요 - 근거는 [열기]" })}</small>` : ""}</div>` : "—"}</td>
            <td data-label="상태"><div class="erp-stack">${poChip(p.status)}${InboundApproval.poHoldChipHtml(poHoldById[p.id], { short: true })}${wingCancelChipHtml(wingDirectCancellationById[p.id])}</div></td>
            <td class="erp-actions po-list-act">
              <button class="btn sm secondary" onclick="event.stopPropagation();openPODetail('${p.id}')">열기</button>
              <button class="btn sm secondary" aria-label="발주서 문서 보기" title="발주서 문서 보기" onclick="event.stopPropagation();location.hash='#/podoc/${p.id}'">📄</button></td>
          </tr>`).join("") : `<tr><td colspan="6" class="empty">작성된 발주서가 없습니다</td></tr>`}
        </tbody>
      </table></div>
    </div>`;
}

// A fresh canonical inventory decision supplies quantities; this layer only
// prepares an editable form. No PO, approval, WING request or notification here.
// 2026-09-12 VAT 확인 대기: vatStatus[product_id].status 가 CONFIRMED 인 상품만 발주안에 자동으로 넣어요.
// 그 밖(미확인·조회 실패·상태 없음)은 needsAck 로 따로 보여주고, 사람이 경고를 확인하고 직접 추가해야 해요.
function buildInventoryPOProposal(decisions, orderDate, products, vatStatus = null) {
  const lines = [], blocked = [], needsAck = [];
  const seen = new Set();
  for (const d of decisions) {
    if (d.decision !== "ORDER_NOW" || d.shared_inventory?.role === "child") continue;
    const product = products.find(p => p.id === d.product_id);
    const qty = Number(d.recommended_order_qty_ea);
    const cost = Number(d.purchase_cost);
    const speed = Number(d.avg_daily_sales);
    const stock = Number(d.live_stock);
    let reason = "";
    if (!product) reason = "ERP 품목 매핑 확인 필요";
    else if (seen.has(d.product_id)) reason = "동일 상품의 중복 추천 확인 필요";
    else if (d.supplier_name !== "리파코 주식회사") reason = "공급처 확인 필요";
    else if ((d.data_quality_flags || []).length) reason = "데이터 확인 필요";
    else if (d.automation_blocked) reason = `${d.automation_label || "자동화 막힘"} - 정식 추천 발주수량 없음`;
    else if (Number(d.open_po_qty) > 0 || Number(d.incoming_qty) > 0 || (d.open_po_refs || []).length) reason = "기존 발주·입고 확인 필요";
    else if (!["UNIT", "BOX", "PLT"].includes(d.order_unit)) reason = "발주단위 확인 필요";
    else if (!Number.isSafeInteger(qty) || qty <= 0 || !Number.isFinite(cost) || cost <= 0) reason = "발주수량·단가 확인 필요";
    else if (d.live_stock == null || !Number.isFinite(stock) || stock < 0 || !Number.isFinite(speed) || speed <= 0) reason = "판매속도·재고 확인 필요";
    if (reason) { blocked.push({ product_id: d.product_id, name: d.product_name, reason }); continue; }
    seen.add(d.product_id);
    // Floor the depletion day so the desired date is never later than the
    // user's seven-day buffer. A past date is exposed, never silently clamped.
    const due = new Date(orderDate + "T00:00:00Z");
    due.setUTCDate(due.getUTCDate() + Math.floor(stock / speed) - 7);
    const dueDate = due.toISOString().slice(0, 10);
    const line = { product_id: d.product_id, qty, unit_cost: cost, dueDate, urgent: dueDate < orderDate, decision: d };
    const vat = vatStatus ? vatStatus[d.product_id] : null;
    if (!vat || vat.status !== "CONFIRMED") needsAck.push({ ...line, vat: vat || { status: "VAT_STATUS_UNKNOWN", reason: "VAT 확인 상태 없음" } });
    else lines.push(line);
  }
  // Duplicate physical products must not produce even one ambiguous line.
  const duplicates = new Set(blocked.filter(b => b.reason === "동일 상품의 중복 추천 확인 필요").map(b => b.product_id));
  return { lines: lines.filter(l => !duplicates.has(l.product_id)), blocked,
           needsAck: needsAck.filter(l => !duplicates.has(l.product_id)) };
}

async function openInventoryPOModal() {
  const button = document.getElementById("btn-po-assist");
  if (button) { button.disabled = true; button.textContent = "판매·재고 확인 중…"; }
  try {
    const result = await fetchInventoryDecisions(true);
    if (!result.ok) return toast("발주안 계산 실패: " + result.error);
    const vat = await ProcurementInput.fetchVatStatus(sb, result.decisions.map(d => d.product_id));
    const proposal = buildInventoryPOProposal(result.decisions, today(), productPickList("buy"), vat);
    const checks = result.decisions.filter(d => d.decision === "DATA_CHECK").length;
    if (!proposal.lines.length && !proposal.needsAck.length) {
      const reasons = proposal.blocked.map(b => `${b.name}: ${b.reason}`).join(" / ");
      return toast(reasons || `지금 발주할 품목이 없습니다. 데이터 확인 ${checks}건은 재고·발주 화면에서 확인해 주세요.`);
    }
    // If the user navigated away during the read, do not open an unexpected form.
    if (!document.getElementById("btn-po-assist")) return;
    openPOModal(proposal);
  } finally {
    if (button?.isConnected) { button.disabled = false; button.textContent = "판매·재고로 발주서 작성"; }
  }
}

async function validateInventoryPOBeforeSave(items) {
  const result = await fetchInventoryDecisions(true);
  if (!result.ok) throw new Error("최신 재고 확인 실패: " + result.error);
  const vat = await ProcurementInput.fetchVatStatus(sb, result.decisions.map(d => d.product_id));
  const proposal = buildInventoryPOProposal(result.decisions, today(), productPickList("buy"), vat);
  for (const item of items) {
    // VAT 확인 대기 품목은 사람이 경고를 보고 직접 넣은 것만(needsAck) - 저장 때 VAT 경고 확인을 한 번 더 받아요
    const fresh = proposal.lines.find(l => l.product_id === item.product_id)
      || proposal.needsAck.find(l => l.product_id === item.product_id);
    if (!fresh || fresh.qty !== item.qty || fresh.unit_cost !== item.unit_cost) {
      throw new Error("판매·재고 또는 발주 조건이 바뀌었습니다. 최신 발주안을 다시 작성해 주세요.");
    }
  }
}

function openPOModal(proposal = null) {
  const approvers = USERS.filter(u => u.id !== me.id && (Number(u.rank) || 0) > (Number(me.rank) || 0));
  const isJeongyeol = approvers.length === 0;   // 최상위가 기안하면 전결
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal" style="max-width:820px;width:96vw">
        <h3>📦 발주서 작성</h3>
        ${proposal ? `<p>최신 판매·재고와 기존 발주를 확인한 발주안입니다. 수량은 등록된 발주단위에 맞춘 추천값입니다.</p>
          <div id="po-assist-summary">${proposal.lines.map(l => `<p>${esc(prodName(l.product_id))}: ${fmt(l.qty)}개 · 납품희망일 ${esc(l.dueDate)}${l.urgent ? " — 기준일 경과, 가능한 긴급 입고일 확인 필요" : ""}</p>`).join("")}
          ${proposal.blocked.map(b => `<p>${esc(b.name)}: ${esc(b.reason)} (발주안 제외)</p>`).join("")}</div>
          ${proposal.needsAck && proposal.needsAck.length ? `<div class="po-vat-box" id="po-vat-proposal">
            <b>⚠️ VAT 기준 미확인 상품 ${proposal.needsAck.length}개 - 자동으로 발주안에 넣지 않았어요</b>
            <p>추천 수량·단가는 기존 BigQuery 원가로 계산한 참고값이에요. 경고를 확인한 경우에만 직접 추가하세요.</p>
            ${proposal.needsAck.map((l, i) => `<div class="po-vat-line">${esc(prodName(l.product_id))}: ${fmt(l.qty)}개 · 단가 ₩${fmt(l.unit_cost)} · ${esc(l.vat.reason)}
              <button class="btn sm secondary" id="po-vat-add-${i}" onclick="addVatAckPOLine(${i})">경고 확인하고 발주안에 추가</button></div>`).join("")}
          </div>` : ""}` : ""}
        <div class="form-grid">
          <div class="field"><label>발주일 *</label><input id="po-date" type="date" value="${today()}"></div>
          <div class="field"><label>납품희망일</label><input id="po-due" type="date" value=""></div>
          <div class="field"><label>거래처 *
            <a onclick="closeModal();location.hash='#/suppliers'" style="color:var(--brand);font-size:12px;cursor:pointer;font-weight:400">＋거래처 관리</a></label>
            ${supplierOptionsHtml("리파코 주식회사").replace(/id="b-supplier"/, 'id="po-supplier"')}</div>
          <div class="field"><label>입고처 *</label>
            <select id="po-deliver">
              <option value="쿠팡">쿠팡 (로켓그로스) — 공급처에서 바로 입고</option>
              <option value="자사창고">자사창고 — 우리 창고로 받음</option>
            </select></div>
          <div class="field"><label>입고 PLT <small style="color:var(--text-sub);font-weight:400">— 차종·운반비를 찾는 기준</small></label>
            <input id="po-plt" type="number" min="1" step="1" placeholder="예) 18" oninput="renderFreightPicker()">
            <p id="po-plt-hint" style="font-size:12px;color:var(--text-sub);margin-top:4px">입고 PLT 를 넣으면 차종과 과거 운반비를 찾아 드려요.</p></div>
          <div class="field"><label>예상 운송비(원) ${vatTag("exp")}</label>
            <input id="po-freight" type="text" inputmode="numeric" class="comma" placeholder="0">
            <p style="font-size:12px;color:var(--text-sub);margin-top:4px">아래에서 고르거나 직접 입력하세요. 미확정은 빈칸으로 두세요.</p></div>
          <div class="field full" id="po-freight-pick"></div>
          ${isJeongyeol ? "" : `
          <div class="field full"><label>결재자 *</label>
            <select id="po-appr">${approvers.map(u =>
              `<option value="${u.id}">${esc(u.name)} ${esc(u.role)}</option>`).join("")}</select></div>`}
          <div class="field full"><label>메모</label><input id="po-memo" maxlength="100" placeholder="예) 로켓그로스 8월 보충"></div>
        </div>
        <div class="table-wrap" style="margin-top:8px"><table class="items-table">
          <thead><tr><th style="min-width:190px">품목</th><th style="width:85px" class="num">수량</th>
            <th style="width:130px" class="num">단가${vatTag("buy")}</th><th style="width:110px" class="num">금액</th><th style="width:40px"></th></tr></thead>
          <tbody id="po-rows"></tbody>
        </table></div>
        <button class="btn sm secondary" onclick="addPORow()" style="margin-top:8px">＋ 품목 추가</button>
        <div class="total-line">상품 합계 <b id="po-total">₩0</b></div>
        ${isJeongyeol ? `<p style="font-size:13px;color:var(--text-sub)">
          ※ 상위 결재자가 없어 <b>전결</b>로 바로 승인 처리됩니다.</p>` : ""}
        <div id="po-vat-save-warn"></div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-po-save" onclick="savePO(${isJeongyeol})">${isJeongyeol ? "발주서 등록 (전결)" : "결재 올리기"}</button>
        </div>
      </div>
    </div>`;
  const rows = document.getElementById("po-rows");
  rows.dataset.inventoryProposal = proposal ? "true" : "false";
  poProposalCtx = proposal;
  if (proposal) {
    for (const line of proposal.lines) {
      addPORow();
      const tr = rows.lastElementChild;
      const picker = tr.querySelector(".po-prod");
      picker.dataset.pid = line.product_id;
      picker.value = productPickLabel(erpProducts.find(p => p.id === line.product_id), "buy");
      tr.querySelector(".po-qty").value = line.qty;
      tr.querySelector(".po-cost").value = fmt(line.unit_cost);
    }
    if (proposal.lines.length && !proposal.lines.some(l => l.urgent)) {
      document.getElementById("po-due").value = proposal.lines.map(l => l.dueDate).sort()[0];
    }
    document.getElementById("po-memo").value = "판매·재고 기반 발주안 / 납품희망일: 품절예상 7일 전 / 운송비: 센터·PLT 확인";
    calcPOTotal();
  } else addPORow();
  initFreightPicker({ pltId: "po-plt", hintId: "po-plt-hint", boxId: "po-freight-pick",
    amountId: "po-freight", memoId: "po-memo" });   // 과거 운반비는 모달을 막지 않게 비동기로 (실패해도 직접 입력 가능)
}

/* 운반비 추천(공용) - 금액을 칸에 채우기만 하고 저장하지 않아요.
 * 발주서를 안 쓰고 들어온 입고(쿠팡에서 보고 잡은 건·전화 발주)도 결국 입고 확정에서 운송비를 적으므로,
 * 발주서 작성 모달과 입고 확정 모달 두 곳에 같은 컴포넌트를 씁니다.
 *   cfg = { pltId, hintId, boxId, amountId, memoId }  - memoId 가 없으면 근거 메모를 남기지 않아요. */
const FREIGHT_PICK_EMPTY = { cfg: null, loaded: false, error: null, costs: [], groups: [], plans: [], list: [], picked: null, note: null };
let freightPick = { ...FREIGHT_PICK_EMPTY };

async function initFreightPicker(cfg) {
  freightPick = { ...FREIGHT_PICK_EMPTY, cfg };
  renderFreightPicker();
  try {
    const [, frRes, grpRes, planRes] = await Promise.all([
      loadVehicleSpecs(),
      sb.from("inbound_freight_costs").select("id,shipment_group_id,gross_amount,basis,status,invoice_date,date"),
      sb.from("inbound_shipment_groups").select("id,vehicle_type,vehicle_count,total_pallet_count"),
      sb.from("inbound_plans").select("shipment_group_id,destination_center_id"),
    ]);
    const err = frRes.error || grpRes.error || planRes.error;
    // 못 읽으면 조용히 0건으로 두지 않고 이유를 적어요 - '기록 없음'과 '확인 못 함'은 다릅니다.
    if (err) freightPick.error = err.message || String(err);
    else {
      freightPick.costs = frRes.data || [];
      freightPick.groups = grpRes.data || [];
      freightPick.plans = planRes.data || [];
      await CoupangCenters.load(sb).catch(() => {});
    }
  } catch (e) { freightPick.error = String(e?.message || e); }
  freightPick.loaded = true;
  renderFreightPicker();
}

const freightCenterName = r => (r.centerId ? CoupangCenters.label({ id: r.centerId }) : "센터 미상");

function renderFreightPicker() {
  const cfg = freightPick.cfg;
  const box = cfg ? document.getElementById(cfg.boxId) : null;
  if (!box) return;   // 모달이 이미 닫혔으면 아무것도 안 함
  const pltRaw = document.getElementById(cfg.pltId)?.value ?? "";
  const v = vehicleForPlt(pltRaw, vehicleSpecs);
  const hint = document.getElementById(cfg.hintId);
  if (hint) {
    const specNote = vehicleSpecsSaved ? "" : ` <small>· 기본 규격(운영 설정에서 확인하세요)</small>`;
    hint.innerHTML = !v.ok ? `<span style="color:var(--text-sub)">${esc(v.reason)}</span>`
      : v.over
        ? `<span style="color:var(--amber)">⚠️ ${fmt(pltRaw)}PLT 는 가장 큰 차종 ${esc(v.type)}(${fmt(v.maxPlt)}PLT)를 넘어요 — ${fmt(v.trucks)}대 필요</span>${specNote}`
        : `<b>${esc(v.type)}</b> 1대 <span style="color:var(--text-sub)">(규격 ${esc(v.type)} = ${fmt(v.maxPlt)}PLT · ${v.slack > 0 ? `${fmt(v.slack)}PLT 빔` : "꽉 참"})</span>`
          + (Number(pltRaw) === 1 ? ` <span style="color:var(--amber)">· 1PLT 단독 출발은 정책상 막혀요</span>` : "") + specNote;
  }
  const note = t => `<p style="font-size:12px;color:var(--text-sub);margin:6px 0 0">${t}</p>`;
  if (!freightPick.loaded) { box.innerHTML = note("과거 운반비를 불러오는 중…"); return; }
  if (freightPick.error) {
    box.innerHTML = `<p style="font-size:12.5px;color:var(--amber);margin:0">⚠️ 과거 운반비를 불러오지 못했어요 (${esc(freightPick.error)}) — 금액을 직접 입력해 주세요.</p>`;
    return;
  }
  const list = freightSuggestions({ costs: freightPick.costs, groups: freightPick.groups,
    plans: freightPick.plans, vehicleType: v.ok ? v.type : null });
  freightPick.list = list;
  if (!list.length) { box.innerHTML = note("과거 운송비 기록이 아직 없어요 — 금액을 직접 입력해 주세요."); return; }
  box.innerHTML = `
    <label>최근에 쓴 운반비 <small style="color:var(--text-sub);font-weight:400">— 누르면 위 금액칸에 채워집니다 (저장은 따로)</small></label>
    <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px">${list.map((r, i) => {
      const on = freightPick.picked === r.id;
      const match = v.ok && r.vehicleType === v.type;
      return `<button type="button" onclick="applyFreightPick(${i})" title="운송 묶음 ${esc(String(r.shipmentGroupId || "").slice(0, 8))}"
        style="text-align:left;cursor:pointer;border-radius:9px;padding:7px 10px;font-size:12.5px;line-height:1.5;
               border:1.5px solid ${on ? "var(--brand)" : "var(--line)"};background:${on ? "var(--brand-light)" : "transparent"}">
        <div>${match ? "●" : "○"} ${esc(freightCenterName(r))} · ${esc(r.vehicleType || "차종 미상")}${r.vehicleCount > 1 ? ` ${fmt(r.vehicleCount)}대` : ""}${r.plt ? ` · ${fmt(r.plt)}PLT` : ""}</div>
        <div><b>₩${fmt(r.gross)}</b> <small style="color:var(--text-sub)">${r.actual ? "실제청구" : "예상"}${r.date ? ` ${esc(r.date.slice(5))}` : ""}</small></div>
      </button>`;
    }).join("")}</div>
    ${note("실제 청구된 금액을 먼저 보여 줘요. 무효·대체된 기록은 뺐습니다. 이번 건의 확정 견적이 아니라 <b>과거 실적</b>이에요.")}`;
}

function applyFreightPick(i) {
  const cfg = freightPick.cfg;
  const r = freightPick.list[i];
  const el = cfg ? document.getElementById(cfg.amountId) : null;
  if (!r || !el) return;
  const memo = cfg.memoId ? document.getElementById(cfg.memoId) : null;
  const dropNote = () => {
    if (memo && freightPick.note)
      memo.value = memo.value.split(" / ").map(x => x.trim()).filter(x => x && x !== freightPick.note).join(" / ");
    freightPick.note = null;
  };
  if (freightPick.picked === r.id) { dropNote(); freightPick.picked = null; el.value = ""; }
  else {
    dropNote();
    // 나중에 청구서와 대조할 수 있게 근거를 메모에 남겨요. 메모 길이 제한을 넘으면 넣지 않아요(잘린 근거는 더 위험).
    const n = `운반비 근거: ${freightCenterName(r)} ${r.vehicleType || "차종미상"} ${r.date ? r.date.slice(5) : "날짜미상"} ${r.actual ? "청구" : "예상"} ₩${fmt(r.gross)}`;
    const max = Number(memo?.getAttribute("maxlength")) || 100;
    const merged = memo && memo.value.trim() ? `${memo.value.trim()} / ${n}` : n;
    if (memo && merged.length <= max) { memo.value = merged; freightPick.note = n; }
    freightPick.picked = r.id;
    el.value = fmt(r.gross);
  }
  renderFreightPicker();
}

// 2026-09-12 VAT 확인 대기 품목을 사람이 경고를 보고 직접 발주안에 넣어요(자동으로는 안 넣음). 저장 때 한 번 더 확인받아요.
let poProposalCtx = null;
function addVatAckPOLine(i) {
  const l = poProposalCtx?.needsAck?.[i];
  const rows = document.getElementById("po-rows");
  if (!l || !rows) return;
  if ([...rows.querySelectorAll(".po-prod")].some(p => p.dataset.pid === l.product_id)) return toast("이미 발주안에 있는 품목이에요");
  if (rows.children.length === 1 && !pidOf(rows.querySelector(".po-prod")) && !numOf(rows.querySelector(".po-cost").value)) rows.innerHTML = "";
  addPORow();
  const tr = rows.lastElementChild;
  const picker = tr.querySelector(".po-prod");
  picker.dataset.pid = l.product_id;
  picker.value = productPickLabel(erpProducts.find(p => p.id === l.product_id), "buy");
  tr.querySelector(".po-qty").value = l.qty;
  tr.querySelector(".po-cost").value = fmt(l.unit_cost);
  tr.dataset.vatUnconfirmed = "1";
  const due = document.getElementById("po-due");
  if (due && !due.value && !l.urgent) due.value = l.dueDate;
  const b = document.getElementById(`po-vat-add-${i}`);
  if (b) { b.disabled = true; b.textContent = "추가됨 · 저장 때 VAT 경고 확인"; }
  calcPOTotal();
}

// 발주서에 VAT 확인 대기 품목이 있으면 보여주는 경고 + 확인 체크박스(기안·승인 공용). data-pids 로 어떤 품목을 확인했는지 고정.
function poVatWarnHtml(pids, vat, ackId, verb, onchange = "") {
  const list = [...new Set(pids)].sort();
  return `<div class="po-vat-box">
    <b>⚠️ 매입원가 VAT 기준이 확인되지 않은 품목 ${list.length}개</b>
    <ul>${list.map(pid => `<li>${esc(prodName(pid))} - ${esc(vat[pid]?.reason || "VAT 확인 상태 없음")}</li>`).join("")}</ul>
    <p>단가·공헌이익이 VAT 기준에 따라 10% 달라질 수 있어요. 자동 발주 대상이 아니며, 경고를 확인한 사람만 ${verb}할 수 있어요.</p>
    <label class="po-vat-ack"><input type="checkbox" id="${ackId}" data-pids="${list.join(",")}" ${onchange ? `onchange="${onchange}"` : ""}>
      위 품목의 VAT 기준이 확인되지 않았음을 알고 ${verb}합니다</label>
  </div>`;
}
const poVatUnconfirmed = (productIds, vat) => [...new Set(productIds)].filter(pid => ProcurementInput.vatNeedsAck(vat[pid]?.status)).sort();
const poVatAcked = (ackId, pids) => { const el = document.getElementById(ackId); return !!el && el.checked && el.dataset.pids === pids.join(","); };

function addPORow() {
  const tb = document.getElementById("po-rows");
  if (!tb) return;
  const tr = document.createElement("tr");
  tr.innerHTML = `
    <td>${productPicker("po-prod", "", "buy", "onPORowProduct")}</td>
    <td><input class="po-qty" type="number" min="1" value="1" oninput="calcPOTotal()"></td>
    <td><input class="po-cost comma" type="text" inputmode="numeric" placeholder="0" oninput="calcPOTotal()"></td>
    <td class="num po-amt" style="font-weight:700">₩0</td>
    <td><button class="btn-row-del" title="삭제" onclick="this.closest('tr').remove();calcPOTotal()">✕</button></td>`;
  tb.appendChild(tr);
}
function onPORowProduct(sel) {
  const st = erpStock[pidOf(sel)];
  if (st?.lastCost) sel.closest("tr").querySelector(".po-cost").value = fmt(st.lastCost);
  calcPOTotal();
}
function calcPOTotal() {
  let total = 0;
  document.querySelectorAll("#po-rows tr").forEach(tr => {
    const amt = (numOf(tr.querySelector(".po-qty").value) || 0) * (numOf(tr.querySelector(".po-cost").value) || 0);
    tr.querySelector(".po-amt").textContent = "₩" + fmt(amt);
    total += amt;
  });
  const el = document.getElementById("po-total");
  if (el) el.textContent = "₩" + fmt(total);
}

async function savePO(isJeongyeol) {
  const date = document.getElementById("po-date").value;
  const supplier = document.getElementById("po-supplier")?.value.trim() || "";
  if (!date) return toast("발주일을 선택해 주세요");
  if (!supplier) return toast("거래처를 선택해 주세요");
  const items = [];
  for (const tr of document.querySelectorAll("#po-rows tr")) {
    const pid = pidOf(tr.querySelector(".po-prod"));
    const qty = numOf(tr.querySelector(".po-qty").value) || 0;
    const cost = numOf(tr.querySelector(".po-cost").value) || 0;
    if (!pid && !cost) continue;
    if (!pid) return toast("품목을 선택해 주세요");
    if (qty <= 0 || !Number.isInteger(qty)) return toast("수량은 1 이상 정수로 입력해 주세요");
    if (cost <= 0) return toast(`'${prodName(pid)}'의 단가를 입력해 주세요`);
    items.push({ product_id: pid, qty, unit_cost: cost, amount: qty * cost });
  }
  if (!items.length) return toast("품목을 1개 이상 입력해 주세요");
  const btn = document.getElementById("btn-po-save");
  btn.disabled = true;

  if (document.getElementById("po-rows").dataset.inventoryProposal === "true") {
    try {
      if (supplier !== "리파코 주식회사" || document.getElementById("po-deliver").value !== "쿠팡") throw new Error("자동 발주안은 리파코 / 쿠팡 로켓그로스 기준입니다.");
      const dueDate = document.getElementById("po-due").value;
      if (!dueDate || dueDate < today()) throw new Error("납품희망일을 확인해 주세요. 기준일이 지난 경우 가능한 긴급 입고일이 필요합니다.");
      if (date !== today()) throw new Error("발주일은 발주 당일로 설정해 주세요.");
      await validateInventoryPOBeforeSave(items);
    } catch (e) { btn.disabled = false; return toast(e.message); }
  }
  // 2026-09-12 VAT 확인 대기 품목: 기안자가 경고를 확인하고 체크해야 올릴 수 있어요(확인 내용은 메모에 남김)
  const vatNow = await ProcurementInput.fetchVatStatus(sb, items.map(i => i.product_id));
  const vatPids = poVatUnconfirmed(items.map(i => i.product_id), vatNow);
  if (vatPids.length && !poVatAcked("po-vat-save-ack", vatPids)) {
    const box = document.getElementById("po-vat-save-warn");
    if (box) box.innerHTML = poVatWarnHtml(vatPids, vatNow, "po-vat-save-ack", isJeongyeol ? "발주서를 등록(전결)" : "결재를 올리기로");
    btn.disabled = false;
    return toast("VAT 기준이 확인되지 않은 품목이 있어요 - 경고를 확인하고 체크한 뒤 다시 눌러 주세요");
  }
  const vatAckMemo = vatPids.length ? ` [VAT 미확인 확인(기안 ${me.name}): ${vatPids.map(prodName).join(", ")}]` : "";
  const { data: noData } = await sb.rpc("next_po_no");
  const line = isJeongyeol ? [] : [{ userId: document.getElementById("po-appr").value, status: "pending", date: "" }];
  const { data: po, error } = await sb.from("purchase_orders").insert({
    po_no: noData || `리버스-발주-${today().slice(0, 4)}-${Date.now().toString().slice(-3)}`,
    date, supplier,
    due_date: document.getElementById("po-due").value || null,
    deliver_to: document.getElementById("po-deliver").value,
    freight_est: numOf(document.getElementById("po-freight").value) || 0,
    total: items.reduce((s, i) => s + i.amount, 0),
    memo: document.getElementById("po-memo").value.trim() + vatAckMemo,
    status: isJeongyeol ? "ordered" : "progress",
    drafter_id: me.id, approval_line: line, current_step: 0,
    ordered_at: isJeongyeol ? new Date().toISOString() : null,
  }).select("id").single();
  if (error || !po) { btn.disabled = false; return toast("발주서 등록에 실패했습니다"); }

  const { error: e2 } = await sb.from("purchase_order_items")
    .insert(items.map(i => ({ ...i, po_id: po.id })));
  if (e2) { await sb.from("purchase_orders").delete().eq("id", po.id); btn.disabled = false; return toast("품목 저장에 실패했습니다"); }

  toast(isJeongyeol ? "발주서가 등록되었습니다 (전결)" : "결재를 올렸습니다 (알림 발송)");
  closeModal();
  route();
}

function openPODetail(id) {
  const p = poCache.find(x => x.id === id);
  if (!p) return;
  const items = poItemCache[id] || [];
  const step = p.approval_line?.[p.current_step];
  const canDecide = p.status === "progress" && step?.userId === me.id;
  const canOrder = p.status === "approved";
  const canReceive = ["ordered", "partial"].includes(p.status);
  const isWingReview = p.status === "wing_direct_review";   // 2026-09-18 WING 직접입고 검토 초안
  const sup = erpSupplierList.find(s => s.name === p.supplier);
  const wingCancellation = wingDirectCancellationById[p.id];   // 2026-09-19 대표 지시 - 취소 사유·시각 표시
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal" style="max-width:820px;width:96vw">
        <div class="card-head" style="margin-bottom:10px">
          <h3>${esc(p.po_no)}</h3>${poChip(p.status)} ${InboundApproval.poHoldChipHtml(poHoldById[p.id])} ${wingCancelChipHtml(wingCancellation)}
        </div>
        ${wingCancellation ? `
        <p style="font-size:13px;color:var(--text-sub);background:var(--rejected-bg,#fdecea);border:1px solid var(--rejected,#e11d48);border-radius:8px;padding:8px 10px;margin:0 0 12px">
          🚫 <b>WING 직접입고 취소로 정리된 발주서입니다.</b><br>
          사유: ${esc(wingCancellation.reason)}<br>
          확인 시각: ${esc(wingCancellation.confirmed_at)}<br>
          WING shipment: ${esc(wingCancellation.wing_shipment_id)}</p>` : ""}
        <div class="table-wrap"><table><tbody>
          <tr><td style="width:110px;color:var(--text-sub)">발주일</td><td>${esc(p.date)}</td>
              <td style="width:110px;color:var(--text-sub)">거래처</td><td>${esc(p.supplier)}${sup?.pay_terms ? ` <span class="chip waiting">${esc(sup.pay_terms)}</span>` : ""}</td></tr>
          <tr><td style="color:var(--text-sub)">입고처</td><td>${p.deliver_to === "쿠팡" ? "쿠팡 (로켓그로스 직송)" : "자사창고"}</td>
              <td style="color:var(--text-sub)">기안</td><td>${esc(poDrafterLabel(p))}</td></tr>
          ${p.due_date ? `<tr><td style="color:var(--text-sub)">납품희망일</td><td colspan="3">${esc(p.due_date)}</td></tr>` : ""}
          <tr><td style="color:var(--text-sub)">예상 운송비</td><td>${p.freight_est ? "₩" + fmt(p.freight_est) + (poFreightRecord(p.id) ? " <small>(VAT 포함)</small>" : "") + poFreightInactiveTag(p) : "—"}<span id="po-freight-review"></span></td>
              <td style="color:var(--text-sub)">메모</td><td>${esc(p.memo) || "—"}</td></tr>
        </tbody></table></div>
        ${poFreightPanelHtml(p)}
        <div id="po-hold-section"></div>

        <h3 style="font-size:15px;margin:16px 0 8px">품목</h3>
        <div class="table-wrap"><table>
          <thead><tr><th>품목</th><th class="num">발주</th><th class="num">입고</th><th class="num">미입고</th><th class="num">단가</th><th class="num">금액</th></tr></thead>
          <tbody>${items.map(it => {
            // 2026-09-18 [Codex 교차검증 지적 - 배포 차단] wing_observed_received_qty 는 WING 이
            // 관측한 수량일 뿐 ERP 매입 확정이 아니에요(received_qty 는 실제 매입 확정 때만 올라감 -
            // openReceiveModal/saveReceive 참고) - 그래서 입고(received_qty) 칸과 분리해서 참고용
            // 작은 글씨로만 보여주고, 미입고/합계 계산엔 전혀 영향을 안 줘요.
            const wingObs = Number(it.wing_observed_received_qty || 0);
            return `
            <tr>
              <td><b>${esc(prodName(it.product_id))}</b></td>
              <td class="num">${fmt(it.qty)}</td>
              <td class="num" style="color:var(--green)">${fmt(it.received_qty)}${wingObs > 0
                ? `<br><small style="color:var(--text-sub);font-weight:400" title="WING 이 관측한 입고량(참고용) - ERP 매입 확정 아님, 재고·매입원장 계산에 안 들어감">WING 관측 ${fmt(wingObs)}(미확정)</small>` : ""}</td>
              <td class="num" style="color:${it.qty - it.received_qty > 0 ? "var(--amber)" : "var(--text-sub)"}">${fmt(it.qty - it.received_qty)}</td>
              <td class="num">₩${fmt(it.unit_cost)}</td>
              <td class="num"><b>₩${fmt(it.amount)}</b></td>
            </tr>`;
          }).join("")}
          </tbody>
          <tfoot><tr><td colspan="5"><b>합계</b></td><td class="num"><b>₩${fmt(p.total)}</b></td></tr></tfoot>
        </table></div>

        <div id="po-load-fill-proposal"></div>

        <div id="po-batch-load-fill-proposal" style="margin-top:8px">
          <button class="btn sm secondary" onclick="loadPOBatchLoadFillProposal('${p.id}')">🚚 PO 전체 최적 적재 계획 보기</button>
        </div>

        ${p.approval_line?.length ? `
          <h3 style="font-size:15px;margin:16px 0 8px">결재</h3>
          <div class="table-wrap"><table><tbody>${p.approval_line.map((s, i) => `
            <tr><td>${esc(userName(s.userId))}</td>
              <td>${s.status === "approved" ? '<span class="chip approved">승인</span>'
                  : s.status === "rejected" ? '<span class="chip rejected">반려</span>'
                  : i === p.current_step ? '<span class="chip progress">차례</span>' : '<span class="chip waiting">대기</span>'}</td>
              <td>${esc(s.date) || "—"}</td></tr>`).join("")}
          </tbody></table></div>` : isWingReview ? `
          <p style="font-size:13px;color:var(--amber);background:var(--amber-bg);border-radius:8px;padding:8px 10px;margin-top:12px">
            ⚠️ WING 직접입고에서 자동 생성된 검토 초안이에요 - 아직 결재 절차를 시작하지 않았어요.
            겹침·공급처·원가를 확인한 뒤 아래에서 정식 발주로 전환하거나 취소하세요.</p>` : `
          <p style="font-size:13px;color:var(--text-sub);margin-top:12px">전결 처리된 발주서입니다.</p>`}

        <div id="po-vat-approve-warn"></div>
        <div class="modal-actions" style="flex-wrap:wrap;gap:8px">
          <button class="btn secondary" onclick="closeModal()">닫기</button>
          <button class="btn secondary" onclick="closeModal();location.hash='#/podoc/${p.id}'">📄 발주서 보기</button>
          ${canOrder || ["ordered","partial","done"].includes(p.status)
            ? `<button class="btn" onclick="closeModal();location.hash='#/podoc/${p.id}'">📧 메일 보내기</button>` : ""}
          ${canDecide ? `
            <button class="btn danger" onclick="decidePO('${p.id}','rejected')">반려</button>
            <button class="btn green" id="btn-po-approve" onclick="decidePO('${p.id}','approved')">승인</button>` : ""}
          ${canOrder && p.wing_direct_shipment_id
            ? `<button class="btn" onclick="markOrderedFromWingDirect('${p.id}')">매입 기록 확정(이미 WING 으로 입고됨 - 재주문 아님)</button>`
            : canOrder ? `<button class="btn" onclick="markOrdered('${p.id}')">거래처에 발주 완료</button>` : ""}
          ${canReceive ? `<button class="btn" onclick="openReceiveModal('${p.id}')">입고 처리</button>` : ""}
          ${["progress", "approved"].includes(p.status)
            ? (p.wing_direct_shipment_id
                ? ((p.drafter_id === me.id || me?.approver)
                    ? `<button class="btn danger" onclick="cancelWingDirectPO('${p.id}')">발주 취소(WING 직접입고)</button>` : "")
                : (p.drafter_id === me.id
                    ? `<button class="btn danger" onclick="cancelPO('${p.id}')">발주 취소</button>` : ""))
            : ""}
          ${isWingReview && me?.approver ? `
            <button class="btn" onclick="promoteWingDirectDraft('${p.id}')">검토 초안 승인 (정식 발주로 전환)</button>
            <button class="btn danger" onclick="rejectWingDirectDraft('${p.id}')">이 초안 취소</button>` : ""}
        </div>
      </div>
    </div>`;
  loadPOFreightReview(p.id, p.freight_est);
  loadPOLoadFillProposal(p.id, items);
  loadPOHoldSection(p.id);
  if (canDecide) loadPOVatApproveWarning(p.id, items);
}

// 2026-09-12 결재 화면 - VAT 확인 대기 품목이 있으면 경고를 보여주고, 체크해야 [승인]이 눌려요(반려는 그대로)
async function loadPOVatApproveWarning(poId, items) {
  const vat = await ProcurementInput.fetchVatStatus(sb, items.map(it => it.product_id));
  const pids = poVatUnconfirmed(items.map(it => it.product_id), vat);
  const box = document.getElementById("po-vat-approve-warn");
  if (!pids.length || !box) return;
  box.innerHTML = poVatWarnHtml(pids, vat, "po-vat-approve-ack", "승인",
    "document.getElementById('btn-po-approve').disabled = !this.checked");
  const b = document.getElementById("btn-po-approve");
  if (b) b.disabled = true;
}

// 2026-09-13 [ERP UI 정리] 재입고 승인 필요 목록 - 보류된 발주서 · 상품·수량 · 취소 사유(WING 입고 취소 확인 이벤트) (읽기만)
let _reinboundLast = { rows: [] };
async function loadReinboundRows() {
  try {
    const { data: holds, error } = await sb.from("po_inbound_holds").select("*").eq("held", true);
    if (error) return { rows: [], error: /does not exist|schema cache/i.test(error.message || "") ? null : (error.message || String(error)) };
    if (!holds || !holds.length) { _reinboundLast = { rows: [] }; return { rows: [] }; }
    const ids = holds.map(h => h.purchase_order_id);
    const [{ data: pos }, { data: its }, { data: plans }] = await Promise.all([
      sb.from("purchase_orders").select("id,po_no,supplier,status").in("id", ids),
      sb.from("purchase_order_items").select("po_id,product_id,qty,received_qty").in("po_id", ids),
      sb.from("inbound_plans").select("id,purchase_order_id").in("purchase_order_id", ids),
    ]);
    const pids = [...new Set((its || []).map(it => it.product_id).filter(Boolean))];
    const planIds = (plans || []).map(x => x.id);
    const [{ data: prods }, { data: evs }] = await Promise.all([
      pids.length ? sb.from("products").select("id,code,name").in("id", pids) : Promise.resolve({ data: [] }),
      planIds.length ? sb.from("inbound_plan_events").select("inbound_plan_id,event_type,detail,created_at")
        .eq("event_type", "SHIPMENT_CANCELLED_AFTER_SUCCESS").in("inbound_plan_id", planIds).order("created_at", { ascending: false })
        : Promise.resolve({ data: [] }),
    ]);
    const pBy = Object.fromEntries((prods || []).map(x => [x.id, x]));
    const rows = holds.map(h => {
      const po = (pos || []).find(x => x.id === h.purchase_order_id) || {};
      const myPlans = new Set((plans || []).filter(x => x.purchase_order_id === h.purchase_order_id).map(x => x.id));
      const ev = (evs || []).find(e => myPlans.has(e.inbound_plan_id));
      return {
        poId: h.purchase_order_id, poNo: po.po_no, supplier: po.supplier, hold: h,
        items: (its || []).filter(it => it.po_id === h.purchase_order_id).map(it => {
          const pr = pBy[it.product_id] || {};
          return { name: ErpUi.displayName(pr.code, pr.name || prodName(it.product_id)), qty: Number(it.qty), remain: Number(it.qty) - Number(it.received_qty || 0) };
        }),
        cancelNote: ev ? `WING 입고 취소 확인 ${InboundApproval.fmtKst(ev.created_at)} · 요청 ${String(ev.inbound_plan_id).slice(0, 8)}${ev.detail && ev.detail.reason ? ` · ${ev.detail.reason}` : ""}` : "",
      };
    });
    _reinboundLast = { rows };
    return { rows };
  } catch (e) { return { rows: [], error: e.message || String(e) }; }
}

// [재입고 허용]·[보류 해제] - DB fn_release_po_inbound_hold 1번(승인 권한자·이력은 DB 가 판정). PO HOLD 만 풀고
// WING 초안·제출은 지금 실행하지 않아요. 확인창 직전에 보류가 아직 걸려 있는지 다시 읽어요(이미 풀렸으면 멈춤 - 중복 이력 없음).
async function releasePoHold(poId, prefillReason = "") {
  let hold = null;
  const row = (_reinboundLast.rows || []).find(r => r.poId === poId);
  const po = row || { poNo: (poCache.find(x => x.id === poId) || {}).po_no,
    items: (poItemCache[poId] || []).map(it => ({ name: prodName(it.product_id), qty: Number(it.qty), remain: Number(it.qty) - Number(it.received_qty || 0) })) };
  return ErpUi.run({
    key: `po-hold-${poId}`, allowed: !!me?.approver, deniedText: "승인 권한자만 재입고를 허용할 수 있어요 - 읽기 전용이에요",
    precheck: async () => {
      const { data, error } = await sb.from("po_inbound_holds").select("*").eq("purchase_order_id", poId).maybeSingle();
      if (error) return { ok: false, message: `보류 상태를 확인하지 못했어요: ${error.message || error.code}` };
      if (!data || data.held !== true) return { ok: false, title: "처리하지 않았어요 - 이미 보류가 풀려 있어요", message: "다른 사람이 먼저 처리했을 수 있어요. 화면을 새로 읽었어요." };
      hold = data;
      return { ok: true };
    },
    confirm: () => {
      const reinbound = InboundApproval.isReinboundHold(hold);
      return {
        title: reinbound ? "재입고 허용 확인" : "자동입고 보류 해제 확인", actionLabel: reinbound ? "재입고 허용" : "보류 해제",
        rows: [["발주서", `<b>${esc(po.poNo || String(poId).slice(0, 8))}</b>`],
               ["상품 · 수량", (po.items || []).map(it => `${esc(it.name || "-")} <b>${fmt(it.qty)}개</b>${it.remain !== it.qty ? ` <small class="rg-muted">(미입고 ${fmt(it.remain)})</small>` : ""}`).join("<br>") || "-"],
               ["취소 사유", `${esc(hold.reason || "-")}${row && row.cancelNote ? `<br><small class="rg-muted">${esc(row.cancelNote)}</small>` : ""}`],
               ["보류", esc([hold.held_by, InboundApproval.fmtKst(hold.held_at)].filter(Boolean).join(" · ") || "-")]],
        notes: ["이 발주서의 보류(PO HOLD)만 풀어요. 지금 WING 입고 초안이나 제출을 실행하지 않아요.",
                "다음 자동 주기에 다시 판단해 새 입고 요청을 만들면, 그 요청을 다시 승인해야 WING 에 제출돼요.",
                "허용 이력이 남아요."],
        reason: { label: `${reinbound ? "재입고 허용" : "보류 해제"} 사유`, required: false, value: prefillReason, placeholder: "예) 쿠팡 센터 재입고 가능 확인" },
      };
    },
    exec: async reason => {
      const { error } = await sb.rpc("fn_release_po_inbound_hold", { p_po_id: poId, p_reason: reason || null });
      return error ? { ok: false, message: error.message || error.code } : { ok: true };
    },
    successText: "재입고 허용됨 - PO 보류만 풀었어요. 새 입고 요청이 만들어지면 다시 승인해 주세요",
    refresh: async () => {
      poHoldById = await loadPoHolds();
      if (document.getElementById("po-hold-section")) loadPOHoldSection(poId);
      await route();
    },
  });
}

function openPoHoldReason(poId) {
  const r = (_reinboundLast.rows || []).find(x => x.poId === poId);
  if (!r) return toast("보류 정보를 찾을 수 없어요 - 새로고침해 주세요");
  ErpUi.infoModal(`취소 사유 · ${r.poNo || String(poId).slice(0, 8)}`, `<table class="rg-detail"><tbody>
    <tr><th>상태</th><td>${InboundApproval.poHoldChipHtml(r.hold)}</td></tr>
    <tr><th>보류 사유</th><td>${esc(r.hold.reason || "-")}</td></tr>
    <tr><th>WING 취소</th><td>${esc(r.cancelNote || "취소 확인 이벤트 없음")}</td></tr>
    <tr><th>보류</th><td>${esc([r.hold.held_by, InboundApproval.fmtKst(r.hold.held_at)].filter(Boolean).join(" · ") || "-")}</td></tr>
    <tr><th>상품 · 수량</th><td>${(r.items || []).map(it => `${esc(it.name)} ${fmt(it.qty)}개`).join("<br>") || "-"}</td></tr>
  </tbody></table><p class="rg-muted">자동 폴러는 이 발주서로 새 WING 초안을 만들지 않아요(시간이 지나도).</p>`);
}

async function openPoHoldHistory(poId) {
  const { data: events, error } = await sb.from("po_inbound_hold_events").select("action,reason,actor,created_at")
    .eq("purchase_order_id", poId).order("created_at", { ascending: false }).limit(50);
  const r = (_reinboundLast.rows || []).find(x => x.poId === poId);
  const label = { HOLD: "보류", RELEASE: "해제(재입고 허용)" };
  ErpUi.infoModal(`변경 이력 · ${(r && r.poNo) || String(poId).slice(0, 8)}`, error
    ? `<p role="alert">${ErpUi.badge("error", { text: "이력을 불러오지 못했어요", reason: error.message })}</p>`
    : (events || []).length ? `<ol class="rg-events">${events.map(e => `<li><span class="rg-ev-time">${esc(InboundApproval.fmtKst(e.created_at))}</span>
        <b>${esc(label[e.action] || e.action)}</b> <span class="rg-ev-note">${esc([e.reason, e.actor].filter(Boolean).join(" · "))}</span></li>`).join("")}</ol>`
    : `<p class="rg-muted">이력이 없어요.</p>`);
}

// 2026-09-12 [PO-016 취소] 발주서 자동입고 보류 - 보류된 발주서는 자동 폴러가 WING 초안을 새로 만들지 않아요(다른 발주서는 그대로).
// [재입고 허용]·보류는 DB 함수만(승인 권한자·사유·이력은 DB 가 판정). 전역 스위치는 건드리지 않아요.
async function loadPOHoldSection(poId) {
  const [{ data: rows, error }, { data: events }] = await Promise.all([
    sb.from("po_inbound_holds").select("*").eq("purchase_order_id", poId),
    sb.from("po_inbound_hold_events").select("action,reason,actor,created_at").eq("purchase_order_id", poId)
      .order("created_at", { ascending: false }).limit(20),
  ]);
  const el = document.getElementById("po-hold-section");
  if (!el) return;   // 모달이 이미 닫혔으면 아무것도 안 함
  el.innerHTML = InboundApproval.poHoldSectionHtml((rows || [])[0] || null, { poId, me, migrated: !error, events: events || [] });
}

// 2026-09-13 [ERP UI 정리] 발주서 상세의 보류·해제도 공통 안전장치(확인창·중복 클릭 방지·처리 중·실패 시 재조회)로.
async function savePoHold(poId, action) {
  const input = document.getElementById("po-hold-reason");
  const typed = (input?.value || "").trim();
  if (action !== "HOLD") return releasePoHold(poId, typed);
  const p = poCache.find(x => x.id === poId) || {};
  return ErpUi.run({
    key: `po-hold-${poId}`, allowed: !!me?.approver, deniedText: "승인 권한자만 보류할 수 있어요 - 읽기 전용이에요",
    precheck: async () => {
      const { data } = await sb.from("po_inbound_holds").select("held").eq("purchase_order_id", poId).maybeSingle();
      return data && data.held === true ? { ok: false, title: "처리하지 않았어요 - 이미 보류돼 있어요", message: "화면을 새로 읽었어요." } : { ok: true };
    },
    confirm: { title: "자동입고 보류", actionLabel: "자동입고 보류", danger: true,
      rows: [["발주서", `<b>${esc(p.po_no || String(poId).slice(0, 8))}</b>`],
             ["상품 · 수량", (poItemCache[poId] || []).map(it => `${esc(prodName(it.product_id))} ${fmt(it.qty)}개`).join("<br>") || "-"]],
      notes: ["이 발주서의 자동 입고 초안 생성만 멈춰요. 이미 만들어진 WING 초안·요청은 건드리지 않아요."],
      reason: { label: "보류 사유", required: true, value: typed } },
    exec: async reason => {
      const { error } = await sb.rpc("fn_set_po_inbound_hold", { p_po_id: poId, p_reason: reason });
      return error ? { ok: false, message: error.message || error.code } : { ok: true };
    },
    successText: "자동입고 보류됨 - 자동 폴러가 이 발주서로 WING 초안을 만들지 않아요",
    refresh: async () => { poHoldById = await loadPoHolds(); loadPOHoldSection(poId); },
  });
}

// 2026-09-09 [운송비 freight_est 연결, 사용자 명시] TRUCK 자동입고가 이미 실제 WING
// 슬롯·팔레트수로 산정해둔 운송비(/api/purchase-orders/freight-estimate, READ-ONLY)를
// 모달이 뜬 뒤 비동기로 조회해서 보여줘요 - 자동으로 freight_est를 덮어쓰지 않고
// 사람이 "적용" 버튼을 눌러야만 반영돼요(검토 화면 - 조용히 재무 필드를 바꾸지 않음).
// 연결된 inbound_plan이 없는 일반 PO는 아무것도 안 보여줌(조용히 스킵).
async function loadPOFreightReview(poId, currentFreightEst) {
  const { data: { session } } = await sb.auth.getSession().catch(() => ({ data: {} }));
  const jwt = session?.access_token;
  if (!jwt) return;
  let result;
  try {
    const resp = await fetch(`${LIVE_STOCK_API_BASE}/api/purchase-orders/freight-estimate?po_id=${encodeURIComponent(poId)}`,
      { headers: { Authorization: `Bearer ${jwt}` } });
    result = await resp.json();
    if (!resp.ok) return;
  } catch (e) { return; }
  const el = document.getElementById("po-freight-review");
  if (!el) return; // 모달이 이미 닫혔으면 아무것도 안 함
  // 2026-09-12 [사용자 확정] 살아 있는 운송 묶음만 합계·적용 제안 - 무효·대체 기록은 이력, 확인 필요는 따로(합산 안 함)
  const rv = InboundFreight.estimateReview(result, currentFreightEst);
  if (rv.mode === "none") return; // 연결된 TRUCK 자동입고 없음 - 조용히 스킵
  const short = v => `<code>${esc(String(v || "").slice(0, 8))}</code>`;
  const extra = [
    ...rv.history.map(h => `이력: 운송 묶음 ${short(h.shipment_group_id)} ₩${fmt(h.gross_amount)} · ${esc(h.label)} (합산 안 함)`),
    ...rv.review.map(n => n.kind === "plan"
      ? `확인 필요: 요청 ${short(n.plan_id)} ${esc(n.status)} - 결과 확인 전이라 합계 제외`
      : `확인 필요: 운송 묶음 ${short(n.shipment_group_id)} ${n.kind === "freight_record" ? `₩${fmt(n.gross_amount)} ` : ""}· ${esc(InboundFreight.STATUS_LABEL[n.status] || n.status)} (합산 안 함)`),
  ].map(t => `<br><small style="color:var(--text-sub)">${t}</small>`).join("");
  if (rv.mode === "inactive") {
    el.innerHTML = ` <span class="chip waiting" style="display:inline-block;margin-top:4px">🚚 활성 예상 운송비 ₩0 · 살아 있는 운송 묶음 없음(적용할 제안 없음)</span>${extra}`;
    return;
  }
  if (rv.mode === "same") { el.innerHTML = extra; return; } // 이미 반영돼 있음 - 이력·확인 항목만
  await CoupangCenters.load(sb);
  // 2026-09-11 새 선택 사유에는 이미 '천안1센터 (CHA1)'가 들어 있어요 - 그땐 사유만, 옛 사유('천안1 선택')엔 센터명을 앞에 붙여요.
  const reasons = (result.groups || []).map(g => {
    // 2026-09-11 합배송 묶음(트럭 1대)은 묶음 운송비 한 번 - 요청별 개별 제안값은 합산하지 않았음을 같이 보여줘요.
    if (g.consolidated) {
      const ex = (g.excluded_individual_costs || []).map(v => `₩${fmt(v)}`).join("·");
      return esc(`합배송 묶음 ${g.vehicle_type || ""} 1대·${g.total_pallet_count || "-"}PLT·${CoupangCenters.label({ id: g.destination_center_id })} - 운송비 중복 반영 없음`
        + (ex ? `(요청별 개별 제안 ${ex} 합산 안 함)` : ""));
    }
    const reason = g.selection_reason || "";
    const hasLabel = /센터 \(|센터명 확인 필요/.test(reason);
    return (hasLabel ? [reason] : [g.destination_center_id ? CoupangCenters.label({ id: g.destination_center_id }) : "", reason])
      .filter(Boolean).map(esc).join(" · ");
  }).filter(Boolean).join(" / ");
  el.innerHTML = ` <span class="chip waiting" style="display:inline-block;margin-top:4px">
      🚚 ${(result.groups || []).some(g => g.consolidated) ? "TRUCK 운송비(합배송 반영)" : "TRUCK 자동선택 운송비"} ₩${fmt(result.total_freight_est)}${reasons ? ` (${reasons})` : ""}
      <a onclick="applyPOFreightEstimate('${poId}', ${rv.activeTotal})" style="color:var(--brand);cursor:pointer;font-weight:600;margin-left:4px">적용 →</a>
    </span>${extra}`;
}

// 2026-09-11 입고 트럭 운송비 기록(운송 묶음당 1건) - 발주서 상세·입고 처리에서 같은 기록을 봐요.
const poFreightRecord = poId => erpFreight.records.find(r => r.cost.purchase_order_id === poId) || null;
// 2026-09-12 [사용자 확정] 발주서에 저장된 예상 운송비(freight_est)는 그 발주의 운송비 기록이 전부 무효·대체·검토 필요
// (살아 있는 ACTIVE 기록 없음)이면 현재 비용으로 쓰지 않아요 - 원래 값은 발주서에 감사 이력으로 그대로 두고(DB 수정 없음)
// 입고 처리 미리 채우기·발주 완료 대금에서만 빼요. 운송비 기록을 못 읽었으면(erpFreight.error) 예전처럼 저장값을 써요.
const poFreightInactiveOnly = poId => !erpFreight.error && !poFreightRecord(poId)
  && (erpFreight.history || []).some(h => h.purchase_order_id === poId);
const poCurrentFreightEst = p => (poFreightInactiveOnly(p.id) ? 0 : Number(p.freight_est || 0));
const poFreightInactiveTag = p => (p.freight_est && poFreightInactiveOnly(p.id)
  ? ` <small style="color:var(--text-sub)">(취소된 운송 묶음 · 현재 비용 아님)</small>` : "");

function poFreightPanelHtml(p) {
  const r = poFreightRecord(p.id);
  if (!r) return "";
  const c = r.cost;
  const won = v => `₩${fmt(Math.round(v))}`;
  const basis = r.basis === "ACTUAL"
    ? `<span class="chip approved">실제 청구</span>${c.carrier_invoice_ref ? ` ${esc(c.carrier_invoice_ref)}` : ""}${c.invoice_date ? ` · ${esc(c.invoice_date)}` : ""}`
      + (r.estimate ? ` <small style="color:var(--text-sub)">(예상 ${won(r.estimate.gross)} → 실제로 교체, 중복 반영 없음)</small>` : "")
    : `<span class="chip waiting">예상</span>`;
  return `
    <div style="border:1px solid var(--line);border-radius:9px;padding:12px;margin-top:10px;font-size:13px;line-height:1.75">
      <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:center">
        <b>🚚 입고 트럭 운송비 ${basis}</b>
        ${me.approver ? `<button class="btn sm secondary" onclick="openFreightActualModal('${c.id}','${p.id}')">실제 청구금액 등록</button>` : ""}
      </div>
      결제 총액 <b>${won(r.gross)}</b> (VAT 포함) = 공급가액 ${won(r.supply)} + 매입 VAT ${won(r.vat)}<br>
      운송 묶음 ID <code title="${esc(c.shipment_group_id)}">${esc(String(c.shipment_group_id).slice(0, 8))}</code> ·
      배분 근거 총 ${fmt(r.totalPlt)}PLT, ${esc(r.ratio)} — ${r.allocs.map(a =>
        `${esc(prodName(a.product_id))} ${fmt(a.pallet_count)}PLT ${won(a.allocated_supply)} (개당 ${won(a.perUnit)})`).join(" · ")}<br>
      <span style="color:var(--text-sub)">${esc(InboundFreight.STAGE_LABEL[r.stage] || r.stage)} ·
        공헌이익에는 공급가액만, 실제 판매된 수량만큼만 반영돼요. 운송 묶음당 한 번만 기록해요.</span>
      ${(erpFreight.history || []).filter(h => h.purchase_order_id === p.id).map(h => `<br><small style="color:var(--text-sub)">이력: 운송 묶음
        <code>${esc(String(h.shipment_group_id).slice(0, 8))}</code> ${won(h.gross_amount)} · ${esc(InboundFreight.STATUS_LABEL[h.status] || h.status)} (합산 안 함)</small>`).join("")}
    </div>`;
}

// 실제 운송업체 청구금액 등록 - 승인 권한자만(DB 함수가 다시 확인). 같은 기록을 교체하고 배분도 다시 계산해요.
function openFreightActualModal(freightId, poId) {
  const r = erpFreight.records.find(x => x.cost.id === freightId);
  if (!r) return toast("운송비 기록을 찾을 수 없습니다");
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>실제 운송비 청구금액 등록</h3>
        <p style="font-size:12.5px;color:var(--text-sub);margin:-4px 0 10px;line-height:1.7">
          지금 ${r.basis === "ACTUAL" ? "실제" : "예상"} ₩${fmt(r.gross)} (공급가액 ₩${fmt(r.supply)} + VAT ₩${fmt(r.vat)}).
          등록하면 이 기록이 실제 금액으로 <b>교체</b>되고(더하지 않음) 상품별 배분도 같은 PLT 비율로 다시 계산돼요.</p>
        <div class="form-grid">
          <div class="field"><label>결제 총액(원, VAT 포함) *</label><input id="fa-gross" type="text" inputmode="numeric" class="comma" value="${cfv(r.gross)}"></div>
          <div class="field"><label>매입 VAT(원) *</label><input id="fa-vat" type="text" inputmode="numeric" class="comma" value="${cfv(r.vat)}"></div>
          <div class="field"><label>청구(세금계산서) 일자 *</label><input id="fa-date" type="date" value="${today()}"></div>
          <div class="field"><label>청구서 번호·메모</label><input id="fa-ref" type="text" placeholder="예: 운송업체 청구서 번호"></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-fa-save" onclick="saveFreightActual('${freightId}','${poId}')">실제 금액으로 교체</button>
        </div>
      </div>
    </div>`;
}

async function saveFreightActual(freightId, poId) {
  const gross = numOf(document.getElementById("fa-gross").value);
  const vat = numOf(document.getElementById("fa-vat").value);
  const date = document.getElementById("fa-date").value;
  const ref = document.getElementById("fa-ref").value.trim();
  if (!(gross > 0) || !(vat >= 0) || vat > gross) return toast("결제 총액과 매입 VAT를 확인해 주세요");
  if (!date) return toast("청구 일자를 입력해 주세요");
  if (!confirm(`실제 운송비 ₩${fmt(gross)} (공급가액 ₩${fmt(gross - vat)} + VAT ₩${fmt(vat)})로 교체할까요?`)) return;
  const btn = document.getElementById("btn-fa-save");
  btn.disabled = true;
  const { error } = await sb.rpc("fn_set_inbound_freight_actual", {
    p_freight_id: freightId, p_gross: gross, p_vat: vat, p_invoice_ref: ref || null, p_invoice_date: date });
  if (error) { btn.disabled = false; return toast("등록하지 못했습니다: " + (error.message || "")); }
  toast("실제 운송비로 교체했습니다 (중복 반영 없음)");
  closeModal();
  await loadErpBase();
  await loadPOs();
  openPODetail(poId);
}

async function applyPOFreightEstimate(poId, amount) {
  const { error } = await sb.from("purchase_orders").update({ freight_est: amount }).eq("id", poId);
  if (error) return toast("운송비 반영에 실패했습니다: " + (error.message || ""));
  toast(`예상 운송비 ₩${fmt(amount)}이 반영되었습니다`);
  await loadPOs();
  openPODetail(poId);
}

// 2026-09-09 [발주 PLT 계산 규칙 3차 확정, 사용자 명시] "1PLT만 단독으로
// 보내는 계획은 확정하지 말 것" 정책에서 시스템이 AI 추천 기준으로 계산한
// "어떻게 채울지" 제안을 보여줘요(/api/purchase-order-items/load-fill-proposal,
// READ-ONLY). 이 화면 자체는 아무것도 자동 반영하지 않아요 - 사람이 "승인"/
// "거절" 버튼을 눌러야만 실제로 저장돼요(그리고 승인도 지금은 기능 플래그가
// 꺼져 있어 501을 반환해요 - 준비는 됐지만 활성화는 안 함).
//
// 3차 수정(사용자 지적):
//  - GENERAL_CONSOLIDATION은 더 이상 안 옴 - canonical PLT>=2 경로도 항상
//    RESOLVED_SAME_PRODUCT_LOAD로 오고 qty_change_direction(increase/decrease/
//    unchanged)이 항상 채워져요. "변경 없음"도 유효한 제안이라 승인 버튼을
//    그대로 보여줘요(승인해도 실제로는 같은 수량이 재확정될 뿐).
//  - is_estimate=True면 "실제 WING 확인 전"을 명확히 표시해요(운송자료 기반
//    예상 차량/운송비/가상 슬롯일 뿐, 실제 WING 센터·슬롯 확인이 아님).
//
// 4차 수정(사용자 지적: "create와 approve가 원자적이지 않다" + "화면에 보이는
// 제안과 저장된 run이 다를 수 있다"): 더 이상 GET이 계산한 결과를 화면에 직접
// 그리지 않아요. *** /save가 반환한 saved.proposal이 화면 렌더링의 유일한
// 원본 *** - GET은 오직 "1PLT일 때 어떤 후보가 있는지 미리 보여주는 용도"로만
// 쓰고, 그 결과 자체를 카드로 그리지 않아요. canonical PLT>=2(자동 확정) 경로는
// GET 대신 곧바로 /save를 호출해서 그 응답으로만 카드를 그리고, canonical
// PLT==1(같은 상품 2PLT안/혼적안 중 선택 필요) 경로는 GET의 fill_options로 두
// 후보를 보여준 뒤, 사람이 고른 선택을 그대로 /save(chosen_1plt_option)에
// 실어 보내고 *** 그 /save 응답만 *** 카드로 그려요 - 즉 이 파일의 어떤
// 경로도 GET 결과를 그대로 화면에 렌더링하지 않아요.
const _loadFillProposalRuns = {}; // poItemId -> {run_id, proposal_hash}

function _qtyChangeBadge(direction) {
  if (direction === "increase") return '<span class="chip waiting" style="margin-left:4px">▲ 증량 제안</span>';
  if (direction === "decrease") return '<span class="chip rejected" style="margin-left:4px">▼ 감소 제안(신중 검토)</span>';
  if (direction === "unchanged") return '<span class="chip approved" style="margin-left:4px">변경 없음</span>';
  return "";
}

function _loadFillProposalCardHtml(poId, poItemId, proposal, savedMeta) {
  const planLine = proposal.plan
    ? `${proposal.plan.destination_center_id || proposal.plan.center_code ? CoupangCenters.html({ id: proposal.plan.destination_center_id, code: proposal.plan.center_code }) : "센터 미정"} · ${esc(proposal.plan.vehicle_type)} 1대 · 운송비 ₩${fmt(proposal.plan.total_transport_cost)}`
      + (proposal.plan.slot_date ? ` · ${esc(proposal.plan.slot_date)} ${esc(proposal.plan.slot_time || "")}` : "")
    : "";

  let body = "";
  const title = "🚛 적재 제안";
  let showDecisionButtons = false;
  if (proposal.status === "RESOLVED_SAME_PRODUCT_LOAD") {
    const plt = proposal.proposed_pallet_count;
    body = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px 16px;font-size:13px;margin:8px 0">
        <div><span style="color:var(--text-sub)">기존 발주수량</span> ${fmt(proposal.original_qty)}EA(${proposal.original_pallet_count}PLT)</div>
        <div><span style="color:var(--text-sub)">제안 발주수량</span> <b>${fmt(proposal.proposed_qty)}EA(${plt}PLT)</b>${_qtyChangeBadge(proposal.qty_change_direction)}</div>
        <div><span style="color:var(--text-sub)">판매속도</span> 일 ${proposal.avg_daily_sales ?? "—"}개</div>
        <div><span style="color:var(--text-sub)">예상 재고일수(제안 반영 시)</span> ${proposal.projected_days_of_stock ?? "—"}일
          ${proposal.is_excess_inventory ? '<span class="chip rejected" style="margin-left:4px">과잉재고 위험</span>' : '<span class="chip approved" style="margin-left:4px">적정</span>'}</div>
      </div>
      <div style="font-size:13px;color:var(--text-sub)">${planLine}</div>`;
    showDecisionButtons = !!savedMeta;
  } else if (proposal.status === "RESOLVED_MIXED_LOAD") {
    const mp = proposal.mixed_product || {};
    body = `
      <div style="font-size:13px;margin:8px 0">
        <b>합배송안: 2개 상품 · 1PLT씩 · 트럭 1대</b>
        <table style="width:100%;margin-top:6px;font-size:13px"><tbody>
          <tr><td style="color:var(--text-sub);width:90px">이 발주 품목</td><td>${fmt(proposal.original_qty)}EA(1PLT)</td></tr>
          <tr><td style="color:var(--text-sub)">혼적 상품</td><td>${esc(mp.product_name || mp.product_id || "—")} · ${fmt(mp.qty)}EA(1PLT, 후보 자신의 단위 기준)
            ${mp.supplier_name === "리파코 주식회사" ? '<span class="chip approved" style="margin-left:4px">같은 공급처</span>' : ""}</td></tr>
        </tbody></table>
      </div>
      <div style="font-size:13px;color:var(--text-sub)">${planLine}</div>`;
    showDecisionButtons = !!savedMeta;
  }

  const saveHashLine = savedMeta?.proposal_hash
    ? `<div style="font-size:11px;color:var(--text-sub);margin-top:4px">제안 ID: ${esc((savedMeta.proposal_hash || "").slice(0, 12))}…</div>` : "";

  return `
    <div class="card" style="margin-top:12px;border:1px solid var(--brand);padding:12px" data-load-fill-card="${esc(poItemId)}">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <b style="font-size:14px">${title}${proposal.is_estimate ? ' <span class="chip waiting" style="font-weight:400">⚠️ 실제 WING 확인 전(운송자료 기반 예상값)</span>' : ' <span class="chip approved" style="font-weight:400">실제 WING 슬롯 확인됨</span>'}</b>
        <span id="load-fill-decision-area-${esc(poItemId)}">${showDecisionButtons ? `
          <button class="btn sm" onclick="decidePOLoadFillProposal('${poId}','${poItemId}','approve')">승인</button>
          <button class="btn sm ghost" onclick="decidePOLoadFillProposal('${poId}','${poItemId}','reject')">거절</button>` : ""}</span>
      </div>
      ${body}
      ${saveHashLine}
    </div>`;
}

// 2026-09-09 4차 수정(사용자 명시: "정확히 1PLT일 때만 같은 상품 증량 또는
// 다른 상품 합배송 검토... 과잉재고 허용 기준이 확정되지 않았다면... 같은
// 상품 2PLT안과 혼적안을 모두 발주 검토 화면에 제시해주세요") - 두 후보를
// 전부 카드로 보여주고, 어느 쪽도 자동으로 고르지 않아요(버튼을 눌러야만
// chosen_1plt_option과 함께 /save 호출 -> 그 응답만 화면에 그림).
// 2026-09-10 [사용자 지시: "1PLT 차단은 사용자 정책, 과거 운송량은 실적, 차량
// 최대 용량은 확인된 적재 규격으로 구분해서 표시해줘"]
// 세 근거는 성격이 달라서 한 문장으로 뭉뚱그리면 안 돼요:
//   정책 = 사용자가 정한 운영 규칙(1PLT 단독 출발 금지) - 데이터와 무관
//   실적 = 실제 과거 운송 기록(운임의 유일한 출처)
//   규격 = 사용자가 확인해준 차량 적재 한도(1톤 = 2PLT). 그 외 차종은 규격 미확인
function _loadFillWaitingCardHtml(preview) {
  const cand = (preview && preview.same_product_candidate) || {};
  const veh = cand.vehicle_options || {};
  const basis = cand.excess_inventory_judgment_basis || {};
  const d2 = basis.days_of_stock_at_2plt ?? cand.days_of_stock_at_2plt;
  const d1 = cand.days_of_stock_at_1plt;
  return `
    <div class="card" style="margin-top:12px;border:1px solid var(--brand);padding:12px">
      <b style="font-size:14px">🚛 적재 보완 대기</b>
      <div style="font-size:13px;color:var(--text-sub);margin-top:6px">
        이 건은 <b>1PLT</b>라 지금 상태로는 출발 계획을 확정할 수 없어요. 아래 세 가지는 근거가 서로 다릅니다.
      </div>
      <table style="width:100%;margin-top:10px;font-size:12.5px;border-collapse:collapse">
        <tr><td style="padding:4px 6px;white-space:nowrap"><span class="chip rejected">정책</span></td>
            <td style="padding:4px 6px">사용자 정책: <b>1PLT 단독 출발 금지</b> — 요율이 있고 없고와 무관하게 차단됩니다.</td></tr>
        <tr><td style="padding:4px 6px;white-space:nowrap"><span class="chip waiting">실적</span></td>
            <td style="padding:4px 6px">과거 운송 실적 기준 2PLT 배차 비용 ${veh.total_cost != null ? `<b>${fmt(veh.total_cost)}원</b>` : "미산출"}
              ${cand.additional_plt_cost != null ? `(1PLT 추가분 ${fmt(cand.additional_plt_cost)}원)` : ""}
              — 과거 기록이며 <b>이번 건의 확정 견적이 아닙니다</b>.</td></tr>
        <tr><td style="padding:4px 6px;white-space:nowrap"><span class="chip approved">규격</span></td>
            <td style="padding:4px 6px">확인된 적재 규격: <b>1톤 = 최대 2PLT</b>(사용자 확인). 그 외 차종은 규격 미확인이며,
              실적의 최대 적재량은 규격이 아니라 <b>관측치</b>입니다.</td></tr>
      </table>
      <div style="font-size:12.5px;color:var(--text-sub);margin-top:8px;padding-top:8px;border-top:1px solid var(--border)">
        보완 방법 두 가지 중 하나가 충족돼야 진행됩니다 —
        <b>①</b> 같은 상품 증량(2PLT): 현재 <b>수요 근거 없음</b>${d1 != null && d2 != null ? ` (1PLT ${d1}일치 → 2PLT ${d2}일치)` : ""} ·
        <b>②</b> 다른 발주 필요 상품과 혼적: 현재 <b>후보 없음</b>.
        <br>둘 다 없으면 <b>억지로 늘리지 않고 대기</b>합니다.
      </div>
    </div>`;
}

function _load1pltOptionsCardHtml(poId, poItemId, proposal) {
  const fo = proposal.fill_options || {};
  const same = fo.same_product_candidate;
  const mixedList = fo.mixed_load_candidates || [];

  let sameHtml = "";
  if (same) {
    const excess = same.excess_inventory_judgment_basis || {};
    sameHtml = `
      <div class="card" style="margin-top:8px;padding:10px;border:1px dashed var(--border)">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <b style="font-size:13px">같은 상품 2PLT 발주안</b>
          ${same.eligible
            ? `<button class="btn sm secondary" disabled title="예상 재고 53일 수준이라 자동 반영하지 않습니다">검토 후 반영</button>`
            : `<span class="chip rejected">실을 차량 없음</span>`}
        </div>
        <div style="font-size:12.5px;color:var(--text-sub);margin-top:6px;display:grid;grid-template-columns:1fr 1fr;gap:4px 12px">
          <div>1PLT일 때 예상 재고일수: ${same.days_of_stock_at_1plt ?? "—"}일</div>
          <div>2PLT일 때 예상 재고일수: ${same.days_of_stock_at_2plt ?? "—"}일</div>
          <div>추가 1PLT 금액: ${same.additional_plt_cost != null ? "₩" + fmt(same.additional_plt_cost) : "—"}</div>
          <div>2PLT 차량 운송비: ${same.vehicle_cost_at_2plt != null ? "₩" + fmt(same.vehicle_cost_at_2plt) : "—"}</div>
          <div>단독 1PLT 운송: 불가(항상 2PLT 이상 필요)</div>
          <div>과잉재고 기준: ${esc(excess.note || "미확정 - 참고용 숫자만 표시")}</div>
        </div>
        ${!same.eligible ? `<div style="font-size:12px;color:var(--text-sub);margin-top:4px">${esc(same.blocking_reason || "")}</div>` : ""}
      </div>`;
  }

  const mixedHtml = mixedList.map(m => `
    <div class="card" style="margin-top:8px;padding:10px;border:1px dashed var(--border)">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <b style="font-size:13px">혼적안: ${esc(m.product_name || m.product_id)}</b>
        <button class="btn sm secondary" disabled>검토 후 반영</button>
      </div>
      <div style="font-size:12.5px;color:var(--text-sub);margin-top:6px">
        ${fmt(m.mixed_qty)}EA(1PLT, 후보 자신의 단위 기준) · 공급처: ${esc(m.candidate_supplier_name || "—")}
        ${m.candidate_purchase_cost != null ? ` · 매입원가 ₩${fmt(m.candidate_purchase_cost)}/개` : ""}
      </div>
    </div>`).join("");

  return `
    <div class="card" style="margin-top:12px;border:1px solid var(--brand);padding:12px">
      <b style="font-size:14px">🚛 적재 제안 - 1PLT 채움 방법 선택 필요</b>
      <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px">
        이 발주 품목은 단독 1PLT로는 실을 수 없습니다. 아래 두 후보 중 하나를 골라 저장해주세요
        (자동으로 고르지 않습니다 - 과잉재고 허용 기준이 아직 확정되지 않았습니다).
      </div>
      ${sameHtml}
      ${mixedHtml || (!same ? '<div style="font-size:12.5px;color:var(--text-sub);margin-top:8px">계산 가능한 후보가 없습니다(같은 상품 증량도, 혼적할 다른 발주 필요 상품도 없음) - 사람이 직접 데이터를 보완해야 합니다.</div>' : "")}
    </div>`;
}

async function loadPOLoadFillProposal(poId, items) {
  const { data: { session } } = await sb.auth.getSession().catch(() => ({ data: {} }));
  const jwt = session?.access_token;
  if (!jwt || !items?.length) return;
  const el = document.getElementById("po-load-fill-proposal");
  if (!el) return;

  for (const it of items) {
    let preview;
    try {
      const resp = await fetch(
        `${LIVE_STOCK_API_BASE}/api/purchase-order-items/load-fill-proposal?purchase_order_item_id=${encodeURIComponent(it.id)}`,
        { headers: { Authorization: `Bearer ${jwt}` } });
      preview = await resp.json();
      if (!resp.ok || !preview.applicable) continue;
    } catch (e) { continue; }
    if (!document.getElementById("po-load-fill-proposal")) return; // 모달이 이미 닫혔으면 중단

    delete _loadFillProposalRuns[it.id];

    if (preview.status === "1PLT_FILL_OPTIONS") {
      // *** GET 결과(preview) 자체는 여기서만 참고용으로 씀(선택지 목록을 보여줄
      // 뿐, 승인 가능한 확정된 제안으로 렌더링하지 않음 - 요구사항 4) ***
      el.insertAdjacentHTML("beforeend", _load1pltOptionsCardHtml(poId, it.id, preview));
      continue;
    }
    if (preview.status !== "RESOLVED_SAME_PRODUCT_LOAD" && preview.status !== "RESOLVED_MIXED_LOAD") {
      el.insertAdjacentHTML("beforeend", _loadFillWaitingCardHtml(preview));
      continue;
    }

    // 운영에서는 읽기 전용 계산 결과만 보여줍니다. 저장·수량 변경은 별도 승인 후 진행합니다.
    el.insertAdjacentHTML("beforeend", _loadFillProposalCardHtml(poId, it.id, preview, null));
  }
}

async function _saveAndRenderLoadFillProposal(poId, poItemId, el, chosen1pltOption) {
  const { data: { session } } = await sb.auth.getSession().catch(() => ({ data: {} }));
  const jwt = session?.access_token;
  if (!jwt) return toast("로그인이 필요합니다");
  try {
    const saveResp = await fetch(`${LIVE_STOCK_API_BASE}/api/purchase-order-items/load-fill-proposal/save`,
      { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({ purchase_order_item_id: poItemId, chosen_1plt_option: chosen1pltOption || undefined }) });
    if (!saveResp.ok) {
      const errBody = await saveResp.json().catch(() => ({}));
      return toast(errBody.detail || "제안 저장에 실패했습니다.");
    }
    const saved = await saveResp.json();
    _loadFillProposalRuns[poItemId] = { run_id: saved.run_id, proposal_hash: saved.proposal_hash };
    if (!document.getElementById("po-load-fill-proposal")) return; // 저장 중 모달이 닫혔으면 중단
    // *** saved.proposal이 화면 렌더링의 유일한 원본(요구사항 4) *** - GET이
    // 계산했던 결과(preview)는 여기서 절대 다시 쓰지 않음.
    el.insertAdjacentHTML("beforeend", _loadFillProposalCardHtml(poId, poItemId, saved.proposal, saved));
  } catch (e) {
    toast("제안 저장 요청에 실패했습니다.");
  }
}

async function decidePOLoadFillProposal(poId, poItemId, decision) {
  const { data: { session } } = await sb.auth.getSession().catch(() => ({ data: {} }));
  const jwt = session?.access_token;
  if (!jwt) return toast("로그인이 필요합니다");
  const saved = _loadFillProposalRuns[poItemId];
  if (!saved || !saved.run_id) return toast("아직 저장되지 않았거나 저장에 실패했습니다(준비 중이거나 새로고침 필요).");
  let reject_reason = null;
  if (decision === "reject") {
    reject_reason = prompt("거절 사유(선택)") || null;
  }
  try {
    // 요구사항(4차): run_id뿐 아니라 화면이 마지막으로 저장했던 proposal_hash도
    // 함께 보내서, 승인 RPC가 DB의 현재 proposal_hash와 일치하는지 재검증하게 함
    // (오래된 화면으로 승인 버튼을 눌러도 서버가 거부).
    const resp = await fetch(`${LIVE_STOCK_API_BASE}/api/purchase-order-items/load-fill-proposal/approve`,
      { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({ run_id: saved.run_id, proposal_hash: saved.proposal_hash, decision, reject_reason }) });
    const result = await resp.json();
    if (!resp.ok) return toast(result.detail || "아직 저장할 수 없습니다(준비 중)");
    // 요구사항(5차 재지적, 사용자 명시 문구 그대로): run_status=APPROVED를
    // "검토 의사 기록"과 "실행 승인" 두 의미로 같이 쓰면 안 됨 - ESTIMATE
    // 단계 승인(REVIEW_ACCEPTED)과 LIVE_PREFLIGHT 최종 승인(APPROVED)을
    // 문구로도 명확히 구분해서 보여줌(둘 다 "승인되었습니다"로 뭉뚱그리지 않음).
    const newStatus = result?.run?.run_status;
    const slotMode = result?.run?.slot_mode;
    let msg;
    let chipHtml;
    if (decision === "reject") {
      msg = "제안이 거절되었습니다";
      chipHtml = '<span class="chip rejected">거절됨</span>';
    } else if (newStatus === "REVIEW_ACCEPTED") {
      msg = "예상 적재안을 검토 승인했습니다. 실제 WING 슬롯 확인과 최종 승인이 남아 있습니다.";
      chipHtml = '<span class="chip waiting">검토 승인(REVIEW_ACCEPTED) - 실제 발주수량 미반영</span>';
    } else if (newStatus === "APPROVED" && slotMode === "LIVE_PREFLIGHT") {
      msg = "실제 슬롯 기반 계획이 최종 승인되었습니다.";
      chipHtml = '<span class="chip approved">최종 승인(APPROVED) - 실제 슬롯 확인 완료</span>';
    } else if (newStatus === "APPROVED") {
      msg = "제안이 승인되었습니다";
      chipHtml = '<span class="chip approved">승인됨(APPROVED)</span>';
    } else {
      msg = "처리되었습니다";
      chipHtml = "";
    }
    toast(msg);
    // 전체 재로딩 전에도 이 카드에서 즉시 REVIEW_ACCEPTED/APPROVED 상태를
    // 구분해서 보여줌(버튼을 상태 칩으로 교체).
    const decisionArea = document.getElementById(`load-fill-decision-area-${poItemId}`);
    if (decisionArea) decisionArea.innerHTML = chipHtml;
    if (typeof openPODetail === "function") openPODetail(poId);
  } catch (e) {
    toast("요청에 실패했습니다");
  }
}

// 2026-09-09 7차 [PO 단위 batch optimizer, 사용자 명시] "endpoint 연결 전에
// 먼저 수정해주세요... 위 문제를 고친 뒤에 batch endpoint와 프런트를
// 연결해주세요." 단건 카드(위)는 그대로 두고, PO 전체를 한 번에 최적화하는
// *** 별도의 새 UI 영역 ***을 추가해요(단건 흐름과 완전히 병행). 여기도
// 4차/6차의 핵심 원칙을 그대로 지켜요: GET 결과를 화면에 바로 그리지 않고
// /save가 반환한 결과만 그리고(요구사항 4), batch_plan.applicable=false
// (미배정 상품이 남음)면 저장 버튼을 아예 숨겨요(요구사항 6 - 부분 계획은
// 참고용으로만 표시).
const _batchLoadFillProposalRuns = {}; // poId -> {run_id, proposal_hash}

function _batchLoadFillResolutionLabel(resolution) {
  return {
    DIRECT: "직접 배정", MIXED_PAIR: "같은 배치 내 짝짓기", MIXED_RECIPIENT: "외부 후보 도움받음",
    MIXED_DONOR: "외부 후보(donor)", SELF_BUMP: "같은 상품 증량",
  }[resolution] || resolution;
}

// 2026-09-09 7차 수정(사용자 명시: "UNCONFIRMED는 저장·승인 차단, 같은
// 센터라도 슬롯이 다르면 승인만 차단") - 배지를 4가지 실제 상태로 명확히
// 구분(None=상대 상품이 없는 DIRECT/SELF_BUMP라 배지 자체를 안 보여줌).
const CENTER_STATUS_BADGE = {
  UNCONFIRMED: '<span class="chip rejected" style="font-weight:400">센터 호환 미확인 - 저장 불가</span>',
  CONFIRMED_COMPATIBLE_SLOT_MISMATCH: '<span class="chip rejected" style="font-weight:400">센터 확인 · 슬롯 불일치 - 승인 불가</span>',
  CONFIRMED_COMPATIBLE: '<span class="chip approved" style="font-weight:400">센터·슬롯 확인됨</span>',
  CONFIRMED_INCOMPATIBLE: '<span class="chip rejected" style="font-weight:400">센터 불일치</span>',
};
function _batchLoadFillProposalCardHtml(poId, batchPlan, savedMeta) {
  if (!batchPlan) {
    return `<div class="card" style="margin-top:8px;padding:12px;border:1px solid var(--brand)">
      <div style="font-size:13px;color:var(--text-sub)">이 PO는 지금 batch 적재 제안 대상이 아닙니다.</div>
    </div>`;
  }
  const rows = (batchPlan.product_results || []).map(pr => `
    <tr>
      <td>${esc(prodName(pr.product_id))}</td>
      <td class="num">${fmt(pr.canonical_pallet_count)}PLT</td>
      <td class="num"><b>${fmt(pr.proposed_pallet_count)}PLT</b></td>
      <td>${esc(_batchLoadFillResolutionLabel(pr.resolution))}</td>
      <td>${pr.center_compatibility_status ? (CENTER_STATUS_BADGE[pr.center_compatibility_status] || esc(pr.center_compatibility_status)) : "-"}</td>
    </tr>`).join("");
  const incompleteHtml = (batchPlan.incomplete_items || []).length
    ? `<div style="font-size:12.5px;color:var(--red);margin-top:8px">
        미배정 상품 ${batchPlan.incomplete_items.length}건이 있어 아직 저장할 수 없습니다:
        ${batchPlan.incomplete_items.map(i => esc(prodName(i.product_id))).join(", ")}
      </div>` : "";
  // 7차 수정: search_capped·UNCONFIRMED로 막힌 경우도 백엔드가 이미 계산해 둔
  // batchPlan.reasons를 그대로 보여줌(프론트가 판단 로직을 다시 만들지 않음 -
  // 화면-백엔드 판단 불일치 방지). applicable=false인데 위 미배정 메시지만으론
  // 이유가 다 안 보일 수 있어 별도로 노출.
  const blockingReasons = !batchPlan.applicable
    ? (batchPlan.reasons || []).filter(r => r.includes("탐색 한도") || r.includes("미확인(UNCONFIRMED)"))
    : (!batchPlan.approvable ? (batchPlan.reasons || []).filter(r => r.includes("슬롯 시간이 서로 달라")) : []);
  const blockingHtml = blockingReasons.length
    ? `<div style="font-size:12.5px;color:var(--red);margin-top:8px">${blockingReasons.map(esc).join("<br>")}</div>` : "";
  const centerNote = batchPlan.center_data_status === "UNCONFIRMED_NO_REAL_FC_MAPPING"
    ? `<div style="font-size:12px;color:var(--text-sub);margin-top:4px">
        ⚠️ 실제 WING 상품별 센터 매핑 데이터가 아직 없어 혼적 가능 여부는 전부 "예상"입니다
        (실제 슬롯 확인 전까지 확정 아님).
      </div>` : "";
  // 2026-09-09 10차 [실제 운송자료 연결 여부, 사용자 명시: "현재 자료의
  // 기준일과 지원센터 비율을 화면에 표시해"] - wing_center_slot_preflight.
  // describe_transport_data_coverage()가 계산해서 batchPlan.transport_data_
  // coverage로 넘겨주면(아직 실제 배선 전이라 지금은 항상 undefined) 그대로
  // 보여줌 - "샘플 데이터"가 아니라 "실제 데이터인데 커버리지가 이만큼"이라는
  // 걸 사람이 매번 볼 수 있게(계산 로직 검증 완료 ≠ 운영 데이터 연결 완료).
  const coverage = batchPlan.transport_data_coverage;
  const coverageNote = coverage
    ? `<div style="font-size:12px;color:var(--text-sub);margin-top:4px">
        📋 운송비 자료 기준일: ${esc(coverage.data_as_of)} · 지원 센터 ${fmt(coverage.supported_center_count)}/${fmt(coverage.total_center_count)}곳
        (${(coverage.coverage_ratio * 100).toFixed(0)}%) - 나머지 ${fmt(coverage.unsupported_center_count)}곳은 운송비 미확인으로 자동선택에서 제외됩니다.
      </div>` : "";
  const saveHashLine = savedMeta?.proposal_hash
    ? `<div style="font-size:11px;color:var(--text-sub);margin-top:4px">제안 ID: ${esc((savedMeta.proposal_hash || "").slice(0, 12))}…</div>` : "";
  // 7차 수정(사용자 명시: "UNCONFIRMED/슬롯 불일치는 승인을 차단해") - 저장은
  // 됐어도(savedMeta 존재) approvable=false면 승인 버튼을 아예 안 보여줌(거절
  // 버튼은 그대로 - 사람이 이 제안을 거절하는 것 자체는 항상 가능해야 함).
  const showApproveButton = !!savedMeta && batchPlan.approvable !== false;
  const showDecisionButtons = !!savedMeta;

  return `
    <div class="card" style="margin-top:8px;padding:12px;border:1px solid var(--brand)">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <b style="font-size:14px">🚚 PO 전체 최적 적재 계획</b>
        <span id="batch-load-fill-decision-area-${esc(poId)}">${showDecisionButtons ? `
          ${showApproveButton ? `<button class="btn sm" onclick="decideBatchLoadFillProposal('${poId}','approve')">승인</button>` : ""}
          <button class="btn sm ghost" onclick="decideBatchLoadFillProposal('${poId}','reject')">거절</button>` : ""}</span>
      </div>
      <div class="table-wrap" style="margin-top:8px"><table style="font-size:12.5px"><thead>
        <tr><th>상품</th><th>계산 필요량</th><th>최종 제안량</th><th>해결 방식</th><th>센터 호환</th></tr>
      </thead><tbody>${rows}</tbody></table></div>
      <div style="font-size:13px;margin-top:8px">
        차량 ${fmt(batchPlan.vehicle_plans?.length || 0)}대 · 총운송비 ₩${fmt(batchPlan.total_transport_cost || 0)}
      </div>
      ${centerNote}
      ${coverageNote}
      ${incompleteHtml}
      ${blockingHtml}
      ${saveHashLine}
    </div>`;
}

async function loadPOBatchLoadFillProposal(poId) {
  const { data: { session } } = await sb.auth.getSession().catch(() => ({ data: {} }));
  const jwt = session?.access_token;
  if (!jwt) return toast("로그인이 필요합니다");
  const el = document.getElementById("po-batch-load-fill-proposal");
  if (!el) return;
  el.innerHTML = `<div style="font-size:13px;color:var(--text-sub)">전체 최적 적재 계획을 계산하는 중…</div>`;

  let preview;
  try {
    const resp = await fetch(`${LIVE_STOCK_API_BASE}/api/purchase-orders/load-fill-proposal?purchase_order_id=${encodeURIComponent(poId)}`,
      { headers: { Authorization: `Bearer ${jwt}` } });
    preview = await resp.json();
    if (!resp.ok || !preview.applicable) {
      el.innerHTML = `<div style="font-size:13px;color:var(--text-sub)">${esc(preview?.reason || "이 PO는 batch 적재 제안 대상이 아닙니다.")}</div>`;
      return;
    }
  } catch (e) {
    el.innerHTML = `<div style="font-size:13px;color:var(--red)">계산 요청에 실패했습니다.</div>`;
    return;
  }
  if (!document.getElementById("po-batch-load-fill-proposal")) return; // 모달이 이미 닫혔으면 중단

  // 현재 운영 단계에서는 계산 결과만 표시합니다. 발주수량·WING 계획 변경은
  // 실제 재고일수와 슬롯을 사람이 확인한 뒤 별도 승인 단계에서 처리합니다.
  el.innerHTML = _batchLoadFillProposalCardHtml(poId, preview.batch_plan, null);
}

async function decideBatchLoadFillProposal(poId, decision) {
  const { data: { session } } = await sb.auth.getSession().catch(() => ({ data: {} }));
  const jwt = session?.access_token;
  if (!jwt) return toast("로그인이 필요합니다");
  const saved = _batchLoadFillProposalRuns[poId];
  if (!saved || !saved.run_id) return toast("아직 저장되지 않았거나 저장에 실패했습니다(준비 중이거나 새로고침 필요).");
  let reject_reason = null;
  if (decision === "reject") {
    reject_reason = prompt("거절 사유(선택)") || null;
  }
  try {
    const resp = await fetch(`${LIVE_STOCK_API_BASE}/api/purchase-orders/load-fill-proposal/approve`,
      { method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({ batch_run_id: saved.run_id, proposal_hash: saved.proposal_hash, decision, reject_reason }) });
    const result = await resp.json();
    if (!resp.ok) return toast(result.detail || "아직 저장할 수 없습니다(준비 중)");
    const newStatus = result?.run?.run_status;
    const slotMode = result?.run?.slot_mode;
    let msg;
    let chipHtml;
    if (decision === "reject") {
      msg = "batch 제안이 거절되었습니다";
      chipHtml = '<span class="chip rejected">거절됨</span>';
    } else if (newStatus === "REVIEW_ACCEPTED") {
      msg = "예상 적재안을 검토 승인했습니다. 실제 WING 슬롯 확인과 최종 승인이 남아 있습니다.";
      chipHtml = '<span class="chip waiting">검토 승인(REVIEW_ACCEPTED) - 실제 발주수량 미반영</span>';
    } else if (newStatus === "APPROVED" && slotMode === "LIVE_PREFLIGHT") {
      msg = "실제 슬롯 기반 계획이 최종 승인되었습니다.";
      chipHtml = '<span class="chip approved">최종 승인(APPROVED) - 실제 슬롯 확인 완료</span>';
    } else if (newStatus === "APPROVED") {
      msg = "batch 제안이 승인되었습니다(PO 전체 수량이 함께 반영됨)";
      chipHtml = '<span class="chip approved">승인됨(APPROVED)</span>';
    } else {
      msg = "처리되었습니다";
      chipHtml = "";
    }
    toast(msg);
    const decisionArea = document.getElementById(`batch-load-fill-decision-area-${poId}`);
    if (decisionArea) decisionArea.innerHTML = chipHtml;
    if (typeof openPODetail === "function") openPODetail(poId);
  } catch (e) {
    toast("요청에 실패했습니다");
  }
}

/* ---------- 발주서 문서 (인쇄·PDF·메일용 정식 양식) ---------- */
async function viewPODoc(id) {
  // 문서 화면은 항상 최신 상태로 — 캐시를 쓰면 결재 결과가 반영되지 않는다
  await loadErpBase();
  await loadPOs();
  const p = poCache.find(x => x.id === id);
  if (!p) return `<div class="card"><p>발주서를 찾을 수 없습니다.</p>
    <button class="btn" onclick="location.hash='#/po'">발주서 목록으로</button></div>`;
  const items = poItemCache[id] || [];
  const sup = erpSupplierList.find(s => s.name === p.supplier) || {};
  // 면세 상품은 부가세가 붙지 않으므로 품목별로 계산해야 정확하다
  const { net, vat } = poVatOf(items);
  const grand = net + vat;
  const approved = ["approved", "ordered", "partial", "done"].includes(p.status);
  const apprStep = (p.approval_line || []).find(s => s.status === "approved");
  const canSend = approved;

  return `
    <div class="no-print" style="margin-bottom:14px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <button class="btn secondary" onclick="location.hash='#/po'">← 목록</button>
      ${canSend ? `
        <button class="btn" onclick="mailPOHtml('${p.id}')">📧 메일로 보내기 (표 그대로)</button>
        <button class="btn secondary" onclick="window.print()">🖨 인쇄 · PDF 저장</button>
        <button class="btn secondary" onclick="mailPO('${p.id}')">✉️ 휴대폰 메일앱 (텍스트)</button>
        <button class="btn secondary" onclick="copyPOText('${p.id}')">📋 텍스트 복사</button>
      ` : `<span class="chip progress">결재가 끝나야 보낼 수 있습니다</span>`}
      ${!sup.email && canSend ? `<span style="font-size:12.5px;color:#d9480f">
        ⚠️ ${esc(p.supplier)}의 이메일이 등록되지 않았습니다 —
        <a onclick="location.hash='#/suppliers'" style="color:var(--brand);cursor:pointer;font-weight:600">등록하기 →</a></span>` : ""}
      ${!companyCfg.biz_no ? `<span style="font-size:12.5px;color:#d9480f">
        ⚠️ 우리 회사 사업자정보가 비어 있습니다 —
        <a onclick="location.hash='#/settings'" style="color:var(--brand);cursor:pointer;font-weight:600">설정에서 입력 →</a></span>` : ""}
    </div>

    <div class="card po-doc" id="po-doc">
      <div class="po-title">발 주 서</div>
      <div class="po-sub">PURCHASE ORDER</div>

      <table class="po-meta">
        <tr><th>발주번호</th><td><b>${esc(p.po_no)}</b></td>
            <th>발주일</th><td>${esc(p.date)}</td></tr>
        <tr><th>납품희망일</th><td>${p.due_date ? esc(p.due_date) : "협의"}</td>
            <th>입고처</th><td>${p.deliver_to === "쿠팡" ? "쿠팡 물류센터 (로켓그로스)" : "자사창고"}</td></tr>
      </table>

      <div class="po-parties">
        <div class="po-party">
          <div class="po-party-h">공급자 (받는 분)</div>
          <table><tbody>
            <tr><th>상호</th><td><b>${esc(p.supplier)}</b></td></tr>
            <tr><th>사업자번호</th><td>${esc(sup.biz_no) || "—"}</td></tr>
            <tr><th>대표자</th><td>${esc(sup.ceo) || "—"}</td></tr>
            <tr><th>담당자</th><td>${esc(sup.manager) || "—"}</td></tr>
            <tr><th>연락처</th><td>${esc(sup.phone) || "—"}</td></tr>
            <tr><th>이메일</th><td>${esc(sup.email) || "—"}</td></tr>
          </tbody></table>
        </div>
        <div class="po-party">
          <div class="po-party-h">발주자 (보내는 분)</div>
          <table><tbody>
            <tr><th>상호</th><td><b>${esc(companyCfg.name)}</b></td></tr>
            <tr><th>사업자번호</th><td>${esc(companyCfg.biz_no) || "—"}</td></tr>
            <tr><th>대표자</th><td>${esc(companyCfg.ceo) || "—"}</td></tr>
            <tr><th>주소</th><td>${esc(companyCfg.addr) || "—"}</td></tr>
            <tr><th>연락처</th><td>${esc(companyCfg.phone) || "—"}</td></tr>
            <tr><th>이메일</th><td>${esc(companyCfg.email) || "—"}</td></tr>
          </tbody></table>
        </div>
      </div>

      <p class="po-greet">아래와 같이 발주하오니 확인 후 납품하여 주시기 바랍니다.</p>

      <table class="po-items">
        <thead><tr><th style="width:36px">No</th><th>품목</th><th style="width:80px" class="num">수량</th>
          <th style="width:110px" class="num">단가</th><th style="width:130px" class="num">공급가액</th></tr></thead>
        <tbody>${items.map((it, i) => `
          <tr>
            <td class="num">${i + 1}</td>
            <td><b>${esc(prodName(it.product_id))}</b>${isTaxable(erpProducts.find(x => x.id === it.product_id)) ? "" : " <small>(면세)</small>"}${it.memo ? `<br><small>${esc(it.memo)}</small>` : ""}</td>
            <td class="num">${fmt(it.qty)}</td>
            <td class="num">${fmt(it.unit_cost)}</td>
            <td class="num">${fmt(it.amount)}</td>
          </tr>`).join("")}
        </tbody>
        <tfoot>
          <tr><td colspan="4">공급가액</td><td class="num">${fmt(net)}</td></tr>
          ${vatCfg.enabled ? `<tr><td colspan="4">부가세 (10%)</td><td class="num">${fmt(vat)}</td></tr>` : ""}
          <tr class="po-grand"><td colspan="4"><b>합계 금액</b></td><td class="num"><b>₩${fmt(grand)}</b></td></tr>
        </tfoot>
      </table>

      ${p.freight_est ? `<p class="po-note">※ 운송비 ₩${fmt(p.freight_est)}는 <b>${esc(companyCfg.name)}</b>가 운송업체에 직접 지급합니다.</p>` : ""}
      ${p.memo ? `<p class="po-note">※ ${esc(p.memo)}</p>` : ""}

      <div class="po-sign">
        <div class="po-sign-box">
          <div class="po-sign-h">기안</div>
          <div class="po-sign-name">${esc(userName(p.drafter_id))}</div>
          <div class="po-sign-date">${esc(p.date)}</div>
        </div>
        <div class="po-sign-box">
          <div class="po-sign-h">승인</div>
          <div class="po-sign-name">${apprStep ? esc(userName(apprStep.userId))
            : (p.approval_line || []).length === 0 && approved ? esc(userName(p.drafter_id)) + " (전결)" : "—"}</div>
          <div class="po-sign-date">${apprStep ? esc(String(apprStep.date).slice(0, 10)) : approved ? esc(p.date) : ""}</div>
        </div>
      </div>

      <div class="po-foot">
        ${esc(companyCfg.name)}${companyCfg.addr ? " · " + esc(companyCfg.addr) : ""}
        ${companyCfg.phone ? " · " + esc(companyCfg.phone) : ""}
      </div>
    </div>`;
}

/* 메일에 붙여넣을 발주서 HTML.
   메일 클라이언트는 <style>을 지우므로 모든 서식을 인라인으로 넣어야 표가 유지된다. */
// 발주서 합계 — 품목별 과세/면세를 반영한 공급가액·부가세 (면세 품목엔 부가세를 매기지 않는다)
function poVatOf(items) {
  const prodOf = pid => erpProducts.find(x => x.id === pid);
  const net = items.reduce((s, it) => s + buyNet(it.amount, prodOf(it.product_id)), 0);
  const vat = items.reduce((s, it) => s + buyVat(it.amount, prodOf(it.product_id)), 0);
  return { net, vat };
}

function poEmailHtml(id) {
  const p = poCache.find(x => x.id === id);
  const items = poItemCache[id] || [];
  const sup = erpSupplierList.find(s => s.name === p.supplier) || {};
  const { net, vat } = poVatOf(items);
  const apprStep = (p.approval_line || []).find(s => s.status === "approved");
  const approver = apprStep ? userName(apprStep.userId)
    : (p.approval_line || []).length === 0 ? userName(p.drafter_id) + " (전결)" : "—";

  const B = "1px solid #e3e7ef";
  const th = `background:#eef0f4;font-size:12px;font-weight:700;padding:9px 10px;border-bottom:${B}`;
  const td = `font-size:13px;padding:9px 12px;border-bottom:${B}`;
  const pth = `width:74px;color:#6b7487;font-size:11.5px;padding:6px 12px;border-bottom:${B}`;
  const ptd = `font-size:12.5px;padding:6px 12px;border-bottom:${B}`;
  // 메일에서는 div 대신 표 행으로 — 일부 메일앱이 div 여백을 무시해 줄이 붙어버림
  const party = (title, rows) => `
    <td width="49%" valign="top" style="border:${B};border-radius:8px">
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse">
        <tr><td colspan="2" style="background:#eef3fe;color:#2b5df0;font-weight:800;font-size:12px;padding:8px 12px">${title}</td></tr>
        ${rows.map(([k, v]) => `<tr><td style="${pth}">${k}</td><td style="${ptd}">${esc(v) || "—"}</td></tr>`).join("")}
      </table></td>`;
  const signBox = (label, name, date) => `
    <td style="width:118px;border:${B};border-radius:6px">
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr><td style="background:#eef0f4;font-size:11px;font-weight:700;color:#6b7487;padding:5px;text-align:center">${label}</td></tr>
        <tr><td style="font-size:14px;font-weight:800;padding:14px 4px 4px;text-align:center">${esc(name)}</td></tr>
        <tr><td style="font-size:11px;color:#6b7487;padding-bottom:10px;text-align:center">${esc(date)}</td></tr>
      </table></td>`;
  const greet = `${sup.manager ? esc(sup.manager) + " 님, " : ""}안녕하세요. ${esc(companyCfg.name)}입니다.`;

  return `<div style="font-family:'Malgun Gothic','Apple SD Gothic Neo',sans-serif;color:#1c2333">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:660px;background:#ffffff">
<tr><td style="font-size:13.5px;line-height:1.75;padding-bottom:22px">
  ${greet}<br>아래와 같이 발주드리오니 확인 후 납품 부탁드립니다.
</td></tr>
<tr><td>
<table cellpadding="0" cellspacing="0" border="0" width="100%">
  <tr><td style="text-align:center;font-size:28px;font-weight:900;letter-spacing:12px;padding-bottom:3px">발 주 서</td></tr>
  <tr><td style="text-align:center;font-size:11px;color:#6b7487;letter-spacing:3px">PURCHASE ORDER</td></tr></table>

<table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-top:24px;border-top:2px solid #1c2333;border-collapse:collapse">
  <tr><td style="width:92px;${th}">발주번호</td><td style="${td}"><b>${esc(p.po_no)}</b></td>
      <td style="width:92px;${th}">발주일</td><td style="${td}">${esc(p.date)}</td></tr>
  <tr><td style="${th}">납품희망일</td><td style="${td}">${p.due_date ? esc(p.due_date) : "협의"}</td>
      <td style="${th}">입고처</td><td style="${td}">${p.deliver_to === "쿠팡" ? "쿠팡 물류센터 (로켓그로스)" : "자사창고"}</td></tr>
</table>

<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-top:18px"><tr>
${party("공급자 (받는 분)", [["상호", p.supplier], ["사업자번호", sup.biz_no], ["대표자", sup.ceo], ["담당자", sup.manager], ["연락처", sup.phone]])}
<td width="2%"></td>
${party("발주자 (보내는 분)", [["상호", companyCfg.name], ["사업자번호", companyCfg.biz_no], ["대표자", companyCfg.ceo], ["주소", companyCfg.addr], ["연락처", companyCfg.phone]])}
</tr></table>

<table cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
  <td style="font-size:13.5px;padding:22px 0 10px">아래와 같이 발주하오니 확인 후 납품하여 주시기 바랍니다.</td></tr></table>

<table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;border-top:2px solid #1c2333">
<thead><tr>
  <th style="width:36px;${th}">No</th>
  <th style="${th};text-align:left">품목</th>
  <th style="width:70px;${th};text-align:right">수량</th>
  <th style="width:90px;${th};text-align:right">단가</th>
  <th style="width:110px;${th};text-align:right">공급가액</th>
</tr></thead>
<tbody>${items.map((it, i) => `<tr>
  <td style="${td};text-align:center">${i + 1}</td>
  <td style="${td}"><b>${esc(prodName(it.product_id))}</b>${isTaxable(erpProducts.find(x => x.id === it.product_id)) ? "" : " (면세)"}</td>
  <td style="${td};text-align:right">${fmt(it.qty)}</td>
  <td style="${td};text-align:right">${fmt(it.unit_cost)}</td>
  <td style="${td};text-align:right">${fmt(it.amount)}</td>
</tr>`).join("")}</tbody>
<tfoot>
  <tr><td colspan="4" style="background:#fafbfd;font-size:12.5px;padding:9px 12px;text-align:right;border-bottom:${B}">공급가액</td>
      <td style="background:#fafbfd;font-size:12.5px;padding:9px 10px;text-align:right;border-bottom:${B}">${fmt(net)}</td></tr>
  ${vatCfg.enabled ? `<tr><td colspan="4" style="background:#fafbfd;font-size:12.5px;padding:9px 12px;text-align:right;border-bottom:${B}">부가세 (10%)</td>
      <td style="background:#fafbfd;font-size:12.5px;padding:9px 10px;text-align:right;border-bottom:${B}">${fmt(vat)}</td></tr>` : ""}
  <tr><td colspan="4" style="background:#eef3fe;font-size:14.5px;font-weight:800;padding:11px 12px;text-align:right">합계 금액</td>
      <td style="background:#eef3fe;font-size:14.5px;font-weight:800;padding:11px 10px;text-align:right">₩${fmt(net + vat)}</td></tr>
</tfoot>
</table>

${p.freight_est || p.memo ? `<table cellpadding="0" cellspacing="0" border="0" width="100%"><tr><td style="font-size:12.5px;color:#6b7487;padding-top:12px;line-height:1.7">
${p.freight_est ? `※ 운송비 ₩${fmt(p.freight_est)}는 <b>${esc(companyCfg.name)}</b>가 운송업체에 직접 지급합니다.` : ""}
${p.freight_est && p.memo ? "<br>" : ""}${p.memo ? `※ ${esc(p.memo)}` : ""}
</td></tr></table>` : ""}

<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="padding-top:26px"><tr><td align="right">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    ${signBox("기안", userName(p.drafter_id), p.date)}<td style="width:10px"></td>${signBox("승인", approver, apprStep ? String(apprStep.date).slice(0, 10) : p.date)}
  </tr></table>
</td></tr></table>

<table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-top:32px"><tr>
  <td style="text-align:center;font-size:11px;color:#6b7487;padding-top:14px;border-top:${B}">
    ${esc(companyCfg.name)}${companyCfg.addr ? " · " + esc(companyCfg.addr) : ""}${companyCfg.phone ? " · " + esc(companyCfg.phone) : ""}
  </td></tr></table>
</td></tr></table></div>`;
}

/* 표 서식을 유지한 채 클립보드에 복사 → 메일 작성창에 붙여넣으면 발주서 표가 그대로 들어간다 */
async function copyPOHtml(id) {
  const html = poEmailHtml(id);
  const plain = poPlainText(id);
  try {
    await navigator.clipboard.write([new ClipboardItem({
      "text/html": new Blob([html], { type: "text/html" }),
      "text/plain": new Blob([plain], { type: "text/plain" }),
    })]);
    return true;
  } catch (e) {
    // ClipboardItem 미지원 브라우저 — 화면에서 직접 선택 복사하도록 안내
    try {
      const holder = document.createElement("div");
      holder.innerHTML = html;
      holder.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.appendChild(holder);
      const range = document.createRange(); range.selectNodeContents(holder);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      const ok = document.execCommand("copy");
      sel.removeAllRanges(); document.body.removeChild(holder);
      return ok;
    } catch (e2) { return false; }
  }
}

// 발주서를 메일로: 표 서식을 복사한 뒤 메일 작성창을 연다
async function mailPOHtml(id) {
  const p = poCache.find(x => x.id === id);
  const sup = erpSupplierList.find(s => s.name === p.supplier) || {};
  const ok = await copyPOHtml(id);
  if (!ok) return toast("복사에 실패했습니다 — 발주서 화면을 직접 드래그해 복사해 주세요");
  const subject = `[발주서] ${p.po_no} · ${companyCfg.name}`;
  const gmail = `https://mail.google.com/mail/?view=cm&fs=1`
    + `&to=${encodeURIComponent(sup.email || "")}&su=${encodeURIComponent(subject)}`;
  alert(
    "발주서를 복사했습니다.\n\n"
    + "메일 작성창이 열리면 본문에서 붙여넣기(Ctrl+V)를 누르세요.\n"
    + "표가 그대로 들어갑니다.\n\n"
    + (sup.email ? `받는사람: ${sup.email}` : "※ 거래처 이메일이 등록되지 않아 직접 입력하셔야 합니다."));
  window.open(gmail, "_blank", "noopener");
}

// 메일 본문(텍스트) — HTML을 못 쓰는 환경용
function poPlainText(id) {
  const p = poCache.find(x => x.id === id);
  const sup = erpSupplierList.find(s => s.name === p.supplier) || {};
  const items = poItemCache[id] || [];
  const { net, vat } = poVatOf(items);
  return [
    `${sup.manager ? sup.manager + " 님, " : ""}안녕하세요. ${companyCfg.name}입니다.`,
    `아래와 같이 발주드리오니 확인 후 납품 부탁드립니다.`,
    "",
    `■ 발주번호: ${p.po_no}`,
    `■ 발주일: ${p.date}`,
    `■ 납품희망일: ${p.due_date || "협의"}`,
    `■ 입고처: ${p.deliver_to === "쿠팡" ? "쿠팡 물류센터 (로켓그로스)" : companyCfg.name + " 자사창고"}`,
    "",
    "■ 품목",
    ...items.map((it, i) => `${i + 1}. ${prodName(it.product_id)}${isTaxable(erpProducts.find(x => x.id === it.product_id)) ? "" : " (면세)"} / ${fmt(it.qty)}개 / 단가 ${fmt(it.unit_cost)}원 / ${fmt(it.amount)}원`),
    "",
    `공급가액: ${fmt(net)}원`,
    ...(vatCfg.enabled ? [`부가세: ${fmt(vat)}원`] : []),
    `합계: ${fmt(net + vat)}원`,
    ...(p.freight_est ? ["", `※ 운송비 ${fmt(p.freight_est)}원은 당사가 운송업체에 직접 지급합니다.`] : []),
    ...(p.memo ? [`※ ${p.memo}`] : []),
    "",
    "확인 부탁드립니다. 감사합니다.",
    "",
    `${companyCfg.name}`,
    ...(companyCfg.ceo ? [`대표 ${companyCfg.ceo}`] : []),
    ...(companyCfg.phone ? [companyCfg.phone] : []),
    ...(companyCfg.addr ? [companyCfg.addr] : []),
  ].join("\n");
}

// 메일 앱(휴대폰 등)으로 텍스트 발주서 보내기 — 표가 필요 없을 때
function mailPO(id) {
  const p = poCache.find(x => x.id === id);
  const sup = erpSupplierList.find(s => s.name === p.supplier) || {};
  const url = `mailto:${encodeURIComponent(sup.email || "")}`
    + `?subject=${encodeURIComponent(`[발주서] ${p.po_no} · ${companyCfg.name}`)}`
    + `&body=${encodeURIComponent(poPlainText(id))}`;
  location.href = url;
  toast("메일 앱을 열었습니다 — 내용 확인 후 보내세요");
}

// 거래처에 그대로 붙여넣어 보낼 수 있는 텍스트
function copyPOText(id) {
  const p = poCache.find(x => x.id === id);
  const items = poItemCache[id] || [];
  const txt = [
    `[발주서] ${p.po_no}`,
    `발주일: ${p.date}`,
    `거래처: ${p.supplier}`,
    `입고처: ${p.deliver_to === "쿠팡" ? "쿠팡 물류센터 (로켓그로스)" : "주식회사 리버스 자사창고"}`,
    "",
    ...items.map(it => `- ${prodName(it.product_id)} / ${fmt(it.qty)}개 / 단가 ${fmt(it.unit_cost)}원 / ${fmt(it.amount)}원`),
    "",
    `합계: ${fmt(p.total)}원 (부가세 ${vatCfg.purchaseCostIncludesVat ? "포함" : "별도"})`,
    p.memo ? `메모: ${p.memo}` : "",
    "",
    "주식회사 리버스",
  ].filter(x => x !== "").join("\n");
  copyText(txt);
}

async function decidePO(id, decision) {
  const { data: fresh } = await sb.from("purchase_orders").select("*").eq("id", id).maybeSingle();
  if (!fresh || fresh.status !== "progress") { toast("이미 처리된 발주서입니다"); closeModal(); return route(); }
  const line = [...(fresh.approval_line || [])];
  const step = line[fresh.current_step];
  if (!step || step.userId !== me.id) { toast("결재 차례가 아닙니다"); closeModal(); return route(); }
  // 2026-09-12 승인 직전 VAT 확인 상태를 다시 읽어요 - 확인 대기 품목이 있으면 경고 체크가 있어야 승인(결재선에 기록)
  let vatAck = null;
  if (decision === "approved") {
    const { data: its, error: ie } = await sb.from("purchase_order_items").select("product_id").eq("po_id", id);
    if (ie) return toast("품목을 확인하지 못해 승인하지 않았어요 - 다시 시도해 주세요");
    const vat = await ProcurementInput.fetchVatStatus(sb, (its || []).map(it => it.product_id));
    const pids = poVatUnconfirmed((its || []).map(it => it.product_id), vat);
    if (pids.length && !poVatAcked("po-vat-approve-ack", pids)) {
      const box = document.getElementById("po-vat-approve-warn");
      if (box) box.innerHTML = poVatWarnHtml(pids, vat, "po-vat-approve-ack", "승인",
        "document.getElementById('btn-po-approve').disabled = !this.checked");
      const b = document.getElementById("btn-po-approve");
      if (b) b.disabled = true;
      return toast("VAT 기준이 확인되지 않은 품목이 있어요 - 경고를 확인하고 체크한 뒤 승인해 주세요");
    }
    if (pids.length) vatAck = { product_ids: pids, products: pids.map(prodName), by: me.id, at: nowStr() };
  }
  step.status = decision; step.date = nowStr();
  if (vatAck) step.vat_unconfirmed_ack = vatAck;
  const last = fresh.current_step >= line.length - 1;
  const patch = decision === "rejected"
    ? { approval_line: line, status: "rejected" }
    : { approval_line: line, status: last ? "approved" : "progress", current_step: last ? fresh.current_step : fresh.current_step + 1 };
  const { data, error } = await sb.from("purchase_orders").update(patch)
    .eq("id", id).eq("current_step", fresh.current_step).select("id");
  if (error || !data?.length) return toast("처리에 실패했습니다");
  toast(decision === "approved" ? "승인되었습니다" : "반려되었습니다");
  closeModal();
  route();
}

// 리파코 결제조건: 발주/매입한 달의 다음 달 20일. 청구서 수취 전에는 추정일이다.
function ripacoEstimatedPayDate(orderDay) {
  const [year, month] = orderDay.split("-").map(Number);
  if (!year || !month || month < 1 || month > 12) throw new Error("발주일 형식 오류");
  const next = new Date(year, month, 20);
  return `${next.getFullYear()}-${pad2(next.getMonth() + 1)}-20`;
}

function poEstimatedCashPayment(po, items, products, vat) {
  const byId = new Map(products.map(p => [p.id, p]));
  const supply = items.reduce((sum, it) => sum + Number(it.amount || Number(it.qty) * Number(it.unit_cost) || 0), 0);
  if (!Number.isFinite(supply) || supply <= 0) throw new Error("발주 금액을 확인해 주세요");
  const tax = vat.enabled && !vat.purchaseCostIncludesVat
    ? items.reduce((sum, it) => sum + (isTaxable(byId.get(it.product_id))
      ? Math.round(Number(it.amount || Number(it.qty) * Number(it.unit_cost) || 0) * VAT_RATE) : 0), 0)
    : 0;
  // 운반비는 별도 청구서로 지급되므로 발주 상품대금에 더하지 않는다.
  return supply + tax;
}

function wingDirectPaymentBasis(po, items, products, vat) {
  if (!items.length || items.some(it => !products.some(p => p.id === it.product_id)))
    throw new Error("발주 품목의 과세 구분을 모두 확인하지 못했어요");
  if (products.some(p => !["과세", "면세"].includes(p.tax_type)))
    throw new Error("상품 과세 구분이 미확정이에요 - 지급예정액을 계산하지 않아요");
  const supply = items.reduce((sum, it) => sum + Number(it.amount || Number(it.qty) * Number(it.unit_cost) || 0), 0);
  if (supply !== Number(po.total)) throw new Error("발주서와 품목 합계가 달라요 - 지급예정액을 계산하지 않아요");
  // ERP 손익의 VAT 표시 스위치와 실제 과세 매입대금은 다르다. 면세사업자라도
  // 과세 상품을 매입하면 공급처에 VAT를 지급하므로 현금 계획에는 더한다.
  return poEstimatedCashPayment(po, items, products, { ...vat, enabled: true });
}

async function loadWingDirectPaymentBasis(po) {
  const { data: setting, error: ve } = await sb.from("settings").select("value").eq("key", "vat").maybeSingle();
  if (ve || typeof setting?.value?.purchaseCostIncludesVat !== "boolean")
    throw new Error("매입 부가세 설정을 확인하지 못해 지급예정액을 계산하지 않아요");
  const purchaseVat = setting.value;
  const { data: items, error: ie } = await sb.from("purchase_order_items")
    .select("product_id,qty,unit_cost,amount").eq("po_id", po.id);
  if (ie || !items?.length) throw new Error("발주 품목을 확인하지 못해 진행하지 않아요");
  const ids = [...new Set(items.map(it => it.product_id))];
  const { data: products, error: pe } = await sb.from("products")
    .select("id,tax_type").in("id", ids);
  if (pe) throw new Error("상품 과세 구분을 확인하지 못해 진행하지 않아요");
  const total = wingDirectPaymentBasis(po, items, products || [], purchaseVat);
  const snapshot = JSON.stringify({
    supply: po.total, supplier: po.supplier, poNo: po.po_no, shipment: po.wing_direct_shipment_id,
    vatIncluded: purchaseVat.purchaseCostIncludesVat,
    items: items.map(it => [it.product_id, it.qty, it.unit_cost, it.amount]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    products: (products || []).map(p => [p.id, p.tax_type]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  });
  return { total, snapshot };
}

// 승인된 발주서를 실제로 거래처에 보냈을 때 → 결제 예정도 함께 등록
async function markOrdered(id) {
  const p = poCache.find(x => x.id === id);
  const sup = erpSupplierList.find(s => s.name === p.supplier);
  const items = poItemCache[id] || [];
  let total;
  try {
    total = p.supplier === "리파코 주식회사"
      ? poEstimatedCashPayment(p, items, erpProducts, vatCfg)
      : Number(p.total) + poCurrentFreightEst(p);
  }
  catch (e) { return toast(e.message); }
  const due = p.supplier === "리파코 주식회사" ? ripacoEstimatedPayDate(today()) : addDaysStr(today(), 30);
  const { data, error } = await sb.from("purchase_orders")
    .update({ status: "ordered", ordered_at: new Date().toISOString() }).eq("id", id).select("id");
  if (error || !data?.length) return toast("처리에 실패했습니다");

  // 리파코 상품대금은 VAT 포함 추정치. 운반비는 별도 청구서에서 잡는다.
  if (total > 0 && confirm(
    `발주 완료로 처리했습니다.\n\n대금 추정 ₩${fmt(total)}을(를) ${due}에\n`
    + `자금일보의 '나갈 돈'에 등록할까요? 청구서 수취 뒤 금액·날짜를 확인해 주세요.${p.supplier === "리파코 주식회사" ? "\n운반비는 별도입니다." : ""}${sup?.pay_terms ? `\n(${p.supplier} 결제조건: ${sup.pay_terms})` : ""}`)) {
    await sb.from("cash_plans").insert({
      date: due, kind: "출금", title: `${p.supplier} 발주대금 추정 (${p.po_no})`,
      amount: total, repeat: "없음", created_by: me.name,
      memo: `발주일 기준 ${p.supplier} 지급예정 추정 · 청구서 대조 필요${p.supplier === "리파코 주식회사" ? " · 운반비 별도" : ""}` });
    toast("자금일보 '나갈 돈'에 추정액을 등록했습니다");
  } else {
    toast("발주 완료로 처리했습니다");
  }
  closeModal();
  route();
}

// 2026-09-18 [Codex 지적 - WING 직접입고 검토 초안을 승인해 만든 발주서 전용]
// 이 발주서는 WING 에서 *** ERP 발주서 없이 이미 신청됐고(전량 입고완료든, 발판처럼 일부만 입고돼
// 나머지가 아직 입고중이든 상관없이) 그 사실을 사후에 ERP 매입 기록으로 남기는 것 *** (promoteWing
// DirectDraft() 참고 - 결재만 하고 공급처 발송·WING 재신청은 절대 안 함. "이미 물리적으로 입고가
// 끝난 건"이라고 쓰면 발판처럼 일부만 도착하고 나머지가 아직 입고중인 경우를 놓친 표현이라 정정).
// 그런데 일반
// markOrdered() 를 그대로 쓰면 두 가지가 실제로 안 한 일을 한 것처럼 보이게 한다:
//   1) 버튼·토스트 문구 "거래처에 발주 완료" - 방금 공급처에 새로 주문을 넣은 것처럼 읽혀서, 사람이
//      실제로 리파코에 다시 주문을 넣어야 하나 착각할 위험(재주문 절대 금지).
//   2) 일반 markOrdered() 는 오늘 새로 발주한 날짜를 기준으로 리파코 익월 20일(그 외 today()+30)을
//      추정한다. 이 발주서는 "오늘 주문"이 아니라 "이미 지난 입고"라 today() 기준 자체가
//      틀렸다. 게다가 이미 다른 경로로 지급예정이 등록돼 있을 수도 있어(사후 기록이라 회계가 먼저
//      처리했을 가능성) 중복 등록 위험도 일반 발주보다 크다.
// 그래서 이 함수는 날짜를 추정하지 않는다(사람이 직접 입력해야만 등록) + 같은 po_no 로 이미 등록된
// 지급예정이 있으면 그 중복을 새로 만들지 않는다(정보만 보여줌) + 문구 전체를 "매입 기록 확정"으로
// 바꿔 재주문이 아님을 분명히 한다. status 전이 자체(approved -> ordered)는 markOrdered() 와 같은
// 값을 쓴다(새 status 를 안 만듦 - 기존 PO 수명주기 재사용, 이 필드 자체는 "매입 확정"이라는 뜻으로
// 이미 맞게 쓰이고 있어서).
async function markOrderedFromWingDirect(id) {
  let fresh = null, total = 0, basisSnapshot = null;
  return ErpUi.run({
    key: `po-wing-order-${id}`,
    allowed: !!me?.approver,
    deniedText: "승인 권한자만 WING 사후기록 발주서의 매입을 확정할 수 있어요",
    precheck: async () => {
      const { data, error } = await sb.from("purchase_orders").select("*").eq("id", id).maybeSingle();
      if (error) return { ok: false, message: `발주서를 확인하지 못했어요: ${error.message || error.code}` };
      if (!data || data.status !== "approved" || !data.wing_direct_shipment_id)
        return { ok: false, title: "처리하지 않았어요 - 대상이 아니에요", message: "승인 완료 상태의 WING 직접입고 발주서만 여기서 처리해요. 화면을 새로 읽었어요." };
      fresh = data;
      // 사후 매입도 일반 리파코 발주와 같은 과세 기준으로 현금 지급액을 계산한다.
      // 운반비는 별도 청구서로 관리하므로 여기서는 더하지 않는다.
      try { ({ total, snapshot: basisSnapshot } = await loadWingDirectPaymentBasis(fresh)); }
      catch (e) { return { ok: false, message: e.message }; }
      // 이미 이 po_no 로 등록된 지급예정이 있는지(사후 기록이라 회계가 먼저 처리했을 수 있음) - 중복
      // 등록을 막기 위해 반드시 확인한다(제목에 po_no 를 그대로 찍어 넣는 건 markOrdered() 도 같은
      // 관례라 - "%po_no%" 로 찾으면 그쪽이 이미 등록한 것도 같이 잡힘).
      const { data: existingPlans, error: cpe } = await sb.from("cash_plans")
        .select("id,date,amount,title").ilike("title", `%${fresh.po_no}%`);
      if (cpe) return { ok: false, message: `기존 지급예정을 확인하지 못했어요: ${cpe.message || cpe.code} - 중복 확인 전엔 진행하지 않아요.` };
      return { ok: true, total, existingPlans: existingPlans || [] };
    },
    confirm: pre => {
      const sup = erpSupplierList.find(s => s.name === fresh.supplier);
      const dup = pre?.existingPlans || [];
      return {
        title: "매입 기록 확정(WING 사후기록 - 거래처에 새로 주문 안 함)",
        actionLabel: "매입 기록 확정",
        rows: [
          ["발주번호", `<b>${esc(fresh.po_no)}</b>`],
          ["거래처", esc(fresh.supplier)],
          ["예상 지급액(VAT 포함, 운반비 별도)", `₩${fmt(pre?.total)}`],
          ["결제조건(참고용 - 자동 반영 안 됨)", esc(sup?.pay_terms || "등록된 결제조건 없음")],
          ...(dup.length ? [["⚠️ 이미 등록된 지급예정", dup.map(d => `${esc(d.date)} · ₩${fmt(d.amount)} · ${esc(d.title)}`).join("<br>")]]
            : [["지급예정일(선택 - 비우면 지금 등록 안 함)", `<input type="date" id="wing-order-due-date">`]]),
        ],
        notes: [
          "*** 이 버튼은 거래처에 새로 주문을 넣지 않아요 *** - 이미 WING 으로 입고된 건을 매입 기록으로만 확정해요.",
          dup.length
            ? "이미 같은 발주번호로 등록된 지급예정이 있어서, 이번엔 지급예정을 새로 등록하지 않아요(중복 방지) - 필요하면 자금일보에서 직접 확인·조정하세요."
            : "지급예정일은 today()+30 같은 추정값을 안 씁니다 - 정확한 실제 지급일을 알 때만 입력하세요(모르면 비워두고, 나중에 자금일보에서 직접 등록하세요).",
        ],
      };
    },
    exec: async () => {
      // 확인창이 열려 있는 동안 발주 품목·과세 구분·VAT 설정이 바뀌면 예전
      // 금액으로 지급예정을 등록하지 않는다. DB 다중 호출의 원자성은 별개다.
      const { data: current, error: ce } = await sb.from("purchase_orders").select("*").eq("id", id).maybeSingle();
      if (ce || !current || current.status !== "approved")
        return { ok: false, message: "발주서 상태를 다시 확인할 수 없거나 변경됐어요 - 새로고침 후 다시 확인해 주세요" };
      let latest;
      try { latest = await loadWingDirectPaymentBasis(current); }
      catch (e) { return { ok: false, message: e.message }; }
      if (latest.snapshot !== basisSnapshot || latest.total !== total)
        return { ok: false, message: "발주 품목 또는 과세 설정이 변경됐어요 - 새로고침 후 다시 확인해 주세요" };
      const patch = { status: "ordered", ordered_at: new Date().toISOString() };
      const { data, error } = await sb.from("purchase_orders").update(patch).eq("id", id).eq("status", "approved").select("id");
      if (error) return { ok: false, message: error.message || error.code };
      if (!data?.length) return { ok: false, message: "이미 다른 곳에서 처리됐어요" };

      // 2026-09-18 [Codex 재현 검토 지적 - 배포 차단, 자금일보 누락 위험] 발주 상태는 이미 바뀐
      // 뒤라(위에서 update 성공) 여기서부터는 exec() 을 실패로 되돌릴 수 없다(트랜잭션이 아님 -
      // status 변경과 cash_plans 등록은 별개의 REST 호출 두 번) - 그래서 cash_plans 쪽 결과는
      // ok:true 인 채로 data 에 정확한 상태만 담아 보고한다("발주 상태만 바뀜" vs "지급예정까지 등록"
      // 을 성공 메시지에서 분명히 구분 - 절대 뭉뚱그려서 "다 됐다"고 말하지 않음).
      //
      // *** 중복 확인 자체가 실패하면(에러) fail-closed - 모르는 채로 insert 하면 안 됨(중복이었을
      // 수도 있는데 확인을 못 했으니, 확인 못 했다고 정직하게 알리고 등록은 하지 않는다). ***
      let cashPlanRegistered = false;
      let cashPlanWarning = null;
      const dueInput = document.getElementById("wing-order-due-date");
      const due = dueInput?.value;
      if (due) {
        const { data: dupCheck, error: dupErr } = await sb.from("cash_plans").select("id").ilike("title", `%${fresh.po_no}%`);
        if (dupErr) {
          cashPlanWarning = `지급예정 중복 확인을 하지 못해서 등록하지 않았어요(${dupErr.message || dupErr.code}) - 발주 상태만 바뀌었어요. 자금일보에서 직접 확인·등록해 주세요.`;
        } else if (dupCheck?.length) {
          cashPlanWarning = "확인해 보니 이미 같은 발주번호로 등록된 지급예정이 있어서 새로 등록하지 않았어요(중복 방지) - 발주 상태만 바뀌었어요.";
        } else {
          // *** insert 응답(error/data)을 반드시 확인 *** - 예전엔 이 결과를 안 보고 "등록됨"으로
          // 보고해서, 실패해도(RLS·네트워크 등) 성공 메시지가 뜨고 자금일보엔 실제로 안 들어가는
          // 경우가 있었다.
          const { data: insData, error: insErr } = await sb.from("cash_plans").insert({
            date: due, kind: "출금", title: `${fresh.supplier} 매입대금(WING 사후기록, ${fresh.po_no})`,
            amount: total, repeat: "없음", created_by: me.name }).select("id");
          if (insErr) {
            cashPlanWarning = `지급예정 등록에 실패했어요(${insErr.message || insErr.code}) - 발주 상태만 바뀌었어요. 자금일보에서 직접 등록해 주세요.`;
          } else if (!insData?.length) {
            cashPlanWarning = "지급예정 등록 응답이 비어 있어서 실제로 등록됐는지 확실하지 않아요 - 자금일보에서 직접 확인해 주세요.";
          } else {
            cashPlanRegistered = true;
          }
        }
      }
      return { ok: true, data: { cashPlanRegistered, cashPlanWarning } };
    },
    successText: res => {
      if (res.data?.cashPlanWarning) return `매입 기록은 확정했어요. ${res.data.cashPlanWarning}`;
      return res.data?.cashPlanRegistered
        ? "매입 기록을 확정하고 지급예정을 등록했어요"
        : "매입 기록을 확정했어요(지급예정은 등록하지 않음 - 필요하면 자금일보에서 직접 등록하세요)";
    },
    refresh: async () => { await loadPOs(); route(); },
  });
}

async function cancelPO(id) {
  if (!confirm("이 발주서를 취소할까요?\n(이미 입고된 매입 기록은 남습니다)")) return;
  const { data, error } = await sb.from("purchase_orders").update({ status: "canceled" }).eq("id", id).select("id");
  if (error || !data?.length) return toast("처리에 실패했습니다");
  toast("취소되었습니다");
  closeModal();
  route();
}

// 2026-09-19 [대표 지시 - WING 취소 후 연결 PO 정리] WING 직접입고에서 자동 승인 전환된 발주서는
// 위 cancelPO() 의 raw update 를 절대 안 쓴다 - 사유·이력을 전혀 안 남기고, WING이 실제로 죽었는지
// (mirror/manifest 재검증) 서버에서 확인하지도 않는다. 대신 fn_cancel_wing_direct_po(p_po_id,
// p_reason) RPC(Rebirth-ops 레포 migrations/20260919d_wing_direct_po_cancellation.sql, SECURITY
// DEFINER)를 부른다 - PO 잠금 + WING mirror·manifest 회차 일치 + 전체 SKU CANCELLED/FAILED + 실제
// 입고 0 을 서버가 한 트랜잭션 안에서 재검증한 뒤에만 취소하고, 사유와 함께 wing_direct_po_
// cancellations 에 이력을 남긴다. 사유는 필수(5자 미만이면 RPC 자체가 거부 - decideWingDirectCancellation()
// 과 동일한 prompt() 패턴, 새 UI 컴포넌트를 안 만듦). 이미 취소된 PO 를 다시 눌러도 RPC 가
// idempotent 하게 already_cancelled=true 만 반환하고 중복 이력을 안 남긴다.
async function cancelWingDirectPO(id) {
  const reason = window.prompt("이 발주서를 취소하는 이유를 입력해 주세요(WING 직접입고 - 서버가 WING 원본을 재검증한 뒤에만 취소됩니다).");
  if (reason === null) return;
  if (reason.trim().length < 5) return toast("사유를 5자 이상 입력해 주세요");
  const { data, error } = await sb.rpc("fn_cancel_wing_direct_po", { p_po_id: id, p_reason: reason.trim() });
  if (error) return toast(`취소하지 않았어요: ${error.message || error.code}`);
  toast(data?.already_cancelled ? "이미 취소된 발주서예요" : "취소되었습니다(WING 재검증 통과)");
  closeModal();
  route();
}

// 2026-09-18 [wing_direct_inbound.py 의 DEAD_STATUSES/MAX_SOURCE_AGE 와 정확히 같은 값 - 프론트에서도
// "죽은 상태"·"36시간 넘게 안 갱신됨"을 같은 기준으로 판단해야 함(백엔드가 판정에 쓰는 신선도 기준을
// 프론트가 다르게 알면, 백엔드는 이미 못 믿는다고 본 원본을 프론트는 아직 믿을 만하다고 잘못 보여줄 수 있음).
const WING_DIRECT_DEAD_STATUSES = new Set(["CANCELLED", "FAILED"]);
const WING_DIRECT_MAX_SOURCE_AGE_MS = 36 * 60 * 60 * 1000;
// 2026-09-18 [PM 지적 - PostgREST 기본 1,000행 캡] promoteWingDirectDraft() 의 in("product_id",...)
// 조회는(활성 발주서 겹침·완료 매입 이력 둘 다) limit 을 안 주면 PostgREST 기본 상한에서 조용히
// 잘릴 수 있다 - 상한을 우리가 아는 값으로 명시 고정하고, 정확히 그 값만큼 돌아오면(캡에 걸렸을
// 가능성) "겹침/이력 없음"으로 조용히 통과시키지 않고 fail-closed 로 막는다(아래 두 조회 모두).
const WING_PROMOTE_HISTORY_QUERY_CAP = 1000;

// 2026-09-18 [Codex 교차검증 지적 - 배포 차단, WING 직접입고 검토 초안 승인 경로 신설]
// wing_direct_review 초안은 approval_line=[] 라서 기존 decidePO() 결재 흐름(status==='progress'만
// 다룸)을 전혀 못 탄다 - 이 함수가 그 빠진 전환 경로. 하는 일은 정확히 openPOModal()의 결재자
// 선택/전결 로직 그대로 결재선을 채우고 status 만 바꾸는 것뿐 - 공급처 발송·WING 재신청·자금 확정은
// 여기서 절대 안 함(전환 뒤에는 방금 사람이 직접 작성한 일반 발주서와 완전히 같은 절차 - 결재 →
// markOrdered() → openReceiveModal() 을 그대로 따름). 승인 권한자만(me?.approver) 가능.
async function promoteWingDirectDraft(id) {
  const approvers = USERS.filter(u => u.id !== me.id && (Number(u.rank) || 0) > (Number(me.rank) || 0));
  const isJeongyeol = approvers.length === 0;
  let fresh = null, items = [];
  return ErpUi.run({
    key: `po-wing-promote-${id}`,
    allowed: !!me?.approver,
    deniedText: "승인 권한자만 WING 직접입고 검토 초안을 정식 발주로 전환할 수 있어요",
    precheck: async () => {
      const { data, error } = await sb.from("purchase_orders").select("*").eq("id", id).maybeSingle();
      if (error) return { ok: false, message: `발주서를 확인하지 못했어요: ${error.message || error.code}` };
      if (!data || data.status !== "wing_direct_review")
        return { ok: false, title: "처리하지 않았어요 - 이미 처리됐거나 검토 초안이 아니에요", message: "화면을 새로 읽었어요." };
      fresh = data;
      const { data: its, error: ie } = await sb.from("purchase_order_items").select("*").eq("po_id", id);
      if (ie) return { ok: false, message: `품목을 확인하지 못했어요: ${ie.message || ie.code}` };
      items = its || [];
      // 2026-09-18 [Codex 재교차검증 지적 - fail-open 버그] 품목 조회가 에러 없이 빈 배열로 성공할
      // 수도 있다(예: 헤더는 있는데 품목 insert 가 어떤 이유로든 비었던 경우) - 그대로 두면 빈 초안을
      // 승인해버릴 수 있어서 명시적으로 막는다.
      if (!items.length)
        return { ok: false, title: "처리하지 않았어요 - 품목이 없는 초안이에요", message: "품목 없이 전환하면 안 돼서 막았어요. 데이터를 직접 확인해 주세요." };

      // 2026-09-18 [Codex 재교차검증 지적 - fail-open 버그] 전환 직전 WING 원본(wing_direct_inbounds)의
      // 현재 상태를 다시 확인한다 - 검토 초안은 수집 당시 스냅샷일 뿐이라, 그 뒤 WING 쪽에서 취소되거나
      // (그 새 shipment 가 CANCELLED/FAILED 로 바뀜) 수집기가 한동안 안 돌아 원본이 오래됐을 수 있다.
      // wing_direct_inbound.py 의 DEAD_STATUSES/MAX_SOURCE_AGE 와 같은 기준으로: 조회 실패·행 없음·
      // 죽은 상태·36시간 넘게 안 갱신 중 하나라도면 fail-closed 로 막는다(모르면 막는다 - 추정 금지).
      const shipmentId = fresh.wing_direct_shipment_id;
      if (shipmentId) {
        const { data: mirrorRows, error: me2 } = await sb.from("wing_direct_inbounds")
          .select("vendor_item_id,requested_qty,received_qty,wing_status,source_checked_at").eq("wing_inbound_id", shipmentId);
        if (me2) return { ok: false, message: `WING 원본 상태를 다시 확인하지 못했어요: ${me2.message || me2.code} - 전환하지 않았어요.` };
        if (!mirrorRows || !mirrorRows.length)
          return { ok: false, title: "처리하지 않았어요 - WING 원본을 못 찾았어요", message: "wing_direct_inbounds 에 이 shipment 가 없어요(삭제됐거나 수집 전) - 재수집 후 다시 확인해 주세요." };
        const dead = mirrorRows.filter(r => WING_DIRECT_DEAD_STATUSES.has(r.wing_status));
        if (dead.length)
          return { ok: false, title: "처리하지 않았어요 - WING 쪽에서 취소/실패로 바뀌었어요", message: `WING 상태: ${[...new Set(dead.map(r => r.wing_status))].join(", ")} - 이 초안은 더 이상 유효하지 않을 수 있어요. 취소하거나 재수집 결과를 확인해 주세요.` };

        // 2026-09-18 [PM 지적 - manifest 기반 원본 완전성 재확인, TOCTOU 방어] 위 검사들은 지금 존재
        // 하는 mirror 행끼리만 서로 비교한다 - 초안 평가(evaluate_shipment)~이 승인 사이(TOCTOU)에
        // 수집기가 한 번 더 돌아서 이 shipment 의 SKU 하나가 WING 원본에서 사라지면, 그 SKU 의 옛
        // mirror 행은 수집기가 안 지워서 그대로 남고 여전히 "그럴듯하게 최근"(36시간 안쪽)으로
        // 보일 수 있다(아래 badChecked 로는 안 잡힘) - 백엔드 evaluate_shipment() 의 SOURCE_
        // INCOMPLETE(migrations/20260918d) 와 같은 근거(매 수집 회차가 "실제로 본 전체 SKU 집합"을
        // 남기는 wing_direct_inbound_collection_manifest)로 이 화면도 승인 직전에 다시 대조한다.
        // *** manifest 없음/조회 실패/이 shipment 없음/SKU 집합 불일치/시각 불일치 중 하나라도면
        // fail-closed(정식 PO 전환 불가) *** - 추정으로 통과시키지 않음.
        const { data: manifestRows, error: mfe } = await sb.from("wing_direct_inbound_collection_manifest")
          .select("collected_at,shipment_sku_map,qty_review_keys").order("collected_at", { ascending: false }).limit(1);
        if (mfe) return { ok: false, message: `최신 수집 완전성 정보를 확인하지 못했어요: ${mfe.message || mfe.code} - 전환하지 않았어요.` };
        if (!manifestRows || !manifestRows.length)
          return { ok: false, title: "처리하지 않았어요 - 최신 수집 완전성 정보가 없어요",
            message: "wing_direct_inbound_collection_manifest 에 기록이 없어요(수집기가 manifest 를 남기기 전 버전이었거나 한 번도 안 돔) - 원본 완전성 증거 없이는 정식 발주로 전환하지 않아요." };
        const manifest = manifestRows[0];
        // 2026-09-18 [PM 코드 리뷰 지적] new Date("2026-09-18T02:00:00")(타임존 표기 없음)는 JS 명세상
        // "로컬 시간대"로 해석된다(UTC 아님) - 서버가 KST 든 UTC 든 뭘로 돌든 그 로컬 해석이 실제
        // 순간과 몇 시간씩 어긋날 수 있어서, 문자열 끝에 "Z" 나 "+HH:MM"/"-HH:MM" 오프셋이 명시적으로
        // 있는지부터 확인한다(백엔드 wing_direct_inbound_po_draft.py 가 naive datetime 을 거부하는
        // 것과 같은 원칙) - 없으면 추정하지 않고 fail-closed.
        const parseTzAwareMs = raw => {
          if (typeof raw !== "string" || !/(Z|[+-]\d{2}:?\d{2})$/.test(raw.trim())) return NaN;
          return new Date(raw).getTime();
        };
        const manifestCollectedAtMs = parseTzAwareMs(manifest.collected_at);
        if (Number.isNaN(manifestCollectedAtMs))
          return { ok: false, title: "처리하지 않았어요 - 수집 완전성 정보 형식이 이상해요",
            message: `manifest.collected_at 형식 이상 또는 타임존 없음(${manifest.collected_at}) - 전환하지 않았어요.` };
        const manifestSkus = (manifest.shipment_sku_map && typeof manifest.shipment_sku_map === "object")
          ? manifest.shipment_sku_map[shipmentId] : undefined;
        if (manifestSkus === undefined || manifestSkus === null)
          return { ok: false, title: "처리하지 않았어요 - 최신 수집 회차에 이 shipment 가 없어요",
            message: "최신 수집 완전성 기록에 이 shipment 자체가 없어서 원본이 전부 확인됐는지 알 수 없어요 - 재수집 후 다시 확인해 주세요." };
        // 2026-09-18 [PM 코드 리뷰 지적] manifest 는 별도 표에서 그대로 읽어온 값이라 형식을 보장할
        // 수 없다 - shipment_sku_map[shipmentId] 가 배열이 아니거나(문자열/객체 등 오염된 데이터)
        // qty_review_keys 가 배열이 아니면 .map/.filter 가 그대로 throw 해서 정체불명의 예외로
        // 화면이 깨진다 - 배열이 아니면 명시적으로 "형식 이상"을 안내하고 fail-closed 로 막는다.
        if (!Array.isArray(manifestSkus))
          return { ok: false, title: "처리하지 않았어요 - 수집 완전성 정보 형식이 이상해요",
            message: `manifest.shipment_sku_map[${shipmentId}] 이 배열이 아니에요 - 전환하지 않았어요.` };
        const qtyReviewKeysRaw = manifest.qty_review_keys;
        if (qtyReviewKeysRaw !== undefined && qtyReviewKeysRaw !== null && !Array.isArray(qtyReviewKeysRaw))
          return { ok: false, title: "처리하지 않았어요 - 수집 완전성 정보 형식이 이상해요",
            message: "manifest.qty_review_keys 가 배열이 아니에요 - 전환하지 않았어요." };
        const manifestVidSet = new Set(manifestSkus.map(String));
        const mirrorVidSetForManifest = new Set(mirrorRows.map(r => String(r.vendor_item_id)));
        const missingFromMirrorVsManifest = [...manifestVidSet].filter(v => !mirrorVidSetForManifest.has(v));
        const extraInMirrorVsManifest = [...mirrorVidSetForManifest].filter(v => !manifestVidSet.has(v));
        if (missingFromMirrorVsManifest.length || extraInMirrorVsManifest.length) {
          return { ok: false, title: "처리하지 않았어요 - 최신 수집 회차와 SKU 구성이 달라요",
            message: `최신 수집이 실제로 본 SKU 와 지금 WING 원본 행이 안 맞아요`
              + (missingFromMirrorVsManifest.length ? ` - 빠짐(원본엔 있었는데 행이 없거나 옛 행만 남음): ${missingFromMirrorVsManifest.join(", ")}` : "")
              + (extraInMirrorVsManifest.length ? ` - 원본 행에만 있음(최신 회차 조회 대상 밖): ${extraInMirrorVsManifest.join(", ")}` : "")
              + " - 전환하지 않았어요." };
        }
        const badMirrorChecked = mirrorRows.filter(r => Number.isNaN(parseTzAwareMs(r.source_checked_at)));
        if (badMirrorChecked.length)
          return { ok: false, title: "처리하지 않았어요 - WING 원본 행의 시각 형식이 이상해요",
            message: `vendor_item_id ${badMirrorChecked.map(r => r.vendor_item_id).join(", ")} 의 source_checked_at 형식 이상 또는 타임존 없음 - 전환하지 않았어요.` };
        const staleVsManifest = mirrorRows.filter(r => parseTzAwareMs(r.source_checked_at) !== manifestCollectedAtMs);
        if (staleVsManifest.length)
          return { ok: false, title: "처리하지 않았어요 - 일부 행이 최신 수집 회차 것이 아니에요",
            message: `vendor_item_id ${staleVsManifest.map(r => r.vendor_item_id).join(", ")} 의 source_checked_at 이 최신 수집 회차(manifest.collected_at)와 정확히 안 같아요 - 전환하지 않았어요.` };
        // 방어적 이중 확인(백엔드 qty_review_keys 검사와 같은 원칙) - 위 SKU 집합 비교가 이미 이
        // 경우를 잡아내지만, 혹시 모를 계산 실수를 대비해 이 shipmentId 가 최신 회차의 검토 격리
        // 목록에 하나라도 있으면 한 번 더 명시적으로 막는다.
        const qtyReviewForShipment = (qtyReviewKeysRaw || []).filter(k => Array.isArray(k) && String(k[0]) === String(shipmentId));
        if (qtyReviewForShipment.length)
          return { ok: false, title: "처리하지 않았어요 - 최신 수집에서 이 shipment 의 SKU 일부가 검토 격리됐어요",
            message: "완전성을 확인할 수 없어요(방어적 이중 확인) - 전환하지 않았어요." };

        // 2026-09-18 [Codex 재재검토 지적 - 배포 차단 허점] Math.max() 로 "가장 최근 행 하나"만
        // 보면, 품목 하나는 방금 수집돼 신선하고 나머지는 36시간 넘게 방치된 "혼합 shipment"도
        // 통과해버린다(가장 신선한 값이 전체를 대표한 것처럼 오판). *** 모든 행이 각각 유효하고
        // 각각 36시간 이내여야 한다 *** - 행 하나라도 파싱 실패·미래 비정상 시각(시계 오차/오염된
        // 데이터 - 백엔드 wing_direct_inbound.py 의 now+5분 유예와 같은 기준)·36시간 초과면 막는다.
        const badChecked = mirrorRows.filter(r => {
          const t = new Date(r.source_checked_at).getTime();
          return Number.isNaN(t) || t > Date.now() + 5 * 60 * 1000 || Date.now() - t > WING_DIRECT_MAX_SOURCE_AGE_MS;
        });
        if (badChecked.length)
          return { ok: false, title: "처리하지 않았어요 - WING 원본이 오래됐거나 시각이 이상해요", message: "품목 전부가 36시간 이내에 갱신됐어야 해요(일부만 최근이어도 안 됨) - 수집기(run_wing_direct_inbound_collect.py)가 최근에 돌았는지 확인하고 재수집한 뒤 다시 시도해 주세요." };
        // 2026-09-18 [Codex 지적 - 승인 직전 WING 수량 비교도 점검] 상태·신선도만으로는 부족하다 -
        // 죽지 않은 상태로 계속 STOWING 이면서 수량만 바뀌는 경우(부분 취소·재조정)는 위 검사를
        // 다 통과한다. 초안 작성 당시 저장해 둔 qty(=requested_qty)/wing_observed_received_qty
        // (=received_qty) 를 vendor_item_id 로 맞춰 지금 원본과 정확히 같은지 비교한다 - 하나라도
        // 다르면 이 초안은 이미 낡은 숫자라 그대로 승인하면 안 된다(override 불가 - 겹침 경고와
        // 달리 이건 "숫자가 틀렸다"는 사실이라 사람이 확인해서 넘길 성질이 아님, 재수집 후 이 초안을
        // 취소하고 사람이 직접 새 수치로 다시 검토해야 함).
        // *** 2026-09-18 [Codex 재재검토 지적 - 배포 차단 허점] *** 예전엔 items(초안 품목) 기준으로만
        // mirror 를 찾아봤다 - WING shipment 쪽에 그 뒤로 "새 vendor_item_id 행이 추가"돼도(예: 같은
        // shipment 에 품목이 하나 더 실림) items 쪽엔 없으니 검사 대상 자체가 안 돼서 그냥 통과했다.
        // *** 양쪽 vendor_item_id 집합이 완전히 같아야 한다(부분집합 불가) + 어느 쪽이든 중복 있으면
        // 막는다 *** - 이래야 "초안에 없던 품목이 새로 생김"·"초안에 있던 품목이 원본에서 사라짐"·
        // "원본에 같은 vendor_item_id 행이 중복으로 들어와 신뢰 못 함" 세 경우 다 잡힌다.
        // *** 알려진 한계(아직 안 고침) *** - purchase_orders.wing_direct_shipment_id 는 UNIQUE 라서
        // 이 초안을 취소(canceled)해도 그 shipmentId 는 계속 점유된 채라, 수집기가 같은 shipment 로
        // "새로 바뀐 수량"의 초안을 다시 만들어주지 않는다. 지금은 사람이 취소 후 직접 확인해서
        // 처리해야 함 - 부분 UNIQUE 인덱스(취소/반려 상태 제외)로 재생성을 허용하려면 별도 마이그레이션
        // 논의가 필요해서 이번 라운드 범위 밖으로 남겨둠.
        // 2026-09-18 [Codex 재재검토 지적] 주석은 "어느 쪽이든 중복 있으면 막는다"고 해놓고 실제로는
        // mirror 쪽 중복만 셌다(items 쪽은 Set 으로 바로 모아서 중복이 조용히 사라짐) - 초안 자신의
        // items 에 같은 vendor_item_id 가 중복으로 들어있는 경우(데이터 정합성 문제)도 똑같이 막는다.
        const itemVidCounts = new Map();
        for (const it of items) itemVidCounts.set(it.vendor_item_id, (itemVidCounts.get(it.vendor_item_id) || 0) + 1);
        const itemDupVids = [...itemVidCounts.entries()].filter(([, n]) => n > 1).map(([v]) => v);
        const itemVids = new Set(itemVidCounts.keys());
        const mirrorVidCounts = new Map();
        for (const r of mirrorRows) mirrorVidCounts.set(r.vendor_item_id, (mirrorVidCounts.get(r.vendor_item_id) || 0) + 1);
        const mirrorDupVids = [...mirrorVidCounts.entries()].filter(([, n]) => n > 1).map(([v]) => v);
        const missingInMirror = items.filter(it => !mirrorVidCounts.has(it.vendor_item_id)).map(it => it.vendor_item_id);
        const extraInMirror = [...mirrorVidCounts.keys()].filter(v => !itemVids.has(v));
        const mirrorByVid = new Map(mirrorRows.map(r => [r.vendor_item_id, r]));
        const qtyChanged = items.filter(it => {
          const m = mirrorByVid.get(it.vendor_item_id);
          if (!m) return false;   // missingInMirror 에서 이미 잡힘(중복 사유 방지)
          return Number(m.requested_qty) !== Number(it.qty) || Number(m.received_qty || 0) !== Number(it.wing_observed_received_qty || 0);
        });
        if (itemDupVids.length || mirrorDupVids.length || missingInMirror.length || extraInMirror.length || qtyChanged.length) {
          const reasons = [];
          if (itemDupVids.length) reasons.push(`초안 품목에 중복 vendor_item_id(${itemDupVids.join(", ")})`);
          if (mirrorDupVids.length) reasons.push(`WING 원본에 중복 vendor_item_id(${mirrorDupVids.join(", ")})`);
          if (missingInMirror.length) reasons.push(`초안 품목이 원본에서 사라짐(${missingInMirror.join(", ")})`);
          if (extraInMirror.length) reasons.push(`WING 원본에 초안에 없던 새 품목 추가됨(${extraInMirror.join(", ")})`);
          if (qtyChanged.length) reasons.push(`수량 변경(${qtyChanged.map(it => prodName(it.product_id)).join(", ")})`);
          return { ok: false, title: "처리하지 않았어요 - WING 수량/품목이 바뀌었어요", message: `초안 작성 뒤 WING 쪽이 바뀌었어요 - ${reasons.join(" · ")}. 이 초안은 오래된 기준이라 승인하면 안 돼요. 이 초안을 취소하고 재수집 결과를 사람이 직접 확인해 주세요.` };
        }
      }

      // 참고용 - 이 상품들에 다른 활성 발주서가 새로 생겼는지 미리 확인해서 확인창에 보여줌
      // (evaluate_shipment() 가 초안 생성 때 이미 겹침을 걸렀지만, 그 뒤 시간이 지나 새 발주가
      // 또 생겼을 수 있어서 - 자동 차단은 안 하고 정보만 보여줌, 최종 판단은 승인 권한자가 함).
      // *** ErpUi.run() 은 confirm() 을 await 하지 않으므로(동기 객체만 받음) 이 비동기 조회는
      // 반드시 여기 precheck 안에서 끝내야 함 - confirm() 에서 fetch 를 다시 하면 Promise 가
      // 그대로 confirmModal() 에 넘어가 확인창이 깨진다. ***
      // 2026-09-18 [Codex 화면 코드 독립 검토 지적] 겹침이 남아 있을 수도 있는데 정보 문구 한 줄로만
      // 넘어가면 사실상 경고가 없는 것과 같다 - VAT 미확인 승인 경고(poVatWarnHtml, decidePO)가
      // 체크박스 확인을 요구하는 것과 같은 원칙으로, 겹침이 있으면 확인창의 사유란을 "필수"로
      // 바꿔서 승인 권한자가 직접 이유를 적어야만 진행되게 한다(빈 확인 한 번으로 못 넘어감).
      let overlapNote = "같은 상품의 다른 활성 발주서를 다시 확인했고, 겹치는 게 없어요.";
      let overlapFound = false;
      const pids = [...new Set(items.map(it => it.product_id))];
      if (pids.length) {
        // 2026-09-18 [Codex 재교차검증 지적 - fail-open 버그] error 를 버리고 data 만 보면, 조회가
        // 실패해도 "겹치는 게 없다"고 잘못 보여주고 그대로 전환까지 됐다 - 조회 실패는 반드시 막는다.
        const { data: otherItems, error: oe } = await sb.from("purchase_order_items")
          .select("po_id,product_id,purchase_orders(po_no,status)").in("product_id", pids)
          .limit(WING_PROMOTE_HISTORY_QUERY_CAP);
        if (oe) return { ok: false, message: `다른 발주서와 겹치는지 확인하지 못했어요: ${oe.message || oe.code} - 확인 전엔 전환하지 않아요.` };
        // 2026-09-18 [PM 추가 지적 - 같은 캡 위험이 이 조회에도 있음] 정확히 캡만큼 돌아오면
        // "겹치는 게 없다"고 오판할 위험이 있다(진짜 겹침 행이 캡 뒤에 밀려 안 보였을 수 있음) -
        // 사람이 보는 승인 화면에서 중복을 놓치는 건 위험이 커서, "이력 없음"과 똑같이 fail-closed.
        if ((otherItems || []).length >= WING_PROMOTE_HISTORY_QUERY_CAP)
          return { ok: false, title: "처리하지 않았어요 - 다른 발주서 겹침 확인이 너무 많아 전부 못 봤어요",
            message: `조회 결과가 ${WING_PROMOTE_HISTORY_QUERY_CAP}행에 딱 걸려 잘렸을 수 있어요(더 있는데 못 봤을 위험) - "겹침 없음"으로 조용히 넘기지 않고 막았어요.` };
        // 2026-09-18 [PM 라이브 UI 점검 지적] 이 필터는 원래 rejected/canceled 만 뺐다 - done(완료)
        // 은 "활성" 발주서가 아닌데도 이 목록에 그대로 남아 "다른 활성 발주서 있음" 경고가 완료된
        // PO(예: PO#001)에 대해서도 잘못 뜬다(실측: 리버스-발주-2026-001 이 이 겹침 경고와 아래
        // completedHistoryNote 둘 다에 동시에 뜸 - 완료 이력은 맞지만 "활성"은 아님). done 은 여기서
        // 빼고, 완료매입 이력(completedHistoryNote, 아래 doneItems 필터가 status==='done' 만 골라
        // 쓰는 부분)에서는 그대로 유지한다 - 사유 필수 확인은 계속 필요하되, 문구가 실제 상태와
        // 맞아야 승인 권한자가 헷갈리지 않는다.
        const others = (otherItems || []).filter(it => it.po_id !== id
          && it.purchase_orders && !["rejected", "canceled", "done"].includes(it.purchase_orders.status));
        if (others.length) {
          overlapFound = true;
          // 2026-09-18 [PM 지적 - XSS] ErpUi.confirmModal() 은 notes 를 이스케이프 없이 그대로
          // <li>${n}</li> 로 삽입한다(js/erp_ui.js) - po_no 는 DB 값이라 HTML 태그가 들어있으면
          // 승인 권한자 브라우저에서 그대로 실행될 위험이 있다. 위 "품목" 행이 이미 prodName 에
          // esc() 를 쓰는 것과 같은 원칙으로 동적 텍스트는 전부 esc() 를 거친다.
          overlapNote = `⚠️ 같은 상품에 다른 활성 발주서 있음: ${[...new Set(others.map(it => esc(it.purchase_orders.po_no)))].join(", ")} - 중복 매입인지 직접 확인 후 진행하세요.`;
        }
      }

      // 2026-09-18 [PM 요청 - 완료매입 이력 표시, 14일 창 밖 놓침 방지] 위 활성 발주서 겹침 확인과
      // 백엔드 evaluate_shipment() 의 COMPLETED_PURCHASE_OVERLAP 은 각각 "아직 안 끝난 발주"만
      // 보거나 "가까운 날짜 창(PO_RECENCY_WINDOW_DAYS=14일)" 안에서만 완료 PO·매입을 겹침으로
      // 본다 - 실측(휴지통 shipment 1103886464850071552, 720EA, 과거 완료 PO 리버스-발주-2026-001
      // 720EA 2026-08-27 매입, 이번 기대일 2026-09-23 라 28일 차이로 그 14일 창 밖)으로 확인된
      // 바로 그 구멍이 이 승인 화면까지 그대로 뚫려 있었다. *** 자동으로 막지는 않는다 - 정상적인
      // 반복 발주(같은 상품을 주기적으로 다시 사입하는 경우)까지 막으면 안 되기 때문 ***. 대신
      // 날짜 창 제한 없이 같은 상품의 완료 PO·매입 이력이 하나라도 있으면 전부 확인창에 그대로
      // 보여줘서, 자동 차단 여부와 무관하게 사람이 직접 보고 판단하게 한다(같은 상품·수량이 우연히
      // 겹치는 건지, 그냥 반복 발주인지는 이 화면이 판단하지 않음 - 위 활성 발주서 겹침과 같은
      // 원칙으로 "사유 필수" 확인만 강제). *** 조회 자체가 실패하면(위와 같은 원칙) 승인 진행을
      // 막는다(fail-closed) - "이력 없음"과 "확인 못 함"을 절대 같게 취급하지 않는다 ***.
      let completedHistoryNote = "같은 상품의 과거 완료 매입 이력을 확인했고, 없어요.";
      let completedHistoryFound = false;
      if (pids.length) {
        // 2026-09-18 [PM 교차검토 지적 1 - 라벨 오류] purchase_orders.due_date 는 "완료일"이 아니라
        // "납품희망일"이다(발주 시점에 정해지는 희망 납기, 실제 완료 여부와는 별개 값) - 아래 표시
        // 문구에서 "완료일"이라고 부르면 승인 권한자가 실제 완료 시점으로 오인해 판단을 그르칠 수
        // 있다. "완료 여부"는 purchase_orders.status='done' 으로만 판단하고, due_date 는 그
        // 날짜값 자체가 뜻하는 그대로 "납품희망일"로 표기한다(값을 바꾸지 않음, 라벨만 정정).
        //
        // 2026-09-18 [PM 교차검토 지적 2 - 다품목 혼동 방지] 이 초안이 다품목이면(product_id 여러
        // 개) 이력을 상품 구분 없이 한 줄로 늘어놓으면 어느 이력이 어느 상품 것인지 승인 권한자가
        // 헷갈릴 수 있다 - 각 항목 앞에 상품명(prodName, 위 "품목" 행과 같은 표시 방식)을 붙인다.
        //
        // 2026-09-18 [PM 교차검토 지적 3 - PostgREST 기본 1,000행 캡] .in("product_id", pids) 는
        // limit 을 안 주면 PostgREST 기본 상한(보통 1,000행)에서 조용히 잘릴 수 있다 - 상품이
        // 여러 개거나 이력이 많으면 정말 "이력 없음"인지 "1,000행 캡에 밀려 못 본 것"인지 구분이
        // 안 된다. limit() 을 명시해서 상한을 우리가 아는 값으로 고정하고, 정확히 그 값만큼
        // 돌아오면(캡에 걸렸을 가능성) "이력 없음"으로 조용히 통과시키지 않고 fail-closed 로 막는다
        // (모르면 막는다 - 이 화면의 다른 모든 검사와 같은 원칙. 위 활성 발주서 겹침 조회도 같은
        // 상수·같은 원칙으로 막음 - WING_PROMOTE_HISTORY_QUERY_CAP 정의부 참고).
        const { data: doneItems, error: dpe } = await sb.from("purchase_order_items")
          .select("qty,received_qty,product_id,purchase_orders(po_no,status,due_date)")
          .in("product_id", pids).limit(WING_PROMOTE_HISTORY_QUERY_CAP);
        if (dpe) return { ok: false, message: `과거 완료 발주 이력을 확인하지 못했어요: ${dpe.message || dpe.code} - 확인 전엔 전환하지 않아요.` };
        const { data: purchaseRows, error: ppe } = await sb.from("purchases")
          .select("date,qty,product_id").in("product_id", pids).limit(WING_PROMOTE_HISTORY_QUERY_CAP);
        if (ppe) return { ok: false, message: `매입 원장을 확인하지 못했어요: ${ppe.message || ppe.code} - 확인 전엔 전환하지 않아요.` };
        if ((doneItems || []).length >= WING_PROMOTE_HISTORY_QUERY_CAP || (purchaseRows || []).length >= WING_PROMOTE_HISTORY_QUERY_CAP)
          return { ok: false, title: "처리하지 않았어요 - 과거 이력이 너무 많아 전부 확인 못 했어요",
            message: `조회 결과가 ${WING_PROMOTE_HISTORY_QUERY_CAP}행에 딱 걸려 잘렸을 수 있어요(더 있는데 못 봤을 위험) - "이력 없음"으로 조용히 넘기지 않고 막았어요. 상품별로 나눠 직접 확인해 주세요.` };
        // 2026-09-18 [PM 지적 - XSS] 위 overlapNote 와 같은 이유로 prodName/po_no/납품희망일/매입
        // 날짜 전부 esc() 를 거친다 - 전부 DB 값(상품명·PO 번호·날짜 문자열)이라 이스케이프 없이
        // notes 에 그대로 들어가면 confirmModal() 이 raw HTML 로 삽입해 버린다(js/erp_ui.js).
        const doneParts = (doneItems || [])
          .filter(it => it.purchase_orders && it.purchase_orders.status === "done")
          .map(it => `${esc(prodName(it.product_id))} - PO ${esc(it.purchase_orders.po_no)}(납품희망일 ${esc(it.purchase_orders.due_date || "미상")}, ${fmt(it.qty)}개${it.received_qty != null ? `, 입고 ${fmt(it.received_qty)}` : ""})`);
        const purchaseParts = (purchaseRows || []).map(p => `${esc(prodName(p.product_id))} - 매입 ${esc(p.date || "날짜 미상")} ${fmt(p.qty)}개`);
        const allParts = [...doneParts, ...purchaseParts];
        if (allParts.length) {
          completedHistoryFound = true;
          completedHistoryNote = `📋 같은 상품의 과거 완료 발주·매입 이력(날짜 무관, 자동 중복 차단 대상 아닐 수 있음): ${allParts.join(" · ")} - 이번 신청과 같은 건인지 직접 확인 후 진행하세요.`;
        }
      }

      return { ok: true, overlapNote, overlapFound, completedHistoryNote, completedHistoryFound };
    },
    confirm: pre => ({
      title: "WING 직접입고 검토 초안 → 정식 발주 전환",
      actionLabel: isJeongyeol ? "전결 승인(공급처 발주·지급예정 등록은 다음 단계에서 따로)" : "결재선 지정하고 전환",
      danger: !!pre?.overlapFound || !!pre?.completedHistoryFound,
      rows: [
        ["발주번호", `<b>${esc(fresh?.po_no || "")}</b>`],
        ["거래처", esc(fresh?.supplier || "-")],
        ["품목", items.map(it => `${esc(prodName(it.product_id))} ${fmt(it.qty)}개`).join("<br>") || "-"],
        ["합계", `₩${fmt(fresh?.total)}`],
        ["WING 입고ID", `<code>${esc(fresh?.wing_direct_shipment_id || "-")}</code>`],
        ...(isJeongyeol ? [] : [["결재자 *", `<select id="wing-promote-appr">${approvers.map(u =>
          `<option value="${u.id}">${esc(u.name)} ${esc(u.role)}</option>`).join("")}</select>`]]),
      ],
      notes: [
        "이 전환은 발주서 상태만 바꿔요 - 공급처에 발주를 넣거나 WING 에 다시 제출하지 않고, 지급예정도 등록하지 않아요.",
        isJeongyeol
          ? "전결이라도 '발주 완료'가 아니라 '승인 완료'로만 바뀌어요 - 실제 거래처 발주·지급예정 등록은 전환 뒤 [거래처에 발주 완료] 버튼(markOrdered)에서 사람이 직접 눌러야 해요(공급처 전송·지급예정 없이 자동으로 '발주 완료'로 표시하면 실제로 안 한 일이 된 것처럼 보여요)."
          : "전환 뒤에는 일반 발주서와 완전히 같은 절차(결재 → 거래처에 발주 완료 → 입고 처리)를 그대로 따라요.",
        pre?.overlapNote,
        pre?.completedHistoryNote,
      ],
      reason: (pre?.overlapFound || pre?.completedHistoryFound)
        ? { label: "겹침/이력 확인 사유 (필수)", required: true, minLength: 5,
            placeholder: "예) 과거 완료 매입과 상품·수량은 같지만 시점이 달라 별개 주문으로 확인함" }
        : { label: "메모(선택)", required: false },
    }),
    exec: async reason => {
      const apprSel = document.getElementById("wing-promote-appr");
      if (!isJeongyeol && !apprSel?.value) return { ok: false, message: "결재자를 선택해 주세요" };
      const line = isJeongyeol ? [] : [{ userId: apprSel.value, status: "pending", date: "" }];
      const patch = {
        approval_line: line, current_step: 0, drafter_id: me.id,
        // 2026-09-18 [Codex 화면 코드 독립 검토 지적] 전결이어도 'ordered'로 바로 안 감 - markOrdered()
        // 만이 실제 거래처 발주 완료 + cash_plans 지급예정 등록을 같이 한다(이 함수는 그걸 절대 안 함).
        // 여기서 'ordered'로 건너뛰면 지급예정 없이 '발주 완료'로 표시되는 거짓 상태가 된다 - 그래서
        // 전결이면 'approved'까지만(결재 없이 승인 완료 상태) 두고, [거래처에 발주 완료] 버튼
        // (canOrder→markOrdered)을 그대로 타게 한다. 결재자가 있으면(전결 아님) 기존 decidePO() 결재
        // 흐름을 그대로 태우도록 'progress'로 둔다(그 흐름도 최종적으로 'approved'까지만 가고
        // 'ordered'는 안 감 - markOrdered() 만의 몫이라 여기서도 똑같이 지켜짐).
        status: isJeongyeol ? "approved" : "progress",
        ordered_at: null,
        memo: reason ? `${fresh?.memo || ""}\n[전환 시 겹침/이력 확인 사유] ${reason}` : fresh?.memo,
      };
      const { data, error } = await sb.from("purchase_orders").update(patch)
        .eq("id", id).eq("status", "wing_direct_review").select("id");
      if (error) return { ok: false, message: error.message || error.code };
      if (!data?.length) return { ok: false, message: "이미 다른 곳에서 처리됐어요" };
      return { ok: true };
    },
    successText: isJeongyeol ? "전결로 승인 완료 상태의 정식 발주로 전환했어요 - [거래처에 발주 완료]를 눌러야 지급예정도 등록돼요" : "결재 대기 상태의 정식 발주로 전환했어요",
    refresh: async () => { await loadPOs(); route(); },   // 2026-09-18 closeModal() 은 여기서 안 부름 - run() 이 성공 시에만 이미 닫아주고(정보 모달을 정상 응답으로 즉시 지워버리면 안 되니까), precheck 실패 때는 infoModal() 이 보여준 안내문을 사람이 읽을 시간을 줘야 함(releasePoHold() 와 같은 패턴)
  });
}

// 2026-09-18 검토 초안이 틀렸다고 판단되면(예: 실제로 중복 매입이었음) 취소만 - 검토 상태에서는
// 재고·매입원장·자금 어디에도 아직 아무것도 반영되지 않았으니 되돌릴 것도 없다. 같은 WING 입고ID 는
// purchase_orders.wing_direct_shipment_id UNIQUE 때문에 취소 뒤에도 자동으로 새 초안이 다시
// 만들어지지 않는다(재검토가 필요하면 운영팀이 직접 확인).
async function rejectWingDirectDraft(id) {
  return ErpUi.run({
    key: `po-wing-reject-${id}`,
    allowed: !!me?.approver,
    deniedText: "승인 권한자만 WING 직접입고 검토 초안을 취소할 수 있어요",
    precheck: async () => {
      const { data, error } = await sb.from("purchase_orders").select("po_no,status").eq("id", id).maybeSingle();
      if (error) return { ok: false, message: `발주서를 확인하지 못했어요: ${error.message || error.code}` };
      if (!data || data.status !== "wing_direct_review")
        return { ok: false, title: "처리하지 않았어요 - 이미 처리됐거나 검토 초안이 아니에요", message: "화면을 새로 읽었어요." };
      return { ok: true, poNo: data.po_no };
    },
    confirm: pre => ({
      title: "WING 직접입고 검토 초안 취소", actionLabel: "이 초안 취소", danger: true,
      rows: [["발주번호", `<b>${esc(pre?.poNo || "")}</b>`]],
      notes: ["이 초안은 아직 재고·매입원장·자금 어디에도 반영되지 않았어요 - 취소해도 되돌릴 게 없어요.",
              "같은 WING 입고ID 로는 이후에도 자동으로 새 초안이 다시 만들어지지 않아요(운영팀이 직접 확인 필요)."],
    }),
    exec: async () => {
      const { data, error } = await sb.from("purchase_orders").update({ status: "canceled" })
        .eq("id", id).eq("status", "wing_direct_review").select("id");
      if (error) return { ok: false, message: error.message || error.code };
      if (!data?.length) return { ok: false, message: "이미 다른 곳에서 처리됐어요" };
      return { ok: true };
    },
    successText: "검토 초안을 취소했어요",
    refresh: async () => { await loadPOs(); route(); },   // 2026-09-18 closeModal() 은 여기서 안 부름 - run() 이 성공 시에만 이미 닫아주고(정보 모달을 정상 응답으로 즉시 지워버리면 안 되니까), precheck 실패 때는 infoModal() 이 보여준 안내문을 사람이 읽을 시간을 줘야 함(releasePoHold() 와 같은 패턴)
  });
}

/* 입고 처리 — 실제로 들어온 수량만 매입으로 만든다 (부분 입고 지원) */
function openReceiveModal(id) {
  const p = poCache.find(x => x.id === id);
  const items = (poItemCache[id] || []).filter(it => it.qty - it.received_qty > 0);
  if (!items.length) return toast("입고할 수량이 없습니다");
  // 2026-09-11 운송 묶음 운송비 기록이 있는 PO 는 여기서 운송비를 따로 기록하지 않아요(같은 트럭 운송비 두 번 방지).
  // 기록을 못 읽었으면 예상 운송비를 미리 채우지 않아요 - 모르고 확정하면 중복될 수 있어서.
  const frRec = poFreightRecord(p.id);
  const freightField = frRec
    ? `<div class="field"><label>입고 트럭 운송비</label>
        <div style="font-size:12.5px;line-height:1.6;padding-top:4px">운송 묶음 기록 ₩${fmt(frRec.gross)} (${frRec.basis === "ACTUAL" ? "실제 청구" : "예상"}, VAT 포함)으로 반영돼요 —
        여기서 따로 기록하지 않아요(중복 방지). 실제 청구금액은 발주서 상세에서 등록하세요.</div></div>`
    : `<div class="field"><label>입고 PLT <small style="color:var(--text-sub);font-weight:400">— 차종·운반비를 찾는 기준</small></label>
        <input id="rc-plt" type="number" min="1" step="1" placeholder="예) 18" oninput="renderFreightPicker()">
        <p id="rc-plt-hint" style="font-size:12px;color:var(--text-sub);margin-top:4px">입고 PLT 를 넣으면 차종과 과거 운반비를 찾아 드려요.</p></div>
      <div class="field"><label>실제 운송비(원) ${vatTag("exp")}</label>
        <input id="rc-freight" type="text" inputmode="numeric" class="comma" value="${erpFreight.error || poFreightInactiveOnly(p.id) ? "" : cfv(p.freight_est || "")}">
        ${erpFreight.error ? `<p style="font-size:12px;color:var(--amber);margin-top:4px">운송 묶음 기록을 확인하지 못해 예상 운송비를 미리 채우지 않았어요.</p>` : ""}
        ${poFreightInactiveOnly(p.id) && p.freight_est ? `<p style="font-size:12px;color:var(--amber);margin-top:4px">발주서 예상 운송비 ₩${fmt(p.freight_est)}은 취소된 운송 묶음 기준(합산 안 함)이라 미리 채우지 않았어요 — 실제로 청구된 운송비만 입력하세요.</p>` : ""}</div>
      <div class="field full" id="rc-freight-pick"></div>`;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal" style="max-width:760px;width:96vw">
        <h3>🚚 입고 처리 — ${esc(p.po_no)}</h3>
        <p style="font-size:13px;color:var(--text-sub);margin:4px 0 12px">
          실제 들어온 수량만 입력하세요 — 그만큼 재고가 늘어납니다.<br>
          입고처: <b>${p.deliver_to === "쿠팡" ? "쿠팡 (로켓그로스)" : "자사창고"}</b> · 거래처: <b>${esc(p.supplier)}</b></p>
        <div class="form-grid">
          <div class="field"><label>입고일 *</label><input id="rc-date" type="date" value="${today()}"></div>
          ${freightField}
        </div>
        <div class="table-wrap" style="margin-top:8px"><table>
          <thead><tr><th>품목</th><th class="num">발주</th><th class="num">기입고</th><th class="num">미입고</th><th style="width:110px" class="num">이번 입고</th></tr></thead>
          <tbody>${items.map(it => `
            <tr data-item="${it.id}" data-pid="${it.product_id}" data-cost="${it.unit_cost}" data-remain="${it.qty - it.received_qty}">
              <td><b>${esc(prodName(it.product_id))}</b></td>
              <td class="num">${fmt(it.qty)}</td>
              <td class="num">${fmt(it.received_qty)}</td>
              <td class="num">${fmt(it.qty - it.received_qty)}</td>
              <td><input class="rc-qty" type="number" min="0" max="${it.qty - it.received_qty}" value="${it.qty - it.received_qty}"></td>
            </tr>`).join("")}
          </tbody>
        </table></div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-rc-save" onclick="saveReceive('${id}')">입고 확정</button>
        </div>
      </div>
    </div>`;
  // 발주서에 예상 운송비가 없던 건(쿠팡에서 보고 잡은 입고·전화 발주 등)도 여기서 과거 실적으로 채울 수 있게.
  // 운송 묶음 기록이 이미 있으면 운송비 칸 자체가 없어서 띄우지 않아요(같은 트럭 운송비 두 번 방지).
  if (!frRec) initFreightPicker({ pltId: "rc-plt", hintId: "rc-plt-hint", boxId: "rc-freight-pick",
    amountId: "rc-freight", memoId: null });
}

async function saveReceive(id) {
  const p = poCache.find(x => x.id === id);
  const date = document.getElementById("rc-date").value;
  if (!date) return toast("입고일을 선택해 주세요");
  if (date > today()) return toast("입고일은 오늘보다 뒤일 수 없습니다");
  // 운송 묶음 운송비 기록이 있으면 입력칸이 없고, 여기서 purchase_costs 에 넣지 않아요(중복 방지).
  const freightEl = document.getElementById("rc-freight");
  const freight = freightEl && !poFreightRecord(p.id) ? (numOf(freightEl.value) || 0) : 0;
  const rows = [...document.querySelectorAll("#modal-root tr[data-item]")];
  const recs = [], updates = [];
  for (const tr of rows) {
    const qty = numOf(tr.querySelector(".rc-qty").value) || 0;
    const remain = Number(tr.dataset.remain);
    if (qty <= 0) continue;
    if (qty > remain) return toast(`'${prodName(tr.dataset.pid)}'는 미입고 ${fmt(remain)}개보다 많이 입력할 수 없습니다`);
    const cost = Number(tr.dataset.cost);
    recs.push({ date, supplier: p.supplier, product_id: tr.dataset.pid, qty,
      unit_cost: cost, amount: qty * cost, warehouse: p.deliver_to, po_id: p.id,
      memo: p.po_no, created_by: me.name });
    updates.push({ id: tr.dataset.item, add: qty });
  }
  if (!recs.length) return toast("입고 수량을 입력해 주세요");
  const btn = document.getElementById("btn-rc-save");
  btn.disabled = true;

  // 운송비를 먼저 (실패 시 매입이 중복되지 않도록)
  if (freight > 0) {
    const { error: ef } = await sb.from("purchase_costs").insert({
      date, kind: "운송비", amount: freight, supplier: p.supplier, created_by: me.name });
    if (ef) { btn.disabled = false; return toast("운송비 저장에 실패했습니다 (매입은 아직 기록되지 않았습니다)"); }
  }
  const { error } = await sb.from("purchases").insert(recs);
  if (error) { btn.disabled = false; return toast("매입 기록에 실패했습니다"); }

  // 입고 수량 반영
  for (const u of updates) {
    const it = (poItemCache[id] || []).find(x => x.id === u.id);
    await sb.from("purchase_order_items").update({ received_qty: Number(it.received_qty) + u.add }).eq("id", u.id);
  }
  // 전량 입고면 완료
  const after = (poItemCache[id] || []).map(it => {
    const u = updates.find(x => x.id === it.id);
    return Number(it.received_qty) + (u ? u.add : 0) >= Number(it.qty);
  });
  await sb.from("purchase_orders").update({ status: after.every(Boolean) ? "done" : "partial" }).eq("id", id);

  toast(`입고 ${recs.length}건이 매입으로 기록되었습니다 (${p.deliver_to})`);
  closeModal();
  route();
}

/* ==================== 쿠팡 로켓그로스 입고관리 (READ-only, 2026-09-02) ====================
   쿠팡 WING 로켓그로스로의 전자 입고신청(PRE-FLIGHT → 승인 → 제출) 진행 상태를 보여줘요.
   inbound_plans/inbound_plan_items는 위 발주서/입고 처리(openReceiveModal, 실물 입고 수량을
   직접 세서 입력하는 기능)와는 완전히 별개의 테이블·흐름이에요 - 서로 겹치지 않습니다.
   이번 라운드는 조회 전용이라 sb.from(...).select(...)만 쓰고, insert/update/upsert/delete는
   이 섹션 어디에도 없습니다. */
const RG_PREFLIGHT_CHIP = {
  NOT_RUN: ["waiting", "미실행"], RUNNING: ["progress", "실행중"],
  PASSED: ["approved", "통과"], FAILED: ["rejected", "실패"],
};
const RG_APPROVAL_CHIP = {
  PENDING_APPROVAL: ["progress", "승인대기"], APPROVED: ["approved", "승인됨"], REJECTED: ["rejected", "거절됨"],
};
const rgChip = (map, val) => {
  const [cls, label] = map[val] || ["waiting", val || "-"];
  return `<span class="chip ${cls}">${label}</span>`;
};

/* ==================== TRUCK 자동입고 준비대기 (2026-09-05 추가, 2026-09-08 백엔드
   enrichment로 재구성) ====================
   truck_inbound_prep은 판단 SSOT가 아니라 "지금 왜 자동입고가 멈춰있는지"를
   보여주는 운영 상태 기록이에요(po_approved_truck_poll.py가 매 사이클 fresh
   재판단 - 여기서 사람이 값을 채워도 이 화면이 직접 prep_status를 바꾸지
   않습니다. 다음 poll cycle이 product_wing_metadata/coupang_centers를 다시
   읽고 스스로 PLAN_CREATED로 넘길지 판단해요).

   2026-09-08 [TRUCK 준비대기 UX, 사용자 명시] 이 화면이 더 이상
   product_channel_mapping을 직접 재조회하지 않아요 - 그 테이블이 이 로그인
   계정에 RLS로 안 열려있어서(조사 확인) 항상 빈 결과가 나와 "매핑 없음"이라는
   거짓 문구를 보여주던 문제가 있었어요. RLS를 여는 대신, 백엔드(SUPABASE_
   ERP_EMAIL 세션)가 이미 정확히 판정해 저장해둔 truck_inbound_prep.prep_status를
   그대로 신뢰하고, 화면표시에 필요한 vendor_item_id 등은 /api/truck-inbound-prep
   응답(erp_inbound_bridge.fetch_truck_inbound_prep_display_rows())에서 이미
   join된 값을 그대로 받아써요 - last_error_message 문자열을 파싱해서 문구/
   액션을 재판정하지 않아요(reason_code/display_status/required_action이
   전부 백엔드가 만든 canonical 값). */
async function fetchTruckInboundPrep() {
  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) return { ok: false, error: "로그인 세션이 없어요." };
  try {
    const resp = await fetch(`${LIVE_STOCK_API_BASE}/api/truck-inbound-prep`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    const body = await resp.json().catch(() => null);
    if (!resp.ok) return { ok: false, error: body?.detail || body?.error || `HTTP ${resp.status}` };
    return { ok: true, rows: body.rows || [] };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

async function saveTruckPrepCenter(prepId) {
  const sel = document.getElementById(`tip-center-${prepId}`);
  const centerId = sel?.value;
  if (!centerId) return toast("입고센터를 선택해 주세요");
  const { error } = await sb.from("truck_inbound_prep").update({ destination_center_id: centerId }).eq("id", prepId);
  if (error) return toast("저장에 실패했습니다");
  toast("입고센터가 저장되었습니다 - 다음 자동 확인 주기(최대 5분)에 자동으로 이어서 진행됩니다");
  route();
}

function toggleTruckPrepDetail(poiId) {
  const el = document.getElementById(`tip-detail-${poiId}`);
  if (el) el.classList.toggle("hidden");
}

// required_action -> 첫 화면에 보여줄 액션 UI. 개발자 용어(vendorItemId/
// product_procurement/product_wing_metadata/PRE-FLIGHT exception)는 여기 없음 -
// 전부 "상세보기" 토글 안에서만 보여줌(사용자 명시).
// 2026-09-08 [TRUCK weight 자동조회, 사용자 명시] weight는 이제 WING에서 자동조회함
// (product_wing_metadata 수동입력 UI 제거) - 백엔드가 required_action="ENTER_WEIGHT"를
// 더 이상 내려주지 않으므로 그 분기/saveTruckMetadataWeight()도 함께 제거함.
function truckPrepActionHtml(row, centerOptions) {
  if (row.required_action === "SELECT_CENTER") {
    return `<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <select id="tip-center-${esc(row.id)}"><option value="">센터 선택...</option>${centerOptions}</select>
        <button class="btn sm" onclick="saveTruckPrepCenter('${esc(row.id)}')">입고센터 선택</button>
      </div>`;
  }
  return `<button class="btn sm secondary" onclick="toggleTruckPrepDetail('${esc(row.purchase_order_item_id)}')">확인</button>`;
}

async function renderTruckInboundPrepCard() {
  const result = await fetchTruckInboundPrep();
  if (!result.ok) {
    return `<div class="card" style="border:2px solid var(--red)">
      <h2 style="color:var(--red)">TRUCK 준비대기 현황을 불러오지 못했어요</h2>
      <p style="font-size:13px;color:var(--text-sub);margin:8px 0 14px">${esc(result.error)}</p>
    </div>`;
  }
  const prepRows = result.rows;
  if (!prepRows.length) return "";

  const { data: centerRows } = await sb.from("coupang_centers").select("id,center_name,center_code");
  CoupangCenters.setRows(centerRows || []);
  const centerOptions = (centerRows || [])
    .map(c => ({ id: c.id, label: CoupangCenters.optionText({ id: c.id }) }))
    .sort((a, b) => a.label.localeCompare(b.label, "ko"))
    .map(c => `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join("");

  const rows = prepRows.map(row => `
    <tr>
      <td><b>${esc(row.product_name || "-")}</b><br><small style="color:var(--text-sub)">${esc(row.po_no || row.purchase_order_item_id || "-")}</small></td>
      <td><span class="chip waiting">${esc(row.display_status)}</span></td>
      <td>${truckPrepActionHtml(row, centerOptions)}</td>
    </tr>
    <tr id="tip-detail-${esc(row.purchase_order_item_id)}" class="hidden">
      <td colspan="3" style="background:var(--gray-bg);font-size:12px;color:var(--text-sub)">
        reason_code: <code>${esc(row.reason_code)}</code>
        ${row.vendor_item_id ? ` · vendorItemId: <code>${esc(row.vendor_item_id)}</code>` : ""}
        ${row.detail?.last_error_code ? ` · last_error_code: <code>${esc(row.detail.last_error_code)}</code>` : ""}
        ${row.detail?.last_error_message ? `<br>${esc(row.detail.last_error_message)}` : ""}
      </td>
    </tr>`).join("");

  return `
    <div class="card">
      <div class="card-head"><h2>⚠️ TRUCK 자동입고 준비대기 (${prepRows.length}건)</h2></div>
      <p style="font-size:13px;color:var(--text-sub)">
        아래 건은 자동입고 생성이 부족한 정보 때문에 멈춰 있어요. 필요한 값을 채우면 다음 자동
        확인 주기(최대 5분)에 자동으로 이어서 진행됩니다 - 이 화면에서 직접 "생성" 처리를 하는
        버튼은 없습니다.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>상품 / 발주서</th><th>정지 사유</th><th>처리</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </div>`;
}

/* 2026-09-07 [PARCEL 승인센터 연결] STEP3(FC/센터/입고예정일 확정)까지 끝나
   사람 승인을 기다리는 PARCEL plan만 모아서 보여주는 전용 카드예요(renderTruckInbound
   PrepCard()와 동일한 "완전히 별도 카드" 원칙 - 기존 일반 목록 테이블은 한 글자도
   안 건드림). plans/itemsByPlan은 viewRgInbound()가 이미 조회해 둔 값을 그대로
   재사용(중복 쿼리 없음) - coupang_centers 센터명만 추가로 1회 조회해요.
   승인/거절 버튼은 decideParcelApproval()만 호출하고 WING을 전혀 안 불러요. */
async function renderParcelApprovalCard(plans, itemsByPlan) {
  const pending = plans.filter(rgCanApproveParcel);
  if (!pending.length) return "";

  await CoupangCenters.load(sb);
  const rows = pending.map(p => {
    const it = (itemsByPlan[p.id] || [])[0] || {};
    const boxes = (p.parcel_boxes && p.parcel_boxes.boxes) || [];
    return `<tr data-rg-plan="${esc(p.id)}">
        <td><b>${esc(it.inventory_name || "-")}</b>${it.option_name ? `<br><small style="color:var(--text-sub)">${esc(it.option_name)}</small>` : ""}</td>
        <td class="num"><b>${fmt(it.coupang_inbound_qty)}</b></td>
        <td class="num">${fmt(boxes.length)}</td>
        <td>${CoupangCenters.html({ id: p.destination_center_id, code: p.destination_center_raw })}</td>
        <td>${esc(p.inbound_date || "-")}</td>
        <td>${rgChip(RG_PREFLIGHT_CHIP, p.preflight_status)}</td>
        <td><span class="chip progress">${esc(p.automation_state)}</span></td>
        <td>${p.coupang_inbound_plan_id ? `<code style="font-size:12px">${esc(p.coupang_inbound_plan_id)}</code>` : "-"}</td>
        <td style="white-space:nowrap">${me?.approver ? `
          <button class="btn sm green" onclick="decideParcelApproval('${esc(p.id)}','APPROVED')">승인</button>
          <button class="btn sm danger" onclick="decideParcelApproval('${esc(p.id)}','REJECTED')">거절</button>` : ""}
          <button class="btn sm secondary" onclick="openRgPlanDetail('${esc(p.id)}')">상세</button>
        </td>
      </tr>`;
  }).join("");

  return `
    <div class="card">
      <div class="card-head"><h2>📦 PARCEL 입고 승인 대기 (${pending.length}건)</h2></div>
      <p style="font-size:13px;color:var(--text-sub)">
        택배(PARCEL) 입고신청이 WING 사전처리(STEP1~STEP3, 센터·입고예정일 확정)까지 끝나
        사람 승인을 기다리는 중이에요. <b>승인은 결재 상태만 바꿀 뿐 쿠팡 제출을 자동으로
        실행하지 않습니다</b> - 실제 제출은 승인 이후 아래 일반 목록에 새로 나타나는
        "쿠팡 제출" 버튼을 별도로 눌러야만 나가요.</p>
      <div class="table-wrap"><table>
        <thead><tr>
          <th>상품</th><th class="num">수량</th><th class="num">BOX 수</th><th>최종 센터</th>
          <th>입고 예정일</th><th>PRE-FLIGHT</th><th>진행 상태</th><th>WING inboundPlanId</th><th></th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </div>`;
}

// submit_status만으로는 "제출됨"이 성공인지 실패인지 구분이 안 돼서(2026-09-02
// 실제 첫 submit이 WING 슬롯 거부로 실패했는데도 UI는 "제출됨"만 보여준 문제),
// submit_status(NOT_SUBMITTED/SUBMIT_ATTEMPTED, 한 번 ATTEMPTED되면 영구 고정)와
// internal_status(SUCCEEDED/FAILED/RECOVERY_NEEDED 등)를 함께 봐서 실제 결과를
// 구분해요. submit_status가 SUBMIT_ATTEMPTED인데 internal_status가 아직
// SUCCEEDED/FAILED 둘 다 아니면(SUBMITTING/PROCESSING/RECOVERY_NEEDED/UNKNOWN 등)
// 결과가 아직 애매한 상태라 "결과확인필요"로 묶어요.
function rgSubmitChipInfo(p) {
  if (p.submit_status !== "SUBMIT_ATTEMPTED") return p.internal_status === "CANCELLED" ? ["waiting", "미제출 · 취소됨"] : ["waiting", "미제출"];
  if (p.internal_status === "SUCCEEDED") return ["approved", "제출완료"];
  if (p.internal_status === "CANCELLED") return ["rejected", "WING 취소됨"];   // 2026-09-11 제출 뒤 WING 에서 취소(정합 폴러 동기화)
  if (p.internal_status === "FAILED") return ["rejected", "제출실패"];
  return ["progress", "결과확인필요"];
}

// 재시도 가능한(=새 슬롯으로 다시 시도하면 될 수 있는) 실패인지 판정. 지금은
// 2026-09-02 실전 실패("No available truck slot")로 확인된 패턴만 알아요 -
// 새로운 실패 유형이 나오면 여기 목록만 늘리면 돼요. 알 수 없는 실패는 보수적으로
// retryable=false로 둬서(재고 이상, 권한 문제 등 슬롯과 무관한 실패까지 "새
// 슬롯으로 재시도"라고 잘못 안내하지 않도록) 담당자 확인을 유도해요.
const RG_RETRYABLE_ERROR_PATTERNS = [
  { test: /no available truck slot/i, label: "슬롯 없음" },
];
function rgErrorClassify(p) {
  const msg = p.last_error_message || "";
  const hit = RG_RETRYABLE_ERROR_PATTERNS.find(r => r.test.test(msg));
  return hit ? { retryable: true, label: hit.label } : { retryable: false, label: null };
}

function rgSubmitStatusHtml(p) {
  const [cls, label] = rgSubmitChipInfo(p);
  let html = `<span class="chip ${cls}">${label}</span>`;
  if (p.internal_status === "FAILED" && p.last_error_message) {
    const { retryable, label: errLabel } = rgErrorClassify(p);
    const prefix = retryable ? `${esc(errLabel)} · ` : "";
    html += `<br><small style="color:var(--red)">${prefix}${esc(p.last_error_message)}</small>`;
    if (retryable) {
      html += `<br><small style="color:var(--text-sub)">🔄 새 슬롯으로 재시도 필요</small>`;
    }
  }
  return html;
}

// 승인 대기 판정(배지 건수와 같은 조건). 실제 승인·거절 가능 여부는 InboundApproval + DB가 판정해요.
const rgCanDecide = p => p.preflight_status === "PASSED" && p.approval_status === "PENDING_APPROVAL" && p.submit_status === "NOT_SUBMITTED"
  && p.internal_status !== "CANCELLED";   // 2026-09-11 취소된 요청(대체·실패 이력)은 승인 대상 아님
const rgCanSubmit = p => p.approval_status === "APPROVED" && p.submit_status === "NOT_SUBMITTED";
// 2026-09-13 [대시보드 정리] 쿠팡 입고관리 위쪽 요약 건수 규칙 - 입고관리 화면과 대시보드가 같이 써요(같은 숫자).
// 품목이 있는 요청만 세요(품목 없는 취소 선점 행은 입고관리 목록에서도 빠져요). loadBlock = InboundApproval.loadBlock(p, items).
const rgNewCounts = () => ({ pending: 0, block: 0, approvedOpen: 0, wing: 0, rejected: 0, failed: 0 });
function rgCountPlan(counts, p, loadBlock) {
  const cancelled = p.internal_status === "CANCELLED";
  if (!cancelled && rgCanDecide(p)) counts.pending++;
  if (!cancelled && loadBlock && p.submit_status === "NOT_SUBMITTED" && p.approval_status !== "REJECTED") counts.block++;
  if (!cancelled && p.approval_status === "APPROVED" && p.submit_status === "NOT_SUBMITTED") counts.approvedOpen++;
  if (InboundApproval.wingSubmittedLabel(p) && !cancelled) counts.wing++;
  if (p.approval_status === "REJECTED") counts.rejected++;
  if (p.internal_status === "FAILED") counts.failed++;
}
// retry_of_plan_id로 이 plan을 가리키는 다른 plan이 있으면(=이미 새 슬롯으로
// 재시도가 진행 중/완료됨) 이 plan은 대체(superseded)된 거예요 - 서버 gate
// (erp_submit_gate.submit_gate_check()의 superseded_ids 로직)와 정확히 같은
// 의미로, 여기서도 "쿠팡 제출" 버튼을 절대 보여주지 않아요. supersededIds는
// viewRgInbound()가 이미 불러온 전체 plans에서 한 번만 계산해서 넘겨줘요(추가
// 쿼리 없음).
const rgIsSuperseded = (p, supersededIds) => supersededIds.has(p.id);
// SUBMIT_ATTEMPTED + FAILED + retryable 패턴 매치 - 이 plan 자체는 CAS 트리거로
// 영구 고정돼서 재사용 불가능하니, "재시도 준비"는 새 슬롯을 골라 별도의 새
// plan을 만드는 절차로 이어져요(이 plan 자체는 절대 안 건드림). 이미 이 plan의
// retry가 만들어졌으면(supersededIds에 있음) 중복으로 또 만들 필요가 없어서
// 버튼을 더 이상 보여주지 않아요(서버의 _already_has_retry() 중복 차단과 동일 의미).
const rgCanPrepareRetry = (p, supersededIds) =>
  p.submit_status === "SUBMIT_ATTEMPTED" && p.internal_status === "FAILED" &&
  rgErrorClassify(p).retryable && !supersededIds.has(p.id);

// 2026-09-10 [입고 재계획] 승인이 늦어져 *** 제출조차 못 한 채 *** 입고예정일이
// 지나버린 plan. 위 rgCanPrepareRetry(제출했는데 WING이 슬롯없음으로 거절)와는
// 완전히 다른 상황이라 조건도 버튼도 따로 둬요.
//
// *** 이 함수는 버튼을 보여줄지만 정해요 - 판정 권한이 아니에요 ***
// "정말 WING에 접수 안 됐는지"는 브라우저가 알 수 없어서, 서버가
// erp_replan_gate에서 실제 WING get_plan으로 다시 확인해요. 확인이 안 되면
// 서버가 409로 막고 대체 계획을 만들지 않아요(중복 입고 방지).
// 2026-09-10 [사용자 지적: "9월 11일 09:30 입고가 막혔는데 9월 12일부터만 잡으면
// 늦어"] 날짜가 아니라 *** KST 슬롯 시각 - 최소 여유시간 *** 으로 판정해요. 서버
// 제출 게이트(erp_submit_gate.MIN_BOOKING_LEAD_TIME=2h)와 같은 값 - 그 게이트가
// 어차피 거부할 슬롯은 지금 이 순간 이미 '못 쓰는 슬롯'이에요. 서버 판정
// (erp_replan_gate)이 최종 권한이고 여기는 버튼 표시용 미러예요.
const RG_MIN_BOOKING_LEAD_MS = 2 * 60 * 60 * 1000;
const rgTodayStr = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
// "YYYY-MM-DD" + "HH:MM[:SS]" -> KST(UTC+9) 시각의 epoch ms. 시각이 없으면 null.
const rgSlotEpochKst = (d, t) => {
  if (!d || !t) return null;
  const [hh, mm] = String(t).split(":");
  const ms = Date.parse(`${String(d).slice(0, 10)}T${hh.padStart(2, "0")}:${(mm || "00").padStart(2, "0")}:00+09:00`);
  return Number.isNaN(ms) ? null : ms;
};
const rgIsSlotStale = p => {
  if (p.submit_status !== "NOT_SUBMITTED" || p.internal_status === "CANCELLED" || !p.inbound_date) return false;
  const slotMs = rgSlotEpochKst(p.inbound_date, p.inbound_time);
  if (slotMs !== null) return slotMs - Date.now() < RG_MIN_BOOKING_LEAD_MS;   // 지났거나 여유 2h 미만
  return String(p.inbound_date).slice(0, 10) < rgTodayStr();                   // 시각 모르면 날짜만
};
const rgCanPrepareReplan = (p, supersededIds) => p.approval_status !== "REJECTED" && rgIsSlotStale(p) && !supersededIds.has(p.id);

// PARCEL(BOX) 전용 - 2026-09-04 추가. TRUCK 조건(rgCanDecide/rgCanSubmit/
// rgCanPrepareRetry)은 위에서 이미 다 걸러지므로, 여기 두 조건은 transport_
// type==='PARCEL'인 plan에서만 의미가 있어요(TRUCK plan은 automation_state
// 자체를 안 씀 - null이라 아래 두 조건에 절대 안 걸림).
const rgCanEnterParcelBoxes = p => p.transport_type === "PARCEL" && p.automation_state === "STEP1_DONE";
const rgCanSelectParcelFc = p => p.transport_type === "PARCEL" && p.automation_state === "FC_MAPPING_DONE";
// PDF 저장 - SHIPMENT_CONFIRMED(=실제 WING 제출이 끝나 shipmentId가 확정된
// 뒤)에만 버튼을 보여줌(2026-09-04 추가). PDF_ATTACHED/ERP_SUCCESS로 넘어가면
// 이 조건에 더 이상 안 걸려서 버튼이 자동으로 사라짐(중복 클릭 방지는 서버
// attach_parcel_pdf()가 이미 함 - 여기는 화면 표시 조건만).
const rgCanAttachParcelPdf = p => p.transport_type === "PARCEL" && p.automation_state === "SHIPMENT_CONFIRMED";

// 2026-09-07 [PARCEL 승인센터 연결] STEP3(FC/센터 확정)까지 끝나 사람 승인을
// 기다리는 PARCEL plan - automation_state가 PENDING_HUMAN_APPROVAL일 때만
// (TRUCK plan은 automation_state 자체를 안 써서 null이라 여기 절대 안 걸림).
// 승인(decideParcelApproval)은 approval_status만 바꾸고 automation_state는
// 서버(Python) 쪽에서도 절대 안 건드림 - 실제 WING 제출은 별도 rgCanSubmitParcel
// 버튼으로 완전히 분리됨.
const rgCanApproveParcel = p =>
  p.transport_type === "PARCEL" && p.automation_state === "PENDING_HUMAN_APPROVAL" && p.approval_status === "PENDING_APPROVAL";
// 승인(APPROVED) 이후에도 automation_state는 여전히 PENDING_HUMAN_APPROVAL로
// 남아있어요(서버 submit_parcel_plan()이 CAS 성공 시점에만 SUBMITTING으로
// 바꿈) - 그래서 제출 버튼 조건은 automation_state가 아니라 approval_status로
// 판단해요(기존 TRUCK rgCanSubmit()과 동일한 원칙).
const rgCanSubmitParcel = p =>
  p.transport_type === "PARCEL" && p.automation_state === "PENDING_HUMAN_APPROVAL" &&
  p.approval_status === "APPROVED" && p.submit_status === "NOT_SUBMITTED";

// 승인·거절 버튼은 2026-09-11부터 InboundApproval.decisionHtml()이 따로 그려요(승인 권한자만).
function rgActionsHtml(p, supersededIds, proposals = {}, ctx = {}) {
  if (p.approval_status === "REJECTED") return "";   // 거절은 끝 상태 - 제출·재계획·재시도 버튼 없음
  // 2026-09-11 적재 기준 미달(전체 1PLT·1PLT 미만·PLT 불확실)은 승인·제출·재계획이 모두 불가 -
  // 제출·대체 일정 버튼 대신 거절(승인 권한자) 후 [수정 후 재요청]만 남겨요(서버 재계획 게이트와 같은 판단).
  if (ctx.loadBlock && p.submit_status === "NOT_SUBMITTED") return "";
  // 2026-09-07 [PARCEL 승인센터 연결] rgCanSubmit(아래)은 transport_type을 안 보고
  // approval_status/submit_status만 봐서 PARCEL도 매칭돼버림 - PARCEL 전용 분기를
  // 먼저 확인해야 submitRgInbound(TRUCK 확인문구·로직)가 아니라 반드시
  // submitParcelPlan(PARCEL 전용 확인문구·rgCanSubmitParcel 재검증)이 불려요. 승인
  // (APPROVED) 이후에만 여기 걸림 - 승인 전(PENDING_APPROVAL)은 위
  // renderParcelApprovalCard()의 전용 승인/거절 버튼에서만 처리해요.
  if (rgCanSubmitParcel(p)) {
    if (me?.approver !== true) return `<span class="erp-readonly" title="WING 제출은 승인 권한자만 할 수 있어요(서버도 승인 권한을 확인해요)">🔒 제출은 승인 권한자만</span>`;   // 2026-09-13 [ERP UI 정리] 권한 없으면 읽기 전용(표시만 - 제출 로직 그대로)
    return `<button class="btn sm" onclick="submitParcelPlan('${p.id}')">쿠팡 제출</button>`;
  }
  // 2026-09-10 [입고 재계획] "쿠팡 제출"보다 *** 먼저 *** 확인해요. 입고예정일이
  // 이미 지난 slot은 승인 상태와 무관하게 제출해도 서버 게이트
  // (_check_booking_time_sanity)에서 어차피 막혀요 - 사람에게 실패할 게 뻔한
  // 버튼을 보여주는 대신 다음 행동(대체 일정 잡기)을 보여줍니다.
  if (rgCanPrepareReplan(p, supersededIds)) {
    const pr = proposals[p.id];
    const useProposal = pr && pr.kind === "PROPOSED" && pr.proposed
      ? `<button class="btn sm" onclick="openRgReplanModal('${p.id}', {preselect: ${esc(JSON.stringify(pr.proposed))}})">✅ 제안대로 준비</button> `
      : "";
    return `${useProposal}<button class="btn sm secondary" onclick="openRgReplanModal('${p.id}')">🗓 직접 선택</button>
            <button class="btn sm secondary" onclick="requestRgReplanProposal('${p.id}')">🤖 제안 받기</button>`;
  }
  if (rgCanSubmit(p) && !rgIsSuperseded(p, supersededIds)) {
    // 2026-09-12 다품목 요청(WING 입고 1개에 상품 여러 개) - 서버 제출 게이트가 WING 초안 ↔ ERP 를 전부 대조한 뒤에만
    // 제출해요. 버튼은 확인창(두 상품·수량·PLT·센터·일시·차량·운송비)을 먼저 열고, 거기서 [최종 제출]을 눌러야 나가요.
    const items = ctx.items || [];
    if (me?.approver !== true) return `<span class="erp-readonly" title="WING 제출은 승인 권한자만 할 수 있어요(서버도 승인 권한을 확인해요)">🔒 제출은 승인 권한자만</span>`;   // 2026-09-13 [ERP UI 정리] 권한 없으면 읽기 전용(표시만 - 제출 로직 그대로)
    if (items.length > 1) {
      return `<button class="btn sm" onclick="openRgMultiSubmitModal('${p.id}')">쿠팡 제출 · 상품 ${items.length}개 · 총 ${fmt(InboundApproval.palletSum(items))}PLT · 최종 제출</button>`;
    }
    return `<button class="btn sm" onclick="submitRgInbound('${p.id}')">쿠팡 제출</button>`;
  }
  if (rgCanPrepareRetry(p, supersededIds)) {
    return `<button class="btn sm secondary" onclick="openRgRetryModal('${p.id}')">🔄 재시도 준비</button>`;
  }
  if (rgCanEnterParcelBoxes(p)) {
    return `<button class="btn sm" onclick="openParcelBoxConfigModal('${p.id}')">📦 박스 송장번호 입력</button>`;
  }
  if (rgCanSelectParcelFc(p)) {
    return `<button class="btn sm" onclick="openParcelFcSelectModal('${p.id}')">🏢 입고센터·입고일 선택</button>`;
  }
  if (rgCanAttachParcelPdf(p)) {
    return `<button class="btn sm" onclick="attachParcelPdf('${p.id}')">📄 PDF 저장</button>`;
  }
  return "";
}

// WING 실제 제출 - decideRgInbound()와 동일한 원칙(더블클릭 방지 + 클릭 직전
// fresh 재확인)에 실제 백엔드 호출 하나만 더해요. 버튼은 rgCanSubmit(승인된
// plan)일 때만 렌더되지만, 그 사이 다른 사람이 먼저 처리했을 수 있어서 여기서
// 한 번 더 확인해요 - 최종 권한/상태 검증은 어차피 GCP 서버(JWT+profiles.
// can_submit_wing_inbound+DB gate)가 다시 하므로, 이건 UX용 빠른 확인이에요.
// 2026-09-09 [쿠팡 제출 "Failed to fetch" 원인 규명, 사용자 화면 오류 조사]
// 실측 결과: 프런트가 부르는 POST /api/inbound-plans/{id}/submit 라우트는 운영
// 서버(라우트 55개)에도 로컬 서버(61개)에도 *** 아예 존재하지 않아요 ***.
// 그래서 브라우저가 Authorization 헤더 때문에 먼저 보내는 CORS preflight
// (OPTIONS)가 405 + ACAO 헤더 없음으로 떨어지고, 요청은 서버에 도달조차 못한 채
// fetch()가 TypeError("Failed to fetch")를 던져요. 즉 이 오류는 "통신 장애"도
// "서버의 안전장치 거부"도 아니고 "제출 기능이 아직 서버에 연결되지 않음"이에요.
//
// 이 함수는 그 구분을 사용자가 화면에서 할 수 있게 만들어요(문구만 바꾸는 게
// 아니라, 실패 종류를 실제로 판별하고 ERP 기록까지 재확인해서 알려줌):
//   - fetch 자체가 throw   -> 요청이 서버에 도달 못 함 = 제출 안 나감(확정)
//   - HTTP 4xx/5xx 응답     -> 서버가 판단해서 거부(안전장치/권한 등)
// 응답을 못 받은 경우에도 ERP의 실제 submit_status/shipmentId를 다시 읽어서
// "정말 미제출인지"를 근거로 보여주고, WING 실제 접수 확인 전에는 재시도하지
// 말라고 명시해요(응답 유실 != 제출 실패, 야간 지시서 7번 원칙).
async function reportSubmitTransportFailure(planId, err, label) {
  let dbNote = "";
  try {
    const { data: after } = await sb.from("inbound_plans")
      .select("submit_status,coupang_shipment_id,submit_attempted_at,internal_status")
      .eq("id", planId).maybeSingle();
    if (after) {
      const never = after.submit_status === "NOT_SUBMITTED"
        && !after.coupang_shipment_id && !after.submit_attempted_at;
      dbNote = never
        ? "\nERP 기록도 미제출(shipmentId 없음)이라 실제로 제출되지 않았습니다."
        : `\n⚠️ ERP 기록은 submit_status=${after.submit_status}, shipmentId=${after.coupang_shipment_id || "없음"} 입니다. `
          + "실제 접수 여부를 WING에서 먼저 확인하기 전에는 다시 제출하지 마세요(중복 제출 위험).";
    }
  } catch (_) {
    dbNote = "\nERP 상태 재확인에도 실패했습니다. WING 실제 접수 여부를 먼저 확인하세요.";
  }
  const isNetwork = err instanceof TypeError;
  const head = isNetwork
    ? `${label} 요청이 서버에 도달하지 못했습니다(제출 실행 안 됨).`
    : `${label} 처리 중 오류: ${err.message}`;
  alert(head + dbNote + (isNetwork
    ? "\n\n원인: 서버에 제출 endpoint가 연결되어 있지 않거나 통신이 차단됐습니다. "
      + "서버가 거부한 것이 아니라 요청 자체가 전달되지 않은 상태입니다."
    : ""));
}

async function submitRgInbound(planId) {
  if (!confirm("쿠팡(WING)에 실제로 입고신청을 제출합니다.\n제출 후에는 취소할 수 없습니다. 계속할까요?")) return;

  const row = event?.target?.closest("tr");
  const rowBtns = row ? row.querySelectorAll("button") : [];
  rowBtns.forEach(b => b.disabled = true);

  const { data: fresh, error: e0 } = await sb.from("inbound_plans").select("*").eq("id", planId).maybeSingle();
  if (e0 || !fresh || !rgCanSubmit(fresh)) {
    toast("이미 처리됐거나 제출 가능한 상태가 아닙니다");
    return route();
  }
  // 렌더 시점 이후 다른 사람이 먼저 이 plan의 retry plan을 만들었을 수도 있어서
  // (rgIsSuperseded 판정과 동일 의미) 클릭 시점에 한 번 더 확인해요 - 최종 차단은
  // 어차피 서버 gate(erp_submit_gate.submit_gate_check())가 하지만, 여기서 먼저
  // 걸러야 사람이 이미 무의미해진 버튼을 눌러 API 호출까지 가지 않아요.
  const { data: supersededBy } = await sb.from("inbound_plans").select("id").eq("retry_of_plan_id", planId).limit(1);
  if (supersededBy && supersededBy.length) {
    toast("이미 새 슬롯으로 재시도 plan이 만들어져서 이 plan은 더 이상 제출할 수 없습니다");
    return route();
  }

  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) {
    toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요");
    rowBtns.forEach(b => b.disabled = false);
    return;
  }

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/submit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}` },
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const detail = String(body.detail || resp.status);
      // 2026-09-10 [입고 재계획] 서버 제출 게이트가 "슬롯이 지났다/여유시간 부족"으로
      // 거부했으면(erp_submit_gate._check_booking_time_sanity 문구) 그건 곧
      // 재계획 대상이에요 - 실패 토스트만 띄우고 끝내지 않고 바로 대체 일정 모달로
      // 이어줘요. 판정은 모달 안에서 서버(replan-slots)가 다시 해요.
      if (resp.status === 409 && /이미 지난 시각|최소 여유시간/.test(detail)) {
        toast("제출 불가: 예약 슬롯이 지났거나 여유시간이 부족합니다 — 대체 일정을 잡아주세요");
        rowBtns.forEach(b => b.disabled = false);
        await openRgReplanModal(planId);
        return;
      }
      toast(`제출 실패: ${detail}`);
      rowBtns.forEach(b => b.disabled = false);
      return route();
    }
    toast(body.ok ? "쿠팡 제출이 완료됐습니다" : `제출 결과 확인 필요: ${body.internal_status}`);
  } catch (e) {
    await reportSubmitTransportFailure(planId, e, "쿠팡 제출");
    rowBtns.forEach(b => b.disabled = false);
    return;
  }
  route();
}

// 2026-09-12 [사용자 지시] 다품목 요청(WING 입고 1개에 상품 여러 개) 최종 제출.
// 버튼 → 확인창(두 상품·수량·PLT·센터·일시·차량·운송비·WING 초안 id) → [최종 제출] 한 번. 누르는 즉시 비활성화 + 진행 표시.
// 화면의 확인은 사람을 위한 것이고, 실제 제출 여부는 서버 게이트(승인 권한자·CAS·WING 초안 ↔ ERP 전체 대조)가 최종 판정해요.
const _rgMultiSubmitInFlight = new Set();
async function openRgMultiSubmitModal(planId) {
  const [{ data: p }, { data: items }] = await Promise.all([
    sb.from("inbound_plans").select("*").eq("id", planId).maybeSingle(),
    sb.from("inbound_plan_items").select("*").eq("inbound_plan_id", planId),
  ]);
  if (!p || !rgCanSubmit(p) || p.internal_status === "CANCELLED") {
    toast("이미 처리됐거나 제출 가능한 상태가 아닙니다");
    return route();
  }
  const { data: sup } = await sb.from("inbound_plans").select("id").eq("retry_of_plan_id", planId).limit(1);
  if (sup && sup.length) { toast("이미 대체된 요청이라 제출할 수 없습니다"); return route(); }
  const list = items || [];
  const [{ data: groups }, { data: freights }] = await Promise.all([
    p.shipment_group_id ? sb.from("inbound_shipment_groups").select("*").eq("id", p.shipment_group_id) : Promise.resolve({ data: [] }),
    p.shipment_group_id ? sb.from("inbound_freight_costs").select("*").eq("shipment_group_id", p.shipment_group_id) : Promise.resolve({ data: [] }),
  ]);
  const g = (groups || [])[0] || null;
  const activeFr = (freights || []).filter(f => (f.status || "ACTIVE") === "ACTIVE");
  const fr = activeFr.length === 1 ? activeFr[0] : null;
  await CoupangCenters.load(sb);
  const totalQty = InboundApproval.qtySum(list), totalPlt = InboundApproval.palletSum(list);
  const warn = [];
  if (!g || (g.status || "ACTIVE") !== "ACTIVE") warn.push("사용 중인 운송 묶음(차량·운송비)이 없어요");
  if (g && Number(g.vehicle_count) !== 1) warn.push(`차량이 ${g.vehicle_count}대로 기록돼 있어요(1대여야 해요)`);
  if (activeFr.length !== 1) warn.push(`사용 중인 운송비 기록이 ${activeFr.length}건이에요(1건이어야 해요)`);
  if (g && Number(g.total_pallet_count) !== totalPlt) warn.push(`운송 묶음 PLT(${g.total_pallet_count})와 품목 합계(${totalPlt})가 달라요`);
  if (Number(p.total_plt) !== totalPlt) warn.push(`요청 총 PLT(${p.total_plt})와 품목 합계(${totalPlt})가 달라요`);
  const won = v => `₩${fmt(Math.round(Number(v) || 0))}`;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this && !_rgMultiSubmitInFlight.size)closeModal()">
      <div class="modal" style="max-width:640px">
        <h3>🚚 쿠팡 최종 제출 확인 · 상품 ${list.length}개 · 총 ${fmt(totalPlt)}PLT</h3>
        <p class="rg-modal-sub">WING 입고 <code>${esc(p.coupang_inbound_plan_id || "-")}</code> 하나로 아래 상품을 <b>한 번에</b> 제출해요.
          제출 후에는 취소할 수 없어요. 서버가 제출 직전에 WING 초안과 ERP 내용을 다시 대조하고, 하나라도 다르면 제출하지 않아요.</p>
        <div class="table-wrap"><table>
          <thead><tr><th>상품</th><th>WING SKU</th><th class="num">수량</th><th class="num">PLT</th></tr></thead>
          <tbody>${list.map(it => `<tr><td><b>${esc(it.inventory_name || "-")}</b>${it.option_name ? `<br><small>${esc(it.option_name)}</small>` : ""}</td>
            <td><code>${esc(it.wing_sku_id || "-")}</code></td><td class="num">${fmt(it.coupang_inbound_qty)}EA</td><td class="num">${fmt(it.pallet_count)}PLT</td></tr>`).join("")}</tbody>
          <tfoot><tr><td colspan="2"><b>합계</b></td><td class="num"><b>${fmt(totalQty)}EA</b></td><td class="num"><b>${fmt(totalPlt)}PLT</b></td></tr></tfoot>
        </table></div>
        <table class="rg-detail" style="margin-top:10px"><tbody>
          <tr><th>센터</th><td>${CoupangCenters.html({ id: p.destination_center_id, code: p.destination_center_raw })}</td></tr>
          <tr><th>입고 일시</th><td>${esc(p.inbound_date || "-")} ${esc(String(p.inbound_time || "").slice(0, 5))}</td></tr>
          <tr><th>차량</th><td>${g ? `${esc(g.vehicle_type || "-")} ${fmt(g.vehicle_count)}대 · 운송 묶음 <code>${esc(String(g.id).slice(0, 8))}</code>` : "-"}</td></tr>
          <tr><th>운송비</th><td>${fr ? `<b>${won(fr.gross_amount)}</b> (VAT 포함) = 공급가액 ${won(fr.supply_amount)} + VAT ${won(fr.vat_amount)} · 한 번만 반영 · ${fr.basis === "ACTUAL" ? "실제 청구" : "예상"}` : "-"}</td></tr>
          <tr><th>WING 초안</th><td><code>${esc(p.coupang_inbound_plan_id || "-")}</code></td></tr>
        </tbody></table>
        ${warn.length ? `<p style="color:var(--red);font-size:13px;margin-top:8px">⚠️ ${warn.map(esc).join("<br>⚠️ ")}<br>이 상태로는 서버가 제출을 막아요.</p>` : ""}
        <p id="rg-multi-submit-progress" class="rg-modal-sub" style="margin-top:8px" hidden></p>
        <div class="modal-actions">
          <button class="btn secondary" id="rg-multi-submit-cancel" onclick="closeModal()">취소</button>
          <button class="btn danger" id="rg-multi-submit-confirm" ${warn.length ? "disabled" : ""} onclick="confirmRgMultiSubmit('${esc(planId)}')">최종 제출</button>
        </div>
      </div>
    </div>`;
}

async function confirmRgMultiSubmit(planId) {
  if (_rgMultiSubmitInFlight.has(planId)) return;           // 두 번 눌러도 요청은 한 번
  _rgMultiSubmitInFlight.add(planId);
  const btn = document.getElementById("rg-multi-submit-confirm");
  const cancel = document.getElementById("rg-multi-submit-cancel");
  const prog = document.getElementById("rg-multi-submit-progress");
  if (btn) { btn.disabled = true; btn.textContent = "제출 중…"; }
  if (cancel) cancel.disabled = true;
  if (prog) { prog.hidden = false; prog.textContent = "⏳ 서버가 WING 초안과 ERP 를 대조하고 제출하는 중이에요. 창을 닫지 마세요(최대 1~2분)."; }
  document.querySelectorAll(`tr[data-rg-plan="${planId}"] button`).forEach(b => b.disabled = true);
  const finish = msg => { _rgMultiSubmitInFlight.delete(planId); closeModal(); if (msg) toast(msg); route(); };
  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { _rgMultiSubmitInFlight.delete(planId); toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); closeModal(); return; }
  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/submit`, {
      method: "POST", headers: { Authorization: `Bearer ${jwt}` },
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) return finish(`제출 ${resp.status === 409 ? "차단" : "실패"}: ${String(body.detail || resp.status)}`);
    finish(body.ok ? "쿠팡 최종 제출이 완료됐습니다" : `제출 결과 확인 필요: ${body.internal_status}`);
  } catch (e) {
    _rgMultiSubmitInFlight.delete(planId);
    closeModal();
    await reportSubmitTransportFailure(planId, e, "쿠팡 최종 제출");
    route();
  }
}

// ===== 재시도 준비: 새 슬롯 조회 -> 사람이 선택 -> 새 retry plan PRE-FLIGHT =====
// "제출실패(슬롯 없음) -> 새 슬롯으로 재시도 필요 -> 재시도 준비 -> 슬롯 선택 ->
// PRE-FLIGHT 진행 -> 승인대기" 흐름의 뒷부분이에요. 실제 WING WRITE(새 draft
// 생성)는 사람이 슬롯을 고르고 "이 슬롯으로 PRE-FLIGHT 진행"을 눌러야만 실행되고,
// 그 결과는 항상 승인대기(PENDING_APPROVAL)에서 멈춰요 - 이 흐름 어디에도 실제
// 쿠팡 제출은 없습니다(그건 여전히 별도 승인 + "쿠팡 제출" 버튼 몫).
let _rgRetrySelectedSlot = null;

async function openRgRetryModal(planId) {
  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); return; }

  _rgRetrySelectedSlot = null;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>🔄 새 슬롯으로 재시도 준비</h3>
        <p style="font-size:13.5px;color:var(--text-sub);margin:4px 0 12px;line-height:1.7">
          이전 제출이 <b>슬롯 없음</b>으로 실패했습니다. 아래에서 실제 가용 슬롯을 확인하고 하나를 선택하면,
          그 슬롯으로 <b>새 입고신청(PRE-FLIGHT)</b>을 진행합니다. 기존 실패 plan은 그대로 남고, 새 plan은
          <b>승인 후에만</b> 실제 쿠팡 제출이 가능합니다 — 여기서 바로 쿠팡에 제출되지 않습니다.</p>
        <div id="rg-retry-slots" style="font-size:13.5px;color:var(--text-sub)">슬롯 조회 중...</div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="rg-retry-confirm" disabled onclick="confirmRgRetry('${planId}')">이 슬롯으로 PRE-FLIGHT 진행</button>
        </div>
      </div>
    </div>`;

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/retry-slots`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    const body = await resp.json().catch(() => ({}));
    const box = document.getElementById("rg-retry-slots");
    if (!box) return;  // 조회 도중 모달을 닫았으면(취소) 아무것도 안 함
    if (!resp.ok) {
      box.innerHTML = `<span class="chip rejected">조회 실패</span> ${esc(body.detail || String(resp.status))}`;
      return;
    }
    renderRgRetrySlots(body);
  } catch (e) {
    const box = document.getElementById("rg-retry-slots");
    if (box) box.innerHTML = `<span class="chip rejected">조회 오류</span> ${esc(e.message)}`;
  }
}

function renderRgRetrySlots(body) {
  const box = document.getElementById("rg-retry-slots");
  if (!box) return;
  const fcCode = body.own_center_fc_code;
  const slots = (body.slots_by_center || {})[fcCode] || [];
  if (!slots.length) {
    box.innerHTML = `<span class="chip waiting">가용 슬롯 없음</span> 지금은 <b>${CoupangCenters.html(fcCode)}</b>에
      예약 가능한 슬롯이 없습니다(최소 2시간 이후 슬롯만 표시). 잠시 후 다시 시도해주세요.`;
    return;
  }
  box.innerHTML = `
    <div style="margin-bottom:8px"><b>${CoupangCenters.html(fcCode)}</b> · 지금부터 최소 2시간 이후 슬롯만 표시됩니다</div>
    <div style="max-height:260px;overflow-y:auto;display:flex;flex-direction:column;gap:6px">
      ${slots.map((s, i) => `
        <label style="display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--border);border-radius:8px;cursor:pointer">
          <input type="radio" name="rg-retry-slot" value="${i}" onchange="pickRgRetrySlot(${i})">
          ${esc(s.edd)} ${esc(s.booking_time.slice(0, 2))}:${esc(s.booking_time.slice(2, 4))}
        </label>`).join("")}
    </div>`;
  box.dataset.slots = JSON.stringify(slots);
}

function pickRgRetrySlot(index) {
  const box = document.getElementById("rg-retry-slots");
  const slots = JSON.parse(box?.dataset.slots || "[]");
  _rgRetrySelectedSlot = slots[index] || null;
  const btn = document.getElementById("rg-retry-confirm");
  // 2026-09-10: 서버 플래그로 차단(dataset.gated)된 버튼은 슬롯을 골라도 켜지 않음
  if (btn) btn.disabled = !_rgRetrySelectedSlot || btn.dataset.gated === "1";
}

async function confirmRgRetry(planId) {
  if (!_rgRetrySelectedSlot) return;
  const slot = _rgRetrySelectedSlot;
  const timeLabel = `${slot.booking_time.slice(0, 2)}:${slot.booking_time.slice(2, 4)}`;
  if (!confirm(`선택한 슬롯(${slot.edd} ${timeLabel})으로 새 입고신청(PRE-FLIGHT)을 진행합니다.\n실제 쿠팡 제출은 아니며, 승인 대기 상태로 만들어집니다. 계속할까요?`)) return;

  const btn = document.getElementById("rg-retry-confirm");
  if (btn) btn.disabled = true;

  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); if (btn) btn.disabled = false; return; }

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/retry`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ edd: slot.edd, booking_time: slot.booking_time }),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      toast(`재시도 준비 실패: ${body.detail || resp.status}`);
      if (btn) btn.disabled = false;
      return;
    }
    toast(body.preflight_status === "PASSED"
      ? "새 입고신청(PRE-FLIGHT)이 통과했습니다 - 승인 대기 상태로 등록됐어요"
      : `PRE-FLIGHT 결과 확인이 필요합니다: ${body.preflight_status}`);
  } catch (e) {
    toast(`재시도 요청 중 오류: ${e.message}`);
    if (btn) btn.disabled = false;
    return;
  }
  closeModal();
  route();
}

/* ==================== 입고 재계획 - 2026-09-10 추가 ====================
   승인이 늦어져 제출조차 못 한 채 입고예정일이 지나버린 plan에 대체 일정을
   잡아요. 위 재시도(openRgRetryModal)와 화면 구성은 같지만 엔드포인트가 달라요:
     재시도 : GET/POST /api/inbound-plans/{id}/retry-slots · /retry
     재계획 : GET/POST /api/inbound-plans/{id}/replan-slots · /replan
   슬롯 렌더/선택 함수(renderRgRetrySlots, pickRgRetrySlot)는 그대로 재사용해요 -
   같은 응답 형태(slots_by_center/own_center_fc_code)라서 두 벌로 나누면 한쪽만
   고쳐지는 사고가 나요. */
async function openRgReplanModal(planId, opts = {}) {
  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); return; }

  _rgRetrySelectedSlot = null;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>🗓 대체 입고 일정 잡기</h3>
        <p style="font-size:13.5px;color:var(--text-sub);margin:4px 0 12px;line-height:1.7">
          승인이 늦어져 <b>제출하지 못한 채 입고예정일이 지났습니다</b>. 새 일정을 고르면
          그 슬롯으로 <b>대체 입고신청(PRE-FLIGHT)</b>을 준비합니다.<br>
          · 서버가 먼저 <b>WING에 이미 접수됐는지 실제로 조회</b>합니다 — 접수돼 있거나 확인이 안 되면
            <b>대체 계획을 만들지 않습니다</b>(중복 입고 방지).<br>
          · 원본이 승인 상태였더라도 <b>승인은 복사되지 않습니다</b> — 대체 계획은 반드시 다시 승인해야 합니다.<br>
          · 여기서 쿠팡에 <b>최종 제출되지 않습니다</b>.</p>
        <div id="rg-retry-slots" style="font-size:13.5px;color:var(--text-sub)">대체 슬롯 조회 중...</div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="rg-retry-confirm" disabled onclick="confirmRgReplan('${planId}')">이 일정으로 대체 계획 준비</button>
        </div>
      </div>
    </div>`;

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/replan-slots`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    const body = await resp.json().catch(() => ({}));
    const box = document.getElementById("rg-retry-slots");
    if (!box) return;                       // 조회 도중 모달을 닫았으면 아무것도 안 함
    if (!resp.ok) {
      // 409는 "지금 재계획 대상이 아님"(이미 접수됨/확인 불가 등)이라 서버가 준
      // 이유를 그대로 보여줘요 - 여기서 임의로 재해석하지 않습니다.
      box.innerHTML = `<span class="chip rejected">진행 불가</span> ${esc(body.detail || String(resp.status))}`;
      return;
    }
    renderRgRetrySlots(body);
    // 자동 제안이 있으면 그 슬롯을 미리 선택해요(사람이 바꿀 수 있음). 목록에 없으면
    // (그 사이 사라짐) 선택하지 않고 알려요 - 모달의 목록이 최종 근거예요.
    if (opts.preselect) {
      const slots = JSON.parse(box.dataset.slots || "[]");
      const idx = slots.findIndex(s => s.edd === opts.preselect.edd && s.booking_time === opts.preselect.booking_time);
      if (idx >= 0) {
        const radio = box.querySelector(`input[name="rg-retry-slot"][value="${idx}"]`);
        if (radio) { radio.checked = true; pickRgRetrySlot(idx); }
        box.insertAdjacentHTML("afterbegin", `<div style="margin-bottom:8px"><span class="chip approved">자동 제안</span> ${esc(opts.preselect.edd)} ${esc(opts.preselect.booking_time.slice(0,2))}:${esc(opts.preselect.booking_time.slice(2,4))} 슬롯이 선택돼 있어요 — 다른 슬롯으로 바꿔도 됩니다.</div>`);
      } else {
        box.insertAdjacentHTML("afterbegin", `<div style="margin-bottom:8px"><span class="chip waiting">제안 슬롯 없음</span> 자동 제안된 ${esc(opts.preselect.edd)} ${esc(opts.preselect.booking_time)} 슬롯이 지금 목록에 없어요 — 아래에서 다시 골라주세요.</div>`);
      }
    }
    rgApplyPreflightGateToModal();
  } catch (e) {
    const box = document.getElementById("rg-retry-slots");
    if (box) box.innerHTML = `<span class="chip rejected">조회 오류</span> ${esc(e.message)}`;
  }
}

// 서버 플래그(WING_INBOUND_PREFLIGHT_ENABLED)가 꺼져 있으면 초안 생성은 서버가
// fail-closed로 막아요. 사람이 눌러보고 실패 토스트를 받는 대신, 지금 무엇이
// 가능하고 무엇이 차단인지 모달에 그대로 보여주고 버튼을 비활성화해요.
function rgApplyPreflightGateToModal() {
  const caps = window._rgCaps;
  const btn = document.getElementById("rg-retry-confirm");
  const box = document.getElementById("rg-retry-slots");
  if (!caps || !box) return;
  if (!caps.preflight_enabled) {
    if (btn) { btn.disabled = true; btn.dataset.gated = "1"; btn.title = "서버 플래그 WING_INBOUND_PREFLIGHT_ENABLED가 꺼져 있어 초안 생성이 차단됨"; }
    box.insertAdjacentHTML("beforeend", `<div style="margin-top:10px;padding:8px 10px;border:1px dashed var(--border);border-radius:8px;font-size:13px">
      <span class="chip rejected">초안 생성 차단</span> 지금 서버에서 가능한 것: <b>판정 · 슬롯 조회 · 자동 제안 기록</b>까지입니다.<br>
      대체 입고신청(PRE-FLIGHT) 생성은 서버 플래그 <code>WING_INBOUND_PREFLIGHT_ENABLED</code>가 꺼져 있어 <b>차단</b>돼 있어요 — 켜지기 전에는 이 버튼이 동작하지 않습니다.</div>`);
  }
}

// 자동 제안 요청 - 서버가 실제 WING 슬롯(읽기)을 조회해 같은 센터의 가장 빠른 슬롯을
// 제안으로 기록해요. 대체 plan은 만들지 않아요(auto_prepare=false 고정).
async function requestRgReplanProposal(planId) {
  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); return; }
  toast("대체 일정을 조회하는 중...");
  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/replan-propose`, {
      method: "POST", headers: { Authorization: `Bearer ${jwt}` },
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) { toast(`제안 실패: ${body.detail || resp.status}`); return; }
    if (body.kind === "PROPOSED" && body.proposed) {
      toast(`대체 일정 제안: ${body.proposed.edd} ${body.proposed.booking_time.slice(0,2)}:${body.proposed.booking_time.slice(2,4)} · ${CoupangCenters.label(body.proposed.fc_code)} — [제안대로 준비]로 이어가세요`);
    } else {
      toast(`제안 없음(${body.kind}): ${body.note || body.reason || ""}`);
    }
  } catch (e) {
    toast(`제안 요청 중 오류: ${e.message}`);
    return;
  }
  route();
}

async function loadRgProposals() {
  try {
    const { data, error } = await sb.from("inbound_plan_events")
      .select("inbound_plan_id,detail,created_at").eq("event_type", "RECOVERY_CHECK")
      .order("created_at", { ascending: false }).limit(300);
    if (error) return {};
    const out = {};
    (data || []).forEach(r => {
      const pr = r.detail && r.detail.replan_proposal;
      if (pr && !out[r.inbound_plan_id]) out[r.inbound_plan_id] = { ...pr, recorded_at: r.created_at };
    });
    return out;
  } catch (e) { return {}; }
}

async function loadRgCapabilities() {
  try {
    const { data: { session } } = await sb.auth.getSession();
    const jwt = session?.access_token;
    if (!jwt) return null;
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/capabilities`, { headers: { Authorization: `Bearer ${jwt}` } });
    if (!resp.ok) return { error: `HTTP ${resp.status}` };
    return await resp.json();
  } catch (e) { return { error: e.message }; }
}

function rgCapabilitiesHtml(caps) {
  if (!caps) return "";
  if (caps.error) return `<div style="margin:6px 0 10px;font-size:12.5px;color:var(--text-sub)"><span class="chip waiting">기능 상태 확인 불가</span> ${esc(caps.error)}</div>`;
  const chip = (ok, onText, offText) => ok ? `<span class="chip approved">${onText}</span>` : `<span class="chip rejected">${offText}</span>`;
  const sess = caps.wing_session_ok
    ? `<span class="chip approved">WING 세션 정상</span>`
    : `<span class="chip rejected">WING 세션 만료 — 재로그인 필요</span>`;
  return `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:6px 0 10px;font-size:12.5px;color:var(--text-sub)">
    <b style="margin-right:4px">지금 서버에서:</b>
    ${chip(caps.preflight_enabled, "초안 생성(PRE-FLIGHT) 가능", "초안 생성(PRE-FLIGHT) 차단")}
    ${chip(caps.submit_enabled, "최종 제출 가능", "최종 제출 차단")}
    ${sess}
    ${caps.replan_auto_prepare_enabled ? `<span class="chip approved">재계획 자동 준비 ON</span>` : `<span class="chip waiting">재계획: 제안까지 자동 · 생성은 사람 확인</span>`}
    <span style="margin-left:auto">판정·슬롯 조회·제안은 항상 가능(읽기)</span>
  </div>`;
}

function rgProposalNoteHtml(pr) {
  if (!pr) return "";
  const when = pr.recorded_at ? new Date(pr.recorded_at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", hour12: false }) : "";
  if (pr.kind === "PROPOSED" && pr.proposed) {
    return `<br><small style="color:var(--text-sub)">🤖 자동 제안: <b>${esc(pr.proposed.edd)} ${esc(pr.proposed.booking_time.slice(0,2))}:${esc(pr.proposed.booking_time.slice(2,4))}</b> · ${CoupangCenters.html(pr.proposed.fc_code || "")} · 재승인 필요 <span style="opacity:.7">(${esc(when)})</span></small>`;
  }
  if (pr.kind === "AUTO_PREPARED") {
    return `<br><small style="color:var(--text-sub)">🤖 자동 준비됨 → 대체 plan ${esc(String(pr.replacement_plan_id || "").slice(0,8))} (재승인 대기)</small>`;
  }
  return `<br><small style="color:var(--text-sub)">🤖 제안 ${esc(pr.kind || "")}: ${esc(pr.note || pr.auto_prepare_error || "")} <span style="opacity:.7">(${esc(when)})</span></small>`;
}

async function confirmRgReplan(planId) {
  if (!_rgRetrySelectedSlot) return;
  if (window._rgCaps && !window._rgCaps.preflight_enabled) { toast("초안 생성이 서버 플래그로 차단돼 있어요(WING_INBOUND_PREFLIGHT_ENABLED 꺼짐)"); return; }
  const slot = _rgRetrySelectedSlot;
  const timeLabel = `${slot.booking_time.slice(0, 2)}:${slot.booking_time.slice(2, 4)}`;
  if (!confirm(`대체 일정(${slot.edd} ${timeLabel})으로 새 입고신청을 준비합니다.\n\n· 쿠팡 최종 제출이 아닙니다\n· 대체 계획은 다시 승인해야 제출할 수 있습니다\n\n계속할까요?`)) return;

  const btn = document.getElementById("rg-retry-confirm");
  if (btn) btn.disabled = true;

  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); if (btn) btn.disabled = false; return; }

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/replan`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ edd: slot.edd, booking_time: slot.booking_time }),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      toast(`대체 계획 준비 실패: ${body.detail || resp.status}`);
      if (btn) btn.disabled = false;
      return;
    }
    toast(body.preflight_status === "PASSED"
      ? "대체 입고신청이 준비됐습니다 — 승인 대기 상태예요(다시 승인해야 제출됩니다)"
      : `대체 계획을 만들었지만 PRE-FLIGHT 확인이 필요합니다: ${body.preflight_status}`);
  } catch (e) {
    toast(`대체 계획 요청 중 오류: ${e.message}`);
    if (btn) btn.disabled = false;
    return;
  }
  closeModal();
  route();
}

/* ==================== PARCEL(BOX) Pause①/② - 2026-09-04 추가 ====================
   TRUCK 흐름(위 승인/거절/제출/재시도)은 한 줄도 안 건드림 - 여기는 전부 새
   함수예요. wing_submit_api.py의 4개 신규 엔드포인트(GET/POST parcel-box-config,
   GET parcel-fc-candidates, POST parcel-resume)를 openRgRetryModal()과 동일한
   패턴(세션 JWT 획득 -> fetch -> 에러/성공 처리 -> closeModal()+route())으로
   호출해요. */

// Pause① - STEP2 이전에 저장된 박스 뼈대(handlingId/수량)를 보여주고, 박스별
// creation_invoice_number(값 A)를 입력받아요. 실제 출고 송장번호(actual_
// invoice_number, "값 B")와는 완전히 다른 개념이라 이 모달에서 절대 안 다뤄요
// (2차 워크플로우 - 이번 라운드 범위 밖).
async function openParcelBoxConfigModal(planId) {
  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); return; }

  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>📦 박스별 송장번호 입력</h3>
        <p style="font-size:13.5px;color:var(--text-sub);margin:4px 0 12px;line-height:1.7">
          WING 입고신청 생성(STEP2)에는 박스마다 <b>송장번호(creation_invoice_number)</b>가 필요합니다.
          아직 실제 택배 출고 전이라 실제 운송장번호가 없다면, 임시로 식별 가능한 값을 입력하세요 —
          실제 출고 1일 전에 공급처가 알려주는 <b>진짜 운송장번호는 별도 단계</b>에서 다시 입력합니다.</p>
        <div id="parcel-box-list" style="font-size:13.5px;color:var(--text-sub)">불러오는 중...</div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="parcel-box-confirm" onclick="confirmParcelBoxConfig('${planId}')">STEP2 진행</button>
        </div>
      </div>
    </div>`;

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/parcel-box-config`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    const body = await resp.json().catch(() => ({}));
    const box = document.getElementById("parcel-box-list");
    if (!box) return;  // 조회 도중 모달을 닫았으면 아무것도 안 함
    if (!resp.ok) {
      box.innerHTML = `<span class="chip rejected">조회 실패</span> ${esc(body.detail || String(resp.status))}`;
      return;
    }
    renderParcelBoxList(body);
  } catch (e) {
    const box = document.getElementById("parcel-box-list");
    if (box) box.innerHTML = `<span class="chip rejected">조회 오류</span> ${esc(e.message)}`;
  }
}

function renderParcelBoxList(body) {
  const box = document.getElementById("parcel-box-list");
  if (!box) return;
  const boxes = body.boxes || [];
  if (!boxes.length) {
    box.innerHTML = `<span class="chip rejected">박스 정보 없음</span> parcel_boxes가 비어있습니다.`;
    return;
  }
  box.innerHTML = `
    <div style="margin-bottom:8px">총 <b>${boxes.length}박스</b> - 박스마다 값을 입력하세요(전부 채워야 진행됩니다)</div>
    <div style="max-height:320px;overflow-y:auto;display:flex;flex-direction:column;gap:6px">
      ${boxes.map(b => `
        <label style="display:flex;align-items:center;gap:8px;padding:6px 10px;border:1px solid var(--border);border-radius:8px">
          <span style="min-width:64px;color:var(--text-sub)">박스 ${b.box_index + 1}</span>
          <input type="text" data-box-index="${b.box_index}" class="parcel-invoice-input"
                 value="${esc(b.creation_invoice_number || "")}" placeholder="송장번호 입력"
                 style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:6px">
        </label>`).join("")}
    </div>`;
}

async function confirmParcelBoxConfig(planId) {
  const inputs = document.querySelectorAll(".parcel-invoice-input");
  const invoiceNumbersByIndex = {};
  let hasEmpty = false;
  inputs.forEach(el => {
    const v = el.value.trim();
    if (!v) hasEmpty = true;
    invoiceNumbersByIndex[el.dataset.boxIndex] = v;
  });
  if (!inputs.length || hasEmpty) { toast("모든 박스에 송장번호를 입력해야 합니다"); return; }
  if (!confirm(`${inputs.length}개 박스의 송장번호로 WING STEP2를 진행합니다. 계속할까요?`)) return;

  const btn = document.getElementById("parcel-box-confirm");
  if (btn) btn.disabled = true;

  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); if (btn) btn.disabled = false; return; }

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/parcel-box-config`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ invoice_numbers_by_index: invoiceNumbersByIndex }),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      toast(`박스 설정(STEP2) 실패: ${body.detail || resp.status}`);
      if (btn) btn.disabled = false;
      return;
    }
    toast(body.automation_state === "FC_MAPPING_DONE"
      ? "STEP2가 완료됐습니다 - 이제 입고센터·입고일을 선택해주세요"
      : `처리 결과 확인이 필요합니다: ${body.automation_state}`);
  } catch (e) {
    toast(`STEP2 요청 중 오류: ${e.message}`);
    if (btn) btn.disabled = false;
    return;
  }
  closeModal();
  route();
}

// Pause② - fc-mappings 후보를 매번 다시 조회해서 보여줘요("옵션 B" 재조회형 -
// 화면을 열 때마다 최신 후보를 가져오고, 서버(resume_and_finalize_parcel_step3)가
// 확인 시점에 다시 한번 재검증함 - 여기서 보여준 후보와 실제 확정 시점 후보가
// 다를 수 있다는 전제). 순위/추천을 이 화면이 임의로 매기지 않고 WING이 준
// fcPriority만 그대로 보여줘요.
let _parcelSelectedCandidate = null;

async function openParcelFcSelectModal(planId) {
  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); return; }

  _parcelSelectedCandidate = null;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>🏢 입고센터·입고일 선택</h3>
        <p style="font-size:13.5px;color:var(--text-sub);margin:4px 0 12px;line-height:1.7">
          WING이 알려준 후보 중에서 실제 입고를 진행할 센터와 입고예정일을 선택하세요.
          확인을 누르면 그 시점 후보를 <b>다시 한번</b> WING에서 재조회해서 선택값이 여전히
          유효한지 확인한 뒤에만 STEP3를 진행합니다(후보가 바뀌었으면 다시 선택해야 해요).</p>
        <div id="parcel-fc-candidates" style="font-size:13.5px;color:var(--text-sub)">후보 조회 중...</div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="parcel-fc-confirm" disabled onclick="confirmParcelResume('${planId}')">이 센터·입고일로 확정</button>
        </div>
      </div>
    </div>`;

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/parcel-fc-candidates`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    const body = await resp.json().catch(() => ({}));
    const box = document.getElementById("parcel-fc-candidates");
    if (!box) return;
    if (!resp.ok) {
      box.innerHTML = `<span class="chip rejected">조회 실패</span> ${esc(body.detail || String(resp.status))}`;
      return;
    }
    renderParcelFcCandidates(body);
  } catch (e) {
    const box = document.getElementById("parcel-fc-candidates");
    if (box) box.innerHTML = `<span class="chip rejected">조회 오류</span> ${esc(e.message)}`;
  }
}

function renderParcelFcCandidates(body) {
  const box = document.getElementById("parcel-fc-candidates");
  if (!box) return;
  const byEdd = body.candidates_by_edd || {};
  const edds = Object.keys(byEdd).sort();
  if (!edds.length) {
    box.innerHTML = `<span class="chip waiting">후보 없음</span> 지금은 선택 가능한 입고센터/입고일 후보가 없습니다.`;
    return;
  }
  let idx = 0;
  const flat = [];
  const rows = edds.map(edd => {
    const candidates = (byEdd[edd] || []).slice().sort((a, b) => (a.fc_priority ?? 999) - (b.fc_priority ?? 999));
    return `<div style="margin:6px 0 2px;font-weight:600">${esc(edd)}</div>` + candidates.map(c => {
      const i = idx++;
      flat.push({ edd, fc_code: c.fc_code });
      return `<label style="display:flex;align-items:center;gap:8px;padding:6px 10px;border:1px solid var(--border);border-radius:8px;cursor:pointer">
        <input type="radio" name="parcel-fc-candidate" value="${i}" onchange="pickParcelFcCandidate(${i})">
        ${CoupangCenters.html(c.fc_code)}${c.cluster ? ` · ${esc(c.cluster)}` : ""}${c.fc_priority != null ? ` (우선순위 ${esc(String(c.fc_priority))})` : ""}
      </label>`;
    }).join("");
  }).join("");
  box.innerHTML = `<div style="max-height:320px;overflow-y:auto;display:flex;flex-direction:column;gap:6px">${rows}</div>`;
  box.dataset.candidates = JSON.stringify(flat);
}

function pickParcelFcCandidate(index) {
  const box = document.getElementById("parcel-fc-candidates");
  const flat = JSON.parse(box?.dataset.candidates || "[]");
  _parcelSelectedCandidate = flat[index] || null;
  const btn = document.getElementById("parcel-fc-confirm");
  if (btn) btn.disabled = !_parcelSelectedCandidate;
}

async function confirmParcelResume(planId) {
  if (!_parcelSelectedCandidate) return;
  const { edd, fc_code } = _parcelSelectedCandidate;
  if (!confirm(`${edd} · ${CoupangCenters.optionText(fc_code)}로 입고를 확정합니다(STEP3). 계속할까요?`)) return;

  const btn = document.getElementById("parcel-fc-confirm");
  if (btn) btn.disabled = true;

  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); if (btn) btn.disabled = false; return; }

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/parcel-resume`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ chosen_fc_code: fc_code, chosen_edd: edd }),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      toast(`센터·입고일 확정 실패: ${body.detail || resp.status}`);
      if (btn) btn.disabled = false;
      return;
    }
    toast(body.preflight_status === "PASSED"
      ? "STEP3가 완료됐습니다 - 이제 승인 대기 상태입니다"
      : `처리 결과 확인이 필요합니다: ${body.automation_state}`);
  } catch (e) {
    toast(`센터·입고일 확정 요청 중 오류: ${e.message}`);
    if (btn) btn.disabled = false;
    return;
  }
  closeModal();
  route();
}

// PARCEL(BOX) Phase 1 - "PARCEL 입고 생성" 버튼/모달(2026-09-04 추가). 아직
// plan row 자체가 없는 시점의 시작점이라(승인/거절/제출/재시도/Pause①②처럼
// 기존 plan row에 붙는 액션이 아님) 카드 헤더의 독립 버튼으로 둠. 서버(POST
// /api/inbound-plans/parcel)가 check_no_active_plan_conflict()로 중복을
// 다시 한번 막아주므로, 여기 목록에서 "이미 진행 중" 표시는 사용자 편의용
// 힌트일 뿐 최종 방어선이 아님 - 그래서 서버 판단과 화면 판단이 살짝 어긋나도
// (예: 방금 다른 사람이 같은 품목으로 생성) 안전함(서버가 409로 막음).
async function openParcelCreateModal() {
  const [itemsRes, posRes, planItemsRes, plansRes] = await Promise.all([
    sb.from("purchase_order_items").select("id,po_id,product_id,qty"),
    sb.from("purchase_orders").select("id,po_no,supplier"),
    sb.from("inbound_plan_items").select("purchase_order_item_id,inbound_plan_id"),
    sb.from("inbound_plans").select("id,internal_status"),
  ]);
  const posById = {};
  (posRes.data || []).forEach(p => { posById[p.id] = p; });
  const plansById = {};
  (plansRes.data || []).forEach(p => { plansById[p.id] = p; });
  const activeItemIds = new Set(
    (planItemsRes.data || [])
      .filter(pi => !["FAILED", "CANCELLED"].includes(plansById[pi.inbound_plan_id]?.internal_status))
      .map(pi => pi.purchase_order_item_id)
  );
  const items = (itemsRes.data || []).filter(it => posById[it.po_id]);

  const options = items.map(it => {
    const po = posById[it.po_id];
    const busy = activeItemIds.has(it.id);
    return `<option value="${it.id}" data-qty="${it.qty}" ${busy ? "disabled" : ""}>
      ${esc(po.po_no)} · ${esc(prodName(it.product_id))} · 발주수량 ${fmt(it.qty)}${busy ? " (이미 입고신청 진행 중)" : ""}
    </option>`;
  }).join("");

  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>📦 PARCEL(박스/택배) 입고 생성</h3>
        <p style="font-size:13.5px;color:var(--text-sub);margin:4px 0 12px;line-height:1.7">
          쿠팡 WING에 새 PARCEL(BOX) 입고신청 초안을 만듭니다(new/v2~STEP1) - 아직 승인/제출이
          아니라 준비 단계예요. 이미 진행 중인 발주 품목은 목록에서 선택할 수 없습니다.</p>
        <label style="display:block;margin-bottom:10px">
          발주 품목
          <select id="parcel-create-po-item" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;margin-top:4px">
            <option value="">선택하세요</option>
            ${options}
          </select>
        </label>
        <label style="display:block;margin-bottom:10px">
          입고 수량
          <input type="number" id="parcel-create-qty" min="1" step="1"
                 style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:6px;margin-top:4px">
        </label>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="parcel-create-confirm" onclick="confirmParcelCreate()">입고 생성 시작</button>
        </div>
      </div>
    </div>`;

  const sel = document.getElementById("parcel-create-po-item");
  if (sel) sel.addEventListener("change", (e) => {
    const opt = e.target.selectedOptions[0];
    const qty = opt?.dataset.qty;
    const qtyInput = document.getElementById("parcel-create-qty");
    if (qty && qtyInput) qtyInput.value = qty;
  });
}

async function confirmParcelCreate() {
  const poItemId = document.getElementById("parcel-create-po-item")?.value;
  const qty = numOf(document.getElementById("parcel-create-qty")?.value);
  if (!poItemId) return toast("발주 품목을 선택해주세요");
  if (!qty || qty <= 0 || !Number.isInteger(qty)) return toast("입고 수량은 1 이상 정수로 입력해주세요");
  if (!confirm("새 PARCEL 입고신청을 생성합니다(WING new/v2). 계속할까요?")) return;

  const btn = document.getElementById("parcel-create-confirm");
  if (btn) btn.disabled = true;

  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); if (btn) btn.disabled = false; return; }

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/parcel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ purchase_order_item_id: poItemId, coupang_inbound_qty: qty }),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      toast(`PARCEL 입고 생성 실패: ${body.detail || resp.status}`);
      if (btn) btn.disabled = false;
      return;
    }
    toast(body.ok
      ? "PARCEL 입고신청이 생성됐습니다 - 다음 단계(박스 송장번호 입력)를 진행해주세요"
      : `생성은 됐지만 확인이 필요합니다: ${body.error_message || "알 수 없는 오류"}`);
  } catch (e) {
    toast(`PARCEL 입고 생성 요청 중 오류: ${e.message}`);
    if (btn) btn.disabled = false;
    return;
  }
  closeModal();
  route();
}

// PDF 저장 - automation_state=SHIPMENT_CONFIRMED 이후에만 버튼이 보임
// (rgCanAttachParcelPdf). WING PDF fetch -> Storage 업로드는 전부 서버가
// 자동화 계정 토큰으로 하고(2026-09-04 [PARCEL STORAGE OPTION B]), 여기서는
// 사람 JWT로 그 트리거만 함 - Storage/DB 자격증명은 프론트에 전혀 노출 안 됨.
async function attachParcelPdf(planId) {
  if (!confirm("이 입고신청의 WING PDF를 다운로드해서 저장합니다. 계속할까요?")) return;

  const row = event?.target?.closest("tr");
  const rowBtns = row ? row.querySelectorAll("button") : [];
  rowBtns.forEach(b => b.disabled = true);

  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); rowBtns.forEach(b => b.disabled = false); return; }

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/parcel-pdf`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}` },
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      toast(`PDF 저장 실패: ${body.detail || resp.status}`);
      rowBtns.forEach(b => b.disabled = false);
      return;
    }
    toast(body.automation_state === "PDF_ATTACHED" ? "PDF가 저장됐습니다" : `처리 결과 확인이 필요합니다: ${body.automation_state}`);
  } catch (e) {
    toast(`PDF 저장 요청 중 오류: ${e.message}`);
    rowBtns.forEach(b => b.disabled = false);
    return;
  }
  route();
}

async function viewRgInbound(preloaded, truckPrepCardPromise) {
  const [plansRes, itemsRes] = preloaded || await Promise.all([
    sb.from("inbound_plans").select("*").order("created_at", { ascending: false }),
    sb.from("inbound_plan_items").select("*"),
  ]);
  const plans = plansRes.data || [];
  const plansById = {};
  plans.forEach(p => { plansById[p.id] = p; });
  const itemsByPlan = {};
  (itemsRes.data || []).forEach(it => { (itemsByPlan[it.inbound_plan_id] ||= []).push(it); });

  // supersededIds: retry_of_plan_id로 "가리켜진" 원본 plan id 전체(서버 gate의
  // superseded_ids와 동일 의미) - 이 plan들은 이미 새 slot으로 재시도가 진행
  // 중/완료라서 "쿠팡 제출"도 "재시도 준비"도 더 이상 안 보여줘요.
  // retryByOriginId: 반대 방향(원본 -> 그 원본의 retry plan) - 실패 행에서 화면
  // 흐름(제출실패 -> 재시도 준비 -> 슬롯 선택 -> PRE-FLIGHT 진행 -> 승인대기)이
  // 끊기지 않고 이어지는 걸 보여주려고 씀.
  const supersededIds = new Set(plans.filter(x => x.retry_of_plan_id).map(x => x.retry_of_plan_id));
  const retryByOriginId = {};
  plans.forEach(x => { if (x.retry_of_plan_id) retryByOriginId[x.retry_of_plan_id] = x; });

  // 2026-09-10 [자동 재계획] 스캔/제안 API가 남긴 최신 제안(inbound_plan_events의
  // RECOVERY_CHECK · detail.replan_proposal)과, 서버의 실제 기능 상태(플래그·WING 세션)를
  // 같이 읽어요. 제안은 RLS상 로그인 사용자 전원이 읽을 수 있고, 기능 상태는
  // 서버가 돌려주는 값만 표시해요(화면이 추측하지 않음).
  const [rgProposals, rgCaps, vehicleByPlan, poById, , shipmentGroupByPlan] = await Promise.all([
    loadRgProposals(), loadRgCapabilities(), loadRgVehicleTypes(plans.map(p => p.id)),
    loadRgPurchaseOrders(plans), CoupangCenters.load(sb), loadRgShipmentGroups(plans, itemsByPlan),
  ]);
  window._rgCaps = rgCaps;
  // 2026-09-11 거절 기능 DB 적용 여부 - select("*")에 거절 컬럼이 오면 적용된 거예요.
  // 적용 전에는 승인·거절 버튼을 잠가요(예전처럼 화면이 상태를 직접 바꾸는 경로로 되돌리지 않음).
  const migrated = !plans.length || Object.prototype.hasOwnProperty.call(plans[0], "rejection_reason");
  const ctxFor = p => rgPlanCtx(p, { itemsByPlan, supersededIds, retryByOriginId, plansById, vehicleByPlan, poById, migrated, shipmentGroupByPlan });
  _rgLast = { plans, itemsByPlan, plansById, ctxFor };

  // 2026-09-13 [ERP UI 정리] 요청 1건 = 1행(다품목은 상품 칸 안에 목록) · 상태(PRE-FLIGHT/승인/WING)를 한 칸에 모음 ·
  // WING id 는 상태 칸에 작게, 전체 이력은 [상세]. 판정·버튼 조건은 InboundApproval·rgActionsHtml 그대로.
  const rows = [];
  const snap = {};
  const counts = rgNewCounts();
  plans.forEach(p => {
    const items = itemsByPlan[p.id] || [];
    const ctx = ctxFor(p);
    if (!items.length) {
      // 2026-09-11 WING 호출 전에 취소된 선점 행(품목 없음)은 보여줄 내용이 없어 목록에서 생략(DB 이력은 그대로)
      if (p.internal_status === "CANCELLED") return;
      rows.push(`<tr><td colspan="6"><b>${esc(p.supplier)}</b> — 품목 정보 없음</td></tr>`);
      return;
    }
    snap[p.id] = rgPlanSnapshot(p, items, ctx.shipmentGroup);
    const cancelled = p.internal_status === "CANCELLED";
    rgCountPlan(counts, p, ctx.loadBlock);
    // retry_of_plan_id로 연결된 원본 plan이 있으면(슬롯 없음 등으로 새로 만든 재시도 plan) 감사 추적용으로 보여줘요.
    // 2026-09-11 다품목 요청이 실패 요청을 대체한 경우는 "대체 요청"으로 표시.
    const retryOrig = p.retry_of_plan_id ? plansById[p.retry_of_plan_id] : null;
    const retryNote = p.retry_of_plan_id
      ? `<small class="erp-sub">${items.length > 1
          ? `🔁 대체 요청 · 실패 요청 ${esc(String(p.retry_of_plan_id).slice(0, 8))}${retryOrig ? `(${esc(retryOrig.inbound_date || "-")} ${esc(String(retryOrig.inbound_time || "").slice(0, 5))})` : ""}을 단일 다품목 입고로 재작성`
          : `🔄 재시도 plan${retryOrig ? ` (원본 예정: ${esc(retryOrig.inbound_date || "-")} ${esc(retryOrig.inbound_time || "")})` : ""}`} · ${rgChip(RG_PREFLIGHT_CHIP, p.preflight_status)} → ${rgChip(RG_APPROVAL_CHIP, p.approval_status)}</small>`
      : "";
    // 이 plan이 이미 대체됐으면(자신이 다른 plan의 원본) 그 후속 plan 상태를 이어서 보여줘요.
    const forwardRetry = retryByOriginId[p.id];
    const forwardNote = forwardRetry
      ? `<small class="erp-sub">→ ${(itemsByPlan[forwardRetry.id] || []).length > 1 ? "단일 다품목 입고 대체 요청 생성됨" : "새 슬롯으로 재시도 plan 생성됨"}: ${esc(forwardRetry.inbound_date || "-")} ${esc(forwardRetry.inbound_time || "")} · ${rgChip(RG_PREFLIGHT_CHIP, forwardRetry.preflight_status)} → ${rgChip(RG_APPROVAL_CHIP, forwardRetry.approval_status)}</small>`
      : "";
    const n = items.length;
    const multiNote = n > 1
      ? `<small class="rg-multi-note erp-sub">📦 승인 요청 1건 · 상품 ${n}개 · 총 ${fmt(InboundApproval.qtySum(items))}개 · ${fmt(InboundApproval.palletSum(items))}PLT</small>` : "";
    const itemList = n > 1 ? `<ul class="erp-items">${items.map(it => `<li>${esc(it.inventory_name || "-")}${it.option_name ? ` <span class="erp-sub" style="display:inline">${esc(it.option_name)}</span>` : ""}
        — <b>${fmt(it.coupang_inbound_qty)}개</b> · ${fmt(it.pallet_count)}PLT</li>`).join("")}</ul>` : "";
    const first = items[0];
    const title = n > 1 ? InboundApproval.itemsLabel(items) : (first.inventory_name || "-");
    const recoSum = items.reduce((a, it) => a + (it.recommended_qty != null ? Number(it.recommended_qty) : 0), 0);
    const hasReco = items.some(it => it.recommended_qty != null);
    const wingIds = [p.coupang_inbound_plan_id ? `초안 <code>…${esc(String(p.coupang_inbound_plan_id).slice(-6))}</code>` : "",
                     p.coupang_shipment_id ? `shipment <code>…${esc(String(p.coupang_shipment_id).slice(-6))}</code>` : ""].filter(Boolean).join(" · ");
    rows.push(`
      <tr data-rg-plan="${esc(p.id)}" class="${cancelled ? "erp-row-muted" : ""}">
        <td class="erp-sticky erp-card-head"><div class="erp-name"><b>${esc(title)}</b>
          <small>${[n === 1 ? first.option_name : "", p.supplier, ctx.poNo, `요청 ${String(p.id).slice(0, 8)}`].filter(Boolean).map(esc).join(" · ")}</small></div>
          ${itemList}${multiNote}${retryNote}${forwardNote}${ctx.shipmentGroup ? InboundApproval.shipmentGroupChipHtml(ctx.shipmentGroup) : ""}${
            ctx.poHold ? `<div>${InboundApproval.poHoldChipHtml(ctx.poHold)}</div>` : ""}</td>
        <td class="num erp-sep" data-label="최종 입고수량"><div class="erp-stack" style="align-items:flex-end"><b>${fmt(InboundApproval.qtySum(items))}개</b>
          ${hasReco ? `<span class="erp-sub">추천 ${fmt(recoSum)}개</span>` : ""}</div></td>
        <td class="num" data-label="WING 실행 PLT"><div>${fmt(InboundApproval.palletSum(items))}PLT${
          ctx.loadBlock && p.submit_status === "NOT_SUBMITTED" && !cancelled && p.approval_status !== "REJECTED"
            ? `<span class="erp-sub" title="차량 종류와 관계없이 전체 2PLT 이상만 승인·제출">🚛 적재 보완 필요</span>` : ""}</div></td>
        <td class="erp-sep" data-label="쿠팡센터 · 입고 예정"><div>${CoupangCenters.html({ id: p.destination_center_id, code: p.destination_center_raw })}
          <span class="erp-sub">${esc(p.inbound_date || "-")} ${esc(String(p.inbound_time || "").slice(0, 5))}</span>${
          rgCanPrepareReplan(p, supersededIds)
            ? `<small style="color:var(--danger,#c0392b);display:block">⚠️ 슬롯 만료(여유 2h 미만) · 미제출</small>${ctx.loadBlock ? "" : rgProposalNoteHtml(rgProposals[p.id])}` : ""}</div></td>
        <td class="erp-sep erp-status rg-approval-cell" data-label="진행 상태"><div class="erp-stack">
          <span>PRE-FLIGHT ${rgChip(RG_PREFLIGHT_CHIP, p.preflight_status)}</span>
          <span>${InboundApproval.approvalCellHtml(p, ctx)}</span>
          <span>WING ${rgSubmitStatusHtml(p)}</span>${wingIds ? `<small class="erp-sub">${wingIds}</small>` : ""}</div></td>
        <td class="rg-actions erp-actions">${rgActionsHtml(p, supersededIds, rgProposals, ctx)} ${InboundApproval.decisionHtml(p, ctx)}</td>
      </tr>`);
  });
  _rgLast.snap = snap;

  // 2026-09-08 [쿠팡입고 waterfall 소규모 개선, 사용자 명시] truckPrepCardPromise를 호출부가 미리 시작해뒀으면 그걸 기다리기만 함.
  const [truckPrepCardHtml, parcelApprovalCardHtml, reinbound] = await Promise.all([
    truckPrepCardPromise || renderTruckInboundPrepCard(),
    renderParcelApprovalCard(plans, itemsByPlan),
    loadReinboundRows(),
  ]);
  const summary = ErpUi.summaryHtml([
    { label: "승인대기", value: counts.pending, kind: counts.pending ? "pending" : "ok" },
    { label: "적재 보완 필요", value: counts.block, kind: "check", hidden: !counts.block, title: "전체 2PLT 이상만 승인·제출(차량 종류 무관)" },
    { label: "승인됨 · 미제출", value: counts.approvedOpen, kind: "awaiting", title: "제출은 [쿠팡 제출]을 따로 눌러야 해요" },
    { label: "WING 제출", value: counts.wing, kind: "ok" },
    { label: "재입고 승인 필요", value: (reinbound.rows || []).length, kind: "reinbound", hidden: !(reinbound.rows || []).length,
      onclick: "document.getElementById('reinbound-card')?.scrollIntoView({behavior:'smooth'})" },
    { label: "제출 실패", value: counts.failed, kind: "error", hidden: !counts.failed },
    { label: "거절됨", value: counts.rejected, kind: "rejected", hidden: !counts.rejected },
  ], { label: "쿠팡 입고 요청 요약" });

  return `
    <div class="card">
      <div class="card-head">
        <h2>🚀 쿠팡 로켓그로스 입고관리</h2>
        <button class="btn sm" onclick="openParcelCreateModal()">＋ 수동 택배 입고</button>
      </div>
      ${rgCapabilitiesHtml(rgCaps)}
      ${summary}
      <details class="erp-help"><summary>이 화면은 무엇을 하나요?</summary>
        쿠팡 WING 로켓그로스 자동 입고신청(PRE-FLIGHT) 진행 상태예요. 위 <b>발주서 → 입고 처리</b>(자사창고에
        실제로 도착한 수량을 직접 세어 입력하는 기능)와는 별개의 흐름입니다 — 여기는 쿠팡 시스템에 전자적으로
        입고를 신청·승인·제출하는 상태만 보여줘요. 실제 쿠팡 제출 경로도 연결돼 있으며, 서버의 최종 제출 스위치와 1PLT 적재 검증을 모두 통과한 계획만 제출할 수 있습니다.
        <b>승인</b>은 누르기 직전에 서버에서 최신 상품·수량·센터·날짜·시간·운송비를 다시 읽어 확인창에 보여주고, 화면을 연 뒤 바뀌었으면 승인하지 않아요.</details>
    </div>
    ${InboundApproval.reinboundCardHtml(reinbound.rows, { me, error: reinbound.error, refreshOnclick: "stockFlowRefresh()" })}
    ${parcelApprovalCardHtml}
    ${truckPrepCardHtml}
    <div class="card">
      <div class="card-head">
        <h2>입고신청 내역 (${plans.length}건)${me?.approver ? "" : ` <span class="erp-readonly">🔒 읽기 전용</span>`}</h2>
        <button class="btn sm secondary" onclick="exportRgInboundCSV()">CSV 내보내기</button>
      </div>
      ${migrated ? "" : `<p class="rg-migrate-note"><span class="chip waiting">DB 적용 대기</span> 승인·거절은 DB 권한 검증(마이그레이션
        <code>2026-09-11_inbound_plan_rejection.sql</code>) 적용 뒤에 열려요. 그 전에는 화면에서 상태를 바꿀 수 없습니다.</p>`}
      ${me?.approver ? "" : `<p class="rg-migrate-note">승인·거절은 승인 권한자만 할 수 있어요. 여기서는 상태와 거절 사유를 확인할 수 있습니다.</p>`}
      <div class="erp-table-wrap"><table class="erp-table erp-cards rg-plan-table">
        <thead>
          <tr class="erp-grp"><th class="erp-sticky"></th><th colspan="2" class="erp-grp-sep">수량</th><th class="erp-grp-sep">센터 · 일정</th><th class="erp-grp-sep">상태</th><th></th></tr>
          <tr><th class="erp-sticky">상품 · 요청</th><th class="num erp-sep">최종 입고수량</th><th class="num">WING 실행 PLT</th>
            <th class="erp-sep">쿠팡센터 · 입고 예정</th><th class="erp-sep">PRE-FLIGHT · 승인 · WING 제출</th><th></th></tr>
        </thead>
        <tbody>${rows.length ? rows.join("") : `<tr><td colspan="6" class="empty">입고신청 내역이 없습니다</td></tr>`}</tbody>
      </table></div>
    </div>`;
}

/* ==================== 입고 요청 승인·거절 (2026-09-11 재구성) ====================
   예전에는 화면이 inbound_plans.approval_status 를 직접 UPDATE 했어요(누구나 가능, 사유 없음).
   이제 승인·거절은 DB 함수 fn_decide_inbound_plan() 하나로만 가요 - 권한(profiles.approver),
   거절 사유 필수, WING 제출 건 거절 불가, 1PLT 단독 승인 불가, 거절 이력 기록은 DB가 판정하고,
   DB 트리거가 화면의 직접 변경을 막아요. WING 은 이 흐름 어디에서도 호출하지 않아요(취소 API 포함).
   판단 로직·HTML 은 js/inbound_approval.js, 센터명은 js/coupang_centers.js. */
let _rgLast = null;

async function loadRgVehicleTypes(planIds) {
  const out = {};
  if (!planIds.length) return out;
  try {
    const { data, error } = await sb.from("inbound_plan_events")
      .select("inbound_plan_id,created_at,vehicle_type:detail->center_selection->>vehicle_type")
      .eq("event_type", "PREFLIGHT_PASSED").in("inbound_plan_id", planIds)
      .order("created_at", { ascending: false });
    if (error) return out;
    (data || []).forEach(r => { if (!(r.inbound_plan_id in out)) out[r.inbound_plan_id] = r.vehicle_type || null; });
  } catch (e) { /* 차량 정보를 못 읽으면 1PLT 판정은 '확인 불가 = 막는 쪽'으로 가요 */ }
  return out;
}

// 2026-09-11 [사용자 확정 - 합배송] 운송 묶음(inbound_plans.shipment_group_id → inbound_shipment_groups = 트럭 1대).
// 같은 묶음의 요청들을 모아 승인 화면에 "합배송 그룹 · 포함 상품 · 총 PLT · 대표 운송비(한 번만)"로 보여줘요.
// 실패 이력(CANCELLED)·거절 요청은 묶음 구성원에서 빼요(이력 행은 그대로 둠).
async function loadRgShipmentGroups(plans, itemsByPlan) {
  const ids = [...new Set(plans.map(p => p.shipment_group_id).filter(Boolean))];
  const out = {};
  if (!ids.length) return out;
  try {
    const { data, error } = await sb.from("inbound_shipment_groups").select("*").in("id", ids);
    if (error) return out;
    (data || []).forEach(sp => {
      // 2026-09-11 제출 실패(FAILED) 요청도 구성원에서 빼요 - 운송 묶음은 실제로 갈 요청만. 묶음 상태(status)는 그대로 실어 보내요.
      const members = plans
        .filter(p => p.shipment_group_id === sp.id && !["CANCELLED", "FAILED"].includes(p.internal_status) && p.approval_status !== "REJECTED")
        .flatMap(p => (itemsByPlan[p.id] || []).map(it => ({
          planId: p.id, name: [it.inventory_name, it.option_name].filter(Boolean).join(" · ") || "-",
          qty: it.coupang_inbound_qty, plt: it.pallet_count })));
      const group = { ...sp, members };
      plans.filter(p => p.shipment_group_id === sp.id).forEach(p => { out[p.id] = group; });
    });
  } catch (e) { /* 묶음을 못 읽으면 표시만 생략 - 승인 판단(2PLT)은 요청 단위라 영향 없음 */ }
  return out;
}

// 상세·거절 창용: 요청 하나로 같은 묶음의 형제 요청까지 읽어요.
async function loadRgShipmentGroupForPlan(p) {
  if (!p || !p.shipment_group_id) return null;
  const { data: sibs } = await sb.from("inbound_plans").select("*").eq("shipment_group_id", p.shipment_group_id);
  const ids = (sibs || []).map(x => x.id);
  const { data: its } = ids.length ? await sb.from("inbound_plan_items").select("*").in("inbound_plan_id", ids) : { data: [] };
  const byPlan = {};
  (its || []).forEach(it => { (byPlan[it.inbound_plan_id] ||= []).push(it); });
  return (await loadRgShipmentGroups(sibs || [p], byPlan))[p.id] || null;
}

async function loadRgPurchaseOrders(plans) {
  const ids = [...new Set(plans.map(p => p.purchase_order_id).filter(Boolean))];
  if (!ids.length) return {};
  const [{ data }, holds] = await Promise.all([
    sb.from("purchase_orders").select("id,po_no,drafter_id").in("id", ids),
    loadPoHolds(ids),   // 2026-09-12 발주서 자동입고 보류(재입고 승인 필요) 칩
  ]);
  return Object.fromEntries((data || []).map(r => [r.id, { ...r, hold: holds[r.id] || null }]));
}

function rgPlanCtx(p, d) {
  const items = d.itemsByPlan[p.id] || [];
  const vehicleType = d.vehicleByPlan[p.id] ?? null;
  const po = d.poById[p.purchase_order_id] || {};
  return {
    me, items, vehicleType, migrated: d.migrated, supersededIds: d.supersededIds,
    loadBlock: InboundApproval.loadBlock(p, items),
    poDrafterId: po.drafter_id || null, poNo: po.po_no || null, poHold: po.hold || null,
    child: d.retryByOriginId[p.id] || null,
    original: p.resubmission_of_plan_id ? d.plansById[p.resubmission_of_plan_id] || null : null,
    shipmentGroup: rgGroupForCtx(p, (d.shipmentGroupByPlan || {})[p.id] || null),
  };
}
// 실패 이력(CANCELLED) 요청에는 사용 중인 묶음을 붙이지 않고, 무효·대체된 묶음은 이력 표시로 붙여요.
function rgGroupForCtx(p, group) {
  if (!group) return null;
  if ((group.status || "ACTIVE") !== "ACTIVE") return group;
  return p.internal_status !== "CANCELLED" ? group : null;
}

async function rgDecideRpc(planId, decision, reason = null, reasonCode = null) {
  const { data, error } = await sb.rpc("fn_decide_inbound_plan", {
    p_plan_id: planId, p_decision: decision, p_reason: reason, p_reason_code: reasonCode,
  });
  if (error) {
    const missing = error.code === "PGRST202"
      || (/fn_decide_inbound_plan/.test(error.message || "") && /not find|찾을 수 없/.test(error.message || ""));
    return { ok: false, message: missing ? "DB 적용 전이라 처리할 수 없어요 - 관리자에게 거절 기능 마이그레이션 실행을 요청하세요." : (error.message || "처리에 실패했습니다") };
  }
  return { ok: true, data };
}

// 2026-09-13 [ERP UI 정리] 승인 직전 재검증 - 화면을 그릴 때의 요청 내용(스냅샷)과 방금 서버에서 다시 읽은 값을 비교해요.
// 상품·수량·PLT·센터·날짜·시간·운송 묶음(차량·운송비)·상태가 하나라도 다르면 승인하지 않고 바뀐 내용을 보여줘요.
function rgPlanSnapshot(p, items, group) {
  const g = group && (group.status || "ACTIVE") === "ACTIVE" ? group : null;
  return {
    approval_status: p.approval_status || null, preflight_status: p.preflight_status || null,
    submit_status: p.submit_status || null, internal_status: p.internal_status || null,
    center: CoupangCenters.text({ id: p.destination_center_id, code: p.destination_center_raw }),
    date: p.inbound_date || null, time: String(p.inbound_time || "").slice(0, 5) || null,
    items: (items || []).map(it => `${it.inventory_name || "-"}${it.option_name ? ` ${it.option_name}` : ""} ${Number(it.coupang_inbound_qty || 0)}개 ${Number(it.pallet_count || 0)}PLT`).sort().join(" / "),
    freight: g ? `${g.vehicle_type || "-"} ${Number(g.vehicle_count) || 1}대 · ₩${fmt(Number(g.total_transport_cost) || 0)}` : "운송 묶음 없음",
  };
}
const RG_SNAP_LABEL = { approval_status: "승인 상태", preflight_status: "PRE-FLIGHT", submit_status: "WING 제출", internal_status: "처리 상태",
  center: "쿠팡센터", date: "입고 날짜", time: "입고 시간", items: "상품·수량·PLT", freight: "운송(차량·운송비)" };
function rgSnapshotDiff(before, now) {
  if (!before || !now) return [];
  return Object.keys(RG_SNAP_LABEL).filter(k => String(before[k] ?? "") !== String(now[k] ?? ""))
    .map(k => ({ key: k, label: RG_SNAP_LABEL[k], before: before[k] ?? "-", after: now[k] ?? "-" }));
}
function rgConfirmRows(p, ctx) {
  const items = ctx.items || [];
  const g = ctx.shipmentGroup && (ctx.shipmentGroup.status || "ACTIVE") === "ACTIVE" ? ctx.shipmentGroup : null;
  return [
    ["요청", `<code>${esc(String(p.id).slice(0, 8))}</code>${ctx.poNo ? ` · 발주서 ${esc(ctx.poNo)}` : ""}`],
    ["상품 · 수량", items.map(it => `${esc(it.inventory_name || "-")}${it.option_name ? ` <small>${esc(it.option_name)}</small>` : ""} — <b>${fmt(it.coupang_inbound_qty)}개</b> · ${fmt(it.pallet_count)}PLT`).join("<br>") || "-"],
    ["합계", `${fmt(InboundApproval.qtySum(items))}개 · 전체 ${fmt(InboundApproval.palletSum(items))}PLT${p.transport_type === "PARCEL" ? " · 택배(PARCEL)" : " · 적재 기준 통과(2PLT 이상)"}`],
    ["쿠팡센터", CoupangCenters.html({ id: p.destination_center_id, code: p.destination_center_raw })],
    ["입고 예정", `<b>${esc(p.inbound_date || "-")} ${esc(String(p.inbound_time || "").slice(0, 5))}</b>`],
    ["운송 · 운송비", g ? `${esc(g.vehicle_type || "-")} ${Number(g.vehicle_count) || 1}대 · <b>₩${fmt(Number(g.total_transport_cost) || 0)}</b> <small class="rg-muted">(운송 묶음 전체 한 번)</small>`
      : (p.transport_type === "PARCEL" ? "택배(PARCEL)" : "운송 묶음 정보 없음")],
  ];
}

async function decideRgInbound(planId, decision) {
  if (decision === "REJECTED") return openRgRejectModal(planId);
  const before = (_rgLast && _rgLast.snap && _rgLast.snap[planId]) || null;
  let fresh = null;
  return ErpUi.run({
    key: `rg-approve-${planId}`, allowed: !!me?.approver, deniedText: "승인 권한자만 승인할 수 있어요 - 읽기 전용이에요",
    precheck: async () => {
      const [{ data: p }, { data: items }, { data: kids }] = await Promise.all([
        sb.from("inbound_plans").select("*").eq("id", planId).maybeSingle(),
        sb.from("inbound_plan_items").select("*").eq("inbound_plan_id", planId),
        sb.from("inbound_plans").select("id").eq("retry_of_plan_id", planId).limit(1),
      ]);
      if (!p) return { ok: false, message: "입고 요청을 찾을 수 없어요" };
      await CoupangCenters.load(sb);
      const ctx = { me, items: items || [], supersededIds: new Set(kids && kids.length ? [planId] : []),
                    migrated: Object.prototype.hasOwnProperty.call(p, "rejection_reason") };
      ctx.shipmentGroup = rgGroupForCtx(p, await loadRgShipmentGroupForPlan(p));
      ctx.loadBlock = InboundApproval.loadBlock(p, ctx.items);
      if (p.purchase_order_id) {
        const { data: po } = await sb.from("purchase_orders").select("po_no").eq("id", p.purchase_order_id).maybeSingle();
        ctx.poNo = po?.po_no || null;
      }
      if (!InboundApproval.canApprove(p, ctx) || ctx.loadBlock) {
        return { ok: false, title: "승인하지 않았어요 - 지금 승인할 수 있는 상태가 아니에요",
                 message: ctx.loadBlock ? ctx.loadBlock.label : (InboundApproval.wingSubmittedLabel(p) || "이미 처리됐거나 대체된 요청이에요") };
      }
      const diffs = rgSnapshotDiff(before, rgPlanSnapshot(p, ctx.items, ctx.shipmentGroup));
      if (diffs.length) {
        return { ok: false, title: "승인하지 않았어요 - 화면을 연 뒤 내용이 바뀌었어요",
                 rows: diffs.map(d => [d.label, `${esc(d.before)} → <b>${esc(d.after)}</b>`]),
                 message: "바뀐 내용을 확인한 뒤 다시 승인해 주세요. 화면을 새로 읽었어요." };
      }
      fresh = { p, ctx };
      return { ok: true };
    },
    confirm: () => ({ title: "입고 요청 승인", actionLabel: "승인", rows: rgConfirmRows(fresh.p, fresh.ctx),
      notes: ["방금 서버에서 다시 읽은 최신 상품·수량·센터·날짜·시간·운송비예요.",
              "승인만으로 쿠팡(WING)에 제출되지 않아요. 제출은 [쿠팡 제출]을 따로 눌러야 해요."] }),
    exec: async () => { const r = await rgDecideRpc(planId, "APPROVED"); return r.ok ? { ok: true } : { ok: false, message: r.message }; },
    successText: "입고 요청을 승인했습니다",
    refresh: () => route(),
  });
}

// PARCEL 승인 카드도 같은 DB 함수로 가요(PARCEL 조건 automation_state=PENDING_HUMAN_APPROVAL 은 DB가 확인).
async function decideParcelApproval(planId, decision) {
  if (decision === "REJECTED") return openRgRejectModal(planId);
  return decideRgInbound(planId, "APPROVED");
}

async function openRgRejectModal(planId) {
  if (!me?.approver) return toast("승인 권한자만 거절할 수 있어요");
  const [{ data: p }, { data: items }, vehicles] = await Promise.all([
    sb.from("inbound_plans").select("*").eq("id", planId).maybeSingle(),
    sb.from("inbound_plan_items").select("*").eq("inbound_plan_id", planId),
    loadRgVehicleTypes([planId]),
  ]);
  if (!p) return toast("입고 요청을 찾을 수 없어요");
  const { data: kids } = await sb.from("inbound_plans").select("id").eq("retry_of_plan_id", planId).limit(1);
  const ctx = { me, supersededIds: new Set(kids && kids.length ? [planId] : []), items: items || [],
                vehicleType: vehicles[planId] ?? null, shipmentGroup: await loadRgShipmentGroupForPlan(p) };
  ctx.loadBlock = InboundApproval.loadBlock(p, ctx.items);
  if (!InboundApproval.canReject(p, ctx)) {
    const wing = InboundApproval.wingSubmittedLabel(p);
    toast(wing || "지금 거절할 수 있는 상태가 아니에요(이미 처리됐거나 대체된 요청)");
    return route();
  }
  const it = ctx.items[0] || {};
  const reason = InboundApproval.defaultRejectReason(ctx);
  const code = InboundApproval.defaultRejectCode(ctx);
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>입고 요청 거절</h3>
        <p class="rg-modal-sub"><b>${esc(ctx.items.length > 1 ? InboundApproval.itemsLabel(ctx.items) : (it.inventory_name || "-"))}</b> · ${fmt(InboundApproval.qtySum(ctx.items))}개 · ${InboundApproval.palletSum(ctx.items)}PLT
          · ${CoupangCenters.html({ id: p.destination_center_id, code: p.destination_center_raw })}
          · ${esc(p.inbound_date || "-")} ${esc(String(p.inbound_time || "").slice(0, 5))}
          ${p.approval_status === "APPROVED" ? `<br><span class="chip approved">승인됨 · WING 미제출</span> 승인된 요청도 제출 전이면 거절할 수 있어요.` : ""}</p>
        <label class="rg-reason-label">거절 사유 <span class="req">필수</span>
          <textarea id="rg-reject-reason" rows="3" maxlength="500" placeholder="예) 재고 충분 · 입고 수량 재검토 필요">${esc(reason)}</textarea>
        </label>
        <input type="hidden" id="rg-reject-code" value="${esc(code || "")}">
        <ul class="rg-modal-notes">
          <li>거절하면 되돌릴 수 없어요. 수정이 필요하면 거절 뒤 <b>[수정 후 재요청]</b>으로 새 승인 요청을 만들어요.</li>
          <li>거절된 요청은 승인 대기 건수, WING 제출·재제출, 자동 재계획에서 빠져요.</li>
          ${p.coupang_inbound_plan_id ? `<li>WING 초안(미제출)은 WING에 그대로 남아요. 취소 API가 확인되지 않아 자동 취소하지 않습니다.</li>` : ""}
        </ul>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn danger" id="rg-reject-confirm" onclick="confirmRgReject('${esc(planId)}')">거절 확정</button>
        </div>
      </div>
    </div>`;
}

let _rgRejectBusy = false;
async function confirmRgReject(planId) {
  if (_rgRejectBusy) return;   // 2026-09-13 중복 클릭 방지
  const reason = (document.getElementById("rg-reject-reason")?.value || "").trim();
  if (reason.length < 2) return toast("거절 사유를 입력해 주세요(2자 이상)");
  const codeEl = document.getElementById("rg-reject-code");
  // 기본 사유(적재 기준)를 사람이 다른 문구로 바꿨으면 사유 코드는 붙이지 않아요(문구와 코드가 어긋나지 않게).
  const code = codeEl?.value && reason === InboundApproval.LOAD_LABELS[codeEl.value] ? codeEl.value : null;
  const btn = document.getElementById("rg-reject-confirm");
  if (btn) { btn.disabled = true; btn.textContent = "처리 중…"; }
  _rgRejectBusy = true;
  let res;
  try { res = await rgDecideRpc(planId, "REJECTED", reason, code); } finally { _rgRejectBusy = false; }
  if (!res.ok) {
    toast(`거절하지 못했습니다: ${res.message} - 서버 상태를 다시 읽었어요`);
    if (btn) { btn.disabled = false; btn.textContent = "거절 확정"; }
    route();   // 실패하면 화면만 성공처럼 두지 않고 서버 상태로 다시 그려요(창은 그대로)
    return;
  }
  toast("입고 요청을 거절했습니다 - 승인 대기와 WING 제출 대상에서 빠졌어요");
  closeModal();
  route();
}

async function openRgPlanDetail(planId) {
  const [{ data: p }, { data: items }, { data: events }, vehicles, { data: kids }] = await Promise.all([
    sb.from("inbound_plans").select("*").eq("id", planId).maybeSingle(),
    sb.from("inbound_plan_items").select("*").eq("inbound_plan_id", planId),
    sb.from("inbound_plan_events").select("event_type,detail,created_at").eq("inbound_plan_id", planId).order("created_at"),
    loadRgVehicleTypes([planId]),
    sb.from("inbound_plans").select("id,approval_status,preflight_status").eq("retry_of_plan_id", planId).limit(1),
  ]);
  if (!p) return toast("입고 요청을 찾을 수 없어요");
  await CoupangCenters.load(sb);
  const [po, poHold, original] = await Promise.all([
    p.purchase_order_id ? sb.from("purchase_orders").select("po_no,drafter_id").eq("id", p.purchase_order_id).maybeSingle().then(r => r.data) : null,
    p.purchase_order_id ? loadPoHolds([p.purchase_order_id]).then(h => h[p.purchase_order_id] || null) : null,
    p.resubmission_of_plan_id ? sb.from("inbound_plans").select("id,approval_status,rejection_reason").eq("id", p.resubmission_of_plan_id).maybeSingle().then(r => r.data) : null,
  ]);
  const child = (kids || [])[0] || null;
  const ctx = {
    me, items: items || [], events: events || [], vehicleType: vehicles[planId] ?? null,
    supersededIds: new Set(child ? [planId] : []), child, original,
    poNo: po?.po_no || null, poDrafterId: po?.drafter_id || null, poHold,
    migrated: Object.prototype.hasOwnProperty.call(p, "rejection_reason"),
    shipmentGroup: rgGroupForCtx(p, await loadRgShipmentGroupForPlan(p)),
  };
  ctx.loadBlock = InboundApproval.loadBlock(p, ctx.items);
  const actions = InboundApproval.decisionHtml(p, ctx).replace(/<button class="btn sm secondary" onclick="openRgPlanDetail\([^)]*\)">상세<\/button>/, "");
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal rg-detail-modal">
        <h3>입고 요청 상세</h3>
        ${InboundApproval.detailHtml(p, ctx)}
        <div class="modal-actions">
          <span class="rg-detail-actions">${actions}</span>
          <button class="btn secondary" onclick="closeModal()">닫기</button>
        </div>
      </div>
    </div>`;
}

// 거절 → 수정 후 재요청: 원본은 그대로 두고 새 승인 요청(PRE-FLIGHT 다시)을 만들어요.
let _rgResubmitSlot = null;
async function openRgResubmitModal(planId) {
  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); return; }
  const { data: items } = await sb.from("inbound_plan_items").select("coupang_inbound_qty,pallet_count,inventory_name").eq("inbound_plan_id", planId);
  const it = (items || [])[0] || {};
  _rgResubmitSlot = null;
  _rgRetrySelectedSlot = null;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>✏️ 수정 후 재요청</h3>
        <p class="rg-modal-sub">거절된 요청은 그대로 두고, 고친 내용으로 <b>새 승인 요청</b>을 만들어요(원본과 연결돼 이력이 남아요).
          새 요청은 PRE-FLIGHT를 다시 거치고 <b>다시 승인</b>받아야 제출할 수 있어요. 여기서 쿠팡에 제출되지 않습니다.</p>
        <label class="rg-reason-label">입고 수량 <small>(기존 ${fmt(it.coupang_inbound_qty)}개 · ${fmt(it.pallet_count)}PLT, 발주 승인 수량 이하)</small>
          <input type="number" id="rg-resubmit-qty" min="1" step="1" value="${esc(it.coupang_inbound_qty ?? "")}">
        </label>
        <div id="rg-retry-slots" style="font-size:13.5px;color:var(--text-sub)">입고 가능 슬롯 조회 중...</div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="rg-retry-confirm" disabled onclick="confirmRgResubmit('${esc(planId)}')">새 승인 요청 만들기</button>
        </div>
      </div>
    </div>`;
  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/resubmit-slots`, { headers: { Authorization: `Bearer ${jwt}` } });
    const body = await resp.json().catch(() => ({}));
    const box = document.getElementById("rg-retry-slots");
    if (!box) return;
    if (!resp.ok) {
      box.innerHTML = `<span class="chip rejected">진행 불가</span> ${esc(body.detail || String(resp.status))}`;
      return;
    }
    renderRgRetrySlots(body);
    rgApplyPreflightGateToModal();
  } catch (e) {
    const box = document.getElementById("rg-retry-slots");
    if (box) box.innerHTML = `<span class="chip rejected">조회 오류</span> ${esc(e.message)}`;
  }
}

async function confirmRgResubmit(planId) {
  const slot = _rgRetrySelectedSlot;
  if (!slot) return;
  const qty = numOf(document.getElementById("rg-resubmit-qty")?.value);
  if (!qty || qty <= 0 || !Number.isInteger(qty)) return toast("입고 수량은 1 이상 정수로 입력해 주세요");
  const timeLabel = `${slot.booking_time.slice(0, 2)}:${slot.booking_time.slice(2, 4)}`;
  if (!confirm(`새 승인 요청을 만듭니다: ${slot.edd} ${timeLabel} · ${fmt(qty)}개\n\n· 거절된 원본은 그대로 남아요\n· 새 요청은 다시 승인해야 제출됩니다\n\n계속할까요?`)) return;
  const btn = document.getElementById("rg-retry-confirm");
  if (btn) btn.disabled = true;
  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) { toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요"); if (btn) btn.disabled = false; return; }
  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/resubmit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ edd: slot.edd, booking_time: slot.booking_time, coupang_inbound_qty: qty }),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      toast(`재요청을 만들지 못했습니다: ${body.detail || resp.status}`);
      if (btn) btn.disabled = false;
      return;
    }
    toast(body.preflight_status === "PASSED"
      ? "새 승인 요청이 만들어졌어요 - 승인 대기 상태입니다"
      : `새 요청이 만들어졌지만 PRE-FLIGHT 확인이 필요해요: ${body.preflight_status}`);
  } catch (e) {
    toast(`재요청 중 오류: ${e.message}`);
    if (btn) btn.disabled = false;
    return;
  }
  closeModal();
  route();
}

// 입고신청 내역 CSV - 화면과 같은 센터명(CoupangCenters)·같은 판정(InboundApproval)을 그대로 써요.
function exportRgInboundCSV() {
  if (!_rgLast) return toast("입고신청 내역을 먼저 불러와 주세요");
  const csv = InboundApproval.toCsv(InboundApproval.csvRows(_rgLast.plans, _rgLast.ctxFor));
  downloadFile(csv, `리버스_쿠팡입고신청_${today()}.csv`, "text/csv");
}

/* 2026-09-07 [PARCEL 승인센터 연결] submitRgInbound()와 동일한 엔드포인트
   (/api/inbound-plans/{plan_id}/submit)를 그대로 호출해요 - 서버가 이미
   transport_type으로 TRUCK/PARCEL을 분기해서 PARCEL이면 erp_parcel_bridge.
   submit_parcel_plan()으로 보내요(WING_INBOUND_SUBMIT_ENABLED AND
   WING_PARCEL_SUBMIT_ENABLED 둘 다 true여야만 실제로 나감 - 하나라도 꺼져
   있으면 서버가 409로 fail-closed 거부, 이 버튼 자체는 비활성화하지 않고
   서버 gate에 맡김). 승인 버튼(decideParcelApproval)과 완전히 분리된 별도
   액션이라 승인만 눌러서는 절대 WING 제출이 나가지 않아요. */
async function submitParcelPlan(planId) {
  if (!confirm("쿠팡(WING)에 실제로 PARCEL 입고신청을 제출합니다.\n제출 후에는 취소할 수 없습니다. 계속할까요?")) return;

  const row = event?.target?.closest("tr");
  const rowBtns = row ? row.querySelectorAll("button") : [];
  rowBtns.forEach(b => b.disabled = true);

  const { data: fresh, error: e0 } = await sb.from("inbound_plans").select("*").eq("id", planId).maybeSingle();
  if (e0 || !fresh || !rgCanSubmitParcel(fresh)) {
    toast("이미 처리됐거나 제출 가능한 상태가 아닙니다");
    return route();
  }

  const { data: { session } } = await sb.auth.getSession();
  const jwt = session?.access_token;
  if (!jwt) {
    toast("로그인 세션이 만료됐습니다. 다시 로그인해주세요");
    rowBtns.forEach(b => b.disabled = false);
    return;
  }

  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/inbound-plans/${planId}/submit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}` },
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      // WING_PARCEL_SUBMIT_ENABLED=false면 서버가 여기서 409로 막아요(fail-closed).
      toast(`제출 실패: ${body.detail || resp.status}`);
      rowBtns.forEach(b => b.disabled = false);
      return route();
    }
    toast(body.ok ? "PARCEL 쿠팡 제출이 완료됐습니다" : `제출 결과 확인 필요: ${body.internal_status}`);
  } catch (e) {
    await reportSubmitTransportFailure(planId, e, "PARCEL 쿠팡 제출");
    rowBtns.forEach(b => b.disabled = false);
    return;
  }
  route();
}

/* ---------- 동기화 상태 · 누락 매출 ----------
   2026-09-10 [사용자 명시: "미매핑 매출을 조용히 건너뛰지 말고 누락 내역을 표시",
   "수집 실패를 '데이터 0건'으로 보여주지 마"]

   실제로 있었던 일: product_channel_mapping에 없는 상품의 매출은 sales에 안 들어가고
   로그로만 남아서(정책상 맞는 동작 - 추측 매칭 금지) 화면 어디에도 안 보였어요.
   실측 2026-09-01~09-09: 7개 vendor_item_id / 21건 / 369,120원이 그렇게 빠졌습니다.

   데이터 출처(둘 다 백엔드가 기록, 여기서는 읽기만):
     sales_sync_unmatched : 건너뛴 판매건(migrations/20260910a)
     sync_job_status      : 잡별 마지막 성공/실패(migrations/20260910b) */
function syncAgeText(iso) {
  if (!iso) return null;
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000);
  if (h >= 24) return `${Math.floor(h / 24)}일 전`;
  if (h >= 1) return `${h}시간 전`;
  return `${Math.max(m, 0)}분 전`;
}

async function renderSyncHealthCard() {
  const [unRes, stRes] = await Promise.all([
    sb.from("sales_sync_unmatched").select("amount,vendor_item_id").is("resolved_at", null),
    sb.from("sync_job_status").select("*"),
  ]);

  // 두 테이블 모두 못 읽으면(마이그레이션 미적용 등) 카드를 억지로 그리지 않아요.
  // "문제 없음"으로 보이게 만드는 게 제일 위험하니까요.
  if (unRes.error && stRes.error) return "";

  const un = unRes.data || [];
  const totalAmt = un.reduce((s, r) => s + Number(r.amount || 0), 0);
  const vids = new Set(un.map(r => r.vendor_item_id)).size;
  const jobs = stRes.data || [];
  const byName = Object.fromEntries(jobs.map(j => [j.job_name, j]));

  const jobLine = (key, label) => {
    const j = byName[key];
    if (!j) return `<div style="font-size:12.5px;color:var(--text-sub)">${label}: 기록 없음</div>`;
    const failing = (j.consecutive_failures || 0) > 0;
    const relogin = j.error_kind === "RELOGIN_REQUIRED";
    const succ = j.last_success_at
      ? `${new Date(j.last_success_at).toLocaleString("ko-KR")} (${syncAgeText(j.last_success_at)})` : "기록 없음";
    return `<div style="font-size:12.5px;margin-top:2px">
      ${failing ? (relogin ? "🔴" : "🟠") : "🟢"} <b>${label}</b>
      <span style="color:var(--text-sub)">마지막 성공: ${esc(succ)}</span>
      ${failing ? `<span style="color:var(--red)"> · 연속 실패 ${j.consecutive_failures}회${relogin ? " · WING 재로그인 필요" : ""}</span>` : ""}
    </div>`;
  };

  const hasProblem = un.length > 0 || jobs.some(j => (j.consecutive_failures || 0) > 0);
  const border = hasProblem ? "var(--red)" : "var(--green)";

  return `
    <div class="card" style="border-left:4px solid ${border};margin-bottom:14px">
      <div class="card-head"><h2 style="font-size:15px">자동 수집 상태</h2>
        ${un.length ? `<button class="btn sm secondary" onclick="location.hash='#/unmatched'">누락 매출 보기</button>` : ""}</div>
      ${un.length ? `
        <div style="font-size:13.5px;margin-bottom:6px">
          ⚠️ 매핑이 없어 ERP에 반영되지 않은 매출 <b style="color:var(--red)">${un.length}건</b>
          · <b>₩${fmt(totalAmt)}</b> · 상품 ${vids}종
          <div style="font-size:12px;color:var(--text-sub);margin-top:2px">
            product_channel_mapping에 없는 상품이라 건너뛴 건이에요. 매핑을 등록하면 다음 동기화에서 자동 반영됩니다.
          </div>
        </div>` : `<div style="font-size:13px;margin-bottom:6px">✅ 매핑 누락으로 빠진 매출 없음</div>`}
      ${unRes.error ? `<div style="font-size:12px;color:var(--text-sub)">※ 누락 내역 테이블을 읽지 못했어요(20260910a 미적용 가능) - 누락이 없다는 뜻은 아닙니다.</div>` : ""}
      ${jobLine("erp_sales_sync", "매출 동기화")}
      ${jobLine("review_sheet_collect", "리뷰 VOC 수집")}
      ${jobLine("erp_review_sheet_sync", "리뷰 ERP 반영")}
      ${stRes.error ? `<div style="font-size:12px;color:var(--text-sub);margin-top:4px">※ 동기화 상태 테이블을 읽지 못했어요(20260910b 미적용 가능).</div>` : ""}
    </div>`;
}

// 2026-09-11 [사용자 지시: "미매핑 상품이 총계에서 빠지면 안 된다"] 이 목록은 *주문 원장
// (sales)* 에 매핑이 없어 빠진 판매건이에요(재고·원가 계산용). 로켓그로스 매출 총계는
// 쿠팡 판매통계 순매출(sales_daily_statistics)이라 미매핑 옵션까지 이미 포함돼 있어서,
// 여기 금액을 총계에 다시 더하거나 빼면 안 됩니다. 로켓그로스가 아닌 채널은 총계가
// 주문 원장이라 실제로 빠져 있으므로 따로 표시해요.
const UNMATCHED_BASIS_NOTE = `<div style="background:#f5f7fb;border:1px solid var(--line);border-radius:9px;padding:10px 12px;margin-bottom:12px;font-size:12.5px;line-height:1.6">
  여기는 <b>주문 원장</b>(재고·원가 계산용)에 상품 매핑이 없어 들어가지 못한 판매건입니다.
  <b>로켓그로스 매출 총계</b>는 쿠팡 판매통계 순매출 기준이라 미매핑 옵션도 <b>이미 포함</b>돼 있어요 —
  아래 금액을 총계에 다시 더하거나 빼지 마세요. 매핑을 등록하면 다음 동기화에서 원장에 반영되고 '해결됨'으로 바뀝니다.</div>`;

async function viewUnmatchedSales() {
  const { data, error } = await sb.from("sales_sync_unmatched")
    .select("*").order("sale_date", { ascending: false }).limit(500);
  if (error) {
    const missing = /PGRST205|Could not find the table|does not exist/i.test(error.message || "");
    if (missing) {
      return `<div class="card">${UNMATCHED_BASIS_NOTE}
        <p style="font-size:13.5px;margin:0 0 6px"><b>누락 내역 기록이 아직 운영 DB에 준비되지 않았어요.</b></p>
        <p style="font-size:12.5px;color:var(--text-sub);margin:0">
          마이그레이션 <code>20260910a_sales_sync_unmatched</code> 적용 전이라 목록을 보여줄 수 없습니다.
          누락이 없다는 뜻이 아니며, 매출 총계에는 영향이 없습니다.</p></div>`;
    }
    return `<div class="card"><p style="color:var(--red)">누락 내역을 불러오지 못했습니다: ${esc(error.message)}</p>
      <p style="font-size:12.5px;color:var(--text-sub)">누락이 없다는 뜻은 아닙니다. 잠시 후 다시 열어 주세요.</p></div>`;
  }
  const rows = data || [];
  const open = rows.filter(r => !r.resolved_at);
  // 동기화 초기 기록은 내부 코드(rocket_growth)일 수 있어 둘 다 로켓그로스로 봐요.
  const isRgRow = r => [RG_CHANNEL_NAME, "rocket_growth"].includes(r.channel || "");
  const openNonRg = open.filter(r => !isRgRow(r));
  const resolved = rows.filter(r => r.resolved_at);
  const byVid = {};
  open.forEach(r => {
    byVid[r.vendor_item_id] = byVid[r.vendor_item_id] || { n: 0, amt: 0, dates: [] };
    byVid[r.vendor_item_id].n++;
    byVid[r.vendor_item_id].amt += Number(r.amount || 0);
    byVid[r.vendor_item_id].dates.push(r.sale_date);
  });

  return `
    ${UNMATCHED_BASIS_NOTE}
    ${openNonRg.length ? `<div role="alert" style="background:#fff4e6;border:1px solid #ffa94d;border-radius:9px;padding:10px 12px;margin-bottom:12px;font-size:12.5px">
      로켓그로스가 아닌 채널의 미해결 누락 <b>${openNonRg.length}건 · ₩${fmt(openNonRg.reduce((s, r) => s + Number(r.amount || 0), 0))}</b>은
      주문 원장 기준 총계에서 빠져 있어요. 매핑을 등록해 주세요.</div>` : ""}
    <div class="grid-stats">
      <div class="stat"><div class="stat-label">미해결 누락</div>
        <div class="stat-value ${open.length ? "red" : ""}">${open.length}건</div></div>
      <div class="stat"><div class="stat-label">주문 원장 누락 금액</div>
        <div class="stat-value amber">₩${fmt(open.reduce((s, r) => s + Number(r.amount || 0), 0))}</div>
        <div style="font-size:11.5px;color:var(--text-sub)">로켓그로스분은 매출 총계에 포함됨</div></div>
      <div class="stat"><div class="stat-label">해당 상품</div>
        <div class="stat-value">${Object.keys(byVid).length}종</div></div>
      <div class="stat"><div class="stat-label">해결됨</div>
        <div class="stat-value">${resolved.length}건</div></div>
    </div>
    <div class="card">
      <div class="card-head"><h2>상품별 누락 (미해결)</h2>
        <span style="font-size:12px;color:var(--text-sub)">매핑 등록 시 다음 동기화에서 자동 반영</span></div>
      ${Object.keys(byVid).length ? `<div class="table-wrap rtable"><table>
        <thead><tr><th>vendor_item_id</th><th class="num">건수</th><th class="num">금액</th><th>날짜</th></tr></thead>
        <tbody>${Object.entries(byVid).sort((a, b) => b[1].n - a[1].n).map(([vid, v]) => `
          <tr><td class="rt-title"><b>${esc(vid)}</b></td>
            <td class="num" data-label="건수">${v.n}</td>
            <td class="num" data-label="금액">₩${fmt(v.amt)}</td>
            <td data-label="날짜"><small>${esc([...new Set(v.dates)].sort().join(", "))}</small></td></tr>`).join("")}
        </tbody></table></div>` : `<p class="empty">미해결 누락이 없습니다.</p>`}
    </div>
    <div class="card">
      <div class="card-head"><h2>전체 내역</h2></div>
      <div class="table-wrap rtable"><table>
        <thead><tr><th>판매일</th><th>주문/라인 키</th><th class="num">금액</th><th>상태</th><th>사유</th></tr></thead>
        <tbody>${rows.length ? rows.map(r => `
          <tr>
            <td data-label="판매일">${esc(r.sale_date)}</td>
            <td class="rt-title"><small>${esc(r.external_key)}</small></td>
            <td class="num" data-label="금액">₩${fmt(Number(r.amount || 0))}</td>
            <td data-label="상태">${r.resolved_at
              ? `<span class="chip approved">해결됨</span>`
              : `<span class="chip waiting">미해결</span>`}</td>
            <td data-label="사유"><small style="color:var(--text-sub)">${esc(r.reason || "")}</small></td>
          </tr>`).join("") : `<tr><td colspan="5" class="empty">내역이 없습니다</td></tr>`}
        </tbody></table></div>
    </div>`;
}

/* ---------- 리뷰 · 고객문의(VOC) ----------
   2026-09-09 [리뷰/Q&A 화면 연동, 사용자 요청]
   데이터 출처(새로 만든 수집 경로 없음 - 기존 파이프라인 결과를 읽기만 함):
     리뷰: review_pipeline.py(WING 수집) -> 구글시트 REVIEWS
           -> erp_cs_review_sync.py -> Supabase coupang_reviews
     문의: coupang_client.get_inquiries() -> erp_cs_review_sync.py -> Supabase coupang_cs
   다른 화면들과 동일하게 sb(Supabase)를 직접 읽어요(백엔드 새 endpoint 없음).

   *** 표시 원칙(백엔드 coupang_review_analysis.py와 동일하게 맞춤) ***
   본문이 없는 리뷰(별점만 남긴 리뷰)를 '중립'으로 세지 않고 "본문없음"으로 따로
   집계해요. 실측상 쿠팡 리뷰의 약 80%가 본문 없는 별점 리뷰라, 이걸 섞으면
   감성 분포가 실제와 전혀 달라져요. */
const VOC_POSITIVE_WORDS = ["좋아요", "좋습니다", "만족", "튼튼", "가볍", "편해", "편리", "저렴",
  "잘받았", "재구매", "추천", "예뻐", "예쁘", "깔끔", "맘에", "마음에", "완벽"];
const VOC_NEGATIVE_WORDS = ["별로", "불량", "파손", "깨져", "고장", "냄새", "약해", "얇아", "실망",
  "환불", "반품", "느려", "늦게", "찌그", "흠집", "아쉬", "불편", "하자"];

function vocSentiment(content) {
  const text = (content || "").trim();
  if (!text) return { key: "none", label: "본문없음", chip: "waiting", pos: [], neg: [] };
  const pos = VOC_POSITIVE_WORDS.filter(w => text.includes(w));
  const neg = VOC_NEGATIVE_WORDS.filter(w => text.includes(w));
  if (pos.length && neg.length) return { key: "mixed", label: "혼합", chip: "progress", pos, neg };
  if (pos.length) return { key: "positive", label: "긍정", chip: "approved", pos, neg: [] };
  if (neg.length) return { key: "negative", label: "부정", chip: "rejected", pos: [], neg };
  return { key: "unscored", label: "판단보류", chip: "waiting", pos: [], neg: [] };
}

const VOC_TABS = [["reviews", "⭐ 리뷰"], ["inquiries", "💬 고객문의"]];

// 2026-09-10 [사용자 명시: "수집 실패를 '데이터 0건'으로 보여주지 마"]
// 실제로 있었던 일: GCP의 WING 세션이 만료돼 수집이 30분마다 401로 실패하는 동안
// 이 화면은 그냥 "0건"만 보여줬어요. 그래서 수집 잡의 마지막 성공/실패를
// sync_job_status에서 읽어 화면 맨 위에 상태 배너로 띄웁니다.
function vocAgeText(iso) {
  if (!iso) return null;
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000);
  if (h >= 24) return `${Math.floor(h / 24)}일 전`;
  if (h >= 1) return `${h}시간 전`;
  return `${Math.max(m, 0)}분 전`;
}

async function renderVocStatusBanner() {
  let st = null, erp = null, unavailable = false;
  try {
    const [sourceRes, erpRes] = await Promise.all([
      sb.from("sync_job_status").select("*").eq("job_name", "review_sheet_collect").maybeSingle(),
      sb.from("sync_job_status").select("*").eq("job_name", "erp_review_sheet_sync").maybeSingle(),
    ]);
    if (sourceRes.error || erpRes.error) unavailable = true;
    else { st = sourceRes.data; erp = erpRes.data; }
  } catch (_) { unavailable = true; }

  // 상태 테이블 자체를 못 읽는 경우: 상태를 '정상'으로 단정하지 않고 모른다고 표시.
  if (unavailable) {
    return `<div class="card" style="border-left:4px solid var(--text-sub);padding:10px 14px;margin-bottom:12px">
      <b style="font-size:13px">수집 상태를 확인할 수 없습니다</b>
      <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px">
        sync_job_status를 읽지 못했어요(테이블 미적용 또는 권한). 아래 목록이 최신인지 보장할 수 없습니다.
      </div></div>`;
  }
  if (!st) {
    return `<div class="card" style="border-left:4px solid var(--text-sub);padding:10px 14px;margin-bottom:12px">
      <b style="font-size:13px">아직 수집 기록이 없습니다</b>
      <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px">
        자동수집이 한 번도 성공/실패를 기록하지 않았어요.
      </div></div>`;
  }

  const failing = (st.consecutive_failures || 0) > 0;
  const relogin = st.error_kind === "RELOGIN_REQUIRED";
  const successAge = vocAgeText(st.last_success_at);
  const attemptAge = vocAgeText(st.last_attempt_at);

  const erpFailing = erp && (erp.consecutive_failures || 0) > 0;
  const erpBehind = !erp?.last_success_at || !st.last_success_at ||
    new Date(erp.last_success_at).getTime() < new Date(st.last_success_at).getTime();
  if (!failing && (erpFailing || erpBehind)) {
    return `<div class="card" style="border-left:4px solid var(--amber, #d98324);padding:10px 14px;margin-bottom:12px">
      <b style="font-size:13px">⚠️ 리뷰는 수집됐지만 ERP 반영을 확인해야 합니다</b>
      <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px">
        구글시트 수집: ${st.last_success_at ? esc(new Date(st.last_success_at).toLocaleString("ko-KR")) : "기록 없음"}<br>
        ERP 반영: ${erp?.last_success_at ? esc(new Date(erp.last_success_at).toLocaleString("ko-KR")) : "기록 없음"}
        ${erpFailing ? `· 재시도 중 (${erp.consecutive_failures}회 실패)` : ""}
      </div>
      <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px">아래 목록은 ERP에 마지막으로 반영된 리뷰입니다.</div>
    </div>`;
  }

  if (!failing) {
    return `<div class="card" style="border-left:4px solid var(--green);padding:10px 14px;margin-bottom:12px">
      <b style="font-size:13px">✅ 리뷰 수집·ERP 반영 정상</b>
      <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px">
        구글시트 수집: ${st.last_success_at ? `${esc(new Date(st.last_success_at).toLocaleString("ko-KR"))} (${successAge})` : "기록 없음"}<br>
        ERP 반영: ${erp?.last_success_at ? esc(new Date(erp.last_success_at).toLocaleString("ko-KR")) : "기록 없음"}
      </div></div>`;
  }

  const color = relogin ? "var(--red)" : "var(--amber, #d98324)";
  const title = relogin ? "⚠️ WING 재로그인이 필요합니다" : "⚠️ 자동수집이 실패하고 있습니다";
  const action = relogin
    ? `<div style="font-size:12.5px;margin-top:6px">
         쿠팡 WING 세션이 만료돼 수집이 멈췄어요. 재로그인 후 서버에 세션을 반영해야 다시 수집됩니다.
       </div>`
    : "";
  return `<div class="card" style="border-left:4px solid ${color};padding:10px 14px;margin-bottom:12px">
    <b style="font-size:13px;color:${color}">${title}</b>
    <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px">
      마지막 성공: ${st.last_success_at ? `${esc(new Date(st.last_success_at).toLocaleString("ko-KR"))} (${successAge})` : "기록 없음"}<br>
      마지막 시도: ${st.last_attempt_at ? `${esc(new Date(st.last_attempt_at).toLocaleString("ko-KR"))} (${attemptAge})` : "-"}
      · 연속 실패 <b>${st.consecutive_failures}</b>회
    </div>
    ${action}
    ${st.last_error ? `<div style="font-size:11.5px;color:var(--text-sub);margin-top:6px;word-break:break-all">${esc(String(st.last_error).slice(0, 200))}</div>` : ""}
    <div style="font-size:12.5px;color:${color};margin-top:6px">
      아래 목록은 <b>마지막 성공 시점의 데이터</b>예요. 그 이후 리뷰·문의는 반영되지 않았습니다.
    </div>
  </div>`;
}

async function viewVoc(tab) {
  tab = VOC_TABS.some(t => t[0] === tab) ? tab : "reviews";
  const tabBar = `
    <div class="card" style="padding:8px 12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:14px">
      ${VOC_TABS.map(([k, label]) => `
        <button class="btn sm ${tab === k ? "" : "secondary"}" onclick="location.hash='#/voc/${k}'">${label}</button>
      `).join("")}
      <span style="flex:1"></span>
      <button class="btn sm secondary" onclick="route()">🔄 새로고침</button>
    </div>`;
  // 리뷰 시트 수집·ERP 반영 상태는 리뷰 탭에만. 고객문의 탭은 고객문의 수집
  // 상태(cs_inquiry_collect)를 따로 보여줘요 - 예전엔 리뷰 수집이 정상이면 문의 0건도 '정상'처럼 보였어요.
  const [banner, body] = await Promise.all([
    tab === "reviews" ? renderVocStatusBanner() : Promise.resolve(""),
    tab === "reviews" ? renderVocReviews() : renderVocInquiries(),
  ]);
  return tabBar + banner + body;
}

async function renderVocReviews() {
  const { data, error } = await sb.from("coupang_reviews")
    .select("review_id,vendor_item_id,product_id,product_name,option_name,rating,content,written_at,collected_at")
    .order("written_at", { ascending: false });
  if (error) {
    return `<div class="card"><p style="color:var(--red)">리뷰를 불러오지 못했습니다: ${esc(error.message)}</p></div>`;
  }
  const rows = data || [];
  if (!rows.length) {
    // 2026-09-09 실측: Supabase RLS는 권한이 없으면 에러가 아니라 *200 + 빈 배열*을
    // 돌려줘요. 그래서 "데이터가 없음"과 "내 계정이 못 읽음"이 화면에서 똑같이 보여요.
    // 실제로 coupang_reviews에 19건이 있는데도 이 화면이 0건으로 보이는 상황이 있었어서,
    // 둘을 단정하지 않고 두 가능성을 같이 안내해요(없는 걸 있다고도, 있는 걸 없다고도 안 함).
    return `<div class="card">
      <p class="empty">표시할 리뷰가 없습니다.</p>
      <p style="font-size:12.5px;color:var(--text-sub);margin-top:8px">
        아직 수집된 리뷰가 없거나, <b>이 계정에 coupang_reviews 조회 권한(RLS)이 없을 수</b> 있어요.
        수집은 정상인데 화면만 비어 있다면 권한 쪽 문제입니다.
      </p></div>`;
  }

  const withText = rows.filter(r => (r.content || "").trim());
  const ratings = rows.map(r => Number(r.rating)).filter(n => Number.isFinite(n));
  const avg = ratings.length ? (ratings.reduce((a, b) => a + b, 0) / ratings.length) : null;
  const dist = {};
  ratings.forEach(n => { dist[n] = (dist[n] || 0) + 1; });
  const maxDist = Math.max(1, ...Object.values(dist));

  // 상품별 집계 - 저평점 많은 순(사람이 먼저 봐야 할 것 위로)
  const byProduct = {};
  rows.forEach(r => {
    const k = r.vendor_item_id || "(미상)";
    byProduct[k] = byProduct[k] || { vid: k, name: r.product_name, n: 0, text: 0, low: 0, sum: 0, cnt: 0,
                                     unmapped: !r.product_id };
    const p = byProduct[k];
    if (!r.product_id) p.unmapped = true;   // 한 건이라도 미매핑이면 상품 단위로 표시
    p.n++;
    if ((r.content || "").trim()) p.text++;
    const rt = Number(r.rating);
    if (Number.isFinite(rt)) { p.sum += rt; p.cnt++; if (rt <= 3) p.low++; }
  });
  const products = Object.values(byProduct).sort((a, b) => (b.low - a.low) || (b.n - a.n));

  const distRows = [5, 4, 3, 2, 1].map(star => {
    const n = dist[star] || 0;
    const pct = rows.length ? Math.round(n / rows.length * 100) : 0;
    return `<div style="display:flex;align-items:center;gap:8px;margin:3px 0">
      <span style="width:34px;font-size:13px">${star}점</span>
      <div style="flex:1;background:var(--gray-bg);border-radius:4px;height:14px;overflow:hidden">
        <div style="width:${n / maxDist * 100}%;height:100%;background:var(--brand)"></div>
      </div>
      <span style="width:64px;text-align:right;font-size:12px;color:var(--text-sub)">${n}건 (${pct}%)</span>
    </div>`;
  }).join("");

  const textRate = Math.round(withText.length / rows.length * 100);

  // 2026-09-10 [사용자 명시: "ERP 상품에 매핑 완료된 것처럼 저장하지 마.
  // 원천 상품 ID와 ERP 상품 ID를 구분하고 미매핑 상태를 표시해줘"]
  // coupang_reviews.product_id는 *ERP 상품 id*이고, product_channel_mapping으로
  // 매칭됐을 때만 채워져요. 매칭 실패해도 원본(vendor_item_id 포함)은 보존되며
  // product_id가 NULL로 남아요 - 그 상태를 화면에서 구분해 보여줍니다.
  const unmapped = rows.filter(r => !r.product_id);
  const unmappedVids = [...new Set(unmapped.map(r => r.vendor_item_id))];
  const unmappedNote = unmapped.length ? `
    <div class="card" style="border-left:4px solid var(--amber,#d98324);padding:10px 14px;margin-bottom:12px">
      <b style="font-size:13px">⚠️ ERP 상품에 매핑되지 않은 리뷰 ${unmapped.length}건</b>
      <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px">
        쿠팡 원천 데이터는 보존됐지만 ERP 상품과 연결되지 않았어요(product_channel_mapping 없음).
        아래 목록에서 <span class="chip waiting">ERP 미매핑</span> 표시로 구분됩니다.<br>
        미매핑 vendor_item_id: ${unmappedVids.map(v => `<code>${esc(String(v))}</code>`).join(", ")}
      </div>
    </div>` : "";

  return `
    ${unmappedNote}
    <div class="grid-stats">
      <div class="stat"><div class="stat-label">총 리뷰</div><div class="stat-value">${fmt(rows.length)}건</div></div>
      <div class="stat"><div class="stat-label">평균 평점</div>
        <div class="stat-value blue">${avg != null ? avg.toFixed(2) : "-"}</div></div>
      <div class="stat"><div class="stat-label">본문 있는 리뷰</div>
        <div class="stat-value">${withText.length}건</div>
        <small style="color:var(--text-sub);font-size:11px">전체의 ${textRate}% — 나머지는 별점만 남긴 리뷰예요</small></div>
      <div class="stat"><div class="stat-label">저평점(3점 이하)</div>
        <div class="stat-value amber">${ratings.filter(n => n <= 3).length}건</div></div>
    </div>

    <div class="card">
      <div class="card-head"><h2>평점 분포</h2></div>
      ${distRows}
    </div>

    <div class="card">
      <div class="card-head"><h2>상품별 리뷰</h2>
        <span style="font-size:12px;color:var(--text-sub)">저평점이 많은 상품부터</span></div>
      <div class="table-wrap rtable"><table>
        <thead><tr><th>상품</th><th class="num">리뷰</th><th class="num">본문</th>
          <th class="num">평균</th><th class="num">저평점</th></tr></thead>
        <tbody>${products.map(p => `
          <tr>
            <td class="rt-title"><b>${esc(p.name || p.vid)}</b>${p.unmapped ? ` <span class="chip waiting">ERP 미매핑</span>` : ""}<br>
              <small style="color:var(--text-sub)">${esc(p.vid)}</small></td>
            <td class="num" data-label="리뷰">${p.n}</td>
            <td class="num" data-label="본문">${p.text}</td>
            <td class="num" data-label="평균">${p.cnt ? (p.sum / p.cnt).toFixed(1) : "-"}</td>
            <td class="num" data-label="저평점">${p.low ? `<b style="color:var(--red)">${p.low}</b>` : "0"}</td>
          </tr>`).join("")}</tbody>
      </table></div>
    </div>

    <div class="card">
      <div class="card-head"><h2>리뷰 본문 (${withText.length}건)</h2></div>
      ${withText.length ? withText.map(r => {
        const s = vocSentiment(r.content);
        return `
        <div style="border-top:1px solid var(--line);padding:10px 0">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:4px">
            <b style="font-size:13px">${"★".repeat(Number(r.rating) || 0)}</b>
            <span class="chip ${s.chip}">${s.label}</span>
            <span style="font-size:12px;color:var(--text-sub)">${esc(r.written_at || "")}</span>
            <span style="font-size:12px;color:var(--text-sub)">${esc(r.product_name || "")}</span>
          </div>
          <div style="font-size:13.5px;white-space:pre-wrap">${esc(r.content)}</div>
          ${s.neg.length ? `<div style="font-size:12px;color:var(--red);margin-top:4px">부정 키워드: ${s.neg.map(esc).join(", ")}</div>` : ""}
        </div>`;
      }).join("") : `<p class="empty">본문이 있는 리뷰가 아직 없습니다.</p>`}
      <p style="font-size:12px;color:var(--text-sub);margin-top:10px">
        ※ 별점만 남기고 본문을 안 쓴 리뷰가 많아요(현재 ${100 - textRate}%). 본문 없는 리뷰는
        감성 분류에서 제외되고 '본문없음'으로만 집계돼요 — 중립으로 계산하지 않아요.
      </p>
    </div>`;
}

async function renderVocInquiries() {
  // 2026-09-11 GCP 가 수집·AI 분석·답변 초안을 만들어 두면 여기서 보여주고 처리 상태만 바꿔요(js/cs_inquiries.js).
  // 쿠팡으로 답변을 보내는 버튼은 없습니다 - 초안 복사 + WING 문의 화면 바로가기.
  CsInquiries.setUser(me?.name);
  const data = await CsInquiries.load(sb);
  if (data.error) {
    return `<div class="card"><p style="color:var(--red)">고객문의를 불러오지 못했습니다: ${esc(data.error.message)}</p>
      <p style="font-size:12.5px;color:var(--text-sub)">문의가 없는 것이 아니라 확인하지 못한 상태예요. 새로고침해 주세요.</p></div>`;
  }
  return CsInquiries.tabHtml(data);
}

/* ---------- 매입 거래처 ---------- */
let supplierCache = [];

// 2026-09-12 발주·물류 정보 입력(MISSING_PROCUREMENT_DATA) - 화면·검증은 js/procurement_input.js, 저장은 DB fn_save_product_procurement() 만
async function viewProcurementInput() {
  return ProcurementInput.view(sb, me);
}

async function viewSuppliers() {
  const { data, error } = await sb.from("suppliers").select("*").order("name");
  supplierCache = error ? [] : (data || []);
  const list = supplierCache;
  return `
    <div class="card">
      <div class="card-head"><h2>매입 거래처 (${list.length}곳)</h2>
        <button class="btn sm" onclick="openSupplierModal()">＋ 거래처 등록</button></div>
      <p style="color:var(--text-sub);font-size:13px;margin-bottom:12px">
        여기 등록한 거래처가 매입 입력의 선택지로 나옵니다.</p>
      ${!list.length ? `<div style="background:var(--brand-light);border-radius:9px;padding:14px;font-size:13.5px">
        아직 거래처가 없습니다. <b>[＋ 거래처 등록]</b>으로 시작하세요 (상호만 넣어도 됩니다).
      </div>` : `
      <div class="table-wrap"><table>
        <thead><tr><th>거래처명</th><th>사업자번호</th><th>대표자</th><th>연락처</th>
          <th>담당자</th><th>결제조건</th><th>메모</th><th></th></tr></thead>
        <tbody>${list.map(s => `
          <tr ${s.active === false ? 'style="opacity:.5"' : ""}>
            <td><b>${esc(s.name)}</b>${s.active === false ? ' <span class="chip waiting">거래중단</span>' : ""}
              ${s.tax_type === "면세" ? ' <span class="chip waiting">면세</span>' : ""}</td>
            <td>${esc(s.biz_no) || "—"}</td>
            <td>${esc(s.ceo) || "—"}</td>
            <td>${s.phone ? `<a href="tel:${esc(s.phone)}" style="color:var(--brand)">${esc(s.phone)}</a>` : "—"}</td>
            <td>${esc(s.manager) || "—"}</td>
            <td>${esc(s.pay_terms) || "—"}</td>
            <td style="max-width:140px;overflow:hidden;text-overflow:ellipsis">${esc(s.memo)}</td>
            <td style="white-space:nowrap">
              <button class="btn sm secondary" onclick="openSupplierModal('${s.id}')">수정</button>
              <button class="btn sm danger" onclick="deleteSupplier('${s.id}')">삭제</button></td>
          </tr>`).join("")}
        </tbody>
      </table></div>`}
    </div>`;
}

function openSupplierModal(id) {
  const s = id ? supplierCache.find(x => x.id === id) : null;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal" style="max-width:620px">
        <h3>${s ? "거래처 수정" : "거래처 등록"}</h3>
        <div class="form-grid">
          <div class="field full"><label>거래처명 *</label>
            <input id="sp-name" value="${esc(s?.name || "")}" placeholder="예) 한빛유통" maxlength="40"></div>
          <div class="field"><label>사업자등록번호</label>
            <input id="sp-biz" value="${esc(s?.biz_no || "")}" placeholder="000-00-00000" maxlength="20"></div>
          <div class="field"><label>대표자</label>
            <input id="sp-ceo" value="${esc(s?.ceo || "")}" maxlength="20"></div>
          <div class="field"><label>연락처</label>
            <input id="sp-phone" value="${esc(s?.phone || "")}" placeholder="02-000-0000" maxlength="20"></div>
          <div class="field"><label>이메일</label>
            <input id="sp-email" value="${esc(s?.email || "")}" maxlength="60"></div>
          <div class="field"><label>담당자</label>
            <input id="sp-manager" value="${esc(s?.manager || "")}" placeholder="예) 김과장" maxlength="20"></div>
          <div class="field"><label>결제조건</label>
            <input id="sp-terms" list="payterms-list" value="${esc(s?.pay_terms || "")}" placeholder="예) 월말 결제" maxlength="30">
            <datalist id="payterms-list">
              <option value="선입금"><option value="월말 결제"><option value="익월 10일 결제">
              <option value="익월 말일 결제"><option value="현금 결제"><option value="30일 후 결제">
            </datalist></div>
          <div class="field"><label>부가세</label>
            <select id="sp-tax">
              <option value="과세" ${(s?.tax_type || "과세") === "과세" ? "selected" : ""}>과세 (세금계산서)</option>
              <option value="면세" ${s?.tax_type === "면세" ? "selected" : ""}>면세 (계산서)</option>
            </select></div>
          <div class="field"><label>거래 상태</label>
            <select id="sp-active">
              <option value="1" ${s?.active !== false ? "selected" : ""}>거래 중</option>
              <option value="0" ${s?.active === false ? "selected" : ""}>거래 중단 (목록에서 숨김)</option>
            </select></div>
          <div class="field full"><label>주소</label>
            <input id="sp-addr" value="${esc(s?.address || "")}" maxlength="100"></div>
          <div class="field full"><label>메모</label>
            <textarea id="sp-memo" maxlength="200" placeholder="예) 최소 주문 50만원, 배송 3일 소요">${esc(s?.memo || "")}</textarea></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-sp-save" onclick="saveSupplier('${id || ""}')">저장</button>
        </div>
      </div>
    </div>`;
  document.getElementById("sp-name").focus();
}

// 배송 방식에 따라 관련 없는 입력칸을 흐리게 (헷갈림 방지)
function toggleShipType() {
  const full = document.getElementById("ch-type")?.value === "풀필먼트";
  const s = document.getElementById("fld-ship"), u = document.getElementById("fld-unit");
  if (s) s.style.opacity = full ? ".45" : "1";
  if (u) u.style.opacity = full ? "1" : ".45";
}

async function saveSupplier(id) {
  const name = document.getElementById("sp-name").value.trim();
  if (!name) return toast("거래처명을 입력해 주세요");
  const btn = document.getElementById("btn-sp-save");
  if (btn) btn.disabled = true;
  const data = {
    name,
    biz_no: document.getElementById("sp-biz").value.trim(),
    ceo: document.getElementById("sp-ceo").value.trim(),
    phone: document.getElementById("sp-phone").value.trim(),
    email: document.getElementById("sp-email").value.trim(),
    manager: document.getElementById("sp-manager").value.trim(),
    pay_terms: document.getElementById("sp-terms").value.trim(),
    tax_type: document.getElementById("sp-tax").value,
    active: document.getElementById("sp-active").value === "1",
    address: document.getElementById("sp-addr").value.trim(),
    memo: document.getElementById("sp-memo").value.trim(),
    updated_by: me.name,
  };
  const res = id
    ? await sb.from("suppliers").update(data).eq("id", id).select("id")
    : await sb.from("suppliers").insert(data).select("id");
  if (res.error) {
    if (btn) btn.disabled = false;
    return toast(res.error.code === "23505" ? "이미 등록된 거래처명입니다" : "저장에 실패했습니다");
  }
  if (!res.data?.length) { if (btn) btn.disabled = false; return toast("처리할 거래처를 찾지 못했습니다"); }
  toast(id ? "수정되었습니다" : "거래처가 등록되었습니다");
  closeModal();
  route();
}

async function deleteSupplier(id) {
  const s = supplierCache.find(x => x.id === id);
  if (!s) return;
  // 거래처명은 매입 기록에 문자열로 남으므로, 기록이 있으면 '거래 중단'을 권함
  const { count } = await sb.from("purchases").select("id", { count: "exact", head: true }).eq("supplier", s.name);
  if (count) {
    return alert(
      `'${s.name}'은(는) 삭제하지 않는 편이 좋습니다.\n\n`
      + `이 거래처로 기록된 매입이 ${count}건 있습니다.\n`
      + `삭제해도 매입 기록은 남지만, 거래처 정보(사업자번호·결제조건)를 잃게 됩니다.\n\n`
      + `더 이상 거래하지 않는다면 [수정] → 거래 상태를 '거래 중단'으로 바꿔 주세요.`);
  }
  if (!confirm(`'${s.name}' 거래처를 삭제할까요?`)) return;
  const { data, error } = await sb.from("suppliers").delete().eq("id", id).select("id");
  if (error || !data?.length) return toast("삭제에 실패했습니다");
  toast("삭제되었습니다");
  route();
}

/* ---------- 판매채널 · SCM 계정 ---------- */
async function viewChannels() {
  const { data } = await sb.from("sales_channels").select("*").order("created_at");
  channelCache = data || [];   // 삭제 확인창에서 채널명을 보여주려면 캐시가 채워져 있어야 함
  const list = channelCache;
  return `
    <div class="card">
      <div class="card-head"><h2>판매채널 · SCM 계정 (${list.length}개)</h2>
        <button class="btn sm" onclick="openChannelModal()">＋ 채널 추가</button></div>
      <p style="color:var(--text-sub);font-size:13px;margin-bottom:12px">
        여기 등록한 채널이 매출 입력의 선택지로 나옵니다. ⚠️ SCM 비밀번호는 전 직원에게 보입니다.
      </p>
      <div class="table-wrap"><table>
        <thead><tr><th>채널명</th><th>배송</th><th class="num">수수료</th><th class="num">배송비/물류비</th><th>사이트</th><th>아이디</th><th>비밀번호</th><th>메모</th><th></th></tr></thead>
        <tbody>${list.length ? list.map(c => `
          <tr>
            <td><b>${esc(c.name)}</b></td>
            <td>${c.ship_type === "풀필먼트"
              ? '<span class="chip mine">풀필먼트</span>' : '<span style="color:var(--text-sub)">직접배송</span>'}</td>
            <td class="num">${Number(c.fee_rate) ? Number(c.fee_rate).toFixed(1) + "%" : '<span style="color:#d9480f">미설정</span>'}</td>
            <td class="num">${c.ship_type === "풀필먼트"
              ? (Number(c.unit_fee) ? "개당 ₩" + fmt(c.unit_fee) : '<span style="color:#d9480f">미설정</span>')
              : (Number(c.ship_fee) ? "건당 ₩" + fmt(c.ship_fee) : '<span style="color:var(--text-sub)">—</span>')}</td>
            <td>${c.url ? `<a href="${esc(normUrl(c.url))}" target="_blank" rel="noopener" style="color:var(--brand)">바로가기 ↗</a>` : "—"}</td>
            <td>${c.login_id ? `${esc(c.login_id)} <button class="btn-ghost" style="font-size:12px" title="복사"
              data-copy="${esc(c.login_id)}" onclick="copyText(this.dataset.copy)">📋</button>` : "—"}</td>
            <td>${c.login_pw
              ? `<span id="pw-${c.id}" data-pw="${esc(c.login_pw)}">••••••</span>
                 <button class="btn-ghost" style="font-size:12px" title="보기" onclick="togglePw('${c.id}')">👁</button>
                 <button class="btn-ghost" style="font-size:12px" title="복사"
                   data-copy="${esc(c.login_pw)}" onclick="copyText(this.dataset.copy)">📋</button>`
              : "—"}</td>
            <td style="max-width:150px;overflow:hidden;text-overflow:ellipsis">${esc(c.memo)}</td>
            <td style="white-space:nowrap">
              <button class="btn sm secondary" onclick="openChannelModal('${c.id}')">수정</button>
              <button class="btn sm danger" onclick="deleteChannel('${c.id}')">삭제</button></td>
          </tr>`).join("") : `<tr><td colspan="9" class="empty">등록된 채널이 없습니다</td></tr>`}
        </tbody>
      </table></div>
    </div>`;
}

let channelCache = [];
// URL에 http(s):// 가 없으면 붙여줌 (없으면 상대경로로 깨짐)
function normUrl(u) {
  u = (u || "").trim();
  if (!u) return "";
  return /^https?:\/\//i.test(u) ? u : "https://" + u;
}
function togglePw(id) {
  const el = document.getElementById("pw-" + id);
  if (!el) return;
  const shown = el.textContent !== "••••••";
  el.textContent = shown ? "••••••" : el.dataset.pw;
}
function copyText(t) {
  const done = () => toast("복사되었습니다");
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(t).then(done).catch(() => fallbackCopy(t, done));
  } else {
    fallbackCopy(t, done);
  }
}
function fallbackCopy(t, done) {
  try {
    const ta = document.createElement("textarea");
    ta.value = t;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
    done();
  } catch (e) {
    toast("복사 실패 — 길게 눌러 복사하세요");
  }
}

async function openChannelModal(id) {
  if (!channelCache.length || id) {
    const { data } = await sb.from("sales_channels").select("*");
    channelCache = data || [];
  }
  const c = id ? channelCache.find(x => x.id === id) : null;
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>${c ? "채널 수정" : "채널 추가"}</h3>
        <div class="form-grid">
          <div class="field full"><label>채널명 *</label><input id="ch-name" value="${esc(c?.name || "")}" placeholder="예) 11번가" maxlength="30"></div>
          <div class="field full"><label>관리시스템(SCM) 주소</label><input id="ch-url" value="${esc(c?.url || "")}" placeholder="https://..." maxlength="200"></div>
          <div class="field"><label>아이디</label><input id="ch-id" value="${esc(c?.login_id || "")}" maxlength="60" autocomplete="off"></div>
          <div class="field"><label>비밀번호</label><input id="ch-pw" value="${esc(c?.login_pw || "")}" maxlength="60" autocomplete="off"></div>
          <div class="field"><label>판매수수료 (%)</label>
            <input id="ch-fee" type="number" min="0" max="100" step="0.1" value="${c?.fee_rate ?? ""}" placeholder="예) 10.8"></div>
          <div class="field full"><label>배송 방식</label>
            <select id="ch-type" onchange="toggleShipType()">
              <option value="직접배송" ${(c?.ship_type || "직접배송") === "직접배송" ? "selected" : ""}>직접 배송 — 우리가 택배로 보냄</option>
              <option value="풀필먼트" ${c?.ship_type === "풀필먼트" ? "selected" : ""}>풀필먼트 — 몰이 보관·배송 (쿠팡 로켓그로스 등)</option>
            </select></div>
          <div class="field" id="fld-ship"><label>출고배송비 (주문 1건당, 원)${vatTag("exp")}</label>
            <input id="ch-ship" type="text" inputmode="numeric" class="comma" value="${cfv(c?.ship_fee)}" placeholder="예) 3,300"></div>
          <div class="field" id="fld-unit"><label>물류비 (상품 1개당, 원)${vatTag("exp")}</label>
            <input id="ch-unit" type="text" inputmode="numeric" class="comma" value="${cfv(c?.unit_fee)}" placeholder="예) 1,800"></div>
          <div class="field full" style="font-size:12px;color:var(--text-sub);line-height:1.7">
            ※ <b>직접 배송</b>: 주문 1건마다 택배비가 나갑니다 → 위의 <b>출고배송비</b>만 넣으세요.<br>
            ※ <b>풀필먼트(로켓그로스 등)</b>: 택배비 대신 <b>개당 물류비(입출고비)</b>가 붙습니다 → <b>물류비</b>에 넣으세요.
            보관료처럼 월 단위로 나가는 비용은 공헌이익 화면의 <b>고정비</b>에 넣으시면 됩니다.<br>
            ※ 넣어두면 공헌이익 화면에서 채널별 실제 이익이 자동 계산됩니다.</div>
          <div class="field full"><label>메모</label><textarea id="ch-memo" maxlength="200">${esc(c?.memo || "")}</textarea></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" onclick="saveChannel('${id || ""}')">저장</button>
        </div>
      </div>
    </div>`;
  toggleShipType();
}

async function saveChannel(id) {
  const name = document.getElementById("ch-name").value.trim();
  if (!name) return toast("채널명을 입력해 주세요");
  const fee = numOf(document.getElementById("ch-fee").value) || 0;
  if (fee < 0 || fee > 100) return toast("수수료율은 0~100 사이로 입력해 주세요");
  // 10.8%를 0.108로 넣는 실수가 잦아 수수료가 100배 작게 계산됨
  if (fee > 0 && fee < 1 && !confirm(
    `수수료율을 ${fee}%로 저장할까요?\n\n`
    + `10.8%처럼 퍼센트 숫자를 그대로 넣어야 합니다 (0.108이 아니라 10.8).\n`
    + `${fee}%가 맞다면 [확인]을 누르세요.`)) return;
  const data = {
    name,
    url: normUrl(document.getElementById("ch-url").value),
    login_id: document.getElementById("ch-id").value.trim(),
    login_pw: document.getElementById("ch-pw").value,
    fee_rate: fee,
    ship_type: document.getElementById("ch-type").value,
    // 배송 방식과 무관한 쪽 값은 0으로 저장 — 방식을 바꿨을 때 예전 값이 남아 이중 계산되는 것을 막는다
    ship_fee: document.getElementById("ch-type").value === "풀필먼트" ? 0 : (numOf(document.getElementById("ch-ship").value) || 0),
    unit_fee: document.getElementById("ch-type").value === "풀필먼트" ? (numOf(document.getElementById("ch-unit").value) || 0) : 0,
    memo: document.getElementById("ch-memo").value.trim(),
  };
  const res = id
    ? await sb.from("sales_channels").update(data).eq("id", id)
    : await sb.from("sales_channels").insert(data);
  if (res.error) return toast(res.error.code === "23505" ? "이미 있는 채널명입니다" : "저장에 실패했습니다");
  toast(id ? "수정되었습니다" : "채널이 추가되었습니다");
  closeModal();
  route();
}

async function deleteChannel(id) {
  const c = channelCache.find(x => x.id === id) || {};
  if (!confirm(
    `'${c.name || "이 채널"}' 채널을 삭제할까요?\n\n`
    + `매출 기록은 남지만, 이 채널의 수수료율·배송비 설정이 사라져\n`
    + `과거 달의 공헌이익이 실제보다 크게 표시됩니다.\n`
    + `채널을 더 안 쓰더라도 설정은 남겨두는 편이 정확합니다.`)) return;
  const { error } = await sb.from("sales_channels").delete().eq("id", id);
  if (error) return toast("삭제에 실패했습니다");
  toast("삭제되었습니다");
  route();
}

/* ---------- AI 리포트 ---------- */
async function viewAiReport() {
  const { data } = await sb.from("ai_reports").select("*").order("date", { ascending: false }).limit(14);
  const reports = data || [];
  if (!reports.length) {
    return `<div class="card">
      <h2>🤖 AI 리포트</h2>
      <p style="color:var(--text-sub);font-size:13.5px">
        아직 리포트가 없습니다. <b>매일 아침 8시</b>에 자동으로 올라옵니다.
      </p>
    </div>`;
  }
  const latestDate = String(reports[0].date || "").slice(0, 10);
  const { sales } = await loadErpBase();
  const aiSales = await buildMonthlyNetSales(latestDate.slice(0, 7), sales);
  const latestSales = globalThis.SalesMonthlySummary?.forDate(aiSales.summary, latestDate);
  const salesReference = latestSales?.collected ? `
    <div class="card" style="border:2px solid var(--brand)">
      <div class="card-head"><h2>📊 ${esc(latestDate)} AI 리포트 매출 기준</h2><span class="chip approved">쿠팡 판매통계 NET</span></div>
      <div class="grid-stats">
        <div class="stat"><div class="stat-label">순매출</div><div class="stat-value blue">₩${fmt(latestSales.net_amount)}</div></div>
        <div class="stat"><div class="stat-label">순 판매수량</div><div class="stat-value">${fmt(latestSales.net_qty)}개</div></div>
        <div class="stat"><div class="stat-label">취소·반품</div><div class="stat-value amber">₩${fmt(latestSales.cancel_amount)} · ${fmt(latestSales.cancel_qty)}개</div></div>
      </div>
      <p style="font-size:12px;color:var(--text-sub);margin-top:8px">아래 AI 문장은 생성 당시 기록이며, 매출 판단은 이 순매출 기준값을 사용합니다.</p>
    </div>` : `
    <div class="card"><b>${esc(latestDate)} 매출 수집 대기</b>
      <p style="font-size:12px;color:var(--text-sub);margin-top:6px">주문 합계를 대신 표시하지 않습니다.</p></div>`;
  return salesReference + reports.map((r, i) => `
    <div class="card">
      <div class="card-head">
        <h2>${i === 0 ? "🤖 최신 저장본 · " : ""}${esc(r.date)}</h2>
        <span class="chip progress">옛 주문 기준 문장</span>
        ${r.anomalies
          ? `<span class="chip rejected">이상징후 ${r.anomalies}건</span>`
          : '<span class="chip approved">이상 없음</span>'}
      </div>
      <div style="white-space:pre-wrap;font-size:14px;line-height:1.8">${esc(r.content)}</div>
    </div>`).join("") + `
    <p style="color:var(--text-sub);font-size:12px">※ 기존 저장 문장은 생성 당시 주문 기준 기록입니다. 현재 판단에는 상단 판매통계 NET 값을 사용합니다.</p>`;
}

/* ---------- 업무 지시 ---------- */
async function viewTasks() {
  const { data } = await sb.from("tasks").select("*").order("created_at", { ascending: false }).limit(300);
  const list = data || [];
  const myOpen = list.filter(t => t.assignee_id === me.id && t.status === "open");
  const iAssigned = list.filter(t => t.creator_id === me.id);
  const others = USERS.filter(u => u.id !== me.id);

  const dday = d => {
    if (!d) return "";
    const diff = Math.round((new Date(d) - new Date(today())) / 86400000);
    const label = diff === 0 ? "오늘까지" : diff > 0 ? `D-${diff}` : `${-diff}일 지남`;
    const color = diff < 0 ? "var(--red)" : diff <= 1 ? "var(--amber)" : "var(--text-sub)";
    return `<span style="color:${color};font-weight:700">${label}</span> <small style="color:var(--text-sub)">(${esc(d)})</small>`;
  };

  return `
    <div class="card">
      <h2>업무 지시하기</h2>
      <div class="form-grid">
        <div class="field full"><label>지시 내용 *</label>
          <input id="t-title" placeholder="예) 쿠팡 발주서 오늘까지 넣어주세요" maxlength="100"></div>
        <div class="field"><label>담당자 *</label>
          <select id="t-assignee">${others.map(u => `<option value="${u.id}">${esc(u.name)} (${esc(u.role)})</option>`).join("")}</select></div>
        <div class="field"><label>기한 (선택)</label><input id="t-due" type="date"></div>
        <div class="field full"><label>상세 설명 (선택)</label>
          <textarea id="t-detail" placeholder="참고 링크, 세부 내용 등"></textarea></div>
      </div>
      <div class="modal-actions">
        <button class="btn" id="btn-create-task" onclick="createTask()">지시 보내기 (알림 발송)</button>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>🗡️ 내 퀘스트 (${myOpen.length}건)</h2></div>
      ${myOpen.length ? `<div class="quests">${myOpen.map(t => {
        const diff = t.due_date ? Math.round((new Date(t.due_date) - new Date(today())) / 86400000) : null;
        const ico = t.title.startsWith("[반복업무]") ? "🔁" : t.title.startsWith("[개선요청]") ? "💬"
          : diff != null && diff < 0 ? "🔥" : diff != null && diff <= 1 ? "⚡" : "📋";
        return `
        <div class="quest">
          <div class="quest-ico">${ico}</div>
          <div class="quest-body">
            <div class="quest-title">${esc(t.title)}</div>
            <div class="quest-desc">${userName(t.creator_id)}의 지시 · ${dday(t.due_date) || "기한 없음"}${
              t.detail ? `<br>${esc(t.detail)}` : ""}</div>
          </div>
          <button class="btn sm green" onclick="completeTask('${t.id}')">✔ 완료</button>
        </div>`;
      }).join("")}</div>` : `<p class="empty" style="padding:24px 0">퀘스트를 모두 클리어했습니다 🏆</p>`}
    </div>

    <div class="card">
      <div class="card-head"><h2>📤 내가 시킨 일 (${iAssigned.filter(t => t.status === "open").length}건 진행 중)</h2></div>
      <div class="table-wrap"><table>
        <thead><tr><th>내용</th><th>담당자</th><th>기한</th><th>상태</th><th></th></tr></thead>
        <tbody>${iAssigned.length ? iAssigned.map(t => `
          <tr>
            <td><b>${esc(t.title)}</b>${t.detail ? `<br><small style="color:var(--text-sub)">${esc(t.detail)}</small>` : ""}</td>
            <td>${userName(t.assignee_id)}</td>
            <td>${t.status === "done" ? "—" : (dday(t.due_date) || "—")}</td>
            <td>${t.status === "done"
              ? `<span class="chip approved">완료</span><br><small style="color:var(--text-sub)">${esc(localDT(t.done_at).slice(0, 10))}</small>`
              : '<span class="chip progress">진행 중</span>'}</td>
            <td><button class="btn sm danger" onclick="deleteTask('${t.id}')">삭제</button></td>
          </tr>`).join("") : `<tr><td colspan="5" class="empty">시킨 일이 없습니다</td></tr>`}
        </tbody>
      </table></div>
    </div>`;
}

async function createTask() {
  const title = document.getElementById("t-title").value.trim();
  if (!title) return toast("지시 내용을 입력해 주세요");
  const assignee = document.getElementById("t-assignee").value;
  if (!assignee) return toast("담당자를 선택해 주세요");
  const btn = document.getElementById("btn-create-task");
  btn.disabled = true; // 연타로 중복 등록 방지
  const { error } = await sb.from("tasks").insert({
    title,
    detail: document.getElementById("t-detail").value.trim(),
    assignee_id: assignee,
    creator_id: me.id,
    due_date: document.getElementById("t-due").value || null,
  });
  if (error) { btn.disabled = false; return toast("지시 등록에 실패했습니다"); }
  toast("지시를 보냈습니다 (알림 발송)");
  route();
}

async function completeTask(id) {
  const { error } = await sb.from("tasks").update({ status: "done", done_at: new Date().toISOString() }).eq("id", id);
  if (error) return toast("처리에 실패했습니다");
  toast("🎉 퀘스트 클리어! (지시자에게 알림)");
  route();
}

async function deleteTask(id) {
  if (!confirm("이 지시를 삭제할까요?")) return;
  const { error } = await sb.from("tasks").delete().eq("id", id);
  if (error) return toast("삭제에 실패했습니다");
  toast("삭제되었습니다");
  route();
}

/* ---------- 공용 일정 (회사 전체가 같이 보는 캘린더) ----------
   누가 등록하든 모든 직원에게 똑같이 보입니다. 표는 events (sql/calendar.sql). */

const CAL_CATS = {
  "회의":      { fg: "#3a46d4", bg: "#eef0fe" },
  "출장":      { fg: "#6d28d9", bg: "#f3ecff" },
  "휴가":      { fg: "#0f7a46", bg: "#e6f7ef" },
  "납품·입고": { fg: "#c2410c", bg: "#fff1e6" },
  "행사":      { fg: "#8a5d00", bg: "#fff6e0" },
  "기타":      { fg: "#4a5262", bg: "#eef0f6" },
};
const calCat = c => CAL_CATS[c] || CAL_CATS["기타"];

let calMonth = today().slice(0, 7);   // 보고 있는 달 "2026-08"
let calMonthCache = [];              // 지금 화면에 그린 일정 (하루 상세 모달이 다시 씀)

function calShift(n) {
  const [y, m] = calMonth.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  calMonth = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
  route();
}
function calToday() { calMonth = today().slice(0, 7); route(); }

// 그 날짜에 걸쳐 있는 일정 (여러 날 일정은 시작~종료 사이 모든 날에 보인다)
const calOnDay = (list, ds) => list.filter(e => ds >= e.start_date && ds <= (e.end_date || e.start_date));
const calTime = e => (e.start_time ? e.start_time.slice(0, 5) : "");
const calSpan = e => e.end_date && e.end_date !== e.start_date;

function calChip(e) {
  const c = calCat(e.category);
  const t = calTime(e);
  return `<button class="cal-ev" style="color:${c.fg};background:${c.bg}"
    onclick="event.stopPropagation();openEventModal('${e.id}')"
    title="${esc(e.title)}${e.place ? " · " + esc(e.place) : ""}">${
    calSpan(e) ? "▸ " : ""}${t ? `<b>${t}</b> ` : ""}${esc(e.title)}</button>`;
}

async function viewCalendar() {
  const [y, m] = calMonth.split("-").map(Number);
  const first = `${calMonth}-01`;
  const lastDom = new Date(y, m, 0).getDate();
  const firstDow = new Date(first + "T00:00:00").getDay();          // 0=일
  const gridStart = addDaysStr(first, -firstDow);
  const weeks = Math.ceil((firstDow + lastDom) / 7);
  const gridEnd = addDaysStr(gridStart, weeks * 7 - 1);

  // 여러 날 일정이 걸쳐 있을 수 있으므로 앞쪽을 넉넉히 잡아 불러온 뒤 겹치는 것만 남긴다
  const [gridRes, soonRes] = await Promise.all([
    sb.from("events").select("*")
      .gte("start_date", addDaysStr(gridStart, -180)).lte("start_date", gridEnd)
      .order("start_date").order("start_time"),
    sb.from("events").select("*")
      .gte("start_date", addDaysStr(today(), -180)).lte("start_date", addDaysStr(today(), 30))
      .order("start_date").order("start_time"),
  ]);
  if (gridRes.error) return `<div class="card"><h2>공용 일정을 불러오지 못했습니다</h2>
    <p style="color:var(--text-sub);font-size:13.5px;margin-top:8px">
      <b>events</b> 표가 아직 없을 수 있습니다. Supabase 대시보드 → SQL Editor에서
      저장소의 <code>sql/calendar.sql</code>을 한 번 실행해 주세요.</p>
    <p style="color:var(--text-sub);font-size:12.5px;margin-top:8px">(${esc(gridRes.error.message)})</p></div>`;

  const monthList = (gridRes.data || []).filter(e => (e.end_date || e.start_date) >= gridStart);
  calMonthCache = monthList;
  // 어제 시작해 오늘도 이어지는 일정(연휴·출장 등)이 목록에서 사라지지 않도록 종료일로 거른다
  const soon = (soonRes.data || []).filter(e => (e.end_date || e.start_date) >= today());

  let cells = "";
  for (let i = 0; i < weeks * 7; i++) {
    const ds = addDaysStr(gridStart, i);
    const dow = i % 7;
    const evs = calOnDay(monthList, ds);
    cells += `
      <div class="cal-cell${ds.slice(0, 7) === calMonth ? "" : " out"}${ds === today() ? " today" : ""}"
        onclick="openDayModal('${ds}')" title="${ds}${evs.length ? ` — 일정 ${evs.length}건` : " — 눌러서 일정 등록"}">
        <div class="cal-num${dow === 0 ? " sun" : dow === 6 ? " sat" : ""}">${Number(ds.slice(8))}</div>
        ${evs.slice(0, 3).map(calChip).join("")}
        ${evs.length > 3 ? `<div class="cal-more">+${evs.length - 3}건 더</div>` : ""}
        ${evs.length ? `<div class="cal-dots">${evs.slice(0, 6)
          .map(e => `<i style="background:${calCat(e.category).fg}"></i>`).join("")}</div>` : ""}
      </div>`;
  }

  const dLabel = ds => {
    const diff = Math.round((new Date(ds) - new Date(today())) / 86400000);
    return diff === 0 ? "오늘" : diff === 1 ? "내일" : `D-${diff}`;
  };

  return `
    <div class="card">
      <div class="card-head">
        <h2>${y}년 ${m}월</h2>
        <div style="display:flex;gap:8px;align-items:center">
          <button class="btn sm secondary" onclick="calShift(-1)" title="지난달">‹</button>
          <button class="btn sm secondary" onclick="calToday()">오늘</button>
          <button class="btn sm secondary" onclick="calShift(1)" title="다음달">›</button>
          <button class="btn sm" onclick="openEventModal('', '${today()}')">＋ 일정 등록</button>
        </div>
      </div>
      <p style="font-size:13px;color:var(--text-sub);margin:-4px 0 12px">
        날짜를 누르면 그 날에 일정을 등록합니다. 등록한 일정은 전 직원에게 똑같이 보입니다.</p>
      <div class="cal-scroll">
        <div class="cal-head">${["일", "월", "화", "수", "목", "금", "토"]
          .map((d, i) => `<div class="${i === 0 ? "sun" : i === 6 ? "sat" : ""}">${d}</div>`).join("")}</div>
        <div class="cal-grid">${cells}</div>
      </div>
      <div class="cal-legend">${Object.keys(CAL_CATS).map(k =>
        `<span><i style="background:${calCat(k).fg}"></i>${k}</span>`).join("")}</div>
    </div>

    <div class="card">
      <div class="card-head"><h2>다가오는 일정 (30일 · ${soon.length}건)</h2></div>
      <div class="table-wrap"><table>
        <thead><tr><th>날짜</th><th>시각</th><th>분류</th><th>일정</th><th>장소</th><th>등록</th><th></th></tr></thead>
        <tbody>${soon.length ? soon.map(e => `
          <tr>
            <td style="white-space:nowrap"><b>${esc(e.start_date.slice(5))}</b>
              ${calSpan(e) ? `<small style="color:var(--text-sub)">~${esc(e.end_date.slice(5))}</small>` : ""}
              <br><small style="color:${e.start_date === today() ? "var(--red)" : "var(--text-sub)"};font-weight:700">${dLabel(e.start_date)}</small></td>
            <td style="white-space:nowrap">${calTime(e) || '<span style="color:var(--text-sub)">종일</span>'}</td>
            <td><span class="chip" style="color:${calCat(e.category).fg};background:${calCat(e.category).bg}">${esc(e.category)}</span></td>
            <td><b>${esc(e.title)}</b>${e.memo ? `<br><small style="color:var(--text-sub)">${esc(e.memo)}</small>` : ""}</td>
            <td>${esc(e.place) || "—"}</td>
            <td><small style="color:var(--text-sub)">${esc(e.created_by) || "—"}</small></td>
            <td><button class="btn sm secondary" onclick="openEventModal('${e.id}')">보기</button></td>
          </tr>`).join("") : `<tr><td colspan="7" class="empty">앞으로 30일 안에 등록된 일정이 없습니다</td></tr>`}
        </tbody>
      </table></div>
    </div>`;
}

// 날짜 칸을 눌렀을 때 — 일정이 있으면 그 날 목록을, 없으면 바로 등록 화면을 연다
function openDayModal(ds) {
  const evs = calOnDay(calMonthCache, ds);
  if (!evs.length) return openEventModal("", ds);
  const [y, m, d] = ds.split("-").map(Number);
  const dow = ["일", "월", "화", "수", "목", "금", "토"][new Date(ds + "T00:00:00").getDay()];
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>${y}년 ${m}월 ${d}일 (${dow}) · ${evs.length}건</h3>
        <div class="day-list">${evs.map(e => `
          <button class="day-row" onclick="openEventModal('${e.id}')">
            <span class="day-bar" style="background:${calCat(e.category).fg}"></span>
            <span class="day-body">
              <span class="day-title">${esc(e.title)}</span>
              <span class="day-sub">${esc(e.category)} · ${calTime(e) || "종일"}${
                calSpan(e) ? ` · ${esc(e.start_date.slice(5))}~${esc(e.end_date.slice(5))}` : ""}${
                e.place ? ` · ${esc(e.place)}` : ""}</span>
            </span>
          </button>`).join("")}</div>
        <div class="modal-actions" style="justify-content:space-between">
          <button class="btn secondary" onclick="openEventModal('', '${ds}')">＋ 이 날에 일정 등록</button>
          <button class="btn secondary" onclick="closeModal()">닫기</button>
        </div>
      </div>
    </div>`;
}

async function openEventModal(id, presetDate) {
  let e = null;
  if (id) {
    const { data } = await sb.from("events").select("*").eq("id", id).maybeSingle();
    if (!data) return toast("일정을 찾지 못했습니다 (이미 삭제되었을 수 있습니다)");
    e = data;
  }
  const d = e?.start_date || presetDate || today();
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>${e ? "일정 수정" : "일정 등록"}</h3>
        ${e ? `<p style="font-size:12.5px;color:var(--text-sub);margin:2px 0 12px">
          ${esc(e.created_by) || "?"} 등록 · ${esc(localDT(e.created_at))}</p>` : ""}
        <div class="form-grid">
          <div class="field full"><label>일정 이름 *</label>
            <input id="ev-title" value="${esc(e?.title || "")}" maxlength="60"
              placeholder="예) 한빛유통 미팅, 김대표 출장, 창고 실사"></div>
          <div class="field"><label>분류</label>
            <select id="ev-cat">${Object.keys(CAL_CATS).map(k =>
              `<option ${e?.category === k ? "selected" : ""}>${k}</option>`).join("")}</select></div>
          <div class="field"><label>장소 (선택)</label>
            <input id="ev-place" value="${esc(e?.place || "")}" maxlength="60" placeholder="예) 본사 회의실, 쿠팡 대구센터"></div>
          <div class="field"><label>시작일 *</label><input id="ev-start" type="date" value="${esc(d)}"></div>
          <div class="field"><label>종료일 <small style="color:var(--text-sub);font-weight:400">— 하루면 비워 두세요</small></label>
            <input id="ev-end" type="date" value="${esc(e?.end_date || "")}"></div>
          <div class="field"><label>시작 시각 <small style="color:var(--text-sub);font-weight:400">— 비우면 종일</small></label>
            <input id="ev-stime" type="time" value="${esc(e?.start_time ? e.start_time.slice(0, 5) : "")}"></div>
          <div class="field"><label>종료 시각 (선택)</label>
            <input id="ev-etime" type="time" value="${esc(e?.end_time ? e.end_time.slice(0, 5) : "")}"></div>
          <div class="field full"><label>메모 (선택)</label>
            <textarea id="ev-memo" maxlength="300" placeholder="준비물, 참석자, 참고 링크 등">${esc(e?.memo || "")}</textarea></div>
        </div>
        <div class="modal-actions" style="justify-content:space-between">
          <span>${e ? `<button class="btn danger" onclick="deleteEvent('${e.id}')">삭제</button>` : ""}</span>
          <span style="display:flex;gap:10px">
            <button class="btn secondary" onclick="closeModal()">취소</button>
            <button class="btn" id="btn-ev-save" onclick="saveEvent('${id || ""}')">${e ? "저장" : "등록"}</button>
          </span>
        </div>
      </div>
    </div>`;
  document.getElementById("ev-title").focus();
}

async function saveEvent(id) {
  const title = document.getElementById("ev-title").value.trim();
  if (!title) return toast("일정 이름을 입력해 주세요");
  const start_date = document.getElementById("ev-start").value;
  if (!start_date) return toast("시작일을 선택해 주세요");
  const end_date = document.getElementById("ev-end").value || null;
  if (end_date && end_date < start_date) return toast("종료일이 시작일보다 앞설 수 없습니다");
  const start_time = document.getElementById("ev-stime").value || null;
  const end_time = document.getElementById("ev-etime").value || null;
  if (end_time && !start_time) return toast("종료 시각만 넣을 수는 없습니다 — 시작 시각도 넣어 주세요");
  if (start_time && end_time && !end_date && end_time < start_time)
    return toast("종료 시각이 시작 시각보다 앞섭니다");

  const row = {
    title, start_date, end_date, start_time, end_time,
    category: document.getElementById("ev-cat").value,
    place: document.getElementById("ev-place").value.trim(),
    memo: document.getElementById("ev-memo").value.trim(),
  };
  const btn = document.getElementById("btn-ev-save");
  if (btn) btn.disabled = true;   // 연타로 같은 일정이 두 번 들어가지 않도록
  const res = id
    ? await sb.from("events").update({ ...row, updated_at: new Date().toISOString() }).eq("id", id).select("id")
    : await sb.from("events").insert({ ...row, creator_id: me.id, created_by: me.name }).select("id");
  if (res.error || !res.data?.length) {
    if (btn) btn.disabled = false;
    return toast(res.error ? "저장에 실패했습니다" : "저장할 일정을 찾지 못했습니다");
  }
  toast(id ? "일정을 수정했습니다" : "일정을 등록했습니다");
  closeModal();
  route();
}

async function deleteEvent(id) {
  if (!confirm("이 일정을 삭제할까요? 전 직원의 달력에서 사라집니다.")) return;
  const { data, error } = await sb.from("events").delete().eq("id", id).select("id");
  if (error) return toast("삭제에 실패했습니다");
  if (!data?.length) return toast("삭제할 일정을 찾지 못했습니다 (이미 삭제되었을 수 있습니다)");
  toast("일정을 삭제했습니다");
  closeModal();
  route();
}

/* ---------- 하루·월간 브리핑 (아침 보고서 · 월 최종 정산서) ---------- */
async function loadKakaoReportStatus() {
  const slot = document.getElementById("kakao-report-slot");
  if (!slot) return;
  const reportDate = today();
  try {
    const { data: { session } } = await sb.auth.getSession();
    if (!session?.access_token) throw new Error("ERP 로그인이 필요합니다");
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/kakao-report/${reportDate}`, {
      headers: { Authorization: `Bearer ${session.access_token}` }, cache: "no-store",
    });
    if (!document.getElementById("kakao-report-slot")) return;
    if (resp.status === 404) {
      slot.innerHTML = `<div class="card-head"><h2>오전 8시 카톡 보고서</h2></div>
        <p style="font-size:13px;color:var(--text-sub)">${esc(reportDate)} 보고서는 아직 준비되지 않았습니다. 매일 오전 8시 전에 자동 생성됩니다.</p>`;
      return;
    }
    if (!resp.ok) throw new Error(`조회 실패(HTTP ${resp.status})`);
    const manifest = await resp.json();
    const button = `<button class="btn sm secondary" onclick="downloadKakaoReport('combined')" ${manifest.combined ? "" : "disabled"}>
      아침 보고서 한 장 받기${manifest.combined?.status === "확인 필요" ? " · 확인 필요" : ""}</button>`;
    slot.innerHTML = `<div class="card-head"><h2>오전 8시 카톡 보고서</h2></div>
      <p style="font-size:13px;color:var(--text-sub);margin:0 0 12px">${esc(reportDate)} · 생성 ${esc(manifest.generated_at || "-")} · 매출·공헌이익·자금일보·광고현황을 한 장에 담았습니다. 보내기 전 확인 표시를 봐 주세요.</p>
      <div>${button}</div>`;
  } catch (e) {
    if (document.getElementById("kakao-report-slot")) slot.innerHTML = `<div class="card-head"><h2>오전 8시 카톡 보고서</h2></div>
      <p style="font-size:13px;color:var(--red)">이미지 조회 실패: ${esc(String(e?.message || e))}</p>`;
  }
}

async function downloadKakaoReport(kind, date) {
  if (kind !== "combined") return;
  const { data: { session } } = await sb.auth.getSession();
  if (!session?.access_token) return toast("ERP 로그인이 필요합니다");
  const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? date : today();
  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/kakao-report/${reportDate}/${kind}`, {
      headers: { Authorization: `Bearer ${session.access_token}` }, cache: "no-store",
    });
    if (!resp.ok) throw new Error(`다운로드 실패(HTTP ${resp.status})`);
    const url = URL.createObjectURL(await resp.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = `rebirth_${reportDate}_${kind}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (e) { toast(String(e?.message || e)); }
}

// 2026-10-03 [ERP 7개 영역 재정리] 6. 하루·월간 브리핑 - 아침 보고서(하루) · 공헌이익·월 결산·월별 리포트(월간)를 한 곳에.
//   숫자는 새로 계산하지 않아요: 아침 보고서 PNG(VM) · 월 최종 정산서 PNG(VM) · 기존 화면 링크. 대시보드에 있던 카톡 보고서 카드를 옮겼어요.
function viewBriefing() {
  const month = today().slice(0, 7);
  return `<div class="brief">
    <section class="card" id="kakao-report-slot" style="margin:0 0 14px">
      <div class="card-head"><h2>오전 8시 카톡 보고서</h2></div>
      <p style="color:var(--text-sub);font-size:13px">오늘 아침 보고 이미지 한 장을 확인하는 중입니다.</p>
    </section>
    <section class="card" id="briefing-history"><div class="card-head"><h2>지난 아침 보고서</h2></div>
      <p style="color:var(--text-sub);font-size:13px">최근 7일 보고서를 확인하는 중입니다.</p></section>
    <section class="card" id="briefing-monthly"><div class="card-head"><h2>월간 브리핑</h2></div>
      <ul class="brief-links">
        <li><a href="#/profit">${Number(month.slice(5))}월 누적 잠정 공헌이익 · 확인할 일 ›</a></li>
        <li><a href="#/report">월별 리포트(6개월 순매출 · 매입) ›</a></li>
        <li><a href="#/ads">광고 현황(전일·7·14·30일) ›</a></li>
      </ul>
      <div class="brief-statements" id="briefing-statements"><p style="color:var(--text-sub);font-size:13px">월 최종 정산서 목록을 확인하는 중입니다.</p></div>
    </section>
  </div>`;
}

async function loadBriefingHistory() {
  const box = document.getElementById("briefing-history");
  const st = document.getElementById("briefing-statements");
  const { data: { session } } = await sb.auth.getSession();
  if (!session?.access_token) return;
  const H = { headers: { Authorization: `Bearer ${session.access_token}` }, cache: "no-store" };
  if (box) {
    const days = Array.from({ length: 7 }, (_, i) => addDaysStr(today(), -(i + 1)));
    const rows = await Promise.all(days.map(async d => {
      try {
        const r = await fetch(`${WING_SUBMIT_API_BASE}/api/kakao-report/${d}`, H);
        if (r.status === 404) return { d, state: "없음" };
        if (!r.ok) return { d, state: `조회 실패(HTTP ${r.status})` };
        const m = await r.json();
        return { d, state: m.combined?.status || "생성됨", at: m.generated_at, ok: !!m.combined };
      } catch (e) { return { d, state: "조회 실패" }; }
    }));
    if (document.getElementById("briefing-history")) box.innerHTML = `<div class="card-head"><h2>지난 아침 보고서</h2></div>
      <ul class="brief-hist">${rows.map(x => `<li><b>${esc(x.d)}</b> <span>${esc(x.state)}${x.at ? ` · 생성 ${esc(String(x.at).slice(5, 16).replace("T", " "))}` : ""}</span>
        ${x.ok ? `<button class="btn sm secondary" onclick="downloadKakaoReport('combined','${esc(x.d)}')">받기</button>` : ""}</li>`).join("")}</ul>`;
  }
  if (st) {
    try {
      const r = await fetch(`${WING_SUBMIT_API_BASE}/api/monthly-settlement/list`, H);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const items = (await r.json()).items || [];
      if (document.getElementById("briefing-statements")) st.innerHTML = items.length
        ? `<h3 class="brief-h3">월 최종 정산서</h3><ul class="brief-hist">${items.map(x => `<li><b>${esc(x.month)}</b> <span>${esc(x.status || "")}</span>
            ${x.png ? `<button class="btn sm secondary" onclick="downloadMonthlySettlement('${esc(x.month)}')">PNG 받기</button>` : ""}</li>`).join("")}</ul>`
        : `<p style="color:var(--text-sub);font-size:13px">보관된 월 최종 정산서가 없어요.</p>`;
    } catch (e) {
      if (document.getElementById("briefing-statements")) st.innerHTML = `<p style="color:var(--red);font-size:13px">월 최종 정산서 목록 조회 실패: ${esc(String(e?.message || e))}</p>`;
    }
  }
}

// 2026-10-01 월 최종 정산서 PNG - VM 비공개 보관(공개 저장소에 올리지 않음), ERP 로그인 JWT 로만 받음
async function downloadMonthlySettlement(month) {
  const { data: { session } } = await sb.auth.getSession();
  if (!session?.access_token) return toast("ERP 로그인이 필요합니다");
  if (!/^\d{4}-\d{2}$/.test(String(month || ""))) return toast("월 형식이 올바르지 않습니다");
  try {
    const resp = await fetch(`${WING_SUBMIT_API_BASE}/api/monthly-settlement/${month}/png`, {
      headers: { Authorization: `Bearer ${session.access_token}` }, cache: "no-store",
    });
    if (!resp.ok) throw new Error(resp.status === 404 ? `${month} 최종 정산서가 아직 없어요` : `다운로드 실패(HTTP ${resp.status})`);
    const url = URL.createObjectURL(await resp.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = `rebirth_coupang_settlement_${month}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (e) { toast(String(e?.message || e)); }
}

function prevMonthOf(ym) {
  const [y, m] = String(ym).split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}


/* ---------- 자금일보 ---------- */
const CASH_CATS_IN = ["판매대금", "정산금", "대표 입금", "기타 입금"];
const CASH_CATS_OUT = ["매입대금", "경비", "광고비", "급여", "세금·공과", "기타 출금"];
let cashDate = today();
let cashAccounts = [];
let cashTxns = [];
let cashPlans = [];

function lastBankStatementAt(txns) {
  const dated = txns.filter(t => /BANK_STMT(?:_|:)/.test(String(t.memo || "")))
    .map(t => {
      const time = String(t.memo || "").match(/통장 (\d{2}:\d{2}:\d{2})/);
      return `${t.date} ${time ? time[1] : "00:00:00"}`;
    });
  return dated.sort().at(-1) || null;
}

// 2026-10-02 자금일보 통장 최신화 - 은행 '거래내역조회' 엑셀 → VM 대사(확인 → 반영). js/bank_statement_upload.js
async function uploadBankStatement(input) {
  const file = input.files && input.files[0];
  input.value = "";
  if (!file) return;
  const { data: { session } } = await sb.auth.getSession();
  if (!session?.access_token) return toast("ERP 로그인이 필요합니다");
  const btn = document.getElementById("bank-upload-btn");
  if (btn) { btn.disabled = true; btn.textContent = "통장 파일 확인 중…"; }
  try {
    const r = await BankStatementUpload.run(file, { base: WING_SUBMIT_API_BASE, token: session.access_token });
    toast(r.text);
    if (r.applied) route();
  } catch (e) {
    toast(`통장 파일 처리 실패: ${String(e?.message || e)}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "통장 파일 올리기"; }
  }
}

function addDaysStr(base, n) {
  const d = new Date(base + "T00:00:00");
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// 예정 입출금을 향후 days일 발생분으로 전개 (매월 반복 포함)
function planOccurrences(plans, startStr, days) {
  const endStr = addDaysStr(startStr, days);
  const occ = [];
  for (const p of plans) {
    if (p.repeat === "매월") {
      const dom = Number(p.date.slice(8, 10));
      const base = new Date(startStr + "T00:00:00");
      for (let m = 0; m <= 2; m++) {
        const y = base.getFullYear(), mo = base.getMonth() + m;
        const lastDay = new Date(y, mo + 1, 0).getDate();
        const dd = new Date(y, mo, Math.min(dom, lastDay));
        const ds = `${dd.getFullYear()}-${pad2(dd.getMonth() + 1)}-${pad2(dd.getDate())}`;
        if (ds >= startStr && ds <= endStr && ds >= p.date) occ.push({ ...p, occDate: ds });
      }
    } else if (p.date <= endStr) {
      // 예정일이 지났는데 아직 처리 안 된 건도 포함해야 함 (빠지면 자금이 여유 있어 보임)
      occ.push({ ...p, occDate: p.date, overdue: p.date < startStr });
    }
  }
  return occ.sort((a, b) => a.occDate.localeCompare(b.occDate) || (a.kind === "입금" ? -1 : 1));
}

async function viewCash() {
  const [accRes, txnRes, planRes] = await Promise.all([
    sb.from("cash_accounts").select("*").order("created_at"),
    sb.from("cash_txns").select("*").order("date").order("created_at"),
    sb.from("cash_plans").select("*").order("date"),
  ]);
  cashAccounts = accRes.data || [];
  cashTxns = txnRes.data || [];
  cashPlans = planRes.data || [];

  if (!cashAccounts.length) {
    return `
      <div class="card">
        <h2>자금일보 시작하기</h2>
        <p style="color:var(--text-sub);font-size:13.5px;margin-bottom:14px">
          계좌와 기초잔액을 등록하면, 이후 입출금만 입력해도 잔액이 자동 계산됩니다.
        </p>
        <button class="btn" onclick="openCashAccountModal()">＋ 계좌 등록</button>
      </div>`;
  }

  // 계좌별: 전일잔액 = 기초잔액 + (선택일 이전 입금-출금), 당일 입출금, 당일잔액
  const rows = cashAccounts.map(a => {
    const mine = cashTxns.filter(t => t.account_id === a.id);
    const before = mine.filter(t => t.date < cashDate)
      .reduce((s, t) => s + (t.kind === "입금" ? 1 : -1) * Number(t.amount), 0);
    const dayIn = mine.filter(t => t.date === cashDate && t.kind === "입금")
      .reduce((s, t) => s + Number(t.amount), 0);
    const dayOut = mine.filter(t => t.date === cashDate && t.kind === "출금")
      .reduce((s, t) => s + Number(t.amount), 0);
    const prev = Number(a.initial_balance) + before;
    return { a, prev, dayIn, dayOut, bal: prev + dayIn - dayOut };
  });
  const tot = rows.reduce((s, r) => ({ prev: s.prev + r.prev, dayIn: s.dayIn + r.dayIn, dayOut: s.dayOut + r.dayOut, bal: s.bal + r.bal }),
    { prev: 0, dayIn: 0, dayOut: 0, bal: 0 });
  const dayList = cashTxns.filter(t => t.date === cashDate)
    .sort((x, y) => (y.created_at || "").localeCompare(x.created_at || ""));
  const accName = id => { const a = cashAccounts.find(x => x.id === id); return a ? a.name : "?"; };

  // ===== 다음 달 20일까지 자금 예측 =====
  // 실제 잔액에는 '오늘까지 실제로 오간 돈'만 포함 (미래 날짜 거래는 아직 통장에 없음)
  const futureTxns = cashTxns.filter(t => t.date > today());
  const curBal = cashAccounts.reduce((s, a) =>
    s + Number(a.initial_balance) + cashTxns.filter(t => t.account_id === a.id && t.date <= today())
      .reduce((ss, t) => ss + (t.kind === "입금" ? 1 : -1) * Number(t.amount), 0), 0);
  const forecastEnd = ripacoEstimatedPayDate(today());
  const forecastDays = Math.round((new Date(forecastEnd + "T00:00:00Z") - new Date(today() + "T00:00:00Z")) / 86400000);
  // 2026-10-22 [대표 지시] 발주 화면과 같은 계산으로 '예상(매입 전 발주)' 도 함께 보여 줘요.
  //   cash_plans(확정)과 겹치지 않게 PurchasePayments 가 골라 주고(같은 발주가 매입되면 예상이 사라짐),
  //   예상·확정을 섞지 않고 따로 표시합니다. 조회만 하고 cash_plans 를 만들지 않아요.
  let payModel = null;
  if (globalThis.PurchasePayments) {
    try { payModel = await PurchasePayments.load(sb, { today: today() }); } catch (e) { payModel = { error: String(e && e.message || e) }; }
  }
  // 예상(매입 전)·확정 운반비·예정출금 미생성분·확인된 지급을 같은 모델에서 받아 자금일보 잔액에 반영해요.
  const estPlans = (payModel && !payModel.error && globalThis.PurchasePayments.cashAdjustments
    ? PurchasePayments.cashAdjustments(payModel, { from: today(), to: forecastEnd }) : []) || [];
  const estInRange = estPlans.filter(o => o.date >= today() && o.date <= forecastEnd);
  const occConfirmed = planOccurrences(cashPlans, today(), forecastDays);
  const occ = occConfirmed.concat(estInRange).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  let runBal = curBal, runBalConfirmed = curBal;
  const projRows = occ.map(o => {
    const delta = (o.kind === "입금" ? 1 : -1) * Number(o.amount);
    runBal += delta;
    if (!o.estimate) runBalConfirmed += delta;
    return { ...o, bal: runBal, balConfirmed: runBalConfirmed };
  });
  const planIn = occ.filter(o => o.kind === "입금").reduce((s, o) => s + Number(o.amount), 0);
  const planOut = occConfirmed.filter(o => o.kind === "출금").reduce((s, o) => s + Number(o.amount), 0);
  const planOutEst = estInRange.reduce((s, o) => s + (o.kind === "입금" ? -1 : 1) * Number(o.amount), 0);
  const minRow = projRows.reduce((m, r) => (m === null || r.bal < m.bal) ? r : m, null);
  const bankAsOf = lastBankStatementAt(cashTxns);

  return `
    <div class="card" style="border:1.5px solid ${bankAsOf?.slice(0, 10) === today() ? 'var(--green)' : 'var(--amber)'}">
      <b>통장 대사:</b> ${bankAsOf ? `${esc(bankAsOf)} 기준 · 이후 거래는 아직 확인되지 않았습니다.` : '통장 거래내역 대사 기록이 없습니다.'}
      은행에서 받은 '거래내역조회' 엑셀을 올리면 ERP에 없는 실제 입출금만 맞춰 반영합니다.
      <div style="margin-top:8px"><button class="btn sm" id="bank-upload-btn" onclick="document.getElementById('bank-upload-input').click()">통장 파일 올리기</button>
        <input type="file" id="bank-upload-input" accept=".xlsx" style="display:none" onchange="uploadBankStatement(this)"></div>
    </div>
    <div class="grid-stats">
      <div class="stat"><div class="stat-label">${cashDate} 총 잔액 (실제)</div>
        <div class="stat-value blue">₩${fmt(tot.bal)}</div></div>
      <div class="stat"><div class="stat-label">당일 입금</div>
        <div class="stat-value green">₩${fmt(tot.dayIn)}</div></div>
      <div class="stat"><div class="stat-label">당일 출금</div>
        <div class="stat-value red">₩${fmt(tot.dayOut)}</div></div>
      <div class="stat"><div class="stat-label">들어올 돈 (다음 달 20일까지)</div>
        <div class="stat-value green">+₩${fmt(planIn)}</div></div>
    </div>

    ${futureTxns.length ? `
    <div class="card" style="border:2px solid #d9480f">
      <h2 style="color:#d9480f">⚠️ 아직 들어오지 않은 돈이 '실제 거래'로 기록돼 있습니다</h2>
      <p style="font-size:13.5px;color:var(--text-sub);margin:6px 0 12px">
        아래 ${futureTxns.length}건은 <b>오늘(${today()}) 이후 날짜</b>인데 실제 입출금 내역에 들어가 있습니다.
        예정된 돈이라면 <b>[예정으로 옮기기]</b>를 눌러 주세요 — 실제 잔액에서 빠지고 '들어올 돈'으로 관리됩니다.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>날짜</th><th>구분</th><th class="num">금액</th><th>적요</th><th></th></tr></thead>
        <tbody>${futureTxns.map(t => `
          <tr>
            <td><b>${esc(t.date)}</b></td>
            <td>${t.kind === "입금" ? '<span class="chip approved">입금</span>' : '<span class="chip rejected">출금</span>'}</td>
            <td class="num"><b>${t.kind === "입금" ? "+" : "−"}₩${fmt(t.amount)}</b></td>
            <td>${esc(t.memo || t.category)}</td>
            <td style="white-space:nowrap">
              <button class="btn sm" onclick="convertTxnToPlan('${t.id}')">예정으로 옮기기</button>
              <button class="btn sm danger" onclick="deleteCashTxn('${t.id}')">삭제</button></td>
          </tr>`).join("")}
        </tbody>
      </table></div>
    </div>` : ""}

    <div class="card">
      <div class="card-head"><h2>계좌별 자금 현황</h2>
        <div style="display:flex;gap:8px;align-items:center">
          <input type="date" value="${cashDate}" style="border:1.5px solid var(--line);border-radius:9px;padding:8px 12px"
            onchange="if(this.value){cashDate=this.value;route()}else{this.value=cashDate}">
          <button class="btn sm secondary" onclick="openCashAccountModal()">＋ 계좌</button>
        </div></div>
      <div class="table-wrap"><table>
        <thead><tr><th>계좌</th><th class="num">전일잔액</th><th class="num">당일입금</th><th class="num">당일출금</th><th class="num">당일잔액</th></tr></thead>
        <tbody>
          ${rows.map(r => `
          <tr>
            <td><b>${esc(r.a.name)}</b>
              <button class="btn-ghost" title="계좌 수정" style="font-size:12px" onclick="openCashAccountModal('${r.a.id}')">✎</button>
              ${r.a.bank ? `<br><small style="color:var(--text-sub)">${esc(r.a.bank)}</small>` : ""}</td>
            <td class="num">₩${fmt(r.prev)}</td>
            <td class="num" style="color:var(--green)">${r.dayIn ? "+₩" + fmt(r.dayIn) : "—"}</td>
            <td class="num" style="color:var(--red)">${r.dayOut ? "−₩" + fmt(r.dayOut) : "—"}</td>
            <td class="num" style="font-weight:800">₩${fmt(r.bal)}</td>
          </tr>`).join("")}
          <tr style="background:var(--brand-light)">
            <td><b>합계</b></td>
            <td class="num"><b>₩${fmt(tot.prev)}</b></td>
            <td class="num" style="color:var(--green)"><b>+₩${fmt(tot.dayIn)}</b></td>
            <td class="num" style="color:var(--red)"><b>−₩${fmt(tot.dayOut)}</b></td>
            <td class="num" style="font-weight:800"><b>₩${fmt(tot.bal)}</b></td>
          </tr>
        </tbody>
      </table></div>
    </div>

    <div class="card" ${minRow && minRow.bal < 0 ? 'style="border:2px solid var(--red)"' : ""}>
      <div class="card-head"><h2>📅 들어올 돈 · 나갈 돈 (${esc(forecastEnd)}까지)</h2>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <button class="btn sm" onclick="openPlanModal('입금')">＋ 들어올 돈</button>
          <button class="btn sm secondary" onclick="openPlanModal('출금')">＋ 나갈 돈</button>
          ${minRow && minRow.bal < 0
            ? `<span class="chip rejected">⚠️ ${esc(minRow.occDate.slice(5))} 자금 부족 예상</span>`
            : '<span class="chip approved">기간 내 부족 예상 없음</span>'}
        </div></div>
      <p style="font-size:13px;color:var(--text-sub);margin:-4px 0 12px">
        들어올 돈·나갈 돈의 <b>예정</b>을 등록하면, 자금이 언제 부족해질지 미리 보여줍니다.</p>
      <div class="grid-stats">
        <div class="stat"><div class="stat-label">현재 잔액</div>
          <div class="stat-value blue">₩${fmt(curBal)}</div></div>
        <div class="stat"><div class="stat-label">다음 달 20일까지 예정 입금</div>
          <div class="stat-value green">+₩${fmt(planIn)}</div></div>
        <div class="stat"><div class="stat-label">다음 달 20일까지 예정 출금(확정) · 매입월 다음 달 20일 지급</div>
          <div class="stat-value red">−₩${fmt(planOut)}</div>
          <small style="color:var(--text-sub);font-size:11.5px">매입 입력된 상품대금 · 발주 화면 '확정' 과 같은 금액</small></div>
        <div class="stat"><div class="stat-label">＋ 예상·운반비·대사 조정</div>
          <div class="stat-value ${planOutEst ? "red" : ""}">−₩${fmt(planOutEst)}</div>
          <small style="color:var(--text-sub);font-size:11.5px">${estInRange.length}건 ·
            ${["ESTIMATE", "FREIGHT", "PLAN_MISSING", "PAID_OFFSET"].map(k => {
              const n = estInRange.filter(o => o.type === k).length;
              return n ? `${{ ESTIMATE: "예상(매입 전)", FREIGHT: "확정 운반비", PLAN_MISSING: "예정출금 미생성분", PAID_OFFSET: "확인된 지급 차감" }[k]} ${n}` : "";
            }).filter(Boolean).join(" · ") || "없음"}</small></div>
        <div class="stat"><div class="stat-label">다음 달 20일 예상 잔액<br><small style="font-weight:400">※ 이월 미지급 제외</small></div>
          <div class="stat-value ${curBal + planIn - planOut - planOutEst < 0 ? "red" : ""}">₩${fmt(curBal + planIn - planOut - planOutEst)}</div>
          <small style="color:var(--text-sub);font-size:11.5px">확정만 반영하면 ₩${fmt(curBal + planIn - planOut)}${
            payModel && !payModel.error && payModel.carry && payModel.carry.total
              ? `<br><b style="color:var(--amber)">이월 미지급 ₩${fmt(payModel.carry.total)} 빼면 ₩${fmt(curBal + planIn - planOut - planOutEst - payModel.carry.total)}</b> - 가용잔액이 아니에요`
              : ""}</small></div>
      </div>
      ${payModel && !payModel.error && payModel.carry && payModel.carry.count ? `<p style="margin:10px 0 0;padding:10px 12px;
        border:1px solid var(--amber);background:var(--amber-bg);border-radius:9px;font-size:12.5px;line-height:1.7">
        ⚠ <b>이월 미지급 ₩${fmt(payModel.carry.total)}</b> - 지급일이 지났는데 통장에서 확인되지 않은 금액이에요
        (${payModel.carry.dates.map(x => `${esc(x.date)} ₩${fmt(x.amount)}`).join(" · ")}).
        날짜가 지나 아래 미래 예측에는 <b>들어가지 않습니다</b> - 위 '예상 잔액' 은 이 금액을 뺀 뒤의 돈이 아니에요(가용잔액 아님).
        통장에서 지급을 확인하거나 예정을 다시 잡아 주세요.</p>` : ""}
      ${payModel && !payModel.error ? `<p style="color:var(--text-sub);font-size:12.5px;margin:10px 0 0;line-height:1.7">
        발주 화면과 같은 계산이에요(매입월 다음 달 20일 · VAT 포함 · 운반비 별도).
        ${payModel.due.date ? `${esc(payModel.due.date)} 기준 확정 ₩${fmt(payModel.due.confirmed.total)} ·
          예상 ₩${fmt(payModel.due.estimated.total)} ·
          확정 운반비 ${payModel.due.freightConfirmed ? `＋₩${fmt(payModel.due.freightConfirmed)}` : "없음(미확정은 더하지 않아요)"} ·
          확인된 지급 ${payModel.due.paid ? `－₩${fmt(payModel.due.paid)}` : "없음(지급 확인 필요)"} ·
          미지급(확정 전) ₩${fmt(payModel.due.outstanding)}` : ""}
        <a href="#/po" style="color:var(--brand)"> 발주·입고·지급에서 보기 ›</a></p>` : ""}

      <h2 style="font-size:14.5px;margin:16px 0 10px">잔액 흐름 (예정 반영)</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>예정일</th><th>내용</th><th class="num">금액</th><th class="num">예상 잔액</th><th></th></tr></thead>
        <tbody>${projRows.length ? projRows.map(r => `
          <tr>
            <td>${esc(r.occDate)}</td>
            <td><b>${esc(r.title)}</b>${r.repeat === "매월" ? ' <span class="chip mine">매월</span>' : ""}
              ${r.estimate ? ` <span class="chip progress">${{ ESTIMATE: "예상 · 매입 전", FREIGHT: "확정 운반비", PLAN_MISSING: "예정출금 미생성", PAID_OFFSET: "확인된 지급" }[r.type] || "예상"}</span>` : ""}
              ${r.overdue ? ' <span class="chip rejected">예정일 지남</span>' : ""}</td>
            <td class="num" style="color:${r.kind === "입금" ? "var(--green)" : "var(--red)"}">${r.kind === "입금" ? "+" : "−"}₩${fmt(r.amount)}</td>
            <td class="num" style="font-weight:800;color:${r.bal < 0 ? "var(--red)" : "var(--text)"}">₩${fmt(r.bal)}</td>
            <td>${r.estimate ? `<span style="color:var(--text-sub);font-size:11.5px">${r.type === "ESTIMATE" ? "매입 입력하면 확정" : "대사 조정"}</span>`
              : `<button class="btn sm danger" onclick="deleteErpRow('cash_plans','${r.id}')">삭제</button>`}</td>
          </tr>`).join("") : `<tr><td colspan="5" class="empty">다음 달 20일까지 예정된 입출금이 없습니다 — 결제 예정·정산 예정을 등록해 두세요</td></tr>`}
        </tbody>
      </table></div>
      <p style="color:var(--text-sub);font-size:12px;margin-top:10px">
        ※ 예상 잔액 = 현재 잔액 + 예정 입금 − 예정 출금(확정) − 예상 출금(매입 전 발주), 날짜순 누적. 실제 입출금이 일어나면 위의 '입출금 입력'에 기록하고, 여기 계획은 삭제하세요.<br>
        ※ '예상 · 매입 전' 줄은 발주서만 있고 매입 입력이 아직 없는 건이에요. 매입을 넣으면 자동으로 확정 예정출금으로 바뀌고 예상에서 빠집니다(이중 합산 없음).<br>
        ※ '매월 반복' 계획은 삭제하면 반복 전체가 삭제됩니다.
      </p>
    </div>

    <div class="card">
      <h2>입출금 입력</h2>
      <div class="form-grid">
        <div class="field"><label>일자</label><input id="c-date" type="date" value="${cashDate}"></div>
        <div class="field"><label>계좌 *</label>
          <select id="c-account">
            ${cashAccounts.length > 1 ? '<option value="">계좌를 선택하세요</option>' : ""}
            ${cashAccounts.map(a => `<option value="${a.id}">${esc(a.name)}</option>`).join("")}</select></div>
        <div class="field"><label>구분 *</label>
          <select id="c-kind" onchange="refreshCashCats()">
            <option value="입금">입금 (+)</option>
            <option value="출금">출금 (−)</option>
          </select></div>
        <div class="field"><label>분류</label>
          <select id="c-cat">${CASH_CATS_IN.map(c => `<option>${c}</option>`).join("")}</select></div>
        <div class="field"><label>금액(원) *${vatTagCash()}</label><input id="c-amount" type="text" inputmode="numeric" class="comma" placeholder="0"></div>
        <div class="field"><label>적요</label><input id="c-memo" placeholder="예) 쿠팡 정산, OO상사 대금" maxlength="100"></div>
      </div>
      <p style="font-size:12px;color:var(--text-sub);margin:-4px 0 8px">
        ※ 자금일보는 <b>통장에 실제로 오간 금액</b>을 그대로 적습니다. 부가세를 따로 계산하지 마세요.
        (부가세 신고용 계산은 🧾 부가세 화면에서 자동으로 합니다)</p>
      <div class="modal-actions"><button class="btn" id="btn-save-txn" onclick="saveCashTxn()">저장</button></div>
    </div>

    <div class="card">
      <h2>${cashDate} 입출금 내역 (${dayList.length}건)</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>계좌</th><th>구분</th><th>분류</th><th class="num">금액</th><th>적요</th><th>입력자</th><th></th></tr></thead>
        <tbody>${dayList.length ? dayList.map(t => `
          <tr>
            <td>${esc(accName(t.account_id))}</td>
            <td>${t.kind === "입금" ? '<span class="chip approved">입금</span>' : '<span class="chip rejected">출금</span>'}</td>
            <td>${esc(t.category)}</td>
            <td class="num" style="font-weight:700;color:${t.kind === "입금" ? "var(--green)" : "var(--red)"}">
              ${t.kind === "입금" ? "+" : "−"}₩${fmt(t.amount)}</td>
            <td style="max-width:160px;overflow:hidden;text-overflow:ellipsis">${esc(t.memo)}</td>
            <td>${esc(t.created_by)}</td>
            <td><button class="btn sm danger" onclick="deleteCashTxn('${t.id}')">삭제</button></td>
          </tr>`).join("") : `<tr><td colspan="7" class="empty">해당 일자 입출금이 없습니다</td></tr>`}
        </tbody>
      </table></div>
    </div>`;
}

function refreshCashCats() {
  const kind = document.getElementById("c-kind").value;
  const cats = kind === "입금" ? CASH_CATS_IN : CASH_CATS_OUT;
  document.getElementById("c-cat").innerHTML = cats.map(c => `<option>${c}</option>`).join("");
}

function openCashAccountModal(id) {
  const a = id ? cashAccounts.find(x => x.id === id) : null;
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>${a ? "계좌 수정" : "계좌 등록"}</h3>
        <div class="form-grid">
          <div class="field"><label>계좌명 *</label><input id="a-name" value="${esc(a?.name || "")}" placeholder="예) 기업은행 주거래" maxlength="30"></div>
          <div class="field"><label>은행/비고</label><input id="a-bank" value="${esc(a?.bank || "")}" placeholder="예) 기업은행 123-456" maxlength="40"></div>
          <div class="field full"><label>기초잔액(원) *</label><input id="a-balance" type="text" inputmode="numeric" class="comma" value="${a ? fmt(a.initial_balance) : ""}" placeholder="자금일보 시작 시점의 잔액">
            <p style="color:var(--text-sub);font-size:12px;margin-top:4px">자금일보 시작 시점의 통장 잔액입니다. 수정하면 모든 날짜의 잔액이 다시 계산됩니다.</p></div>
        </div>
        <div class="modal-actions" style="justify-content:space-between">
          <span>${a ? `<button class="btn danger" onclick="deleteCashAccount('${a.id}')">계좌 삭제</button>` : ""}</span>
          <span style="display:flex;gap:10px">
            <button class="btn secondary" onclick="closeModal()">취소</button>
            <button class="btn" id="btn-save-acc" onclick="saveCashAccount('${id || ""}')">${a ? "저장" : "등록"}</button>
          </span>
        </div>
      </div>
    </div>`;
}

async function saveCashAccount(id) {
  const name = document.getElementById("a-name").value.trim();
  if (!name) return toast("계좌명을 입력해 주세요");
  const balRaw = document.getElementById("a-balance").value.trim();
  // 비워두면 0으로 저장되어 이후 모든 잔액이 틀어짐
  if (balRaw === "") return toast("기초잔액을 입력해 주세요 (없으면 0을 입력)");
  const data = {
    name,
    bank: document.getElementById("a-bank").value.trim(),
    initial_balance: numOf(balRaw),
  };
  const btn = document.getElementById("btn-save-acc");
  if (btn) btn.disabled = true; // 계좌가 두 번 등록되면 기초잔액이 이중 계상됨
  const res = id
    ? await sb.from("cash_accounts").update(data).eq("id", id).select("id")
    : await sb.from("cash_accounts").insert(data).select("id");
  if (res.error) { if (btn) btn.disabled = false; return toast("저장에 실패했습니다"); }
  if (!res.data?.length) { if (btn) btn.disabled = false; return toast("처리할 계좌를 찾지 못했습니다"); }
  toast(id ? "계좌가 수정되었습니다" : "계좌가 등록되었습니다");
  closeModal();
  route();
}

async function deleteCashAccount(id) {
  const cnt = cashTxns.filter(t => t.account_id === id).length;
  if (!confirm(`이 계좌를 삭제할까요?${cnt ? `\n입출금 내역 ${cnt}건도 함께 삭제됩니다.` : ""}`)) return;
  const { error } = await sb.from("cash_accounts").delete().eq("id", id);
  if (error) return toast("삭제에 실패했습니다");
  toast("계좌가 삭제되었습니다");
  closeModal();
  route();
}

async function saveCashTxn() {
  const amount = numOf(document.getElementById("c-amount").value) || 0;
  if (amount <= 0) return toast("금액을 입력해 주세요");
  const date = document.getElementById("c-date").value;
  if (!date) return toast("일자를 선택해 주세요");
  const kind = document.getElementById("c-kind").value;
  // 아직 오지 않은 날짜 = 실제 거래가 아니라 '예정' — 잔액에 섞이지 않게 계획으로 유도
  if (date > today()) {
    // '취소'가 저장으로 이어지면 안 됨 — 취소는 항상 아무 일도 일어나지 않아야 함
    alert(
      `${date}는 아직 오지 않은 날짜입니다.\n\n`
      + `실제 입출금은 통장에 돈이 오간 뒤에 기록하는 곳입니다.\n`
      + `아직 ${kind === "입금" ? "들어오지" : "나가지"} 않은 돈은 '들어올 돈·나갈 돈(예정)'으로 등록해 주세요.\n\n`
      + `[확인]을 누르면 예정 등록 창이 열립니다.`);
    openPlanModal(kind, {
      date, amount,
      title: document.getElementById("c-memo").value.trim()
        || document.getElementById("c-cat").value
        || (kind === "입금" ? "입금 예정" : "출금 예정"),
    });
    return;
  }
  const accountId = document.getElementById("c-account").value;
  if (!accountId) return toast("계좌를 선택해 주세요");
  const btn = document.getElementById("btn-save-txn");
  if (btn) btn.disabled = true; // 연타로 같은 입출금이 두 번 기록되는 것 방지
  const { error } = await sb.from("cash_txns").insert({
    date,
    account_id: accountId,
    kind,
    category: document.getElementById("c-cat").value,
    amount,
    memo: document.getElementById("c-memo").value.trim(),
    created_by: me.name,
  });
  if (error) { if (btn) btn.disabled = false; return toast("저장에 실패했습니다"); }
  toast("저장되었습니다");
  cashDate = date;
  route();
}

function openPlanModal(kind, preset) {
  const isIn = kind === "입금";
  document.getElementById("modal-root").innerHTML = `
    <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
      <div class="modal">
        <h3>${isIn ? "💵 들어올 돈 등록" : "💸 나갈 돈 등록"}</h3>
        <p style="font-size:13px;color:var(--text-sub);margin:4px 0 12px">
          ${isIn
            ? "들어올 예정인 돈 (자본금·정산금 등)"
            : "나갈 예정인 돈 (매입대금·급여·세금 등)"} — 예정 흐름에만 반영됩니다.</p>
        <div class="form-grid">
          <div class="field"><label>${isIn ? "입금" : "출금"} 예정일 *</label>
            <input id="cp-date" type="date" value="${esc(preset?.date || addDaysStr(today(), 7))}"></div>
          <div class="field"><label>금액(원) *</label>
            <input id="cp-amount" type="text" inputmode="numeric" class="comma" value="${cfv(preset?.amount)}" placeholder="0"></div>
          <div class="field full"><label>내용 *</label>
            <input id="cp-title" value="${esc(preset?.title || "")}" maxlength="60"
              placeholder="${isIn ? "예) 자본금 추가 입금" : "예) 한빛유통 매입대금"}"></div>
          <div class="field full"><label>반복</label>
            <select id="cp-repeat">
              <option value="없음">한 번만</option>
              <option value="매월">매월 반복 (급여·임대료 등)</option>
            </select></div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick="closeModal()">취소</button>
          <button class="btn" id="btn-cp-save" onclick="saveCashPlan('${kind}'${preset?.fromTxnId ? `,'${preset.fromTxnId}'` : ""})">등록</button>
        </div>
      </div>
    </div>`;
  document.getElementById("cp-title").focus();
}

async function saveCashPlan(kind, fromTxnId) {
  const title = document.getElementById("cp-title").value.trim();
  const amount = numOf(document.getElementById("cp-amount").value) || 0;
  const date = document.getElementById("cp-date").value;
  if (!title) return toast("내용을 입력해 주세요");
  if (amount <= 0) return toast("금액을 입력해 주세요");
  if (!date) return toast("예정일을 선택해 주세요");
  const btn = document.getElementById("btn-cp-save");
  if (btn) btn.disabled = true;
  const { error } = await sb.from("cash_plans").insert({
    date, title, amount,
    kind: kind || document.getElementById("cp-kind")?.value || "출금",
    repeat: document.getElementById("cp-repeat").value,
    created_by: me.name,
  });
  if (error) { if (btn) btn.disabled = false; return toast("저장에 실패했습니다"); }
  // 실제 거래에서 옮겨온 경우, 원래 거래는 삭제 (잔액 이중 계산 방지)
  if (fromTxnId) {
    const del = await sb.from("cash_txns").delete().eq("id", fromTxnId).select("id");
    if (del.error || !del.data?.length) {
      closeModal(); route();
      return toast("예정은 등록됐지만 원래 거래가 지워지지 않았습니다 — 실제 거래에서 직접 삭제해 주세요");
    }
  }
  toast(fromTxnId ? "예정으로 옮겼습니다" : "등록되었습니다");
  closeModal();
  route();
}

// 미래 날짜로 잘못 기록된 실제 거래 → 예정으로 이동
function convertTxnToPlan(id) {
  const t = cashTxns.find(x => x.id === id);
  if (!t) return;
  openPlanModal(t.kind, {
    date: t.date, amount: Number(t.amount),
    title: t.memo || t.category || (t.kind === "입금" ? "입금 예정" : "출금 예정"),
    fromTxnId: id,
  });
}

async function deleteCashTxn(id) {
  if (!confirm("이 내역을 삭제할까요?")) return;
  const { error } = await sb.from("cash_txns").delete().eq("id", id);
  if (error) return toast("삭제에 실패했습니다");
  toast("삭제되었습니다");
  route();
}

/* ---------- 화면: 설정 ---------- */
async function viewSettings() {
  await loadVehicleSpecs();
  const pushSupported = "serviceWorker" in navigator && "PushManager" in window && typeof Notification !== "undefined";
  const perm = pushSupported ? Notification.permission : "unsupported";
  const pushStatus =
    perm === "granted" ? '<span class="chip approved">켜짐</span>' :
    perm === "denied" ? '<span class="chip rejected">차단됨 (브라우저 설정에서 허용 필요)</span>' :
    perm === "unsupported" ? '<span class="chip waiting">미지원</span>' :
    '<span class="chip waiting">꺼짐</span>';
  return `
    <div class="card">
      <h2>비밀번호 변경</h2>
      <p style="color:var(--text-sub);font-size:13px;margin-bottom:12px">
        새 비밀번호는 다음 로그인부터 적용됩니다.
      </p>
      <div class="form-grid">
        <div class="field"><label>새 비밀번호 (6자 이상) *</label>
          <input id="pw-new" type="password" autocomplete="new-password" placeholder="새 비밀번호"></div>
        <div class="field"><label>새 비밀번호 확인 *</label>
          <input id="pw-new2" type="password" autocomplete="new-password" placeholder="한 번 더 입력"></div>
      </div>
      <div class="modal-actions"><button class="btn" id="btn-pw" onclick="changePassword()">비밀번호 변경</button></div>
    </div>

    <div class="card">
      <div class="card-head"><h2>결재 알림</h2>${pushStatus}</div>
      <p style="color:var(--text-sub);font-size:13.5px;margin-bottom:12px">
        결재·승인 알림을 이 기기로 받습니다. 기기마다 한 번 켜 주세요.
        (아이폰: <b>홈 화면에 추가</b> 후)
      </p>
      <button class="btn" onclick="ensurePushSubscribed(true).then(()=>route())">🔔 이 기기에서 알림 켜기</button>
    </div>

    <div class="card">
      <h2>🏢 회사 정보</h2>
      <p style="color:var(--text-sub);font-size:13px;margin-bottom:12px">
        발주서에 찍히는 회사 정보입니다.</p>
      <div class="form-grid">
        <div class="field"><label>상호 *</label><input id="co-name" value="${esc(companyCfg.name)}" maxlength="40"></div>
        <div class="field"><label>사업자등록번호</label><input id="co-biz" value="${esc(companyCfg.biz_no)}" placeholder="000-00-00000" maxlength="20"></div>
        <div class="field"><label>대표자</label><input id="co-ceo" value="${esc(companyCfg.ceo)}" maxlength="20"></div>
        <div class="field"><label>연락처</label><input id="co-phone" value="${esc(companyCfg.phone)}" placeholder="02-000-0000" maxlength="20"></div>
        <div class="field full"><label>주소</label><input id="co-addr" value="${esc(companyCfg.addr)}" maxlength="100"></div>
        <div class="field full"><label>이메일</label><input id="co-email" value="${esc(companyCfg.email)}" maxlength="60"></div>
        <div class="field"><label>광고비율 경보 기준(%) <small style="color:var(--text-sub);font-weight:400">— 매출 대비 광고비</small></label>
          <input id="co-adlimit" type="number" step="0.5" min="0" value="${companyCfg.ad_ratio_limit ?? 15}" placeholder="15"></div>
      </div>
      <div class="modal-actions"><button class="btn" id="btn-co-save" onclick="saveCompanyCfg()">저장</button></div>
    </div>

    <div class="card">
      <h2>🧾 부가세 기준</h2>
      <p style="color:var(--text-sub);font-size:13px;margin-bottom:12px">
        입력 금액에 부가세가 <b>포함되는지</b> 정합니다 — 이익 계산의 기준이 됩니다.</p>
      <div class="form-grid">
        <div class="field"><label>부가세 계산</label>
          <select id="vat-enabled">
            <option value="1" ${vatCfg.enabled ? "selected" : ""}>사용 (일반과세자)</option>
            <option value="0" ${!vatCfg.enabled ? "selected" : ""}>사용 안 함 (간이과세자·면세사업자)</option>
          </select></div>
        <div class="field"><label>제품 마스터의 <b>판매가</b></label>
          <select id="vat-sale">
            <option value="1" ${vatCfg.salePriceIncludesVat ? "selected" : ""}>부가세 포함 (쿠팡·스마트스토어 판매가)</option>
            <option value="0" ${!vatCfg.salePriceIncludesVat ? "selected" : ""}>부가세 별도</option>
          </select></div>
        <div class="field"><label>제품 마스터의 <b>원가</b> · 매입 단가</label>
          <select id="vat-buy">
            <option value="0" ${!vatCfg.purchaseCostIncludesVat ? "selected" : ""}>부가세 별도 (세금계산서 공급가액)</option>
            <option value="1" ${vatCfg.purchaseCostIncludesVat ? "selected" : ""}>부가세 포함</option>
          </select></div>
        <div class="field"><label>수수료 · 배송비 · 광고비</label>
          <select id="vat-exp">
            <option value="1" ${vatCfg.expenseIncludesVat ? "selected" : ""}>부가세 포함 (청구된 금액 그대로)</option>
            <option value="0" ${!vatCfg.expenseIncludesVat ? "selected" : ""}>부가세 별도</option>
          </select></div>
      </div>
      <div style="background:var(--brand-light);border-radius:9px;padding:12px;margin-top:12px;font-size:13px;line-height:1.7">
        <b>예시</b> — 판매가 11,900원(부가세 포함), 원가 5,500원(부가세 별도)일 때<br>
        · 실제 매출(공급가액) = 11,900 ÷ 1.1 = <b>10,818원</b> · 부가세 1,082원은 나중에 납부<br>
        · 이익 = 10,818 − 5,500 = <b>5,318원</b> (부가세를 안 빼면 6,400원으로 <b style="color:#d9480f">1,082원 부풀려짐</b>)
      </div>
      <div class="modal-actions"><button class="btn" id="btn-vat-save" onclick="saveVatCfg()">저장</button></div>
    </div>

    <div class="card">
      <h2>차량 적재 규격</h2>
      <p style="color:var(--text-sub);font-size:13.5px;margin-bottom:12px">
        발주서에서 <b>입고 PLT</b>를 넣으면 이 표로 차종을 정하고, 같은 차종의 과거 운반비를 찾아 줍니다.
        여기 적는 값은 <b>규격</b>(확인된 적재 한도)이에요 — 과거 실적의 최대 적재량(관측치)과는 다릅니다.
        ${vehicleSpecsSaved ? "" : '<br><b style="color:var(--amber)">아직 저장된 적이 없어 기본값을 보여 주고 있어요. 확인하고 저장해 주세요.</b>'}
      </p>
      <div class="table-wrap"><table>
        <thead><tr><th>차종</th><th class="num" style="width:150px">최대 PLT</th><th style="width:44px"></th></tr></thead>
        <tbody id="vs-rows">${vehicleSpecs.map(vehicleSpecRowHtml).join("")}</tbody>
      </table></div>
      <button class="btn sm secondary" onclick="addVehicleSpecRow()" style="margin-top:8px">＋ 차종 추가</button>
      <div class="modal-actions"><button class="btn" id="btn-vs-save" onclick="saveVehicleSpecs()">저장</button></div>
    </div>

    <div class="card">
      <h2>데이터 저장 방식</h2>
      <p style="color:var(--text-sub);font-size:13.5px">
        모든 데이터는 클라우드에 저장되어 전 직원이 공유합니다.
        새로고침하면 최신 내용을 불러옵니다.
      </p>
    </div>

    <div class="card">
      <h2>사용자</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>이름</th><th>부서</th><th>직급</th><th>결재 권한</th></tr></thead>
        <tbody>${USERS.map(u => `
          <tr><td><b>${esc(u.name)}</b>${u.id === me.id ? ' <span class="chip mine">나</span>' : ""}</td>
          <td>${esc(u.dept)}</td><td>${esc(u.role)}</td><td>${u.approver ? "✔" : "—"}</td></tr>`).join("")}
        </tbody>
      </table></div>
      <p style="color:var(--text-sub);font-size:12px;margin-top:10px">
        ※ 본인 비밀번호는 이 화면 위쪽에서 직접 변경할 수 있습니다. 직원 추가·삭제는 관리자에게 요청하세요.
      </p>
    </div>

    <div class="card">
      <h2>데이터 백업</h2>
      <p style="color:var(--text-sub);font-size:13px;margin-bottom:12px">
        모든 데이터를 JSON 파일 하나로 내려받습니다.</p>
      <button class="btn" id="btn-export" onclick="exportJSON()">📤 전체 데이터 내보내기 (JSON)</button>
    </div>`;
}

async function saveCompanyCfg() {
  const name = document.getElementById("co-name").value.trim();
  if (!name) return toast("상호를 입력해 주세요");
  const btn = document.getElementById("btn-co-save");
  if (btn) btn.disabled = true;
  const value = { name,
    biz_no: document.getElementById("co-biz").value.trim(),
    ceo: document.getElementById("co-ceo").value.trim(),
    phone: document.getElementById("co-phone").value.trim(),
    addr: document.getElementById("co-addr").value.trim(),
    email: document.getElementById("co-email").value.trim(),
    ad_ratio_limit: Number(document.getElementById("co-adlimit").value) || 15 };
  const { data, error } = await sb.from("settings")
    .upsert({ key: "company", value, updated_at: new Date().toISOString(), updated_by: me.name },
            { onConflict: "key" }).select("key");
  if (error || !data?.length) { if (btn) btn.disabled = false; return toast("저장에 실패했습니다"); }
  companyCfg = { ...companyCfg, ...value };
  toast("회사 정보가 저장되었습니다");
  route();
}

async function saveVatCfg() {
  const btn = document.getElementById("btn-vat-save");
  if (btn) btn.disabled = true;
  const value = {
    enabled: document.getElementById("vat-enabled").value === "1",
    salePriceIncludesVat: document.getElementById("vat-sale").value === "1",
    purchaseCostIncludesVat: document.getElementById("vat-buy").value === "1",
    expenseIncludesVat: document.getElementById("vat-exp").value === "1",
  };
  const { data, error } = await sb.from("settings")
    .upsert({ key: "vat", value, updated_at: new Date().toISOString(), updated_by: me.name },
            { onConflict: "key" }).select("key");
  if (error || !data?.length) { if (btn) btn.disabled = false; return toast("저장에 실패했습니다"); }
  vatCfg = { ...vatCfg, ...value };
  toast("부가세 기준이 저장되었습니다 — 이익 계산에 바로 반영됩니다");
  route();
}

/* 차량 적재 규격 - 발주서의 PLT → 차종 판정, 그리고 과거 운반비 찾기에 쓰여요. */
const vehicleSpecRowHtml = (s = { type: "", maxPlt: "" }) => `
  <tr>
    <td><input class="vs-type" value="${esc(s.type || "")}" placeholder="예) 11톤" maxlength="20"></td>
    <td><input class="vs-plt" type="number" min="1" step="1" value="${s.maxPlt ?? ""}" placeholder="예) 18"></td>
    <td><button class="btn sm secondary" onclick="this.closest('tr').remove()" title="이 줄 삭제">✕</button></td>
  </tr>`;

function addVehicleSpecRow() {
  const tb = document.getElementById("vs-rows");
  if (tb) tb.insertAdjacentHTML("beforeend", vehicleSpecRowHtml());
}

async function saveVehicleSpecs() {
  const rows = [...document.querySelectorAll("#vs-rows tr")].map(tr => ({
    type: (tr.querySelector(".vs-type")?.value || "").trim(),
    maxPlt: Number(tr.querySelector(".vs-plt")?.value) || 0,
  })).filter(s => s.type || s.maxPlt);
  if (!rows.length) return toast("차종을 한 줄 이상 입력해 주세요");
  for (const s of rows) {
    if (!s.type) return toast("차종 이름을 입력해 주세요");
    if (!Number.isInteger(s.maxPlt) || s.maxPlt <= 0) return toast(`'${s.type}'의 최대 PLT 를 1 이상 정수로 입력해 주세요`);
  }
  const dup = rows.map(s => s.type).find((t, i, a) => a.indexOf(t) !== i);
  if (dup) return toast(`차종 '${dup}'이(가) 두 번 있습니다`);
  const btn = document.getElementById("btn-vs-save");
  if (btn) btn.disabled = true;
  const { data, error } = await sb.from("settings")
    .upsert({ key: "vehicle_specs", value: rows, updated_at: new Date().toISOString(), updated_by: me.name },
            { onConflict: "key" }).select("key");
  if (error || !data?.length) { if (btn) btn.disabled = false; return toast("저장에 실패했습니다"); }
  vehicleSpecs = rows.map(s => ({ ...s }));
  vehicleSpecsSaved = true;
  toast("차량 적재 규격이 저장되었습니다 — 발주서의 PLT 판정에 바로 반영됩니다");
  route();
}

const BACKUP_TABLES = ["documents", "products", "sales", "purchases", "purchase_costs", "settings",
  "sales_channels", "suppliers", "stock_transfers", "cash_accounts", "cash_txns", "cash_plans",
  "ad_costs", "fixed_costs", "tasks", "ai_reports", "profiles",
  "team_goals", "team_milestones", "purchase_orders", "purchase_order_items", "events"];

async function exportJSON() {
  const btn = document.getElementById("btn-export");
  if (btn) { btn.disabled = true; btn.textContent = "내보내는 중…"; }
  const results = await Promise.all(BACKUP_TABLES.map(t => sb.from(t).select("*")));
  const failed = [];
  const dump = { exportedAt: nowStr() };
  BACKUP_TABLES.forEach((t, i) => {
    if (results[i].error) failed.push(t);
    dump[t] = results[i].data || [];
  });
  if (btn) { btn.disabled = false; btn.textContent = "📤 전체 데이터 내보내기 (JSON)"; }
  // 일부라도 못 읽었으면 '백업했다'고 안심시키면 안 됨
  if (failed.length) {
    return alert(`백업을 만들지 못했습니다.\n\n다음 항목을 읽지 못했습니다: ${failed.join(", ")}\n`
      + `잠시 후 다시 시도해 주세요.`);
  }
  const counts = BACKUP_TABLES.map(t => `${t} ${dump[t].length}`).join(", ");
  downloadFile(JSON.stringify(dump, null, 2), `리버스_전체백업_${today()}.json`, "application/json");
  toast(`백업 완료 (${BACKUP_TABLES.length}개 항목)`);
  console.log("백업 내용:", counts);
}

function downloadFile(content, filename, mime) {
  const blob = new Blob([content], { type: mime + ";charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------- 모바일 사이드바 ---------- */
function closeSidebar() {
  document.getElementById("sidebar").classList.remove("open");
  document.querySelector(".sidebar-backdrop")?.remove();
}
document.getElementById("menu-toggle").addEventListener("click", () => {
  const sb2 = document.getElementById("sidebar");
  sb2.classList.add("open");
  const bd = document.createElement("div");
  bd.className = "sidebar-backdrop";
  bd.onclick = closeSidebar;
  document.body.appendChild(bd);
});

/* ---------- 시작 ---------- */
document.getElementById("btn-logout").addEventListener("click", logout);
window.addEventListener("hashchange", route);
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => { /* 미지원 환경 무시 */ });
}
boot();
