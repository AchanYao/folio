import { legacyCliBaseUrl, legacyCliEnvWarning, legacyCliToken } from "../shared/env-contract.js";

const base = legacyCliBaseUrl(process.env);
const token = legacyCliToken(process.env);

process.stderr.write("弃用警告（deprecated）：旧命令行 npm run desk 已弃用，将在至少一个版本周期后移除；请改用 HTTP MCP POST /api/agent/v1/mcp 或 /api/agent/v1/* REST。\n");
const envWarning = legacyCliEnvWarning(process.env);
if (envWarning) process.stderr.write(`${envWarning}\n`);

if (!token) {
  console.error("请设置 FOLIO_TOKEN 或 DESK_TOKEN。令牌由人在 Folio 里签发，只显示一次，不要写进仓库。");
  process.exit(1);
}

const [command, sub, ...rest] = process.argv.slice(2);
const args = readArgs(rest);

try {
  if (command === "tasks" && sub === "list") {
    const data = await call("GET", "/api/agent/v1/tasks");
    for (const task of data.tasks as Array<{ id: string; status: string; title: string; nextAction: string }>) {
      console.log(`${task.status}\t${task.id}\t${task.title}\t${task.nextAction}`);
    }
  } else if (command === "tasks" && sub === "progress") {
    await call("POST", `/api/agent/v1/tasks/${need(args.id)}/progress`, {
      note: need(args.note),
      nextAction: args.next,
    });
    console.log("已记下进度。任务没有被标成完成。");
  } else if (command === "tasks" && sub === "artifact") {
    await call("POST", `/api/agent/v1/tasks/${need(args.id)}/artifacts`, {
      label: need(args.label),
      href: need(args.href),
    });
    console.log("已加上产物。");
  } else if (command === "tasks" && sub === "submit") {
    await call("POST", `/api/agent/v1/tasks/${need(args.id)}/submit`, { note: args.note ?? "提交验收。" });
    console.log("已提交验收。还要等人通过，现在不是完成。");
  } else {
    console.log(`用法:
  FOLIO_TOKEN=... npm run desk -- tasks list
  FOLIO_TOKEN=... npm run desk -- tasks progress --id <task> --note <text> [--next <text>]
  FOLIO_TOKEN=... npm run desk -- tasks artifact --id <task> --label <text> --href <url>
  FOLIO_TOKEN=... npm run desk -- tasks submit --id <task> [--note <text>]

旧命令 npm run desk 已弃用，将在至少一个版本周期后移除；现代入口是 HTTP MCP POST /api/agent/v1/mcp 或 /api/agent/v1/* REST。
旧变量 DESK_URL / DESK_TOKEN 已弃用；新注入给 Agent 的是 FOLIO_BASE_URL / FOLIO_TOKEN。

没有把任务标成完成的命令。`);
    process.exit(command ? 1 : 0);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "请求失败");
  process.exit(1);
}

async function call(method: string, pathname: string, body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await response.json().catch(() => ({}))) as { error?: { message?: string }; [key: string]: unknown };
  if (!response.ok) throw new Error(data.error?.message ?? `HTTP ${response.status}`);
  return data;
}

function readArgs(parts: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part?.startsWith("--")) continue;
    const key = part.slice(2);
    const value = parts[index + 1];
    if (value && !value.startsWith("--")) {
      out[key] = value;
      index += 1;
    }
  }
  return out;
}

export {};

function need(value: string | undefined): string {
  if (!value) throw new Error("缺少参数。");
  return value;
}
