const test = require("node:test");
const assert = require("node:assert");
const d = require("../lib-docker");

const inv = d.parseInventory({
  ps: [
    { ID: "c1", Names: "ekyb-1305-kyb-api-1", State: "exited", Labels: "com.docker.compose.project=ekyb-1305" },
    { ID: "c2", Names: "postgres-1", State: "exited", Labels: "com.docker.compose.project=ekyb1305" },
    { ID: "c3", Names: "ekyb-13050-kyb-api-1", State: "exited", Labels: "" },
    { ID: "c4", Names: "pai-pg-636", State: "exited", Labels: "" },
    { ID: "c5", Names: "kyb-postgres", State: "running", Labels: "" },
    { ID: "c6", Names: "aml-control-local-db-1", State: "running", Labels: "com.docker.compose.project=aml-control-local" },
    { ID: "c7", Names: "phys640-pg", State: "running", Labels: "" },
  ].map((x) => JSON.stringify(x)).join("\n"),
  volumes: [
    { Name: "ekyb-1305_migration", Labels: "com.docker.compose.project=ekyb-1305" },
    { Name: "kyb-api_postgres_data", Labels: "com.docker.compose.project=kyb-api" },
    { Name: "abc123", Labels: "com.docker.volume.anonymous=" },
    { Name: "phys640_data", Labels: "" },
  ].map((x) => JSON.stringify(x)).join("\n"),
  images: [
    { Repository: "alcheradev/kyb-api", Tag: "ekyb1305", ID: "i1" },
    { Repository: "ekyb-web-test-automation", Tag: "ekyb-1305", ID: "i2" },
    { Repository: "postgres", Tag: "18-alpine", ID: "i3" },
    { Repository: "<none>", Tag: "<none>", ID: "i4" },
    { Repository: "kyb-api", Tag: "ekyb-13050", ID: "i5" },
  ].map((x) => JSON.stringify(x)).join("\n"),
});

test("keyPattern: 카드 키의 여러 표기를 잡고, 더 긴 번호 · 접두사 안쪽은 잡지 않는다", () => {
  const re = d.keyPattern("EKYB-1305");
  for (const s of ["ekyb-1305-kyb-api-1", "ekyb1305", "ekyb_1305_x", "alcheradev/kyb-api:ekyb1305"]) assert.ok(re.test(s), s);
  for (const s of ["ekyb-13050", "xekyb-1305", "kyb-1305", "ekyb-130"]) assert.ok(!re.test(s), s);
  assert.ok(d.keyPattern("PHYS-636", ["pai-pg"]).test("pai-pg-636"));
  assert.ok(!d.keyPattern("PHYS-636").test("pai-pg-636"));
  assert.equal(d.keyPattern("nope"), null);
});

test("cardResources: 그 카드의 컨테이너 · 볼륨 · 태그 이미지만, 로컬 개발 스택 · 기본 이미지는 빼고", () => {
  const r = d.cardResources("EKYB-1305", [], inv);
  assert.deepEqual(r.containers, ["c1", "c2"]);
  assert.deepEqual(r.volumes, ["ekyb-1305_migration"]);
  assert.deepEqual(r.images, ["alcheradev/kyb-api:ekyb1305", "ekyb-web-test-automation:ekyb-1305"]);
  assert.deepEqual(d.cardResources("PHYS-636", ["pai-pg"], inv).containers, ["c4"]);
});

test("cardResources: includeRunning=false 면 돌고 있는 스택은 컨테이너 · 볼륨 모두 남긴다", () => {
  assert.deepEqual(d.cardResources("PHYS-640", [], inv, { includeRunning: false }), { containers: [], volumes: [], images: [] });
  const all = d.cardResources("PHYS-640", [], inv);
  assert.deepEqual(all.containers, ["c7"]);
  assert.deepEqual(all.volumes, ["phys640_data"]);
});

test("sweepPlan: 완료 카드와 오래 멈춘 카드만, 진행 중(active) 카드는 건드리지 않는다", () => {
  const now = Date.parse("2026-11-30T00:00:00Z");
  const history = [
    { key: "EKYB-1305", ts: "2026-11-29T23:00:00Z", phase: "merge", result: "merged", project: "ekyb" },
    { key: "PHYS-636", ts: "2026-11-29T23:00:00Z", phase: "build", result: "success", project: "physicalai" },
    { key: "EKYB-13050", ts: "2026-11-01T00:00:00Z", phase: "build", result: "failed", project: "ekyb" },
    { key: "PHYS-640", ts: "2026-11-01T00:00:00Z", phase: "build", result: "failed", project: "physicalai" },
  ];
  const aliasesOf = (id) => (id === "physicalai" ? ["pai-pg"] : []);
  const plan = d.sweepPlan({ now, history, active: [], staleDays: 7, aliasesOf, inv });
  assert.deepEqual(plan.map((p) => p.key).sort(), ["EKYB-1305", "EKYB-13050"]);   // PHYS-636: 최근 활동 · PHYS-640: 아직 돌고 있음
  assert.deepEqual(plan.find((p) => p.key === "EKYB-13050").images, ["kyb-api:ekyb-13050"]);
  assert.deepEqual(d.sweepPlan({ now, history, active: ["EKYB-1305"], staleDays: 0, aliasesOf, inv }), []);
});

test("parseAliases: 쉼표 · 공백 · 배열 모두 받고, 이상한 값은 버린다", () => {
  assert.deepEqual(d.parseAliases("pai-pg, Foo_1 ,x"), ["pai-pg", "foo_1"]);
  assert.deepEqual(d.parseAliases(["pai-pg", "a/b", ""]), ["pai-pg"]);
  assert.deepEqual(d.parseAliases(null), []);
});
