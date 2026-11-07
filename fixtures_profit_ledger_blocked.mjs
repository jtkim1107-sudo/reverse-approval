// fixtures_profit_ledger_blocked.mjs
// ------------------------------------------------
// 2026-11-07 [대표 승인: "살려두자"] 매출을 끝까지 못 읽었을 때, 공헌이익 화면이
// *원장 기반 숫자만* 막고 **정산자료 기준 공헌이익(서버 계산)은 그대로 보여 주는지** 검증.
//
// 배경: 2026-11-06 의 fail-closed 수정은 loadErpBase 가 throw 하게 만들었고, 그 결과
// route() 의 try/catch 가 #/profit 화면 전체를 오류 카드로 바꿔 *서버가 계산한 멀쩡한
// 공헌이익까지 가려졌다*(운영 화면 실측 확인). 서버 계산은 이 매출을 쓰지 않으므로
// 같이 가릴 이유가 없다.
//
// app.js 소스에서 정의를 그대로 뽑아 검증(복사본 아님). 브라우저·Supabase 없음.
import { readFileSync } from "fs";
import { fileURLToPath } from "url";

const src = readFileSync(fileURLToPath(new URL("./js/app.js", import.meta.url)), "utf8");

let failures = 0;
function check(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? "OK " : "FAIL"} ${label}` + (ok ? "" : ` (실제=${JSON.stringify(actual)}, 기대=${JSON.stringify(expected)})`));
  if (!ok) failures++;
}

// ── 알림 카드 실제 실행 ───────────────────────────────────────────────
const nm = src.match(/function ledgerBlockedNoticeHtml\([\s\S]*?\n}\n/);
if (!nm) { console.error("FAIL: ledgerBlockedNoticeHtml 을 app.js 에서 찾지 못함"); process.exit(1); }
const notice = new Function(`
  const esc = t => String(t).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  ${nm[0]}
  return ledgerBlockedNoticeHtml;
