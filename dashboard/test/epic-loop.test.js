// 에픽 연속 개발(run-epic-loop.js)의 순수 로직 회귀 테스트.
// - 하위 태스크 JQL(미완료 + Rank순·생성순 폴백, parent/Epic Link 두 형태)
// - 카드 라벨·상태로 '어느 단계부터 하면 되는지' 판정(중단 후 재개·중복 실행 방지의 핵심)
// - 다음 태스크 선정(순위순으로 처리할 게 남은 첫 카드, 선행(blocks) 미완료는 건너뜀)
// - plan 제안 답변 → 자동 채택 코멘트 본문
const test = require("node:test");
const assert = require("node:assert");
const lib = require("../lib");

const CFG = {
  doneStatus: "DEV COMPLETED",
  triggerLabel: "claude-work",
  plannedLabel: "claude-planned",
  answeredLabel: "claude-answered",
  prOpenLabel: "claude-pr",
};

test("epicChildrenJql: 미완료 하위를 Jira 순위(Rank)순으로 조회", () => {
  const jql = lib.epicChildrenJql("EKYB-800", CFG);
  assert.match(jql, /^parent = "EKYB-800"/);
  assert.match(jql, /statusCategory != Done/);
  assert.match(jql, /AND assignee = currentUser\(\) AND/);
  assert.match(jql, /status NOT IN \("DEV COMPLETED"\)/);
  assert.match(jql, /ORDER BY Rank ASC$/);
});

test("epicChildrenJql: Rank 가 없는 프로젝트용 생성순 폴백", () => {
  assert.match(lib.epicChildrenJql("EKYB-800", CFG, "parent", "created"), /ORDER BY created ASC$/);
  assert.match(lib.epicChildrenJql("EKYB-800", CFG, "epic-link", "created"), /^"Epic Link" = "EKYB-800".*ORDER BY created ASC$/);
});

test("epicChildrenJql: 내게 할당된 카드만 — 남의 카드·미할당 카드는 조회·처리 대상이 아니다", () => {
  for (const [link, order] of [["parent", "rank"], ["parent", "created"], ["epic-link", "rank"], ["epic-link", "created"]]) {
    const jql = lib.epicChildrenJql("EKYB-800", CFG, link, order);
    assert.match(jql, /assignee = currentUser\(\)/, `${link}/${order}`);
    assert.doesNotMatch(jql, /assignee IS EMPTY/, `${link}/${order}`);
  }
});

test("searchEpicChildren: 실패하면 Rank→생성순, parent→Epic Link 순으로 폴백하고 성공 조합을 돌려준다", async () => {
  const tried = [];
  const search = async (jql) => { tried.push(jql); if (!/^"Epic Link".*Rank/.test(jql)) throw new Error("Jira 400: bad JQL"); return { issues: [] }; };
  const r = await lib.searchEpicChildren(search, "K-1", CFG);
  assert.equal(r.queryIndex, 2);
  assert.equal(tried.length, 3);
  // 성공한 조합부터 다시 시작한다
  tried.length = 0;
  await lib.searchEpicChildren(search, "K-1", CFG, r.queryIndex);
  assert.equal(tried.length, 1);
  // JQL 오류가 아니면(네트워크·인증) 폴백하지 않고 바로 던진다 — 순서가 생성순으로 굳지 않게
  tried.length = 0;
  await assert.rejects(lib.searchEpicChildren(async (jql) => { tried.push(jql); throw new Error("fetch failed"); }, "K-1", CFG), /fetch failed/);
  assert.equal(tried.length, 1);
  // 러너의 jira() 오류 형식(→ 400)도 JQL 오류로 본다
  const r2 = await lib.searchEpicChildren(async (jql) => { if (/Rank/.test(jql)) throw new Error("Jira POST /rest/api/3/search/jql → 400: x"); return { issues: [] }; }, "K-1", CFG);
  assert.equal(r2.queryIndex, 1);
});

// Jira issuelinks: 'Blocks' 타입에서 inwardIssue 가 이 카드를 막는 쪽(is blocked by)
const blockLink = (key, statusName, category) => ({
  type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
  inwardIssue: { key, fields: { status: { name: statusName, statusCategory: { key: category } } } },
});
const blocksOther = (key) => ({
  type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
  outwardIssue: { key, fields: { status: { name: "해야 할 일", statusCategory: { key: "new" } } } },
});

test("epicBlockers: is blocked by 링크만 선행으로 보고 완료 여부를 판정한다", () => {
  const links = [
    blockLink("K-1", "진행 중", "indeterminate"),
    blockLink("K-2", "DEV COMPLETED", "indeterminate"),   // 설정의 완료 상태
    blockLink("K-3", "완료", "done"),
    blocksOther("K-9"),                                   // 이 카드가 막는 쪽 — 선행 아님
    { type: { name: "Relates" }, inwardIssue: { key: "K-8", fields: { status: { name: "x", statusCategory: { key: "new" } } } } },
  ];
  assert.deepEqual(lib.epicBlockers(links, CFG), [
    { key: "K-1", status: "진행 중", done: false },
    { key: "K-2", status: "DEV COMPLETED", done: true },
    { key: "K-3", status: "완료", done: true },
  ]);
  assert.deepEqual(lib.epicBlockers(undefined, CFG), []);
});

test("nextEpicTask: 선행이 덜 끝난 카드는 건너뛰고 순위상 다음 카드를 고른다", () => {
  const tasks = [
    { key: "K-1", labels: [], blockedBy: [{ key: "X-1", status: "진행 중", done: false }] },
    { key: "K-2", labels: [], blockedBy: [{ key: "X-2", status: "완료", done: true }] },
  ];
  assert.equal(lib.nextEpicTask(tasks, CFG).key, "K-2");
});

test("epicTaskStates: 현재·대기·선행 대기를 구분한다", () => {
  const tasks = [
    { key: "K-1", labels: [], blockedBy: [{ key: "X-1", status: "진행 중", done: false }] },
    { key: "K-2", labels: [] },
    { key: "K-3", labels: [] },
  ];
  const next = lib.nextEpicTask(tasks, CFG);
  assert.deepEqual(lib.epicTaskStates(tasks, next).map((t) => [t.key, t.state, t.waitingOn]), [
    ["K-1", "blocked", ["X-1"]],
    ["K-2", "current", []],
    ["K-3", "pending", []],
  ]);
});

test("pickEpicTasks: 선행이 없는 카드를 순위순으로 n 건까지, 돌고 있는 카드는 빼고 고른다", () => {
  const tasks = [
    { key: "K-1", labels: [] },
    { key: "K-2", labels: [], blockedBy: [{ key: "K-1", status: "해야 할 일", done: false }] },
    { key: "K-3", labels: ["claude-work"] },
    { key: "K-4", labels: [], done: true },
    { key: "K-5", labels: [] },
  ];
  assert.deepEqual(lib.pickEpicTasks(tasks, CFG, 2).map((t) => [t.key, t.step]), [["K-1", "prepare"], ["K-3", "plan"]]);
  assert.deepEqual(lib.pickEpicTasks(tasks, CFG, 5, ["K-1"]).map((t) => t.key), ["K-3", "K-5"]);
  assert.deepEqual(lib.pickEpicTasks(tasks, CFG, 0), []);
});

test("pickEpicTasks: 재개 지점이 남은 카드는 순위가 뒤여도 먼저 고른다", () => {
  const tasks = [{ key: "K-1", labels: [] }, { key: "K-2", labels: [] }, { key: "K-3", labels: [] }];
  assert.deepEqual(lib.pickEpicTasks(tasks, CFG, 2, [], ["K-3"]).map((t) => t.key), ["K-3", "K-1"]);
});

test("epicTaskStates: 동시에 도는 카드는 모두 current", () => {
  const tasks = [{ key: "K-1", labels: [] }, { key: "K-2", labels: [] }, { key: "K-3", labels: [] }];
  assert.deepEqual(lib.epicTaskStates(tasks, [{ key: "K-1" }, "K-3"]).map((t) => t.state), ["current", "pending", "current"]);
  assert.deepEqual(lib.epicTaskStates(tasks, null).map((t) => t.state), ["pending", "pending", "pending"]);
});

test("clampParallelExtra: 0~4, 잘못된 값은 0(순차)", () => {
  assert.equal(lib.clampParallelExtra(undefined), 0);
  assert.equal(lib.clampParallelExtra("abc"), 0);
  assert.equal(lib.clampParallelExtra(-1), 0);
  assert.equal(lib.clampParallelExtra("2"), 2);
  assert.equal(lib.clampParallelExtra(99), lib.EPIC_PARALLEL_EXTRA_MAX);
});

test("epicResumePoints: 카드별 멈춘 단계, 예전 상태 파일(current/step) 호환, 건너뛰기", () => {
  const st = { workers: [{ key: "K-1", step: "ci" }, { key: "K-2", step: "await-merge" }, { key: "K-3" }] };
  assert.deepEqual(lib.epicResumePoints(st), [{ key: "K-1", step: "ci" }, { key: "K-2", step: "await-merge" }]);
  // 마지막 단계는 건너뛸 곳이 없어 빠진다
  assert.deepEqual(lib.epicResumePoints(st, true), [{ key: "K-1", step: "approve" }]);
  assert.deepEqual(lib.epicResumePoints({ current: { key: "K-9" }, step: "build" }), [{ key: "K-9", step: "build" }]);
  assert.deepEqual(lib.epicResumePoints({}), []);
});

test("epicBlockedReason: 남은 카드가 모두 선행 대기면 사유를 만든다", () => {
  const tasks = [
    { key: "K-1", labels: [], blockedBy: [{ key: "X-1", status: "진행 중", done: false }] },
    { key: "K-2", labels: [], blockedBy: [{ key: "K-1", status: "해야 할 일", done: false }, { key: "X-2", status: "완료", done: true }] },
  ];
  assert.equal(lib.nextEpicTask(tasks, CFG), null);
  assert.equal(lib.epicBlockedReason(tasks, CFG), "선행 대기: K-1 ← X-1(진행 중) · K-2 ← K-1(해야 할 일)");
  // 처리할 카드 자체가 없으면(전부 완료) 선행 대기가 아니다
  assert.equal(lib.epicBlockedReason([{ key: "K-1", labels: [], done: true }], CFG), "");
  assert.equal(lib.epicBlockedReason([], CFG), "");
});

test("classifyPause: 선행 대기는 시간이 지나면 풀릴 수 있어 재시도 대상", () => {
  const c = lib.classifyPause("선행 대기: K-1 ← X-1(진행 중)", "");
  assert.equal(c.retryable, true);
  assert.equal(c.kind, "blocked");
});

test("epicChildrenJql: 구형 프로젝트는 'Epic Link' 절로 폴백", () => {
  assert.match(lib.epicChildrenJql("EKYB-800", CFG, "epic-link"), /^"Epic Link" = "EKYB-800"/);
});

test("epicTaskStep: 라벨 상태에 따라 시작 단계를 정한다", () => {
  const step = (labels, extra) => lib.epicTaskStep({ key: "K-1", labels, ...(extra || {}) }, CFG);
  assert.equal(step([]), "prepare");                                              // 트리거 라벨 없음
  assert.equal(step(["claude-work"]), "plan");                                    // plan 아직
  assert.equal(step(["claude-work", "claude-planned"]), "adopt");                 // 질문은 있고 답변 전
  assert.equal(step(["claude-work", "claude-planned", "claude-answered"]), "build");
  assert.equal(step(["claude-work", "claude-planned", "claude-answered", "claude-pr"]), "ci");   // PR 올림 → CI 확인부터
  assert.equal(step(["claude-work"], { done: true }), null);                      // 완료 카드는 건너뜀
});

test("epicTaskStep: repo_ 등 다른 라벨은 판정에 영향이 없다", () => {
  assert.equal(lib.epicTaskStep({ key: "K-1", labels: ["repo_kyb-api", "claude-work"] }, CFG), "plan");
});

test("nextEpicTask: 순위순으로 처리할 게 남은 첫 카드", () => {
  const tasks = [
    { key: "K-1", labels: ["claude-work"], done: true },
    { key: "K-2", labels: ["claude-work", "claude-planned"] },
    { key: "K-3", labels: [] },
  ];
  const next = lib.nextEpicTask(tasks, CFG);
  assert.equal(next.key, "K-2");
  assert.equal(next.step, "adopt");
});

test("nextEpicTask: 남은 태스크가 없으면 null (=에픽 완료)", () => {
  assert.equal(lib.nextEpicTask([{ key: "K-1", labels: [], done: true }], CFG), null);
  assert.equal(lib.nextEpicTask([], CFG), null);
});

