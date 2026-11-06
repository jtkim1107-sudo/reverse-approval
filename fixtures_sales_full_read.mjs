// fixtures_sales_full_read.mjs
// ------------------------------------------------
// 2026-11-06 [대표 지시: "매출 1,000행 제한부터 수정"] loadAllSalesRows() 가 js/app.js 에
// 배포되는 그대로 동작하는지 검증. 미러(복사본)가 아니라 app.js 소스에서 정의를 그대로
// 뽑아 eval 하므로 배포 코드와 어긋날 수 없음. Supabase 없이 가짜 sb 로만 검증.
//
// 지키려는 것(2026-11-06 실측 사고):
//   sales 3,646행인데 PostgREST 기본 상한으로 1,000행만 와서 재고가 3,780개 부풀고
//   8·9월 공헌이익이 0원처럼 보였음. 조용히 잘렸고 error 도 없었음.
//   → 끝까지 읽기 + 못 읽으면 숫자를 내지 않기(error 로 돌려보내기).
import { readFileSync } from "fs";
import { fileURLToPath } from "url";

const src = readFileSync(fileURLToPath(new URL("./js/app.js", import.meta.url)), "utf8");

// 상수 2개 + erpSalesRowCount + loadAllSalesRows 한 덩어리를 그대로 뽑는다
const m = src.match(/const ERP_SALES_PAGE_SIZE = [\s\S]*?\nasync function loadAllSalesRows\(\)[\s\S]*?\n}\n/);
if (!m) {
  console.error("FAIL: loadAllSalesRows 블록을 app.js 에서 찾지 못함");
  process.exit(1);
}
// sb 를 바깥에서 갈아끼울 수 있게 감싸서 평가
const makeLoader = new Function("getSb", `
  const sb = { from: (...a) => getSb().from(...a) };
  ${m[0]}
  return { loadAllSalesRows, PAGE: ERP_SALES_PAGE_SIZE, MAXP: ERP_SALES_MAX_PAGES };
`);
let currentSb = null;
const { loadAllSalesRows, PAGE } = makeLoader(() => currentSb);