`)();

const REASON = "매출 자료가 불완전해 숫자를 계산하지 않았어요 - 매출 3,646행 중 1,000행만 읽혔어요";

console.log("=== A. 서버 정산자료가 있을 때 — 원장만 막혔다고 말한다 ===");
{
  const h = notice(REASON, { hasSettlement: true });
  check(h.includes("원장 기반 계산을 멈췄습니다"), true, "원장 계산이 멈췄다고 밝힘");
  check(h.includes("0 이 아니라 확인하지 못한 상태"), true, "0 으로 오해하지 않게 못 박음");
  check(h.includes("3,646행 중 1,000행만 읽혔어요"), true, "이유를 그대로 보여 줌");
  check(/정산자료 기준 공헌이익[\s\S]*서버가 계산한 값/.test(h), true, "서버 공헌이익은 그대로 쓸 수 있다고 안내");
  check(h.includes("회수·원가환입 승인 칸은"), true, "승인 칸을 숨긴 이유를 밝힘");
  check(h.includes('onclick="route()"'), true, "다시 시도 버튼 있음");
  check(/₩|0원/.test(h), false, "금액을 하나도 만들어 내지 않음");
}

console.log("\n=== B. 서버 정산자료도 못 쓸 때 — 보여 줄 게 없다고 말한다 ===");
{
  const h = notice(REASON, { hasSettlement: false });
  check(h.includes("보여 줄 공헌이익이 없습니다"), true, "없다고 분명히 말함");
  check(/서버가 계산한 값이라 그대로/.test(h), false, "없는데 '그대로 쓰라'고 하지 않음");
}

console.log("\n=== C. 대시보드용 compact — 같은 뜻을 한 단락으로 ===");
{
  const h = notice(REASON, { hasSettlement: true, compact: true });
  check(h.startsWith("<p"), true, "카드가 아니라 한 단락");
  check(h.includes("0 이 아니라 확인하지 못한 상태"), true, "같은 경고 문구 유지");
  check(h.includes("3,646행"), true, "이유 포함");
}

console.log("\n=== D. 이유 문자열을 그대로 심지 않음(HTML 이스케이프) ===");
{
  const h = notice('<img src=x onerror="alert(1)">', { hasSettlement: true });
  check(h.includes("<img"), false, "태그가 살아서 들어가지 않음");
  check(h.includes("&lt;img"), true, "이스케이프되어 들어감");
  check(h.includes("onerror=\"alert"), false, "이벤트 속성이 살아 있지 않음");
}

console.log("\n=== E. viewProfit 배선(소스 확인) ===");
{
  const vp = src.match(/async function viewProfit\(\)[\s\S]*?\n}\n/);
  check(!!vp, true, "viewProfit 을 찾음");
  const v = vp[0];
  check(/try \{ \(\{ sales \} = await loadErpBase\(\)\); \}/.test(v), true, "loadErpBase 를 try 로 감싸 화면 전체가 죽지 않게 함");
  check(/catch \(e\) \{ ledgerBlocked = /.test(v), true, "실패 이유를 ledgerBlocked 에 담음");
  // 차단 분기가 원장 계산보다 *먼저* 돌아야 한다
  const iBlock = v.indexOf("if (ledgerBlocked) {");
  const iCompute = v.indexOf("computeCmOfMonth(erpMonth, sales, ads, fixed)");
  check(iBlock > 0 && iCompute > 0 && iBlock < iCompute, true, "차단 분기가 원장 계산 앞에 있음(막혔으면 계산 자체를 안 함)");
  check(/withRecovery: false/.test(v), true, "차단 시 회수·승인 칸은 그리지 않음(쓰기 동작 보호)");
  check(/profitSettlementHtml\(cms, \{ adInfo, adSrc, tail: blockedTail/.test(v), true, "차단 화면도 같은 서버 카드 렌더러를 씀");
  check(/if \(!hasSettlement\) return notice;/.test(v), true, "서버 결과가 없으면 알림만(빈 표를 만들지 않음)");
}

console.log("\n=== F. 서버 카드 렌더러가 한 곳뿐(드리프트 방지) ===");
{
  check((src.match(/function profitSettlementHtml\(/g) || []).length, 1, "renderer 정의 1개");
  // 정의 줄(function profitSettlementHtml(cms, ...)도 같은 모양이라 호출만 센다
  check((src.match(/(?<!function )profitSettlementHtml\(cms,/g) || []).length, 2, "정상 화면·차단 화면 두 곳에서 같은 renderer 호출");
  const ps = src.match(/function profitSettlementHtml\([\s\S]*?\n}\n/)[0];
  check(/computeCmOfMonth|legacyTop|legacyRest|dayRows|byProd/.test(ps), false, "renderer 안에 원장 계산이 섞이지 않음");
  check((src.match(/const controls = profitControlsHtml\(\);/g) || []).length, 1, "월 선택·버튼도 공용 헬퍼로 한 곳");
}

console.log("\n=== G. 대시보드 공헌이익 섹션 배선(소스 확인) ===");
{
  const dm = src.match(/settled\(\[baseP, adsP, fixedP\]\)[\s\S]*?dash-profit", "공헌이익 · 광고비", e\)\);/);
  check(!!dm, true, "대시보드 공헌이익 블록을 찾음");
  const d = dm[0];
  check(/if \(!base\.ok\) throw base\.e;/.test(d), false, "매출 실패만으로 섹션을 바로 죽이지 않음");
  check(/const ledgerBlocked = base\.ok \? null :/.test(d), true, "매출 실패를 이유 문자열로 받음");
  check(/if \(ledgerBlocked && \(st\.mode === "OFF" \|\| st\.mode === "ERROR"\)\) throw base\.e;/.test(d), true, "보여 줄 서버 결과가 없으면 예전처럼 섹션 실패");
  check(/ledgerBlockedNoticeHtml\(ledgerBlocked, \{ hasSettlement: true, compact: true \}\)/.test(d), true, "서버 카드 위에 경고 단락을 붙임");
  check(/tone: .*ledgerBlocked \? "check"/.test(d), true, "섹션 색을 '확인 필요'로");
  check(/"원장 기반 계산 멈춤 · "/.test(d), true, "섹션 meta 에도 상태를 적음");
}

console.log(`\n=== 결과: ${failures === 0 ? "전체 통과" : failures + "건 실패"} ===`);
process.exit(failures === 0 ? 0 : 1);