test("nextEpicStep: 단계 순서대로 진행하고 마지막은 null", () => {
  assert.equal(lib.nextEpicStep("prepare"), "plan");
  assert.equal(lib.nextEpicStep("adopt"), "build");
  assert.equal(lib.nextEpicStep("build"), "ci");
  assert.equal(lib.nextEpicStep("ci"), "approve");
  assert.equal(lib.nextEpicStep("approve"), "await-merge");
  assert.equal(lib.nextEpicStep("await-merge"), null);
  assert.equal(lib.nextEpicStep("없는단계"), null);
});

test("buildAdoptedAnswerBody: 제안 답변을 질문과 함께 채택 코멘트로 만든다", () => {
  const suggested = lib.parseSuggestedAnswers([
    { id: "10", body: "1. 토글은 테넌트별로 두나요?\n   💡 제안: 테넌트별 설정으로 둡니다. (근거: tenant_config 테이블 존재)\n2. 기본값은?\n   💡 제안: 비활성" },
  ]);
  assert.equal(suggested.count, 2);
  const body = lib.buildAdoptedAnswerBody(suggested, "EKYB-800");
  assert.match(body, /EKYB-800/);
  assert.match(body, /1\. 토글은 테넌트별로 두나요\?\n→ 테넌트별 설정으로 둡니다\./);
  assert.match(body, /2\. 기본값은\?\n→ 비활성/);
  assert.doesNotMatch(body, /근거/);   // 근거는 답변 본문에서 제외(초안 규칙과 동일)
});

test("buildAdoptedAnswerBody: 제안이 없으면 빈 문자열", () => {
  assert.equal(lib.buildAdoptedAnswerBody(null, "E-1"), "");
  assert.equal(lib.buildAdoptedAnswerBody({ items: [] }, "E-1"), "");
});

test("prBelongsToCard: 브랜치·제목의 키로 이 카드 PR 을 가린다", () => {
  // gh pr list --search <KEY> 는 PR '본문'까지 전문 검색하므로, 본문이 다른 카드 키를 언급하면
  // 그 카드의 PR 로도 잡힌다. 자동화 규칙(브랜치 feat/<KEY>-…, 제목 …(<KEY>))으로 걸러낸다.
  const pr819 = { branch: "feat/EKYB-819-partner-api", title: "feat(partner): 인증 체계 도입 (EKYB-819)" };
  assert.equal(lib.prBelongsToCard(pr819, "EKYB-819"), true);
  assert.equal(lib.prBelongsToCard(pr819, "EKYB-820"), false);   // 본문에만 언급된 형제 카드
  assert.equal(lib.prBelongsToCard({ branch: "feat/ekyb-820-x", title: "" }, "EKYB-820"), true);  // 대소문자 무관
  assert.equal(lib.prBelongsToCard({ branch: "", title: "무관한 PR" }, "EKYB-820"), false);
  assert.equal(lib.prBelongsToCard(null, "EKYB-820"), false);
  assert.equal(lib.prBelongsToCard({ branch: "feat/EKYB-820-x" }, ""), false);
});

// ===== 자동 병합(리뷰 승인 후 N분) =====
test("clampAutoMergeMin: 기본 60분, 1~1440 범위", () => {
  assert.equal(lib.clampAutoMergeMin(undefined), 60);
  assert.equal(lib.clampAutoMergeMin(0), 60);
  assert.equal(lib.clampAutoMergeMin(-5), 60);
  assert.equal(lib.clampAutoMergeMin("30"), 30);
  assert.equal(lib.clampAutoMergeMin(99999), 1440);
});

test("shouldAutoMerge: 꺼져 있으면 시간이 지나도 병합하지 않는다", () => {
  const start = "2026-09-02T00:00:00Z";
  const at = (m) => Date.parse(start) + m * 60000;
  const r = lib.shouldAutoMerge({ autoMerge: false, autoMergeAfterMin: 60 }, start, [{ approved: true }], at(999));
  assert.equal(r.merge, false);
  assert.equal(r.reason, "off");
});

test("shouldAutoMerge: 미승인 PR 이 하나라도 있으면 병합하지 않는다 (승인 게이트 우회 금지)", () => {
  const start = "2026-09-02T00:00:00Z";
  const at = (m) => Date.parse(start) + m * 60000;
  const prs = [{ approved: true }, { approved: false }];
  const r = lib.shouldAutoMerge({ autoMerge: true, autoMergeAfterMin: 60 }, start, prs, at(600));
  assert.equal(r.merge, false);
  assert.equal(r.reason, "not-approved");
});

test("shouldAutoMerge: 대기 시간을 넘기고 전부 승인이면 병합", () => {
  const start = "2026-09-02T00:00:00Z";
  const at = (m) => Date.parse(start) + m * 60000;
  const prs = [{ approved: true }, { approved: true }];
  const opts = { autoMerge: true, autoMergeAfterMin: 60 };
  assert.equal(lib.shouldAutoMerge(opts, start, prs, at(59)).merge, false);   // 아직
  assert.equal(lib.shouldAutoMerge(opts, start, prs, at(59)).reason, "waiting");
  const due = lib.shouldAutoMerge(opts, start, prs, at(60));
  assert.equal(due.merge, true);
  assert.equal(due.dueMs, at(60));
});

test("shouldAutoMerge: 열린 PR 이 없거나 시작 시각이 없으면 병합하지 않는다", () => {
  const opts = { autoMerge: true, autoMergeAfterMin: 60 };
  assert.equal(lib.shouldAutoMerge(opts, "2026-09-02T00:00:00Z", [], Date.now()).reason, "no-open-pr");
  assert.equal(lib.shouldAutoMerge(opts, "", [{ approved: true }], Date.now()).reason, "no-start");
});

// ===== 중단 시 자동 재시도 =====
// 실측 사례: 04:06 에 "resets 1:40pm" → 9시간 34분 뒤. 고정 백오프(최대 4시간)로는 닿지 않아
// 해제 시각 파싱이 필수다.
// ----- base 충돌 자동 해소 -----
const CONFLICT_PR = { approved: true, ci: "pass", mergeable: "CONFLICTING" };

test("clampConflictMin: 기본 15분, 1~1440 범위", () => {
  assert.equal(lib.clampConflictMin(undefined), 15);
  assert.equal(lib.clampConflictMin("0"), 15);
  assert.equal(lib.clampConflictMin("abc"), 15);
  assert.equal(lib.clampConflictMin(30), 30);
  assert.equal(lib.clampConflictMin(99999), 1440);
});

test("isConflicting: CONFLICTING 만 충돌 — UNKNOWN(계산 중)에 force-push 를 걸지 않는다", () => {
  assert.equal(lib.isConflicting({ mergeable: "CONFLICTING" }), true);
  assert.equal(lib.isConflicting({ mergeable: "UNKNOWN" }), false);
  assert.equal(lib.isConflicting({ mergeable: "MERGEABLE" }), false);
  assert.equal(lib.isConflicting({}), false);
  assert.deepEqual(lib.conflictingPRs([{ number: 1, mergeable: "CONFLICTING" }, { number: 2 }]).map((p) => p.number), [1]);
});

test("mergeReadyState: 충돌 PR 은 승인·CI 와 무관하게 병합 대상이 아니다", () => {
  assert.equal(lib.mergeReadyState([CONFLICT_PR]), "conflicting");
  const r = lib.shouldAutoMerge({ autoMerge: true, autoMergeAfterMin: 1 }, "2026-01-01T00:00:00Z", [CONFLICT_PR], Date.parse("2026-01-01T10:00:00Z"));
  assert.equal(r.merge, false);
  assert.equal(r.reason, "conflicting");
});

test("shouldAutoResolveConflict: 꺼져 있거나 충돌 시각이 없으면 해소하지 않는다", () => {
  assert.equal(lib.shouldAutoResolveConflict({ autoResolveConflict: false }, "2026-01-01T00:00:00Z", Date.now()).resolve, false);
  assert.equal(lib.shouldAutoResolveConflict({ autoResolveConflict: true }, "", Date.now()).reason, "no-conflict");
});

test("shouldAutoResolveConflict: 충돌 감지 후 대기 시간을 넘겨야 해소한다", () => {
  const opts = { autoResolveConflict: true, conflictAfterMin: 15 };
  const since = "2026-01-01T00:00:00Z";
  const before = lib.shouldAutoResolveConflict(opts, since, Date.parse("2026-01-01T00:14:00Z"));
  assert.equal(before.resolve, false);
  assert.equal(before.reason, "waiting");
  assert.equal(before.dueMs, Date.parse("2026-01-01T00:15:00Z"));
  assert.equal(lib.shouldAutoResolveConflict(opts, since, Date.parse("2026-01-01T00:15:00Z")).resolve, true);
});

test("supersededBody: 승인 마커를 치환하고 무효 사유를 덧붙인다", () => {
  const body = `리뷰 통과\n${lib.REVIEW_APPROVED_MARKER}`;
  const out = lib.supersededBody(body, lib.REVIEW_SUPERSEDED_CONFLICT, "base 충돌을 해소해", "2026-01-01T00:00:00Z");
  assert.ok(!out.includes(lib.REVIEW_APPROVED_MARKER));
  assert.ok(out.includes(lib.REVIEW_SUPERSEDED_CONFLICT));
  assert.match(out, /base 충돌을 해소해 이 승인은 무효화됐습니다/);
});

test("parseUsageLimitReset: 실제 메시지에서 해제 시각을 읽는다", () => {
  const now = new Date("2026-09-02T04:06:11+09:00");
  const at = lib.parseUsageLimitReset("You've hit your session limit · resets 1:40pm (Asia/Seoul)", now);
  assert.equal(Math.round((at - now) / 60000), 576);   // 9시간 34분 + 버퍼 2분
});

test("parseUsageLimitReset: 분 없는 형식·자정 넘김도 처리", () => {
  const now = new Date("2026-09-02T04:06:11+09:00");
  assert.equal(Math.round((lib.parseUsageLimitReset("resets 3pm (Asia/Seoul)", now) - now) / 60000), 656);
  assert.equal(Math.round((lib.parseUsageLimitReset("resets 10am (Asia/Seoul)", now) - now) / 60000), 356);
  // 01:20am 은 이미 지난 시각 → 다음 날 그 시각
  assert.equal(Math.round((lib.parseUsageLimitReset("resets 1:20am (Asia/Seoul)", now) - now) / 60000), 1276);
});

test("parseUsageLimitReset: 못 읽는 문자열은 null", () => {
  assert.equal(lib.parseUsageLimitReset("그냥 실패했습니다", new Date()), null);
  assert.equal(lib.parseUsageLimitReset("", new Date()), null);
  assert.equal(lib.parseUsageLimitReset("resets 99:99pm", new Date()), null);
});

test("classifyPause: 사용량 한도는 재시도 대상", () => {
  const c = lib.classifyPause("build 실행 실패 (exit 1)", "You've hit your session limit · resets 1:40pm (Asia/Seoul)");
  assert.equal(c.retryable, true);
  assert.equal(c.kind, "usage-limit");
});

test("classifyPause: 사람이 봐야 하는 중단은 재시도하지 않는다", () => {
  for (const r of ["EKYB-1 · approve: 리뷰 승인이 남았습니다: o/r#1",
                   "EKYB-1 · adopt: plan 질문에 '💡 제안:' 답변이 없어 자동 채택할 수 없습니다.",
                   "자동 병합 실패 — base 충돌"]) {
    assert.equal(lib.classifyPause(r, "").retryable, false, r);
  }
  assert.equal(lib.classifyPause("build 가 답변 대기로 스킵됐습니다", "").kind, "awaiting-answer");
});

test("classifyPause: 일반 실행 실패는 일시적으로 보고 재시도", () => {
  const c = lib.classifyPause("plan 실행 실패 (exit 1)", "some engine crash");
  assert.equal(c.retryable, true);
  assert.equal(c.kind, "transient");
});

