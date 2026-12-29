import { runToolCommand } from "./agent-tool.js";
import { readCliAppVersion } from "./app-version.js";
import { runAttachmentCommand } from "./folioctl.js";

const LOCAL_SITE_COMMANDS = new Set(["start", "status", "stop", "passphrase", "resource-migration"]);

const HELP = `用法（仅远程轻量 CLI 模式，FOLIO_CLI_ONLY=1）：
  当前安装仅包含零第三方依赖的远程命令行工具，不包含本机站点服务。

附件传输（使用独立的服务地址和令牌，不依赖本机站点）：
  folio attachment upload <taskId> <filePath> [--filename <name>] [--mime <type>]
  folio attachment download <taskId> <attachmentId> [-o|--output <path>] [--force]
  folio attachment --help

Agent MCP 工具调用（无守护进程，按次透传阶段上下文）：
  folio tool list [--json]
  folio tool info <toolName> [--json]
  folio tool call <toolName> [<jsonArgs>]
  folio tool --help

其他：
  folio --version
  folio --help

如需在本机运行 Folio 站点（start / status / stop / passphrase / resource-migration），请不设置 FOLIO_CLI_ONLY 重新运行安装脚本执行完整安装。`;

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "attachment") return runAttachmentCommand(args);
  if (command === "tool") return runToolCommand(args);
  if (!command || ["help", "--help", "-h"].includes(command) || args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  if (["--version", "-v"].includes(command)) {
    console.log(readCliAppVersion(import.meta.url));
    return 0;
  }
  if (LOCAL_SITE_COMMANDS.has(command)) {
    console.error(
      `[folio] 当前安装为仅远程轻量 CLI 模式（FOLIO_CLI_ONLY=1），不包含本机站点命令（${command}）。请不设置 FOLIO_CLI_ONLY 重新运行安装脚本以执行完整安装。`,
    );
    return 1;
  }
  console.error(
    `[folio] 未知命令：${command}。当前仅远程轻量 CLI 模式支持：tool、attachment、--version、--help。如需完整本机站点命令，请不设置 FOLIO_CLI_ONLY 重新运行安装脚本以执行完整安装。`,
  );
  return 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`[folio] ${error instanceof Error ? error.message : "命令失败。"}`);
  process.exitCode = 1;
}
