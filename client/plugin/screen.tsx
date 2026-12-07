import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  openExternalUrl,
  useRpc,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { folioStatusRpc } from "../../shared/plugin.js";

export function FolioScreen({ theme, layout }: PluginScreenProps) {
  const status = useRpc(folioStatusRpc);
  const [openError, setOpenError] = useState("");
  const query = useQuery({
    queryKey: ["folio", "status"],
    queryFn: () => status({}),
    retry: false,
    refetchInterval: 2_500,
  });
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
      },
      content: {
        padding: layout.compact ? 16 : 24,
        gap: layout.compact ? 12 : 16,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: layout.compact ? 20 : 24,
        fontWeight: "600" as const,
      },
      row: { gap: 2 },
      label: { color: theme.colors.foregroundMuted, fontSize: 12 },
      value: { color: theme.colors.foreground, fontSize: 14 },
      button: {
        marginTop: 8,
        alignSelf: "flex-start" as const,
        paddingVertical: 8,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      buttonText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
      error: { color: theme.colors.statusDanger, fontSize: 14 },
      hint: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
    }),
    [theme, layout.compact],
  );

  const data = query.data;
  const stateLabel = data?.state === "running" ? "运行中" : data?.state === "error" ? "出错" : "启动中";
  const stateColor =
    data?.state === "running"
      ? theme.colors.statusSuccess
      : data?.state === "error"
        ? theme.colors.statusDanger
        : theme.colors.statusWarning;

  const open = () => {
    if (!data?.url) return;
    setOpenError("");
    openExternalUrl(data.url).catch((error: unknown) => {
      setOpenError(error instanceof Error ? error.message : "无法打开浏览器。");
    });
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>Folio</Text>
      {query.isError ? <Text style={styles.error}>无法读取 Folio 状态：{String(query.error)}</Text> : null}
      {!data && !query.isError ? <Text style={styles.hint}>正在读取状态…</Text> : null}
      {data ? (
        <>
          <View style={styles.row}>
            <Text style={styles.label}>状态</Text>
            <Text style={[styles.value, { color: stateColor }]}>{stateLabel}</Text>
          </View>
          {data.message ? <Text style={styles.error}>{data.message}</Text> : null}
          <View style={styles.row}>
            <Text style={styles.label}>地址</Text>
            <Text style={styles.value} selectable>
              {data.url || "尚未确定"}
            </Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.label}>数据目录</Text>
            <Text style={styles.value} selectable>
              {data.dataDir || "尚未确定"}
            </Text>
          </View>
          {data.credentialFile ? <View style={styles.row}>
            <Text style={styles.label}>旧版口令文件</Text>
            <Text style={styles.value} selectable>
              {data.credentialFile}
            </Text>
          </View> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="在浏览器中打开 Folio"
            disabled={!data.url}
            onPress={open}
            style={[styles.button, !data.url ? { opacity: 0.5 } : null]}
          >
            <Text style={styles.buttonText}>打开 Folio</Text>
          </Pressable>
          {openError ? <Text style={styles.error}>{openError}</Text> : null}
          <Text style={styles.hint}>新站点默认不设口令。管理员可在本机用 folio passphrase 管理口令；升级会保留原口令。</Text>
          <Text style={styles.hint}>
            插件运行期间 Folio 由 Paseo 托管，不需要再执行 folio start。停用插件或在 Paseo 中重载插件会停止或重启该站点，数据目录保持不变。
          </Text>
          <Text style={styles.hint}>
            手机或远程 Paseo 客户端无法访问守护进程的 127.0.0.1。此时请在插件设置里填写可访问的 HTTPS 地址，并为 Folio 配置反向代理和 DESK_ALLOWED_HOSTS。
          </Text>
        </>
      ) : null}
    </ScrollView>
  );
}

export function FolioSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="NotebookPen"
      active={currentScreen?.screenId === "folio"}
      onPress={() => openScreen({ screenId: "folio" })}
    />
  );
}