test("planRetry: 사용량 한도면 해제 시각에, 아니면 점증 백오프", () => {
  const now = new Date("2026-09-02T04:06:11+09:00");
  const cfg = { autoRetry: true, autoRetryMax: 5 };
  const limit = { reason: "build 실행 실패 (exit 1)", lastError: "You've hit your session limit · resets 1:40pm (Asia/Seoul)" };
  const p1 = lib.planRetry(limit, 0, cfg, now);
  assert.equal(p1.retry, true);
  assert.equal(p1.source, "reset-time");
  assert.equal(Math.round((p1.at - now) / 60000), 576);

  const plain = { reason: "build 실행 실패 (exit 1)", lastError: "network hiccup" };
  assert.equal(Math.round((lib.planRetry(plain, 0, cfg, now).at - now) / 60000), 10);
  assert.equal(Math.round((lib.planRetry(plain, 2, cfg, now).at - now) / 60000), 60);
  const wide = { autoRetry: true, autoRetryMax: 20 };
  assert.equal(Math.round((lib.planRetry(plain, 4, wide, now).at - now) / 60000), 240);
  assert.equal(Math.round((lib.planRetry(plain, 9, wide, now).at - now) / 60000), 240);  // 배열 끝을 넘으면 마지막 값 유지
  assert.equal(lib.planRetry(plain, 0, cfg, now).source, "backoff");
});

test("planRetry: 꺼져 있거나 상한 초과면 재시도하지 않는다", () => {
  const now = new Date();
  const run = { reason: "build 실행 실패 (exit 1)", lastError: "session limit" };
  assert.equal(lib.planRetry(run, 0, { autoRetry: false }, now).why, "off");
  assert.equal(lib.planRetry(run, 5, { autoRetry: true, autoRetryMax: 5 }, now).why, "max-attempts");
});

test("clampRetryMax: 기본 5, 1~20", () => {
  assert.equal(lib.clampRetryMax(undefined), 5);
  assert.equal(lib.clampRetryMax(0), 5);
  assert.equal(lib.clampRetryMax(3), 3);
  assert.equal(lib.clampRetryMax(999), 20);
});

// ===== 에픽 계층 타입(에픽 · 워크스트림 …) 해석 =====
// Jira JQL 은 issuetype 을 지역화된 표시 이름으로 매칭하지 못한다(`issuetype = "워크스트림"`,
// `issuetype = "에픽"` 모두 에러 없이 0건). 반드시 타입 id 로 조회해야 한다.
const PHYS_TYPES = [
  { id: "12219", name: "워크스트림", subtask: false, hierarchyLevel: 1 },
  { id: "12220", name: "작업", subtask: false, hierarchyLevel: 0 },
  { id: "12221", name: "하위 작업", subtask: true, hierarchyLevel: -1 },
  { id: "12228", name: "버그", subtask: false, hierarchyLevel: 0 },
];
const EKYB_TYPES = [
  { id: "10872", name: "작업", subtask: false, hierarchyLevel: 0 },
  { id: "10873", name: "에픽", subtask: false, hierarchyLevel: 1 },
  { id: "10874", name: "하위 작업", subtask: true, hierarchyLevel: -1 },
];

test("topLevelIssueTypes: 이름과 무관하게 hierarchyLevel 1 만 고른다", () => {
  assert.deepEqual(lib.topLevelIssueTypes(PHYS_TYPES).map((t) => t.id), ["12219"]);
  assert.deepEqual(lib.topLevelIssueTypes(EKYB_TYPES).map((t) => t.id), ["10873"]);
  assert.deepEqual(lib.topLevelIssueTypes([]), []);
  assert.deepEqual(lib.topLevelIssueTypes(null), []);
  // 하위작업은 hierarchyLevel 이 -1 이지만 방어적으로 subtask 도 배제한다
  assert.deepEqual(lib.topLevelIssueTypes([{ id: "1", name: "x", subtask: true, hierarchyLevel: 1 }]), []);
});

test("epicSearchJql: 표시 이름이 아니라 타입 id 로 조회한다", () => {
  const phys = lib.epicSearchJql("PHYS", PHYS_TYPES);
  assert.match(phys, /^project = "PHYS" AND issuetype IN \(12219\) ORDER BY created DESC$/);
  assert.doesNotMatch(phys, /워크스트림/);   // 이름 매칭은 0건이라 절대 쓰면 안 된다

  const ekyb = lib.epicSearchJql("EKYB", EKYB_TYPES);
  assert.match(ekyb, /issuetype IN \(10873\)/);
});

test("epicSearchJql: 계층 타입이 여러 개면 모두 포함, 메타가 없으면 Epic 으로 떨어진다", () => {
  const multi = lib.epicSearchJql("X", [
    { id: "1", name: "에픽", subtask: false, hierarchyLevel: 1 },
    { id: "2", name: "워크스트림", subtask: false, hierarchyLevel: 1 },
  ]);
  assert.match(multi, /issuetype IN \(1, 2\)/);
  assert.match(lib.epicSearchJql("X", []), /issuetype = Epic/);
  assert.match(lib.epicSearchJql("X", null), /issuetype = Epic/);
});

test("epicTypeLabel: 화면·알림 문구는 프로젝트가 쓰는 이름을 따른다", () => {
  assert.equal(lib.epicTypeLabel(PHYS_TYPES), "워크스트림");
  assert.equal(lib.epicTypeLabel(EKYB_TYPES), "에픽");
  assert.equal(lib.epicTypeLabel([]), "에픽");
});

test("buildAdoptedAnswerBody: 채택 코멘트도 프로젝트 용어를 쓴다", () => {
  const suggested = lib.parseSuggestedAnswers([{ id: "1", body: "1. 기본값은?\n   💡 제안: 비활성" }]);
  assert.match(lib.buildAdoptedAnswerBody(suggested, "PHYS-123", "워크스트림"), /^\[워크스트림 연속 개발 · PHYS-123\]/);
  assert.match(lib.buildAdoptedAnswerBody(suggested, "EKYB-800"), /^\[에픽 연속 개발 · EKYB-800\]/);
});

// ===== prepare 라벨 동기화 =====
// 라벨을 '추가만' 하면 이전 실행이 남긴 repo_<name> 이 카드에 그대로 붙어 있고,
// 카드 단위 경로(run-cycle.js 예약 루프 · 대시보드 개별 실행)는 CARD_REPOS 가 아니라 이 라벨로
// 대상 repo 를 정하므로 이번 실행에서 뺀 repo 가 계속 딸려온다.
test("epicPrepareLabelDiff: 이번 실행에 없는 repo_ 라벨은 제거 대상", () => {
  const labels = ["claude-work", "repo_physical-ai-agentsystem", "repo_physical-ai-workbench"];
  const d = lib.epicPrepareLabelDiff(labels, ["physical-ai-agentsystem"], CFG);
  assert.deepEqual(d.add, []);
  assert.deepEqual(d.remove, ["repo_physical-ai-workbench"]);
});

test("epicPrepareLabelDiff: 트리거·repo 라벨을 함께 채운다", () => {
  const d = lib.epicPrepareLabelDiff([], ["be", "fe"], CFG);
  assert.deepEqual(d.add, ["claude-work", "repo_be", "repo_fe"]);
  assert.deepEqual(d.remove, []);
});

test("epicPrepareLabelDiff: repo_ 가 아닌 라벨은 절대 건드리지 않는다", () => {
  const labels = ["claude-work", "claude-planned", "claude-answered", "hotfix", "repo_be"];
  const d = lib.epicPrepareLabelDiff(labels, ["be"], CFG);
  assert.deepEqual(d.add, []);
  assert.deepEqual(d.remove, []);   // 사람이 붙인 hotfix, 진행 라벨 모두 보존
});

test("epicPrepareLabelDiff: 이미 맞으면 변경 없음(불필요한 PUT 방지)", () => {
  const d = lib.epicPrepareLabelDiff(["claude-work", "repo_be"], ["be"], CFG);
  assert.equal(d.add.length + d.remove.length, 0);
});

// ===== CI(체크) 상태 판정과 병합 게이트 =====
// 실측 사례: PR #47 이 collect-agent·dataset-service 실패(코드 오류) + eval-service 실패(도커 미러 다운)인데
// develop 에 브랜치 보호가 없어 GitHub 가 막지 않았다. 자동 병합의 유일한 방어선이 이 판정이다.
const CHECK = (name, conclusion, status) => ({ __typename: "CheckRun", name, status: status || "COMPLETED", conclusion });

test("ciStateOf: 하나라도 실패면 fail, 도는 게 있으면 pending, 없으면 none", () => {
  assert.equal(lib.ciStateOf([]), "none");
  assert.equal(lib.ciStateOf(null), "none");
  assert.equal(lib.ciStateOf([CHECK("a", "SUCCESS"), CHECK("b", "SKIPPED")]), "pass");
  assert.equal(lib.ciStateOf([CHECK("a", "SUCCESS"), CHECK("b", "FAILURE")]), "fail");
  // 실패가 있으면 도는 게 있어도 fail — 기다릴 이유가 없다
  assert.equal(lib.ciStateOf([CHECK("a", null, "IN_PROGRESS"), CHECK("b", "FAILURE")]), "fail");
  assert.equal(lib.ciStateOf([CHECK("a", "SUCCESS"), CHECK("b", null, "QUEUED")]), "pending");
});

test("ciStateOf: SKIPPED·NEUTRAL 은 통과, CANCELLED·TIMED_OUT 은 실패로 본다", () => {
  assert.equal(lib.ciStateOf([CHECK("a", "NEUTRAL"), CHECK("b", "SKIPPED")]), "pass");
  assert.equal(lib.ciStateOf([CHECK("a", "CANCELLED")]), "fail");
  assert.equal(lib.ciStateOf([CHECK("a", "TIMED_OUT")]), "fail");
  assert.equal(lib.ciStateOf([CHECK("a", "ACTION_REQUIRED")]), "fail");
});

// 실측 사례: aml-lite PR #23 — concurrency cancel-in-progress 로 같은 커밋의 첫 실행이 취소되고
// 뒤 실행이 전부 통과했는데, rollup 에 남은 CANCELLED 때문에 CI 수정 루프가 5회를 헛돌았다.
const RUN = (name, conclusion, startedAt, status) => ({ ...CHECK(name, conclusion, status), workflowName: "CI", startedAt });
test("ciStateOf: 같은 체크는 가장 최근 실행만 본다 — 밀려 취소된 옛 실행은 무시", () => {
  const rollup = [
    RUN("backend", "CANCELLED", "2026-11-05T08:39:32Z"),
    RUN("backend", "SUCCESS", "2026-11-05T08:45:56Z"),
    RUN("e2e", "CANCELLED", "2026-11-05T08:39:48Z"),
    RUN("e2e", "SUCCESS", "2026-11-05T08:43:11Z"),
  ];
  assert.equal(lib.ciStateOf(rollup), "pass");
  assert.deepEqual(lib.failedChecks(rollup), []);
  // 다시 돌지 않은 취소는 여전히 실패
  assert.equal(lib.ciStateOf([RUN("backend", "SUCCESS", "2026-11-05T08:39:32Z"), RUN("e2e", "CANCELLED", "2026-11-05T08:39:48Z")]), "fail");
  // 최근 실행이 실패면 옛 통과가 있어도 실패
  assert.equal(lib.ciStateOf([RUN("backend", "SUCCESS", "2026-11-05T08:39:32Z"), RUN("backend", "FAILURE", "2026-11-05T08:45:56Z")]), "fail");
  // 옛 실행 취소 + 새 실행 대기 중(시작 시각 없음) → pending
  assert.equal(lib.ciStateOf([RUN("backend", "CANCELLED", "2026-11-05T08:39:32Z"), RUN("backend", null, "", "QUEUED")]), "pending");
  // 다른 워크플로의 같은 잡 이름은 별개 체크
  assert.equal(lib.ciStateOf([RUN("build", "SUCCESS", "2026-11-05T08:45:00Z"), { ...RUN("build", "FAILURE", "2026-11-05T08:40:00Z"), workflowName: "Release" }]), "fail");
});

