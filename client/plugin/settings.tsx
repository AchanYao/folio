import {
  type PluginSurfaceProps,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text } from "react-native";
import { folioSettings } from "../../shared/plugin.js";

type Draft = { dataDir: string; port: string; browserUrl: string };

function SettingsForm({
  values,
  revision,
  save,
  saveError,
  saving,
  theme,
}: {
  values: Draft;
  revision: string;
  save: (values: { dataDir: string; port: number; browserUrl: string }, revision: string) => Promise<boolean>;
  saveError: string | null;
  saving: boolean;
  theme: PluginSurfaceProps["theme"];
}) {
  const [draft, setDraft] = useState<Draft>(values);
  const [notice, setNotice] = useState("");
  const [localError, setLocalError] = useState("");

  const submit = async () => {
    setNotice("");
    setLocalError("");
    const portText = draft.port.trim();
    const port = Number(portText);
    if (!/^\d+$/.test(portText) || port < 1 || port > 65535) {
      setLocalError("端口必须是 1 到 65535 之间的整数。");
      return;
    }
    const browserUrl = draft.browserUrl.trim();
    if (browserUrl) {
      try {
        const url = new URL(browserUrl);
        if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
        if (url.username || url.password) throw new Error();
      } catch {
        setLocalError("浏览器地址必须是不含用户名和密码的 http:// 或 https:// 地址。");
        return;
      }
    }
    const saved = await save({ dataDir: draft.dataDir.trim(), port, browserUrl }, revision);
    if (saved) setNotice("已保存。Folio 会按新配置重启。");
  };

  return (
    <>
      <SettingsSection title="Folio 站点" info="修改后插件会自动停止并重启自有 Folio 进程。">
        <SettingsCard>
          <SettingsInput
            label="数据目录"
            hint="留空使用 ~/.folio/data。自定义目录必须是已存在的绝对路径，且不能同时被其他 Folio 实例使用。"
            initialValue={draft.dataDir}
            placeholder="~/.folio/data"
            onChangeText={(dataDir: string) => setDraft((current) => ({ ...current, dataDir }))}
          />
          <SettingsInput
            label="端口"
            hint="只监听 127.0.0.1。端口被占用时 Folio 会报错，不会自动改用其他端口。"
            initialValue={draft.port}
            placeholder="47321"
            onChangeText={(port: string) => setDraft((current) => ({ ...current, port }))}
          />
          <SettingsInput
            label="浏览器地址"
            hint="留空使用 http://127.0.0.1:<端口>。远程客户端或手机不能访问守护进程的环回地址，请填写可访问的 HTTPS 地址并自行配置反向代理。"
            initialValue={draft.browserUrl}
            placeholder="https://folio.example.com"
            onChangeText={(browserUrl: string) => setDraft((current) => ({ ...current, browserUrl }))}
          />
          <SettingsAction
            label="保存"
            actionLabel={saving ? "保存中…" : "保存"}
            disabled={saving}
            onPress={() => void submit()}
          />
        </SettingsCard>
      </SettingsSection>
      {localError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{localError}</Text>
      ) : null}
      {!localError && saveError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>保存失败：{saveError}</Text>
      ) : null}
      {!localError && !saveError && notice ? (
        <Text style={{ color: theme.colors.statusSuccess, fontSize: 13 }}>{notice}</Text>
      ) : null}
    </>
  );
}

export function FolioSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(folioSettings);
  if (settings.status === "loading") {
    return (
      <SettingsSection title="Folio 站点">
        <SettingsCard>
          <SettingsRow label="正在读取设置…" />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (settings.status === "invalid") {
    return (
      <SettingsSection title="Folio 站点">
        <SettingsCard>
          <SettingsRow label="设置无法读取" hint={settings.error} error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (settings.status === "error") {
    return (
      <SettingsSection title="Folio 站点">
        <SettingsCard>
          <SettingsRow label="设置不可用" error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  return (
    <SettingsForm
      values={{
        dataDir: settings.values.dataDir,
        port: String(settings.values.port),
        browserUrl: settings.values.browserUrl,
      }}
      revision={settings.revision}
      save={settings.save}
      saveError={settings.saveError}
      saving={settings.saving}
      theme={theme}
    />
  );
}