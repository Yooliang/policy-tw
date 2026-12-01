/**
 * 脈絡重新規畫期間停掉三支脈絡派工臂（migration 20261201070000_pause_lineage_arms.sql）：
 * 用 activity_overrides 的 closed 覆寫；PGlite 跑真的總表、activity_open() 與 seed。
 */
import { assertEquals } from "jsr:@std/assert@1";
import { buildArmsDb, type GapRow, readMig } from "./arms-pglite.ts";

const MIG = await readMig("20261201070000_pause_lineage_arms.sql");
const ROLLBACK = "DELETE FROM activity_overrides WHERE created_by = 'lineage-pause-2026-12-01'";
const row = (task_id: string, task_type: string): GapRow => ({ task_id, task_type, target: {}, what_we_need: "缺口", hint_sources: [], reward: 1, region: "全國" });

const PAUSED = ["auto:lineage_candidate:a:1", "auto:lineage_link_candidate:b:1", "auto:lineage_roles_missing:c"];
const KEPT = ["auto:dup:control", "auto:handover_missing:d"];

Deno.test("停掉三支脈絡臂：派工列下一輪 seed 收回、其他臂不動、可重跑、一行回滾後重開", async () => {
  const db = await buildArmsDb({
    branches: {
      lineage_candidates: [row(PAUSED[0], "lineage_candidate")],
      lineage_links: [row(PAUSED[1], "lineage_link_candidate")],
      lineage_roles: [row(PAUSED[2], "lineage_roles_missing")],
      handover_missing: [row(KEPT[1], "handover_missing")],
      dup: [row(KEPT[0], "duplicate_politician")],
    },
  });
  const ids = async (sql: string) => (await db.query<{ id: string }>(sql)).rows.map((r) => r.id);
  const dispatched = () => ids(`SELECT task_id AS id FROM task_dispatches WHERE task_id LIKE 'auto:%' ORDER BY 1`);
  const all = [...PAUSED, ...KEPT].sort();

  await db.exec(`SELECT seed_auto_task_queue()`);
  assertEquals(await dispatched(), all);

  await db.exec(MIG);
  await db.exec(MIG);
  assertEquals((await ids(`SELECT activity AS id FROM activity_overrides ORDER BY 1`)), ["lineage_candidates", "lineage_links", "lineage_roles"]);

  await db.exec(`SELECT seed_auto_task_queue()`);
  assertEquals(await dispatched(), [...KEPT].sort());
  assertEquals(await ids(`SELECT task_id AS id FROM contribution_auto_tasks_arms() ORDER BY 1`), [...KEPT].sort());
  assertEquals(await ids(`SELECT task_id AS id FROM gap_events WHERE event = 'closed' ORDER BY 1`), [...PAUSED].sort());

  await db.exec(ROLLBACK);
  await db.exec(`SELECT seed_auto_task_queue()`);
  assertEquals(await dispatched(), all);
  await db.close();
});
