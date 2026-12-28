import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { ExternalEventRow } from "../server/store/events.js";
import { FolioStore } from "../server/store/index.js";

const EARLIER = "2026-12-26T00:00:00.000Z";
const LATER = "2026-12-27T00:00:00.000Z";
const TASK_INDEX = "idx_external_events_task_start";
const STATUS_INDEX = "idx_external_events_start_status";

function withStore<T>(file: string, run: (store: FolioStore) => T): T {
  const store = new FolioStore(file);
  try {
    return run(store);
  } finally {
    store.close();
  }
}

function insertTask(store: FolioStore, id: string): void {
  store.db.prepare(`INSERT INTO tasks (id, project_id, title, status, owner_type, owner_name, reviewer_name, created_at, updated_at)
    VALUES (?, ?, ?, 'backlog', 'human', '', '', ?, ?)`)
    .run(id, DEFAULT_PROJECT_ID, id, EARLIER, EARLIER);
}

function event(id: string, overrides: Partial<ExternalEventRow> = {}): ExternalEventRow {
  return {
    id, source_id: null, source_namespace: "direct:generic", source_type: "generic",
    external_key: id, delivery_id: id, event_type: "issue.opened", title: id, body: "Issue details",
    external_url: "", author: "Reporter", labels_json: '["bug"]', payload_json: '{"issue":{"number":42}}',
    task_id: null, status: "processed", start_status: null, error: null, run_summary_json: null,
    created_at: LATER, ...overrides,
  };
}

function capturePlans(db: FolioStore["db"], run: () => void): string[][] {
  const plans: string[][] = [];
  const prepare = db.prepare.bind(db);
  // Explain the actual SELECT and its bindings, not a second copy of the Store SQL.
  const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    if (!/^SELECT\b/i.test(sql.trimStart())) return statement;
    return new Proxy(statement, {
      get(target, key, receiver) {
        if (key !== "all") return Reflect.get(target, key, receiver);
        return (...params: unknown[]) => {
          const rows = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
          plans.push(rows.map(({ detail }) => detail));
          return target.all(...params);
        };
      },
    });
  }) as typeof db.prepare);
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return plans;
}

function seedMixedHistory(store: FolioStore): void {
  store.tasks.ensureDefaultProject();
  store.transaction(() => {
    const states = ["started", "failed", "not_requested", null] as const;
    for (let task = 0; task < 60; task++) {
      const taskId = `tsk_history_${task}`;
      insertTask(store, taskId);
      for (let item = 0; item < 10; item++) {
        store.events.insertExternalEvent(event(`evt_history_${task}_${item}`, { task_id: taskId, start_status: states[item % states.length] }));
      }
    }
  });
}

it.each(["empty", "analyzed mixed history"])("uses target keys without scanning or sorting external events (%s)", (fixture) => {
  withStore(":memory:", (store) => {
    if (fixture === "analyzed mixed history") {
      seedMixedHistory(store);
      store.events.insertExternalEvent(event("evt_pending", { task_id: "tsk_history_0", start_status: "pending" }));
      store.events.insertExternalEvent(event("evt_launching", { task_id: "tsk_history_0", start_status: "launching" }));
      store.db.exec("ANALYZE external_events");
    }
    const plans = capturePlans(store.db, () => {
      store.events.markLaunchingEventsStarted("tsk_history_0", "started");
      store.events.closePendingExternalStarts("tsk_history_1");
      store.events.listPendingExternalStarts();
      store.events.listExternalEventsByStart("launching");
    });
    const byTask = expect.stringMatching(/^SEARCH external_events .*\bidx_external_events_task_start \(task_id=\? AND start_status=\?\)$/);
    const byStatus = expect.stringMatching(/^SEARCH external_events .*\bidx_external_events_start_status \(start_status=\?\)$/);
    expect(plans).toEqual([[byTask], [byTask], [byStatus], [byStatus]]);
  });
});