// 실측 사례: aml-lite PR #35 — 새 실행의 e2e·runtime 은 needs 로 묶여 아직 항목이 없고, 옛 실행의 CANCELLED 만
// rollup 에 있어 CI 수정 루프가 '실패'로 읽고 회차를 헛썼다.
const RUN_IN = (runId, name, conclusion, startedAt, status) =>
  ({ ...RUN(name, conclusion, startedAt, status), detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/${runId}1` });
test("ciStateOf: 더 새 실행이 있으면 옛 실행의 취소는 버린다 — 새 실행에 아직 잡이 안 생겼어도", () => {
  const rollup = [
    RUN_IN(42158473424, "backend", "CANCELLED", "2026-11-06T03:46:12Z"),
    RUN_IN(42158473424, "e2e", "CANCELLED", "2026-11-06T03:46:12Z"),
    RUN_IN(42158473424, "runtime", "CANCELLED", "2026-11-06T03:46:13Z"),
    RUN_IN(42158523916, "backend", "SUCCESS", "2026-11-06T03:46:20Z"),
    RUN_IN(42158523916, "electron", null, "", "QUEUED"),
  ];
  assert.equal(lib.ciStateOf(rollup), "pending");
  assert.deepEqual(lib.failedChecks(rollup), []);
  // 새 실행이 다 끝나 통과면 pass
  assert.equal(lib.ciStateOf([rollup[1], rollup[2], RUN_IN(42158523916, "backend", "SUCCESS", "2026-11-06T03:46:20Z")]), "pass");
});

test("ciStateOf: 옛 실행이라도 취소가 아닌 실패, 더 새 실행이 없는 취소는 그대로 실패", () => {
  // 새 실행에 없는 잡의 진짜 실패는 숨기지 않는다
  assert.equal(lib.ciStateOf([
    RUN_IN(100, "deploy", "FAILURE", "2026-11-06T03:00:00Z"),
    RUN_IN(200, "backend", "SUCCESS", "2026-11-06T03:10:00Z"),
  ]), "fail");
  // 최신 실행 자체가 취소됐으면 실패
  assert.equal(lib.ciStateOf([
    RUN_IN(100, "backend", "SUCCESS", "2026-11-06T03:00:00Z"),
    RUN_IN(200, "e2e", "CANCELLED", "2026-11-06T03:10:00Z"),
  ]), "fail");
  // 다른 워크플로의 더 새 실행은 이 워크플로의 취소를 덮지 않는다
  assert.equal(lib.ciStateOf([
    RUN_IN(100, "e2e", "CANCELLED", "2026-11-06T03:00:00Z"),
    { ...RUN_IN(200, "build", "SUCCESS", "2026-11-06T03:10:00Z"), workflowName: "Release" },
  ]), "fail");
});

test("ciStateOf: StatusContext(구형 상태 API) 도 같은 기준으로 읽는다", () => {
  const ctx = (context, state) => ({ __typename: "StatusContext", context, state });
  assert.equal(lib.ciStateOf([ctx("ci/x", "SUCCESS")]), "pass");
  assert.equal(lib.ciStateOf([ctx("ci/x", "ERROR")]), "fail");
  assert.equal(lib.ciStateOf([ctx("ci/x", "FAILURE")]), "fail");
  assert.equal(lib.ciStateOf([ctx("ci/x", "PENDING")]), "pending");
});

test("failedChecks: 실패한 체크만 이름·사유·URL 로 추린다", () => {
  const rollup = [
    CHECK("collect-agent", "FAILURE"),
    CHECK("ops-web", "SUCCESS"),
    { __typename: "CheckRun", name: "eval-service", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/123/job/9" },
  ];
  const f = lib.failedChecks(rollup);
  assert.deepEqual(f.map((x) => x.name), ["collect-agent", "eval-service"]);
  assert.equal(f[1].url, "https://github.com/o/r/actions/runs/123/job/9");
  assert.equal(lib.runIdFromCheckUrl(f[1].url), "123");
  assert.equal(lib.runIdFromCheckUrl("https://example.com/nope"), "");
});

test("shouldAutoMerge: CI 가 빨갛거나 아직 도는 중이면 승인·시간과 무관하게 병합하지 않는다", () => {
  const start = "2026-09-02T00:00:00Z";
  const at = (m) => Date.parse(start) + m * 60000;
  const opts = { autoMerge: true, autoMergeAfterMin: 60 };
  assert.equal(lib.shouldAutoMerge(opts, start, [{ approved: true, ci: "fail" }], at(600)).reason, "ci-failed");
  assert.equal(lib.shouldAutoMerge(opts, start, [{ approved: true, ci: "pending" }], at(600)).reason, "ci-pending");
  // 판정 불능(조회 실패)도 막는다 — 모르면 병합하지 않는다
  assert.equal(lib.shouldAutoMerge(opts, start, [{ approved: true, ci: "unknown" }], at(600)).reason, "ci-unknown");
  // 여러 PR 중 하나만 빨개도 전체를 막는다
  assert.equal(lib.shouldAutoMerge(opts, start, [{ approved: true, ci: "pass" }, { approved: true, ci: "fail" }], at(600)).reason, "ci-failed");
});

test("shouldAutoMerge: CI 초록이거나 체크가 없는 repo 는 종전대로 병합", () => {
  const start = "2026-09-02T00:00:00Z";
  const at = (m) => Date.parse(start) + m * 60000;
  const opts = { autoMerge: true, autoMergeAfterMin: 60 };
  assert.equal(lib.shouldAutoMerge(opts, start, [{ approved: true, ci: "pass" }], at(60)).merge, true);
  assert.equal(lib.shouldAutoMerge(opts, start, [{ approved: true, ci: "none" }], at(60)).merge, true);
  // ci 필드를 안 채우는 옛 호출부는 그대로 동작(하위 호환)
  assert.equal(lib.shouldAutoMerge(opts, start, [{ approved: true }], at(60)).merge, true);
});

test("clampCiLoopMax: 기본 5, 상한 20, 잘못된 값은 기본값", () => {
  assert.equal(lib.clampCiLoopMax(null, {}), 5);
  assert.equal(lib.clampCiLoopMax("", {}), 5);
  assert.equal(lib.clampCiLoopMax(3, {}), 3);
  assert.equal(lib.clampCiLoopMax(999, {}), 20);
  assert.equal(lib.clampCiLoopMax("abc", {}), 5);
  assert.equal(lib.clampCiLoopMax(null, { ciLoopMax: 7 }), 7);
});

test("ci 단계: build 와 approve 사이에 있고, PR 이 올라간 카드는 ci 부터 재개한다", () => {
  assert.equal(lib.nextEpicStep("build"), "ci");
  assert.equal(lib.nextEpicStep("ci"), "approve");
  assert.equal(lib.epicTaskStep({ key: "K-1", labels: ["claude-work", "claude-planned", "claude-answered", "claude-pr"] }, CFG), "ci");
});

test("classifyPause: CI 수정 반복 소진은 사람 확인 대상(재시도 무의미)", () => {
  const c = lib.classifyPause("PHYS-128 · ci: o/r#47 CI 수정 반복 5회 후에도 정리되지 않았습니다", "");
  assert.equal(c.retryable, false);
  assert.equal(c.kind, "needs-human");
  // 다만 한도 소진으로 죽은 것이라면 그건 시간이 풀어준다 — 그쪽이 우선
  const u = lib.classifyPause("PHYS-128 · ci: CI 수정 실행 실패 (exit 1)", "You've hit your session limit · resets 6:10pm (Asia/Seoul)");
  assert.equal(u.retryable, true);
  assert.equal(u.kind, "usage-limit");
});

// ----- '병합만 남음' 판정 (await-merge 알림 + 자동 병합이 공유) -----
test("mergeReadyState: 승인 + CI 통과일 때만 ready", () => {
  assert.equal(lib.mergeReadyState([{ ci: "pass", approved: true }]), "ready");
  assert.equal(lib.mergeReadyState([{ ci: "pass", approved: true }, { ci: "pass", approved: true }]), "ready");
  assert.equal(lib.mergeReadyState([]), "no-open-pr");
  assert.equal(lib.mergeReadyState([{ ci: "pending", approved: true }]), "ci-pending");
  assert.equal(lib.mergeReadyState([{ ci: "fail", approved: true }]), "ci-failed");
  assert.equal(lib.mergeReadyState([{ ci: "unknown", approved: true }]), "ci-unknown");
  assert.equal(lib.mergeReadyState([{ ci: "pass", approved: false }]), "not-approved");
  // 한 건이라도 막히면 전체가 막힌다
  assert.equal(lib.mergeReadyState([{ ci: "pass", approved: true }, { ci: "pending", approved: true }]), "ci-pending");
});

test("shouldAutoMerge 는 mergeReadyState 의 사유를 그대로 쓴다", () => {
  const t = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(lib.shouldAutoMerge({ autoMerge: true }, "2026-01-01T00:00:00Z", [{ ci: "pending", approved: true }], t).reason, "ci-pending");
  assert.equal(lib.shouldAutoMerge({ autoMerge: true }, "2026-01-01T00:00:00Z", [{ ci: "pass", approved: false }], t).reason, "not-approved");
  assert.equal(lib.shouldAutoMerge({ autoMerge: false }, "2026-01-01T00:00:00Z", [{ ci: "pass", approved: true }], t).reason, "off");
  // 준비됐지만 대기 시간 전
  const r = lib.shouldAutoMerge({ autoMerge: true, autoMergeAfterMin: 10 }, "2026-01-01T00:00:00Z", [{ ci: "pass", approved: true }], t);
  assert.equal(r.merge, false); assert.equal(r.reason, "waiting");
});

// ----- 체크 등록 지연 · 병합 대기 중 CI 실패 (PHYS-279: 'CI 체크 없음' 으로 통과시킨 뒤 실패를 놓침) -----
test("ciStateWithRuns: 체크가 없어도 대기·진행 중인 Actions 실행이 있으면 pending", () => {
  assert.equal(lib.ciStateWithRuns("none", [{ status: "queued" }]), "pending");
  assert.equal(lib.ciStateWithRuns("none", [{ status: "completed" }, { status: "in_progress" }]), "pending");
  assert.equal(lib.ciStateWithRuns("none", [{ status: "completed" }]), "none");
  assert.equal(lib.ciStateWithRuns("none", []), "none");
  // 조회 실패(null)는 판정을 바꾸지 않는다
  assert.equal(lib.ciStateWithRuns("none", null), "none");
  // 체크가 있으면 체크 판정이 우선
  assert.equal(lib.ciStateWithRuns("fail", [{ status: "queued" }]), "fail");
  assert.equal(lib.ciStateWithRuns("pass", [{ status: "queued" }]), "pass");
});

test("ciFixTargets: 병합 대기 중 CI 가 깨진 PR 만 수정 대상, 충돌 PR 은 제외", () => {
  const broken = { number: 1, ci: "fail", approved: true, mergeable: "MERGEABLE" };
  assert.deepEqual(lib.ciFixTargets([broken, { number: 2, ci: "pass", approved: true }]).map((p) => p.number), [1]);
  assert.deepEqual(lib.ciFixTargets([{ ...broken, mergeable: "CONFLICTING" }]), []);
  assert.deepEqual(lib.ciFixTargets([{ ci: "pending" }, { ci: "none" }]), []);
  assert.deepEqual(lib.ciFixTargets(null), []);
});

// ----- 동시 실행 스케줄러(lib.runEpicSlots) — 가짜 카드로 순서·동시성·중단 규칙 -----
// cards: [{ key, blockers?: [key], fail?: true, ms? }]. runTask 가 ok 로 끝난 카드는 완료 처리돼 목록에서 빠진다.
function fakeEpic(cards, opts) {
  const done = new Set();
  const started = [];
  let running = 0, peak = 0;
  const o = opts || {};
  const h = {
    cfg: CFG, pollMs: 0,
    capacity: () => o.cap || 1,
    stopRequested: () => !!(o.stopAfter && started.length >= o.stopAfter),
    fetchChildren: async () => {
      if (o.fetchFail) throw new Error("Jira 503");
      return cards.filter((c) => !done.has(c.key)).map((c) => ({
        key: c.key, labels: [],
        blockedBy: (c.blockers || []).map((b) => ({ key: b, status: done.has(b) ? "완료" : "진행 중", done: done.has(b) })),
      }));
    },
    runTask: async (t) => {
      started.push(t.key); running += 1; peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, cards.find((c) => c.key === t.key).ms || 5));
      running -= 1;
      if (o.stopAfter && started.length >= o.stopAfter) return { stop: true, step: "build" };
      if (cards.find((c) => c.key === t.key).fail) return { ok: false, step: "ci", reason: "CI 수정 반복 5회 후에도" };
      done.add(t.key);
      return { ok: true };
    },
  };
  return { h, started, peak: () => peak };
}

test("runEpicSlots: 동시 2 — 선행 없는 카드는 함께, 선행 카드가 있으면 그 카드 완료 뒤에", async () => {
  const f = fakeEpic([
    { key: "K-1", ms: 20 }, { key: "K-2", ms: 5 }, { key: "K-3", blockers: ["K-1"] }, { key: "K-4" },
  ], { cap: 2 });
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "done");
  assert.equal(r.doneCount, 4);
  assert.equal(f.peak(), 2);
  // K-2 가 먼저 끝나 빈 슬롯은 K-4 가 받는다(K-3 은 K-1 대기). K-1 이 끝난 뒤에야 K-3.
  assert.deepEqual(f.started, ["K-1", "K-2", "K-4", "K-3"]);
});

test("runEpicSlots: 동시 1 이면 예전처럼 순차", async () => {
  const f = fakeEpic([{ key: "K-1" }, { key: "K-2" }, { key: "K-3" }], { cap: 1 });
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "done");
  assert.equal(f.peak(), 1);
  assert.deepEqual(f.started, ["K-1", "K-2", "K-3"]);
});

test("runEpicSlots: 한 카드가 실패하면 새 카드는 안 띄우고, 돌던 카드가 끝난 뒤 paused", async () => {
  const f = fakeEpic([{ key: "K-1", fail: true, ms: 2 }, { key: "K-2", ms: 30 }, { key: "K-3" }], { cap: 2 });
  const ended = [];
  f.h.onEnd = (r) => ended.push(`${r.key}:${r.ok ? "ok" : "fail"}`);
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "paused");
  assert.deepEqual(r.failures.map((x) => [x.key, x.step]), [["K-1", "ci"]]);
  assert.deepEqual(f.started, ["K-1", "K-2"]);        // K-3 은 시작하지 않는다
  assert.deepEqual(ended, ["K-1:fail", "K-2:ok"]);     // K-2 는 끝까지 간다
});

test("runEpicSlots: 남은 카드가 전부 선행 대기면 blocked, 조회 실패면 fetch-failed, 중지는 stopped", async () => {
  const b = await lib.runEpicSlots(fakeEpic([{ key: "K-1", blockers: ["X-9"] }], { cap: 3 }).h);
  assert.equal(b.outcome, "blocked");
  assert.match(b.blocked, /K-1 ← X-9/);
  const ff = await lib.runEpicSlots(fakeEpic([{ key: "K-1" }], { fetchFail: true }).h);
  assert.equal(ff.outcome, "fetch-failed");
  const st = fakeEpic([{ key: "K-1" }, { key: "K-2" }, { key: "K-3" }], { cap: 2, stopAfter: 2 });
  const s = await lib.runEpicSlots(st.h);
  assert.equal(s.outcome, "stopped");
  assert.deepEqual(st.started, ["K-1", "K-2"]);
});

test("runEpicSlots: 재개 지점 카드는 먼저, 그 카드의 멈춘 단계부터", async () => {
  const f = fakeEpic([{ key: "K-1" }, { key: "K-2" }, { key: "K-3" }], { cap: 1 });
  const steps = [];
  const prefer = new Map([["K-3", "ci"]]);
  f.h.preferKeys = () => [...prefer.keys()];
  f.h.startStep = (t) => { const s = prefer.get(t.key) || t.step; prefer.delete(t.key); return s; };
  f.h.onStart = (t, step) => steps.push(`${t.key}:${step}`);
  await lib.runEpicSlots(f.h);
  assert.deepEqual(steps, ["K-3:ci", "K-1:prepare", "K-2:prepare"]);
});

test("rebaseMergeUnsupported: 병합 '방식' 거절만 merge commit 재시도 대상 — 충돌·권한·CI 는 아니다", () => {
  assert.ok(lib.rebaseMergeUnsupported("GraphQL: This branch can't be rebased (mergePullRequest)"));
  assert.ok(lib.rebaseMergeUnsupported("This branch cannot be rebased due to conflicts"));
  assert.ok(lib.rebaseMergeUnsupported("GraphQL: Rebase merges are not allowed on this repository (mergePullRequest)"));
  assert.ok(!lib.rebaseMergeUnsupported("GraphQL: Pull Request is not mergeable (mergePullRequest)"));
  assert.ok(!lib.rebaseMergeUnsupported("GraphQL: Resource not accessible by integration"));
  assert.ok(!lib.rebaseMergeUnsupported("Required status check \"ci\" is failing"));
  assert.ok(!lib.rebaseMergeUnsupported(""));
  assert.ok(!lib.rebaseMergeUnsupported(undefined));
});

test("summarizeEpicRuns: 실행 중·중단·중지만, 프로젝트 이름 → 에픽 키 고정 순서", () => {
  const runs = lib.summarizeEpicRuns([
    { project: "a", key: "E-1", run: { epic: "E-1", status: "done", updatedAt: "2026-10-27T05:00:00Z" } },
    { project: "a", key: "E-2", run: { status: "idle" } },
    { project: "a", key: "E-3", run: { epic: "E-3", status: "paused", reason: "CI 실패", updatedAt: "2026-10-27T04:00:00Z", retry: { willRetry: true, at: "2026-10-27T04:30:00Z", attempt: 1, max: 5 } } },
    { project: "b", projectName: "B", key: "E-4", run: { epic: "E-4", status: "running", running: true, index: 1, total: 4, updatedAt: "2026-10-27T03:00:00Z",
      workers: [{ key: "T-1", summary: "하나", step: "build", stepStartedAt: "2026-10-27T02:50:00Z", status: "running" }, { key: "T-2", step: "await-merge", status: "running" }] } },
    { project: "a", key: "E-5", run: { epic: "E-5", status: "stopped", updatedAt: "2026-10-27T06:00:00Z" } },
  ]);
  assert.deepStrictEqual(runs.map((r) => r.epic), ["E-3", "E-5", "E-4"]);
  assert.strictEqual(runs[2].projectName, "B");
  assert.deepStrictEqual(runs[2].workers.map((w) => `${w.key}:${w.step}`), ["T-1:build", "T-2:await-merge"]);
  assert.deepStrictEqual(runs[0].retry, { willRetry: true, at: "2026-10-27T04:30:00Z", attempt: 1, max: 5 });
  assert.strictEqual(runs[0].projectName, "a");
});

test("summarizeEpicRuns: 갱신 시각·상태가 바뀌어도 순서는 그대로(폴링마다 자리 바뀜 방지)", () => {
  const mk = (t1, t2, s2) => lib.summarizeEpicRuns([
    { project: "p", projectName: "P", key: "E-10", run: { epic: "E-10", status: "running", running: true, updatedAt: t1 } },
    { project: "p", projectName: "P", key: "E-9", run: { epic: "E-9", status: s2, running: s2 === "running", updatedAt: t2 } },
  ]).map((r) => r.epic);
  assert.deepStrictEqual(mk("2026-10-27T01:00:00Z", "2026-10-27T02:00:00Z", "running"), ["E-9", "E-10"]);
  assert.deepStrictEqual(mk("2026-10-27T03:00:00Z", "2026-10-27T02:00:00Z", "paused"), ["E-9", "E-10"]);
});

test("summarizeEpicRuns: workers 없는 예전 상태 파일은 current/step 으로 카드 행을 만든다", () => {
  const [r] = lib.summarizeEpicRuns([{ project: "a", key: "E-1", run: { epic: "E-1", status: "paused", current: { key: "T-9", summary: "옛" }, step: "ci" } }]);
  assert.deepStrictEqual(r.workers, [{ key: "T-9", summary: "옛", step: "ci", stepStartedAt: null, status: "failed", reason: "", wakeAt: null, parkKind: "" }]);
  assert.deepStrictEqual(lib.summarizeEpicRuns([{ project: "a", key: "E-2", run: { epic: "E-2", status: "stopped" } }])[0].workers, []);
});

test("summarizeEpicRuns: .state 를 공유하는 프로젝트마다 잡힌 같은 에픽은 한 번만, 상태 파일의 project 쪽으로", () => {
  const run = { epic: "E-1", project: "ekyb", status: "running", running: true };
  const runs = lib.summarizeEpicRuns([
    { project: "fs", projectName: "FireScout", key: "E-1", run },
    { project: "ekyb", projectName: "EKYB", key: "E-1", run },
    { project: "po", projectName: "PO", key: "E-1", run },
  ]);
  assert.strictEqual(runs.length, 1);
  assert.strictEqual(runs[0].projectName, "EKYB");
});

test("reviewOnResume: ci·approve 에서 재개한 카드만 approve 에서 리뷰 루프를 다시 태운다", () => {
  assert.equal(lib.reviewOnResume("ci"), true);       // 사람이 CI 수정 커밋을 올리고 ci 에서 재개(AML-12)
  assert.equal(lib.reviewOnResume("approve"), true);
  for (const s of ["prepare", "plan", "adopt", "build", "await-merge", "", undefined]) assert.equal(lib.reviewOnResume(s), false);
});

test("approveReviewTargets: [이어서 진행]으로 approve 에 들어온 카드만 미승인 PR 을 리뷰 루프에 다시 태운다", () => {
  const prs = [
    { owner: "o/r", number: 1, approved: true },
    { owner: "o/r", number: 2, approved: false },
  ];
  assert.deepEqual(lib.approveReviewTargets(prs, true).map((p) => p.number), [2]);
  // 평소 흐름(build·ci 직후)은 이미 리뷰 루프를 거쳤다 → 다시 돌리지 않음
  assert.deepEqual(lib.approveReviewTargets(prs, false), []);
  assert.deepEqual(lib.approveReviewTargets([{ number: 3, approved: true }], true), []);
  assert.deepEqual(lib.approveReviewTargets(null, true), []);
});

test("alreadyDoneComment: 자동 완료 근거 코멘트 · 셸 마커와 lib 마커 일치 · 줄 머리 마커만 인식", () => {
  const fs = require("fs");
  const path = require("path");
  const { spawnSync } = require("child_process");
  const body = lib.alreadyDoneComment("kyb-client@d41bef5 · tenantSlug.spec 통과", "DEV COMPLETED");
  assert.match(body, /'DEV COMPLETED' 로 완료 처리/);
  assert.match(body, /근거: kyb-client@d41bef5/);
  assert.match(lib.alreadyDoneComment("", "완료"), /근거 미기재/);

  const sh = fs.readFileSync(path.join(__dirname, "..", "..", "run-jira-agent.sh"), "utf8");
  assert.ok(sh.includes(`ALREADY_DONE_MARK="${lib.ALREADY_DONE_MARK}"`), "run-jira-agent.sh 마커가 lib.ALREADY_DONE_MARK 와 다릅니다");
  // run-jira-agent.sh 의 판정 패턴 — 마커를 문장 중간에 언급만 한 출력은 잡으면 안 된다
  const hit = (out) => spawnSync("bash", ["-c", 'grep -qE "^[[:space:]*\\`]*ALREADY_IMPLEMENTED:" <<< "$1"', "_", out]).status === 0;
  assert.ok(hit("요약\nALREADY_IMPLEMENTED: kyb-client@d41bef5 · vitest 통과"));
  assert.ok(hit("**ALREADY_IMPLEMENTED: kyb-client@d41bef5**"));
  assert.ok(!hit("변경이 없으면 ALREADY_IMPLEMENTED: 마커를 쓰라고 했지만 남은 작업이 있어 쓰지 않았습니다"));
});

