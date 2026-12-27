import type { Hono } from "hono";
import { catalogRootKey } from "@shared/catalog-root.js";
import type { AdminOptions } from "../agent/admin.js";
import { updateProject } from "../agent/admin.js";
import { newId } from "../../crypto.js";
import { assertProjectDeletable } from "../../default-project.js";
import { assertCanDeleteProjectInTx, onProjectDeletedInTx, rejectRetiredResourceFields } from "../../domain/resource-pools/settings.js";
import { httpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import { presentProject, presentProjects } from "../present.js";
import { parseProjectModelCandidates, parseProjectPromptTemplate, parseProjectWorktreeEnabled, parseWorktreeBase, rejectRetiredSchedulingPolicy } from "../../project-fields.js";
import { schedulePendingAttachmentDeleteDrain } from "../../storage/attachments.js";
import type { FolioStore } from "../../store/index.js";
import { readBody, requireHuman, type AppEnv } from "./context.js";

function projectRef(store: FolioStore, value: unknown, kind: "template" | "connection"): string | null {
  if (value == null || value === "") return null;
  const id = text(value, kind === "template" ? "默认模板" : "默认连接", 1, 80);
  if (kind === "template") {
    if (!store.templates.getWorkflowTemplate(id)) throw httpError(400, "bad_template", "template.not_found");
    if (store.templates.listWorkflowStages(id).length === 0) {
      throw httpError(400, "empty_template", "template.no_stages_default");
    }
  }
  if (kind === "connection" && !store.connections.getConnection(id)) throw httpError(400, "bad_connection", "connection.not_found");
  return id;
}

function parseIncludeArchivedQuery(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw === "") return defaultValue;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw httpError(400, "bad_field", "project.include_archived_boolean");
}

export function mountHumanProjectsApi(app: Hono<AppEnv>, opts: AdminOptions): void {
  app.get("/api/projects", (c) => {
    requireHuman(c, opts.store);
    const includeArchived = parseIncludeArchivedQuery(c.req.query("includeArchived"), true);
    return c.json({ projects: presentProjects(opts.store, opts.store.tasks.listProjects({ includeArchived })) });
  });

  app.post("/api/projects", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readBody(c);
    rejectRetiredSchedulingPolicy(body);
    rejectRetiredResourceFields(body);
    const now = new Date().toISOString();
    if (body.importPaseo !== undefined && typeof body.importPaseo !== "boolean") {
      throw httpError(400, "bad_field", "project.import_flag_boolean");
    }
    if (body.importPaseo === true) {
      // The catalog supplies the name, host, and root. Other fields stay at the
      // normal create defaults so a half-filled manual draft is neither applied nor overwritten.
      const connectionId = projectRef(opts.store, body.defaultConnectionId, "connection");
      if (!connectionId) {
        throw httpError(400, "import_connection_required", "project.import_connection_required");
      }
      const name = text(body.name, "项目名", 1, 80);
      const cwd = text(body.defaultCwd, "默认目录", 1, 2000);
      const row = opts.store.transaction(() => {
        const key = catalogRootKey(cwd);
        const taken = opts.store.tasks.listProjects().some((item) => item.default_connection_id === connectionId && catalogRootKey(item.default_cwd) === key);
        if (taken) {
          throw httpError(409, "project_root_taken", "project.root_taken");
        }
        const created = {
          id: newId("prj"),
          name,
          summary: "",
          default_template_id: null,
          default_connection_id: connectionId,
          default_cwd: cwd,
          worktree_base: null,
          worktree_enabled: 1,
          default_model_candidates_json: "[]",
          default_prompt_template: "",
          created_at: now,
          updated_at: now,
        };
        opts.store.tasks.insertProject(created);
        return opts.store.tasks.getProject(created.id) ?? { ...created, version: 0, archived_at: null };
      });
      return c.json({ project: presentProject(opts.store, row), actor: actor.name }, 201);
    }
    const row = {
      id: newId("prj"),
      name: text(body.name, "项目名", 1, 80),
      summary: text(body.summary ?? "", "简介", 0, 500),
      default_template_id: projectRef(opts.store, body.defaultTemplateId, "template"),
      default_connection_id: projectRef(opts.store, body.defaultConnectionId, "connection"),
      default_cwd: body.defaultCwd === undefined ? "" : text(body.defaultCwd, "默认目录", 0, 2000),
      worktree_base: parseWorktreeBase(body.worktreeBase) ?? null,
      worktree_enabled: parseProjectWorktreeEnabled(body.worktreeEnabled) ?? 1,
      default_model_candidates_json: JSON.stringify(parseProjectModelCandidates(body.defaultModelCandidates) ?? []),
      default_prompt_template: parseProjectPromptTemplate(body.defaultPromptTemplate) ?? "",
      created_at: now,
      updated_at: now,
    };
    opts.store.tasks.insertProject(row);
    const saved = opts.store.tasks.getProject(row.id) ?? { ...row, version: 0, archived_at: null };
    return c.json({ project: presentProject(opts.store, saved), actor: actor.name }, 201);
  });

  app.patch("/api/projects/:id", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    const saved = await updateProject(opts, c.req.param("id"), body);
    return c.json({ project: presentProject(opts.store, saved) });
  });

  app.delete("/api/projects/:id", async (c) => {
    requireHuman(c, opts.store);
    const id = c.req.param("id");
    const now = new Date().toISOString();
    const dependents = opts.store.transaction(() => {
      const current = opts.store.tasks.getProject(id);
      if (!current) throw httpError(404, "not_found", "project.not_found");
      assertProjectDeletable(current.id);
      assertCanDeleteProjectInTx(opts.store, current.id);
      const deps = opts.store.tasks.listTasks({ projectId: current.id }).flatMap((task) => opts.engine.dependentTaskIds(task.id));
      opts.store.tasks.deleteProject(current.id);
      onProjectDeletedInTx(opts.store, current.id, now);
      return [...new Set(deps)];
    });
    schedulePendingAttachmentDeleteDrain(opts.store.collaboration, opts.storage);
    await opts.engine.wakeTasks(dependents, { deferRemote: true }).catch((error: unknown) => {
      console.error("[folio] wake", error instanceof Error ? error.name : "error");
    });
    await opts.engine.drainWaitingSlots(id, { deferRemote: true }).catch((error: unknown) => {
      console.error("[folio] slot", error instanceof Error ? error.name : "error");
    });
    return c.json({ ok: true });
  });
}