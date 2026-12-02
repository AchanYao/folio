import type { PluginServerContext } from "@getpaseo/plugin/server";
import { resolveFolioOptions } from "./server/plugin/options.js";
import { FolioService } from "./server/plugin/service.js";
import { folioSettings, folioStatusRpc } from "./shared/plugin.js";

export default function contribute(server: PluginServerContext) {
  const service = new FolioService(process.env);
  const settings = server.registerSettings(folioSettings);
  let revision = "";
  let queue: Promise<void> = Promise.resolve();
  const fail = async (message: string) => {
    console.error(`[folio-plugin] ${message}`);
    await service.fail(message);
  };

  const apply = () => {
    queue = queue.then(async () => {
      const read = await settings.read();
      if (read.status !== "ready") {
        await fail(`Folio 插件设置无效：${read.error}`);
        return;
      }
      const options = resolveFolioOptions(read.values, process.env);
      if (!options.ok) {
        await fail(options.message);
        return;
      }
      if (read.revision === revision && service.statusSnapshot().state !== "error") return;
      revision = read.revision;
      await service.restart(options.options);
      const status = service.statusSnapshot();
      if (status.state === "error") console.error(`[folio-plugin] ${status.message}`);
    }, () => undefined);
  };

  server.handle(folioStatusRpc, () => service.statusSnapshot());
  const unsubscribe = settings.subscribe(apply);
  apply();

  return async () => {
    unsubscribe();
    await service.dispose();
  };
}