test("stopLockClearable: 중지 직후 재개된 새 러너의 락은 강제 정리에서 지우지 않는다", () => {
  const alive = new Set([200]);
  const isAlive = (p) => alive.has(p);
  assert.equal(lib.stopLockClearable(null, 100, isAlive), true);   // 락 pid 없음
  assert.equal(lib.stopLockClearable(100, 100, isAlive), true);    // 중지한 그 러너
  assert.equal(lib.stopLockClearable(300, 100, isAlive), true);    // 다른 pid 지만 죽은 스테일 락
  assert.equal(lib.stopLockClearable(200, 100, isAlive), false);   // 6초 안에 [이어서 진행]으로 뜬 새 러너
});

test("작업 제외 라벨(claude-skip): 에픽은 그 카드를 고르지 않고, 남은 게 그것뿐이면 완료로 끝난다", async () => {
  const cfg = {};
  assert.equal(lib.epicTaskStep({ key: "PO-148", labels: ["claude-work", "claude-skip"] }, cfg), null);
  assert.equal(lib.epicTaskStep({ key: "PO-148", labels: ["x-skip"] }, { skipLabel: "x-skip" }), null);
  assert.equal(lib.epicTaskStep({ key: "PO-149", labels: [] }, cfg), "prepare");
  const r = await lib.runEpicSlots({
    cfg, pollMs: 0,
    fetchChildren: async () => [{ key: "PO-148", labels: ["claude-skip"] }],
    runTask: async () => { throw new Error("고르면 안 된다"); },
  });
  assert.equal(r.outcome, "done");
});

test("skipLine: 하위 출력의 마지막 SKIP 줄 사유(문장 중간 언급은 무시)", () => {
  assert.equal(lib.skipLine("요약\n`SKIP:` 이면 건너뜁니다\nSKIP: PO-148은 기록 카드라 건너뜁니다."), "PO-148은 기록 카드라 건너뜁니다.");
  assert.equal(lib.skipLine("SKIP: a\n중간\nSKIP: b"), "b");
  assert.equal(lib.skipLine("출력에 SKIP: 이 있으면 skip 처리"), "");
  assert.equal(lib.skipLine(""), "");
});

