import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { applyResourceMigration } from "../server/resource-migration/apply.js";
import { previewResourceMigration } from "../server/resource-migration/evaluate.js";
import type { ResourceMigrationManifest } from "../server/resource-migration/types.js";

const HELP = `用法：
  folio resource-migration preview [--data-dir <目录>] [--db <SQLite路径>] [--manifest <清单路径>] [--out-manifest <输出模板路径>] [--json]
  folio resource-migration apply   [--data-dir <目录>] [--db <SQLite路径>] --manifest <清单路径> --backup <备份路径> [--create-backup] [--attachments-dir <附件目录>] [--json]`;

export async function runResourceMigrationCommand(
  args: string[],
  resolveDataDir: (flag?: string) => string,
): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  if (sub !== "preview" && sub !== "apply") {
    throw new Error("resource-migration 子命令仅支持 preview 或 apply。");
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      "data-dir": { type: "string" },
      db: { type: "string" },
      manifest: { type: "string" },
      "out-manifest": { type: "string" },
      backup: { type: "string" },
      "create-backup": { type: "boolean" },
      "attachments-dir": { type: "string" },
      json: { type: "boolean" },
    },
  });

  const dataDir = resolveDataDir(values["data-dir"]);
  const dbPath = values.db ? path.resolve(values.db) : path.join(dataDir, "desk.sqlite");
  if (!existsSync(dbPath)) {
    throw new Error(`找不到数据库文件：${dbPath}`);
  }

  let manifest: ResourceMigrationManifest | undefined;
  if (values.manifest) {
    const raw = readFileSync(path.resolve(values.manifest), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("清单文件顶层必须是 JSON 对象。");
    }
    manifest = parsed as ResourceMigrationManifest;
  }

  if (sub === "preview") {
    const report = previewResourceMigration(dbPath, manifest);
    if (values["out-manifest"]) {
      const draft: ResourceMigrationManifest = {
        sourceVersion: report.sourceVersion,
        planToken: "",
        decisions: report.sources.map((src) => ({
          source: src.source,
          action: src.suggestedAction === "remove" ? "remove" : "bind",
          ...(src.suggestedPoolRef ? { poolRef: src.suggestedPoolRef } : {}),
          reason: "",
        })),
        pools: report.suggestedPools,
        hosts: report.hosts.map((h) => ({ connectionId: h.connectionId, unbounded: false })),
      };
      draft.planToken = previewResourceMigration(dbPath, draft).planToken;
      writeFileSync(path.resolve(values["out-manifest"]), `${JSON.stringify(draft, null, 2)}\n`, "utf8");
    }
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`状态：${report.alreadyMigrated ? "已完成切换" : report.requiresCutover ? "需要确认并切换" : "无需迁移"}`);
      console.log(`planToken: ${report.planToken}`);
      console.log(`旧来源：${report.summary.legacySourcesCount}，未决冲突：${report.summary.unresolvedConflictsCount}，受影响宿主机：${report.summary.affectedHostsCount}`);
      for (const conflict of report.conflicts) {
        console.log(`  [冲突] ${conflict.source}: ${conflict.message}`);
      }
    }
    return report.summary.unresolvedConflictsCount > 0 && !report.alreadyMigrated ? 2 : 0;
  }

  // sub === "apply"
  if (!values.backup) {
    throw new Error("apply 必须通过 --backup <路径> 指定一致性备份文件（可配合 --create-backup 自动创建并校验）。");
  }
  const result = await applyResourceMigration({
    dbPath,
    manifest: manifest ?? null,
    backupPath: path.resolve(values.backup),
    createBackup: values["create-backup"] === true,
    attachmentsDir: values["attachments-dir"] ? path.resolve(values["attachments-dir"]) : undefined,
  });
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`切换结果：${result.status}`);
    if (result.backupSha256) console.log(`备份 SHA-256：${result.backupSha256}`);
    console.log(`新建资源池：${result.createdPools.length}，更新模板阶段：${result.updatedWorkflowStages}，更新任务阶段：${result.updatedTaskStages}`);
  }
  return 0;
}