it("keeps recovery order, orphan handling, and task-scoped settlement", () => {
  withStore(":memory:", (store) => {
    store.tasks.ensureDefaultProject();
    insertTask(store, "tsk_target");
    insertTask(store, "tsk_other");
    const pending = { start_status: "pending" } as const;
    const launching = { start_status: "launching" } as const;
    const rows = [
      event("p_b", { ...pending, task_id: "tsk_other" }),
      event("p_z", { ...pending, task_id: "tsk_target", created_at: EARLIER }),
      event("p_a", { ...pending, task_id: "tsk_target" }),
      event("p_orphan", pending),
      event("l_b", launching),
      event("l_z", { ...launching, task_id: "tsk_target", created_at: EARLIER }),
      event("l_a", { ...launching, task_id: "tsk_other" }),
      event("done", { task_id: "tsk_target", start_status: "started" }),
      event("no_start_status", { task_id: "tsk_other" }),
    ];
    for (const row of rows) store.events.insertExternalEvent(row);

    expect(store.events.listPendingExternalStarts().map(({ id }) => id)).toEqual(["p_z", "p_a", "p_b"]);
    expect(store.events.listExternalEventsByStart("launching").map(({ id }) => id)).toEqual(["l_z", "l_a", "l_b"]);

    store.events.markLaunchingEventsStarted("tsk_target", "started");
    store.events.closePendingExternalStarts("tsk_other");
    const expectedChanges = new Map<string, Partial<ExternalEventRow>>([
      ["l_z", { start_status: "started" }],
      ["p_b", { start_status: "failed", error: "任务已关闭。" }],
      ["l_a", { start_status: "failed", error: "任务已关闭。" }],
    ]);
    for (const row of rows) {
      expect(store.events.getExternalEvent(row.id), row.id).toEqual({ ...row, ...expectedChanges.get(row.id) });
    }
  });
});

it("installs both indexes on a fresh file and preserves history and deduplication through upgrade and reopen", () => {
  const root = mkdtempSync(path.join(tmpdir(), "folio-external-events-indexes-"));
  try {
    const file = path.join(root, "desk.sqlite");
    const history = [
      event("evt_historical", {
        source_id: "src_history", source_namespace: "src:src_history", task_id: "tsk_history",
        start_status: "failed", error: "Start failed", run_summary_json: '{"summaryText":"Start failed"}',
      }),
      event("evt_orphan", { delivery_id: null }),
    ];
    const schema = (store: FolioStore) => store.db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE tbl_name = 'external_events' ORDER BY name",
    ).all();
    const freshSchema = withStore(file, (store) => {
      store.tasks.ensureDefaultProject();
      insertTask(store, "tsk_history");
      store.events.insertEventSource({
        id: "src_history", name: "History", source_type: "generic", enabled: 1,
        default_project_id: null, default_template_id: null, auto_start: 0, routing_rules_json: "[]",
        created_at: EARLIER, updated_at: EARLIER,
      });
      for (const row of history) store.events.insertExternalEvent(row);
      const current = schema(store);
      // Simulate the immediately preceding schema without replaying unrelated historical migrations by hand.
      store.db.exec(`DROP INDEX IF EXISTS ${TASK_INDEX}; DROP INDEX IF EXISTS ${STATUS_INDEX};`);
      return current;
    });
    for (let reopen = 0; reopen < 2; reopen++) {
      withStore(file, (store) => {
        expect(schema(store)).toEqual(freshSchema);
        expect(store.db.pragma("foreign_key_check")).toEqual([]);
        expect(store.events.findExternalEventByNamespace("src:src_history", "evt_historical")).toEqual(history[0]);
        expect(() => store.events.insertExternalEvent({ ...history[0], id: "evt_duplicate", source_id: null }))
          .toThrow(/UNIQUE constraint failed: external_events\.source_namespace, external_events\.delivery_id/);
        expect(store.db.prepare("SELECT * FROM external_events ORDER BY id").all()).toEqual(history);
      });
    }
    expect(freshSchema).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: TASK_INDEX }), expect.objectContaining({ name: STATUS_INDEX }),
    ]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