test("awaitMergeEntryNotice: 승인·CI 가 끝난 카드는 진입 알림을 따로 보내지 않는다(병합 버튼 알림 1건)", () => {
  assert.equal(lib.awaitMergeEntryNotice([{ ci: "pass", approved: true }], ""), "skip-ready");
  assert.equal(lib.awaitMergeEntryNotice([{ ci: "none", approved: true }], ""), "skip-ready");
});
test("awaitMergeEntryNotice: 충돌이면 충돌 알림이 진입 안내를 겸한다", () => {
  assert.equal(lib.awaitMergeEntryNotice([{ mergeable: "CONFLICTING", ci: "pass", approved: true }], ""), "skip-conflict");
});
test("awaitMergeEntryNotice: CI 진행·미승인·조회 실패·PR 없음은 버튼 없는 대기 안내", () => {
  assert.equal(lib.awaitMergeEntryNotice([{ ci: "pending", approved: true }], ""), "waiting");
  assert.equal(lib.awaitMergeEntryNotice([{ ci: "pass", approved: false }], ""), "waiting");
  assert.equal(lib.awaitMergeEntryNotice([{ ci: "pass", approved: true }], "gh 실패"), "waiting");
  assert.equal(lib.awaitMergeEntryNotice([], ""), "waiting");
});

test("epicOwnedBy: 상태 폴더를 공유하는 다른 프로젝트의 에픽은 내 것이 아니다", () => {
  const lib = require("../lib");
  assert.equal(lib.epicOwnedBy({ project: "physicalai" }, "physicalai"), true);
  assert.equal(lib.epicOwnedBy({ project: "physicalai" }, "ekyb"), false);
  assert.equal(lib.epicOwnedBy({}, "ekyb"), true);
});

// ----- 멈춘 카드 한 장만 다시 시도(takeRetries) -----
test("runEpicSlots: 다른 카드가 도는 동안 멈춘 카드만 다시 시도 — 성공하면 새 카드도 다시 시작", async () => {
  let k1Runs = 0;
  const done = new Set();
  const started = [];
  const reqs = [];
  const retried = [];
  const h = {
    cfg: CFG, pollMs: 5, capacity: () => 2, stopRequested: () => false,
    fetchChildren: async () => ["K-1", "K-2", "K-3"].filter((k) => !done.has(k)).map((key) => ({ key, labels: [], blockedBy: [] })),
    runTask: async (t, step) => {
      started.push(`${t.key}:${step}`);
      if (t.key === "K-1" && k1Runs++ === 0) return { ok: false, step: "approve", reason: "리뷰 승인이 남았습니다" };
      if (t.key === "K-2") { reqs.push({ key: "K-1" }); await new Promise((r) => setTimeout(r, 30)); }
      done.add(t.key);
      return { ok: true };
    },
    takeRetries: () => reqs.splice(0),
    retryStep: (t, step) => { retried.push(`${t.key}:${step}`); return step; },
  };
  const r = await lib.runEpicSlots(h);
  assert.equal(r.outcome, "done");
  assert.equal(r.doneCount, 3);
  assert.deepEqual(retried, ["K-1:approve"]);
  assert.ok(started.includes("K-1:approve"), "멈춘 단계(approve)부터 다시");
  assert.ok(started.includes("K-3:prepare"), "실패가 풀리면 새 카드도 시작");
});

test("runEpicSlots: 멈춘 카드가 아니거나 마지막 단계 건너뛰기는 거절", async () => {
  const reqs = [{ key: "K-9" }];
  const seenRetry = [];
  const h = {
    cfg: CFG, pollMs: 5, capacity: () => 2, stopRequested: () => false,
    fetchChildren: async () => [{ key: "K-1", labels: [], blockedBy: [] }, { key: "K-2", labels: [], blockedBy: [] }],
    runTask: async (t) => {
      if (t.key === "K-1") return { ok: false, step: "await-merge", reason: "자동 병합 실패" };
      reqs.push({ key: "K-1", skip: true });
      await new Promise((r) => setTimeout(r, 20));
      return { stop: true, step: "build" };
    },
    takeRetries: () => reqs.splice(0),
    onRetry: (req, res) => seenRetry.push(`${req.key}:${res.ok ? res.step : res.why}`),
  };
  const r = await lib.runEpicSlots(h);
  assert.equal(r.outcome, "stopped");
  assert.ok(seenRetry.includes("K-9:not-failed"));
  assert.ok(seenRetry.includes("K-1:last-step"));
});

test("epicRetryStep: 그 단계부터, 건너뛰면 다음 단계, 마지막 단계 건너뛰기는 null", () => {
  assert.equal(lib.epicRetryStep("approve", false), "approve");
  assert.equal(lib.epicRetryStep("approve", true), "await-merge");
  assert.equal(lib.epicRetryStep("await-merge", true), null);
  assert.equal(lib.epicRetryStep("엉뚱함", false), null);
});

// AML-210 때 실제 rework 출력 모양 — 단계 사유는 '리뷰 승인이 남았습니다' 뿐이었다.
const REWORK_SAMPLE = [
  "PR #144의 새 리뷰를 확인했고, 지금은 반영할지 판단하고 있습니다.",
  "",
  "**반영하지 못한 이유**",
  "- (b)는 담당자가 정해야 합니다. 자동화가 대신 결정하거나, 카드 범위를 줄이거나, 후속 카드를 만들 수 없습니다.",
  "- (a)는 한 번의 실행으로 끝낼 수 없는 양입니다.",
  "",
  "**다음에 할 일:** 담당자가 Jira AML-210에 (a)나 (b) 중 하나를 '[결정 …]' 코멘트로 남겨야 합니다.",
  "",
  "DECISION: AML-210 남은 일을 어떻게 처리할까요?",
  "DECISION_OPTION a: 남은 일 약 3,900줄을 이 PR 에 이어 넣기",
  "DECISION_OPTION b: 이 PR 을 1단계로 받고 후속 카드로 나누기",
  "REWORK_FAILED: 남은 리뷰 지적(카드 범위)은 담당자의 결정이 Jira에 없어 반영할 수 없음",
].join("\n");

test("failureDigest: rework 출력에서 실패 사유·막힌 이유·다음 할 일·선택지를 뽑는다", () => {
  const d = lib.failureDigest(["", REWORK_SAMPLE]);
  assert.ok(d.lines[0].startsWith("(b)는 담당자가 정해야"));
  assert.ok(d.lines.some((l) => l.startsWith("다음에 할 일: 담당자가 Jira AML-210")));
  assert.ok(d.lines.some((l) => l.startsWith("리뷰 반영 실패: 남은 리뷰 지적")));
  assert.ok(d.lines.length <= 5);
  assert.equal(d.decision.question, "AML-210 남은 일을 어떻게 처리할까요?");
  assert.deepEqual(d.decision.options.map((o) => o.id), ["a", "b"]);
});

test("parseDecision: 마지막 묶음만, 선택지 2개 미만·중복 id 는 버린다", () => {
  assert.equal(lib.parseDecision("DECISION: q\nDECISION_OPTION a: 하나뿐"), null);
  const d = lib.parseDecision("DECISION: 옛 질문\nDECISION_OPTION a: x\nDECISION_OPTION b: y\n**DECISION:** 새 질문\n- DECISION_OPTION A: 하나\nDECISION_OPTION a: 중복\nDECISION_OPTION c: 셋");
  // 굵게·목록 표시가 붙어도 읽고, 마지막 묶음만 쓴다. 대소문자가 다른 같은 id 는 한 번만.
  assert.equal(d.question, "새 질문");
  assert.deepEqual(d.options, [{ id: "a", label: "하나" }, { id: "c", label: "셋" }]);
});

test("failureDigest: '**멈춘 이유:** 문장' 과 그 아래 항목도 원인으로 뽑는다(AML-208 모양)", () => {
  const d = lib.failureDigest([[
    "**멈춘 이유:** 1번을 정해야 나머지 반영 범위가 결정됩니다.",
    "- 틀 전환은 옛 index.html 약 5,000행을 옮기는 일입니다.",
    "REWORK_FAILED: 틀 전환을 이 PR에서 할지 나눌지 담당자 결정이 필요함",
  ].join("\n")]);
  assert.deepEqual(d.lines, ["멈춘 이유: 1번을 정해야 나머지 반영 범위가 결정됩니다.", "틀 전환은 옛 index.html 약 5,000행을 옮기는 일입니다.", "리뷰 반영 실패: 틀 전환을 이 PR에서 할지 나눌지 담당자 결정이 필요함"]);
});

// ----- 결정 대기 자동 결정 -----
test("parseDecision: DECISION_DEFAULT 는 선택지에 있는 id 일 때만 권장안으로", () => {
  const ok = lib.parseDecision("DECISION: q\nDECISION_OPTION a: A\nDECISION_OPTION b: B\nDECISION_DEFAULT: b — 회귀 위험이 작다");
  assert.deepEqual(ok.recommended, { id: "b", why: "회귀 위험이 작다" });
  const bad = lib.parseDecision("DECISION: q\nDECISION_OPTION a: A\nDECISION_OPTION b: B\nDECISION_DEFAULT: z — 없는 선택지");
  assert.equal(bad.recommended, null);
});

test("autoDecisionDue: 켜짐·권장안·시간 경과가 모두 맞을 때만, 한 번만", () => {
  const d = { at: "2026-11-20T06:00:00Z", recommended: { id: "b" } };
  const t0 = Date.parse("2026-11-20T06:00:00Z");
  const on = { autoDecide: true, autoDecideAfterMin: 30 };
  assert.equal(lib.autoDecisionDue(d, { autoDecide: false }, t0 + 3600e3).reason, "off");
  assert.equal(lib.autoDecisionDue({ ...d, recommended: null }, on, t0 + 3600e3).reason, "no-recommendation");
  assert.equal(lib.autoDecisionDue(d, on, t0 + 29 * 60e3).reason, "waiting");
  assert.equal(lib.autoDecisionDue(d, on, t0 + 30 * 60e3).due, true);
  assert.equal(lib.autoDecisionDue({ ...d, autoTriedAt: "x" }, on, t0 + 3600e3).reason, "already");
  assert.equal(lib.clampDecideMin(1), 5);
  assert.equal(lib.clampDecideMin("abc"), lib.EPIC_DECIDE_MIN_DEFAULT);
});

test("decisionComment: 자동 결정은 표시·대기 시간·권장 이유를 적는다", () => {
  const d = { question: "q", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], recommended: { id: "b", why: "되돌리기 쉽다" } };
  const auto = lib.decisionComment(d, d.options[1], { afterMin: 60 });
  assert.match(auto, /^\[결정 \(b\) · 자동\] B/);
  assert.match(auto, /60분 동안 담당자 결정이 없어/);
  assert.match(auto, /권장 이유: 되돌리기 쉽다/);
  assert.match(lib.decisionComment(d, d.options[0]), /^\[결정 \(a\)\] A/);
});

// ----- 대기 후 자동 재처리(park) — 9시 대기·CI 진행 중·사람 작업 때문에 에픽 전체가 멈추지 않게 -----
test("parseParkMarker: WAIT_UNTIL 시각·NEEDS_HUMAN 을 읽고, 시각은 5분~24시간으로 자른다", () => {
  const now = Date.parse("2026-11-26T20:00:00Z");
  const w = lib.parseParkMarker("…\nWAIT_UNTIL: 2026-11-27T09:05:00+09:00 — 날짜 경계 뒤 재실행\nREWORK_FAILED: x", now);
  assert.equal(w.kind, "wait");
  assert.equal(w.until, Date.parse("2026-11-27T00:05:00Z"));
  assert.equal(w.reason, "날짜 경계 뒤 재실행");
  assert.equal(lib.parseParkMarker("WAIT_UNTIL: 2026-11-26T20:01:00Z — 곧", now).until, now + 5 * 60000);
  assert.equal(lib.parseParkMarker("WAIT_UNTIL: 2026-12-30T00:00:00Z — 먼 미래", now).until, now + 24 * 3600000);
  assert.equal(lib.parseParkMarker("WAIT_UNTIL: 모름 — CI 끝나면", now).until, now + 30 * 60000);
  const h = lib.parseParkMarker("**NEEDS_HUMAN: 담당자가 QA 키로 collect 실측 후 결과를 카드에 첨부**", now, { humanRecheckMin: 120 });
  assert.equal(h.kind, "needs-human");
  assert.equal(h.wakeOnUpdate, true);
  assert.equal(h.until, now + 120 * 60000);
  assert.equal(lib.parseParkMarker("FAILED: 그냥 실패", now), null);
  // 마지막 표시가 이긴다
  assert.equal(lib.parseParkMarker("NEEDS_HUMAN: a\nWAIT_UNTIL: 2026-11-26T21:00:00Z — b", now).kind, "wait");
});