let failures = 0;
function check(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? "OK " : "FAIL"} ${label}` + (ok ? "" : ` (실제=${JSON.stringify(actual)}, 기대=${JSON.stringify(expected)})`));
  if (!ok) failures++;
}
function checkErr(res, needle, label) {
  const ok = res.data === null && !!res.error && String(res.error.message).includes(needle);
  console.log(`  ${ok ? "OK " : "FAIL"} ${label}` + (ok ? "" : ` (실제=${JSON.stringify(res.error)})`));
  if (!ok) failures++;
}

// id 는 실제와 같이 정렬 가능한 문자열. date 는 일부러 id 순서와 반대로 깔아
// "id 로 쪽을 나누되 보여줄 순서는 date 내림차순" 이 지켜지는지 본다.
const makeRows = n => Array.from({ length: n }, (_, i) => ({
  id: `id-${String(i).padStart(6, "0")}`,
  date: `2026-${String(1 + (i % 9)).padStart(2, "0")}-01`,
  created_at: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
  qty: 1, amount: 1000,
}));

// 가짜 sb — rows 를 id 순으로 정렬해 두고 range 로 잘라 준다(PostgREST 와 같은 방식)
function fakeSb(rows, opts = {}) {
  const sorted = [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const state = { countCalls: 0, pageCalls: 0 };
  const sb = {
    state,
    from(tbl) {
      if (tbl !== "sales") throw new Error(`매출 외 다른 표를 읽었음: ${tbl}`);
      return {
        select(_cols, o) {
          if (o && o.head) {
            state.countCalls++;
            if (opts.countError && state.countCalls === 1) return Promise.resolve({ count: null, error: { message: "권한 없음" } });
            if (opts.countMissing) return Promise.resolve({ count: null, error: null });
            const c = state.countCalls === 1 ? (opts.countBefore ?? sorted.length) : (opts.countAfter ?? opts.countBefore ?? sorted.length);
            return Promise.resolve({ count: c, error: null });
          }
          const b = {
            order: () => b,
            range(from, to) {
              const page = ++state.pageCalls;
              if (opts.failPage === page) return Promise.resolve({ data: null, error: { message: "타임아웃" } });
              if (opts.nonArrayPage === page) return Promise.resolve({ data: { oops: 1 }, error: null });
              let slice = sorted.slice(from, to + 1);
              if (opts.dupPage === page) slice = [...slice.slice(0, -1), sorted[0]];
              return Promise.resolve({ data: slice, error: null });
            },
          };
          return b;
        },
      };
    },
  };
  return sb;
}
const run = async (rows, opts) => { currentSb = fakeSb(rows, opts); const r = await loadAllSalesRows(); return { r, sb: currentSb }; };

console.log(`=== 쪽 크기 확인 (현재 ${PAGE}행) ===`);
check(PAGE, 500, "한 쪽 500행");

console.log("\n=== A. 1,200행 — 옛 1,000행 상한을 넘겨 전량 읽음 ===");
{
  const { r, sb } = await run(makeRows(1200));
  check(r.error, null, "오류 없음");
  check(r.data.length, 1200, "1,200행 전량 (옛 코드라면 1,000행에서 잘렸음)");
  check(new Set(r.data.map(x => x.id)).size, 1200, "중복 없음");
  check(r.meta, { expected: 1200, read: 1200, pages: 3 }, "3쪽으로 나눠 읽음");
  const dates = r.data.map(x => x.date);
  check(dates[0] >= dates[dates.length - 1], true, "보여줄 순서는 날짜 내림차순(예전 조회와 같음)");
  check([...dates].sort().reverse().join() === dates.join(), true, "날짜 내림차순이 실제로 지켜짐");
  check(sb.state.countCalls, 2, "행수는 읽기 전·후 두 번 확인");
}

console.log("\n=== B. 정확히 1,000행 — 상한에 딱 걸리는 경계 ===");
{
  const { r } = await run(makeRows(1000));
  check(r.error, null, "오류 없음");
  check(r.data.length, 1000, "1,000행 (딱 걸려도 '여기까지'로 끝내지 않음)");
  check(r.meta.pages, 3, "마지막 빈 쪽까지 확인하고 끝냄");
}

console.log("\n=== C. 500행(한 쪽) · 0행 ===");
{
  const a = await run(makeRows(500));
  check(a.r.data.length, 500, "500행 전량");
  check(a.r.meta.pages, 2, "빈 쪽 한 번 더 확인");
  const b = await run([]);
  check(b.r.error, null, "0행도 오류가 아님");
  check(b.r.data, [], "빈 목록");
}

console.log("\n=== D. 정렬 안정성 — date·created_at 이 같아도 순서가 흔들리지 않음 ===");
{
  const tie = [
    { id: "b", date: "2026-10-01", created_at: "T", qty: 1 },
    { id: "a", date: "2026-10-01", created_at: "T", qty: 1 },
    { id: "c", date: "2026-10-01", created_at: "T", qty: 1 },
  ];
  const r1 = (await run(tie)).r, r2 = (await run([...tie].reverse())).r;
  check(r1.data.map(x => x.id), ["a", "b", "c"], "동점은 id 순으로 결정적");
  check(r2.data.map(x => x.id), r1.data.map(x => x.id), "입력 순서가 바뀌어도 같은 결과");
}

console.log("\n=== E. 부분 실패 — 숫자를 내지 않고 이유를 돌려보냄 ===");
{
  checkErr((await run(makeRows(1200), { failPage: 2 })).r, "501번째 행부터 읽기 실패", "중간 쪽 실패 → 막음(1,000행만 쓰지 않음)");
  checkErr((await run(makeRows(1200), { nonArrayPage: 1 })).r, "목록이 아님", "응답 형식 오류 → 막음");
  checkErr((await run(makeRows(600), { countError: true })).r, "매출 행수 확인 실패", "행수를 못 읽으면 → 막음");
  checkErr((await run(makeRows(600), { countMissing: true })).r, "매출 행수를 알 수 없음", "행수가 안 오면 → 막음");
}

console.log("\n=== F. 중복·누락 검출 ===");
{
  checkErr((await run(makeRows(1200), { dupPage: 2 })).r, "두 쪽에서 겹쳐 왔음", "같은 행이 두 쪽에 걸쳐 오면 → 막음");
  checkErr((await run(makeRows(600), { countBefore: 700 })).r, "700행 중 600행만 읽혔어요", "읽은 수가 행수보다 적으면 → 막음");
  checkErr((await run(makeRows(600), { countAfter: 601 })).r, "읽는 중에 자료가 바뀐", "읽는 중 삽입·삭제 → 막음");
  const noid = [{ id: null, date: "2026-10-01", qty: 1 }];
  checkErr((await run(noid, { countBefore: 1, countAfter: 1 })).r, "id 없는 매출 행", "id 없는 행 → 중복 확인 불가로 막음");
}

console.log("\n=== G. loadErpBase 가 불완전한 매출로 계산하지 않는지(소스 확인) ===");
{
  check(/loadAllSalesRows\(\),/.test(src), true, "loadErpBase 가 상한 없는 조회를 씀");
  check(/sb\.from\("sales"\)\.select\("\*"\)\.order\("date"/.test(src), false, "옛 1,000행 상한 조회가 남아 있지 않음");
  const guard = src.match(/erpSalesCheck = saleRes\.error[\s\S]{0,700}?\n  }/);
  check(!!guard, true, "매출 불완전 시 막는 구문이 있음");
  check(/erpStock = \{\};/.test(guard?.[0] || ""), true, "지난번 재고를 비워 확정값처럼 쓰이지 않게 함");
  check(/throw new Error\(`매출 자료가 불완전해/.test(guard?.[0] || ""), true, "숫자를 내지 않고 화면을 막음(throw)");
}

