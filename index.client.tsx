import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FolioScreen, FolioSidebarItem } from "./client/plugin/screen";
import { FolioSettingsScreen } from "./client/plugin/settings";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "folio", title: "Folio", Component: FolioScreen });
  client.addSidebarHeaderItem({ id: "folio", title: "Folio", Component: FolioSidebarItem });
  client.addSettingsScreen({ id: "folio", title: "Folio 站点", icon: "NotebookPen", Component: FolioSettingsScreen });
  return () => {};
}