// park 시나리오용 가짜 에픽 — 시계는 수동으로 움직인다
function parkEpic(cards, opts) {
  const o = opts || {};
  const done = new Set();
  const started = [];
  const events = [];
  const clock = { t: 1000 };
  const updated = {};
  const runs = {};
  const h = {
    cfg: CFG, pollMs: 0, now: () => clock.t, parkMax: o.parkMax,
    capacity: () => o.cap || 1,
    stopRequested: () => false,
    fetchChildren: async () => cards.filter((c) => !done.has(c.key)).map((c) => ({ key: c.key, labels: [], blockedBy: [], updated: updated[c.key] })),
    runTask: async (t, step) => {
      started.push(`${t.key}@${step}`);
      runs[t.key] = (runs[t.key] || 0) + 1;
      await new Promise((r) => setTimeout(r, 2));
      const c = cards.find((x) => x.key === t.key);
      const park = c.park && c.park(runs[t.key], clock);
      if (park) return { ok: false, step: step || "build", reason: "build 실행 실패 (exit 1)", park };
      done.add(t.key);
      return { ok: true };
    },
    onPark: (r, x) => { events.push(`park ${r.key} #${x.count}`); if (o.onPark) o.onPark(r, clock, updated); },
    onWake: (t, x) => events.push(`wake ${t.key} ${x.why}`),
  };
  return { h, started, events, clock, updated, done };
}

test("runEpicSlots: 대기 카드는 빼 두고 다른 카드를 계속 처리한 뒤, 시각이 되면 같은 단계부터 다시 띄운다", async () => {
  const f = parkEpic([
    { key: "W-1", park: (n, clock) => (n === 1 ? { kind: "wait", until: clock.t + 50, wakeOnUpdate: false } : null) },
    { key: "W-2" }, { key: "W-3" },
  ], { onPark: (r, clock) => { setTimeout(() => { clock.t += 100; }, 15); } });
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "done");
  assert.equal(r.doneCount, 3);
  assert.deepEqual(f.started.slice(0, 3).map((s) => s.split("@")[0]), ["W-1", "W-2", "W-3"]);
  assert.ok(f.events.includes("park W-1 #1"));
  assert.ok(f.events.includes("wake W-1 time"));
  assert.equal(f.started.filter((s) => s.startsWith("W-1")).length, 2);
});

test("runEpicSlots: 사람 작업 대기 카드는 카드에 새 활동이 생기면 다시 띄운다", async () => {
  const f = parkEpic([
    { key: "H-1", park: (n, clock) => (n === 1 ? { kind: "needs-human", until: clock.t + 1e9, wakeOnUpdate: true } : null) },
  ], { onPark: (r, clock, updated) => { setTimeout(() => { updated["H-1"] = new Date(clock.t + 10).toISOString(); clock.t += 20; }, 10); } });
  // since 는 clock.t(1000) 기준이므로 updated 를 그 뒤 시각으로 만든다
  f.clock.t = Date.parse("2026-11-26T00:00:00Z");
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "done");
  assert.ok(f.events.includes("wake H-1 card-updated"));
});

test("runEpicSlots: 대기 중 사람이 카드를 끝내 목록에서 빠지면 대기를 풀고 완료로 센다", async () => {
  const f = parkEpic([
    { key: "D-1", park: (n, clock) => ({ kind: "needs-human", until: clock.t + 1e9, wakeOnUpdate: true }) },
  ], { onPark: () => {} });
  f.h.onPark = (r) => { f.events.push(`park ${r.key}`); setTimeout(() => f.done.add("D-1"), 5); };
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "done");
  assert.equal(r.doneCount, 1);
});

test("runEpicSlots: 대기 재시도가 parkMax 를 넘으면 그때는 실패로 멈춘다", async () => {
  const f = parkEpic([
    { key: "M-1", park: (n, clock) => ({ kind: "wait", until: clock.t, wakeOnUpdate: false }) },
  ], { parkMax: 2 });
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "paused");
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0].reason, /대기 후 재시도 2회를 넘김/);
  assert.equal(f.started.length, 3);
});

test("runEpicSlots: 대기 카드도 다시 시도 요청(Slack·대시보드)으로 바로 띄울 수 있다", async () => {
  const reqs = [];
  const f = parkEpic([
    { key: "R-1", park: (n, clock) => (n === 1 ? { kind: "needs-human", until: clock.t + 1e9, wakeOnUpdate: true } : null) },
  ], { onPark: () => { setTimeout(() => reqs.push({ key: "R-1" }), 5); } });
  f.h.takeRetries = () => reqs.splice(0);
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "done");
  assert.ok(f.events.includes("wake R-1 request"));
});

// ----- 원래부터 깨진 CI 판정(baseline) -----
test("runIdOfCheckUrl: 체크 URL 에서 Actions 실행 id", () => {
  assert.equal(lib.runIdOfCheckUrl("https://github.com/o/r/actions/runs/45801283138/job/139844839861"), "45801283138");
  assert.equal(lib.runIdOfCheckUrl("https://ci.example.com/x"), "");
});

test("preexistingFailures: base 최신이 실패면, base 가 없으면 다른 브랜치 최신 2곳이 실패면 원래부터 깨진 것", () => {
  const hist = [
    { branch: "feat/b", jobs: { "Full E2E": "failure", Smoke: "success" } },
    { branch: "feat/b", jobs: { "Full E2E": "success" } },          // 같은 브랜치의 옛 실행은 안 본다
    { branch: "feat/c", jobs: { "Full E2E": "failure", Smoke: "failure" } },
    { branch: "main", jobs: { Lint: "failure", Smoke: "success" } },
  ];
  assert.deepEqual(lib.preexistingFailures(["Full E2E", "Smoke", "Lint", "Unknown"], hist, "main"), ["Full E2E", "Lint"]);
  // 다른 브랜치 한 곳만 실패면 아니다
  assert.deepEqual(lib.preexistingFailures(["X"], [{ branch: "a", jobs: { X: "failure" } }], "main"), []);
  // base 가 성공이면 다른 브랜치가 실패여도 아니다(이 PR 이 깬 것일 수 있다)
  assert.deepEqual(lib.preexistingFailures(["X"], [{ branch: "a", jobs: { X: "failure" } }, { branch: "b", jobs: { X: "failure" } }, { branch: "main", jobs: { X: "success" } }], "main"), []);
  // 취소는 판정에 쓰지 않고 그 브랜치의 다음(더 옛) 실행을 본다
  assert.deepEqual(lib.preexistingFailures(["X"], [{ branch: "a", jobs: { X: "cancelled" } }, { branch: "b", jobs: { X: "timed_out" } }], "main"), []);
  assert.deepEqual(lib.preexistingFailures(["X"], [{ branch: "a", jobs: { X: "cancelled" } }, { branch: "a", jobs: { X: "failure" } }, { branch: "b", jobs: { X: "timed_out" } }], "main"), ["X"]);
  assert.deepEqual(lib.preexistingFailures(["X"], [{ branch: "main", jobs: { X: "cancelled" } }, { branch: "main", jobs: { X: "success" } }, { branch: "a", jobs: { X: "failure" } }, { branch: "b", jobs: { X: "failure" } }], "main"), []);
});

test("ciWithBaseline: 실패한 검사가 전부 원래부터 깨진 것일 때만 pass", () => {
  const failed = [{ name: "Full E2E" }, { name: "Smoke" }];
  assert.deepEqual(lib.ciWithBaseline("fail", failed, ["Full E2E", "Smoke"]), { state: "pass", preexisting: ["Full E2E", "Smoke"] });
  assert.deepEqual(lib.ciWithBaseline("fail", failed, ["Full E2E"]), { state: "fail", preexisting: ["Full E2E"] });
  assert.deepEqual(lib.ciWithBaseline("pass", [], ["x"]), { state: "pass", preexisting: [] });
  assert.deepEqual(lib.ciWithBaseline("fail", [], ["x"]), { state: "fail", preexisting: [] });
});

test("parkFromOutput: 선택지 없이 '담당자 결정 필요' 로만 끝나면 사람 작업 대기, 선택지가 있으면 결정 알림으로", () => {
  const now = Date.parse("2026-11-26T20:00:00Z");
  const p = lib.parkFromOutput("…\nREWORK_FAILED: 틀 전환을 이 PR에서 할지 나눌지 담당자 결정이 필요함", now);
  assert.equal(p.kind, "needs-human");
  assert.equal(p.wakeOnUpdate, true);
  const withOpts = "DECISION: 나눌까요?\nDECISION_OPTION a: 나눈다\nDECISION_OPTION b: 이 PR 에서\nREWORK_FAILED: 담당자 결정이 필요함";
  assert.equal(lib.parkFromOutput(withOpts, now), null);
  assert.equal(lib.parkFromOutput("FAILED: 테스트가 깨짐", now), null);
  // 대기 표시가 있으면 그것이 우선
  assert.equal(lib.parkFromOutput("WAIT_UNTIL: 2026-11-26T21:00:00Z — CI\nREWORK_FAILED: 담당자 결정 필요", now).kind, "wait");
});

test("parseAgentRequests: 후속 카드·실행 취소 요청을 읽고, 같은 제목은 한 번·한 실행당 3장까지", () => {
  const out = [
    "작업 끝",
    "FOLLOWUP_CARD: [E2E] 리뷰어 12개 복구 — OTP 000000 으로 가짜 스택에서 통과",
    "**FOLLOWUP_CARD: [E2E] 리뷰어 12개 복구 — 중복**",
    "FOLLOWUP_CARD: 두 번째 - 설명",
    "FOLLOWUP_CARD: 세 번째",
    "FOLLOWUP_CARD: 네 번째(넘침)",
    "CANCEL_RUN: AlcheraInc/aml-lite#45636414351",
    "CANCEL_RUN: AlcheraInc/aml-lite 45636414351",
    "CANCEL_RUN: 잘못된 형식",
  ].join("\n");
  const r = lib.parseAgentRequests(out);
  assert.deepEqual(r.followups.map((f) => f.title), ["[E2E] 리뷰어 12개 복구", "두 번째", "세 번째"]);
  assert.equal(r.followups[0].body, "OTP 000000 으로 가짜 스택에서 통과");
  assert.equal(r.followups[2].body, "");
  assert.deepEqual(r.cancels, [{ repo: "AlcheraInc/aml-lite", runId: "45636414351" }]);
  assert.deepEqual(lib.parseAgentRequests(""), { followups: [], cancels: [] });
});

test("epicDigest: 멈춘 에픽·멈춘 카드·사람 작업 대기만 모으고, 시각 대기·진행 중은 뺀다", () => {
  const runs = [
    { project: "aml", projectName: "AML", epic: "AML-1", status: "paused", reason: "AML-2 · ci: CI 수정 반복", workers: [{ key: "AML-2", step: "ci", status: "failed", reason: "x" }] },
    { project: "ekyb", projectName: "eKYB", epic: "E-1", status: "running", reason: "", workers: [
      { key: "E-2", step: "build", status: "running" },
      { key: "E-3", step: "build", status: "waiting", parkKind: "wait", reason: "9시 뒤" },
      { key: "E-4", step: "build", status: "waiting", parkKind: "needs-human", reason: "QA 키로 실측" },
      { key: "E-5", step: "approve", status: "failed", reason: "리뷰 승인이 남았습니다" },
    ] },
    { project: "p", projectName: "P", epic: "P-1", status: "running", workers: [{ key: "P-2", status: "running" }] },
  ];
  const d = lib.epicDigest(runs, { jiraSite: "x.atlassian.net" });
  assert.equal(d.count, 3);
  assert.match(d.byProject.aml, /에픽 <https:\/\/x\.atlassian\.net\/browse\/AML-1\|AML-1> 멈춤/);
  assert.match(d.byProject.ekyb, /E-4.*사람 작업 대기 — QA 키로 실측/);
  assert.match(d.byProject.ekyb, /E-5.*approve 멈춤/);
  assert.doesNotMatch(d.text, /E-3|E-2|P-1/);
  assert.equal(lib.epicDigest([runs[2]]).text, "");
});