console.log("\n=== H. loadErpBase 의 막는 구문을 실제로 실행 — 불완전하면 던지고 재고를 비움 ===");
{
  const gm = src.match(/\n  erpSalesCheck = saleRes\.error[\s\S]*?\n  \}\n/);
  if (!gm) { console.log("  FAIL 막는 구문을 뽑지 못함"); failures++; }
  else {
    // 구문 안에서 쓰는 전역만 var 로 깔아 주고 그대로 실행한다(복사본 아님)
    const runGuard = new Function("saleRes", `
      var erpSalesCheck = "지난 값", erpStock = { p1: { stock: 999 } };
      var erpFreight = { bySale: new Map(), records: ["지난 기록"], history: [], costs: [], error: null };
      var console = { error() {} };
      var thrown = null;
      try { ${gm[0]} } catch (e) { thrown = String(e.message || e); }
      return { thrown, erpSalesCheck, stockKeys: Object.keys(erpStock).length,
               freightRecords: erpFreight.records.length, freightError: erpFreight.error };
    `);
    const bad = runGuard({ error: { message: "매출 3,646행 중 1,000행만 읽혔어요" }, data: null });
    check(bad.thrown, "매출 자료가 불완전해 숫자를 계산하지 않았어요 - 매출 3,646행 중 1,000행만 읽혔어요", "불완전하면 던져서 화면을 막음");
    check(bad.stockKeys, 0, "지난번 재고를 비움(확정값처럼 쓰이지 않게)");
    check(bad.freightRecords, 0, "지난번 운임 배분도 비움");
    check(bad.freightError, "매출 3,646행 중 1,000행만 읽혔어요", "운임 쪽에도 이유를 남김");
    check(bad.erpSalesCheck, "매출 3,646행 중 1,000행만 읽혔어요", "erpSalesCheck 에 이유가 남음");

    const ok = runGuard({ error: null, data: [] });
    check(ok.thrown, null, "정상이면 던지지 않음");
    check(ok.erpSalesCheck, null, "정상이면 erpSalesCheck 는 null (지난 값이 남지 않음)");
    check(ok.stockKeys, 1, "정상이면 재고를 건드리지 않음");
  }
}

console.log(`\n=== 결과: ${failures === 0 ? "전체 통과" : failures + "건 실패"} ===`);
process.exit(failures === 0 ? 0 : 1);