test("isBehind: 충돌 없이 base 만 앞선 PR 만 골라낸다", () => {
  assert.equal(lib.isBehind({ mergeable: "MERGEABLE", mergeState: "BEHIND" }), true);
  assert.equal(lib.isBehind({ mergeable: "CONFLICTING", mergeState: "BEHIND" }), false);
  assert.equal(lib.isBehind({ mergeable: "MERGEABLE", mergeState: "BLOCKED" }), false);
  assert.equal(lib.isBehind({ mergeable: "MERGEABLE" }), false);
  const prs = [{ number: 1, mergeable: "MERGEABLE", mergeState: "behind" }, { number: 2, mergeable: "MERGEABLE", mergeState: "CLEAN" }];
  assert.deepEqual(lib.behindPRs(prs).map((p) => p.number), [1]);
  assert.deepEqual(lib.behindPRs(null), []);
});

test("isBehindMergeError: GitHub 의 '최신 아님' 병합 거부만 알아본다", () => {
  assert.equal(lib.isBehindMergeError("X Pull request AlcheraInc/x#23 is not mergeable: the head branch is not up to date with the base branch."), true);
  assert.equal(lib.isBehindMergeError("Head branch is out-of-date"), true);
  assert.equal(lib.isBehindMergeError("branch is out-of-date"), true);
  assert.equal(lib.isBehindMergeError("At least 1 approving review is required"), false);
  assert.equal(lib.isBehindMergeError(""), false);
  assert.ok(lib.BEHIND_UPDATE_MAX >= 1);
});

test("unreviewedPRs: 승인이 아예 없는 PR 만 고르고, 충돌 · CI 실패 · 낡은 승인은 각자 경로에 맡긴다", () => {
  const prs = [
    { number: 1, approved: true, ci: "pass", mergeable: "MERGEABLE" },
    { number: 2, approved: false, ci: "pass", mergeable: "MERGEABLE" },
    { number: 3, approved: false, ci: "pending", mergeable: "MERGEABLE" },
    { number: 4, approved: false, ci: "pass", mergeable: "CONFLICTING" },
    { number: 5, approved: false, ci: "fail", mergeable: "MERGEABLE" },
    { number: 6, approved: false, staleApproval: true, ci: "pass", mergeable: "MERGEABLE" },
  ];
  assert.deepEqual(lib.unreviewedPRs(prs).map((p) => p.number), [2, 3]);
  assert.deepEqual(lib.unreviewedPRs(null), []);
  assert.ok(lib.UNREVIEWED_REVIEW_MAX >= 1);
});

test("runEpicSlots: 대기에서 깨는 카드도 동시 실행 수를 넘기지 않는다", async () => {
  let running = 0, peak = 0;
  const f = parkEpic([
    { key: "C-1", park: (n) => (n === 1 ? { kind: "wait", until: 1050, wakeOnUpdate: false } : null) },
    { key: "C-2", park: (n) => (n === 1 ? { kind: "wait", until: 1050, wakeOnUpdate: false } : null) },
    { key: "C-3" }, { key: "C-4" }, { key: "C-5" },
  ], { cap: 2 });
  const run = f.h.runTask;
  f.h.runTask = async (t, step) => {
    if (t.key === "C-3") f.clock.t += 100;   // 두 대기 카드가 자리가 꽉 찬 동안 함께 깰 시각이 된다
    running += 1; peak = Math.max(peak, running);
    try { return await run(t, step); } finally { running -= 1; }
  };
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "done");
  assert.equal(r.doneCount, 5);
  assert.equal(peak, 2, `동시 실행 최대 ${peak}`);
  assert.ok(f.events.includes("wake C-1 time") && f.events.includes("wake C-2 time"));
});

test("parseParkMarker: WAIT_FOR 는 선행 카드 키를 읽고, 시각은 못 알아챌 때를 위한 안전장치로만 둔다", () => {
  const now = Date.parse("2026-11-30T04:14:00Z");
  const p = lib.parseParkMarker("보류합니다\nWAIT_FOR: PHYS-618 — #574 가 develop 에 병합된 뒤 시작\nFAILED: x", now);
  assert.equal(p.kind, "wait");
  assert.equal(p.waitFor, "PHYS-618");
  assert.equal(p.reason, "#574 가 develop 에 병합된 뒤 시작");
  assert.equal(p.until, now + 30 * 60000, "선행 카드 완료를 못 알아채도 30분 뒤 다시 본다");
  assert.equal(p.wakeOnUpdate, true, "카드에 코멘트가 달리면 바로 깬다");
  const bad = lib.parseParkMarker("WAIT_FOR: 언젠가", now);
  assert.equal(bad.waitFor, undefined);
  assert.equal(bad.kind, "wait");
});

test("runEpicSlots: WAIT_FOR 대기 카드는 선행 카드가 끝나는 즉시 깨운다(시각을 기다리지 않는다)", async () => {
  const f = parkEpic([
    { key: "D-1", park: (n, clock) => (n === 1 ? { kind: "wait", waitFor: "D-2", until: clock.t + 1e9, wakeOnUpdate: false } : null) },
    { key: "D-2" },
  ], { cap: 2 });
  const run = f.h.runTask;
  f.h.runTask = async (t, step) => { if (t.key === "D-2") await new Promise((r) => setTimeout(r, 20)); return run(t, step); };
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "done");
  assert.equal(r.doneCount, 2);
  assert.ok(f.events.includes("wake D-1 dependency"), f.events.join(" | "));
});

test("runEpicSlots: 이 에픽에서 본 선행 카드가 목록에서 빠지면(밖에서 병합) 기다리던 카드를 깨운다", async () => {
  const cards = [
    { key: "E-1", park: (n, clock) => (n === 1 ? { kind: "wait", waitFor: "E-9", until: clock.t + 1e9, wakeOnUpdate: false } : null) },
  ];
  const f = parkEpic(cards, { cap: 2 });
  let calls = 0;
  const base = f.h.fetchChildren;
  // 처음엔 E-9 가 목록에 있다가(러너가 잡지 않는 카드), 다음 조회부터 빠진다.
  f.h.fetchChildren = async () => { calls += 1; const l = await base(); return calls === 1 ? [...l, { key: "E-9", labels: ["x"], blockedBy: ["E-1"], updated: "" }] : l; };
  f.h.pollMs = 5;
  const r = await lib.runEpicSlots(f.h);
  assert.equal(r.outcome, "done");
  assert.ok(f.events.includes("wake E-1 dependency"), f.events.join(" | "));
});

test("mergeHoldFor: 다른 카드가 기다리는 선행 카드가 병합 대기 중이면 나머지 카드의 자동 병합을 미룬다", () => {
  const waitFor = new Map([["PHYS-640", "PHYS-618"]]);
  assert.equal(lib.mergeHoldFor("PHYS-643", waitFor, ["PHYS-618", "PHYS-643"]), "PHYS-618");
  assert.equal(lib.mergeHoldFor("PHYS-618", waitFor, ["PHYS-618", "PHYS-643"]), null, "선행 카드 자신은 미루지 않는다");
  assert.equal(lib.mergeHoldFor("PHYS-643", waitFor, ["PHYS-643"]), null, "선행 카드가 병합 대기가 아니면 미루지 않는다");
  assert.equal(lib.mergeHoldFor("PHYS-643", new Map(), ["PHYS-618"]), null);
  assert.ok(lib.MERGE_HOLD_MAX_MIN > 0);
});

test("parkOnFollowups: 같은 실행에서 후속 카드를 만들고 사람 작업 대기로 멈추면 그 후속 카드 완료를 기다린다", () => {
  const human = { kind: "needs-human", until: 5, reason: "수정 카드 병합 뒤 Release 다시 돌려 주세요", wakeOnUpdate: true };
  const p = lib.parkOnFollowups(human, ["AML-519", "AML-520"], 1000);
  assert.equal(p.kind, "wait");
  assert.equal(p.waitFor, "AML-519");
  assert.equal(p.wakeOnUpdate, true);           // 사람이 코멘트를 달아도 여전히 깬다
  assert.equal(p.until, 1000 + 30 * 60000);     // 시각은 안전장치(후속 카드 완료가 먼저 깨운다)
  assert.match(p.reason, /AML-519·AML-520 완료 대기 — 수정 카드 병합 뒤/);
  // 후속 카드가 없거나 사람 대기가 아니면 그대로
  assert.equal(lib.parkOnFollowups(human, [], 1000), human);
  assert.equal(lib.parkOnFollowups(human, undefined, 1000), human);
  const wait = { kind: "wait", until: 9, reason: "CI", wakeOnUpdate: false };
  assert.equal(lib.parkOnFollowups(wait, ["AML-519"], 1000), wait);
  assert.equal(lib.parkOnFollowups(null, ["AML-519"], 1000), null);
});

test("대기 표시로 끝난 build 는 미완료가 아니다: 셸 판정 패턴이 lib.parseParkMarker 와 같은 줄을 잡고, 실패 횟수 · claude-failed 로 가지 않는다", () => {
  const fs = require("fs");
  const path = require("path");
  const { spawnSync } = require("child_process");
  const sh = fs.readFileSync(path.join(__dirname, "..", "..", "run-jira-agent.sh"), "utf8");
  const re = (sh.match(/^PARK_MARK_RE="(.+?)"\s/m) || [])[1];
  assert.ok(re, "run-jira-agent.sh 에 PARK_MARK_RE 가 없습니다");
  const hit = (out) => spawnSync("bash", ["-c", `grep -qE "${re}" <<< "$1"`, "_", out]).status === 0;
  const NOW = Date.parse("2026-12-07T07:00:00Z");
  for (const out of [
    "요약\nWAIT_UNTIL: 2026-12-07T17:35:00+09:00 — Release 끝나야 함",
    "**WAIT_FOR: AML-523 — 선행 카드 병합 대기**",
    "- NEEDS_HUMAN: 담당자가 서명 키를 올려야 함",
    "> `WAIT_UNTIL: 2026-12-07T09:00:00Z`",
  ]) {
    assert.ok(hit(out), out);
    assert.ok(lib.parseParkMarker(out, NOW), `lib 도 잡아야 함: ${out}`);
  }
  for (const out of ["대기가 필요하면 WAIT_UNTIL: 을 쓰라고 했지만 끝까지 했습니다", "작업 끝, PR 없음"]) {
    assert.ok(!hit(out), out);
    assert.equal(lib.parseParkMarker(out, NOW), null, out);
  }
  // 판정 순서: 대기 분기가 '미완료' 분기보다 먼저 오고, parked 는 실패 횟수를 올리는 블록 앞에서 끝난다
  assert.ok(sh.indexOf('RESULT="parked"') > 0 && sh.indexOf('RESULT="parked"') < sh.indexOf('RESULT="incomplete"'));
  const parkedExit = sh.indexOf('elif [[ "${RESULT}" == "parked" ]]; then');
  assert.ok(parkedExit > 0 && parkedExit < sh.indexOf('count=$(( $(cat "${FAIL_FILE}"'));
});

test("blockerLinkBody / shouldLinkBlocker: 대기 사유의 선행 카드를 'is blocked by' 로 건다", () => {
  assert.deepStrictEqual(lib.blockerLinkBody("EKYB-1817", "EKYB-1816"), { type: { name: "Blocks" }, inwardIssue: { key: "EKYB-1816" }, outwardIssue: { key: "EKYB-1817" } });
  assert.strictEqual(lib.shouldLinkBlocker("EKYB-1817", "EKYB-1816", []), true);
  assert.strictEqual(lib.shouldLinkBlocker("EKYB-1817", "EKYB-1816", [{ key: "EKYB-1816", done: false }]), false);
  assert.strictEqual(lib.shouldLinkBlocker("EKYB-1817", "EKYB-1817", []), false);
  assert.strictEqual(lib.shouldLinkBlocker("EKYB-1817", "선행", []), false);
  assert.strictEqual(lib.shouldLinkBlocker("EKYB-1817", "", []), false);
});

test("ciFailSig: 같은 커밋 · 같은 실패 작업이면 같고, 재실행(job id)이나 새 커밋이면 달라진다", () => {
  const f = (sha, url) => ({ state: "fail", sha, failed: [{ name: "windows-native", url }] });
  const a = f("6f69", "https://github.com/o/r/actions/runs/1/job/10");
  assert.equal(lib.ciFailSig(a), lib.ciFailSig(f("6f69", "https://github.com/o/r/actions/runs/1/job/10")));
  assert.notEqual(lib.ciFailSig(a), lib.ciFailSig(f("6f69", "https://github.com/o/r/actions/runs/1/job/11")));
  assert.notEqual(lib.ciFailSig(a), lib.ciFailSig(f("7a00", "https://github.com/o/r/actions/runs/1/job/10")));
  assert.equal(lib.ciFailSig({ state: "pass" }), "");
});
