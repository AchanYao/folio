import type { FolioLanguage } from "@shared/dto/common";

const copy = {
  "zh-CN": {
    stepConnect: "第 1 步，共 2 步 · 连接 Paseo",
    stepStart: "第 2 步，共 2 步 · 开始初始化",
    transparency: "初始化会只读分析历史会话习惯，并沉淀工作流模板供你勾选确认；不创建或修改项目。默认只读已连接 Paseo 宿主机的会话概览，不读会话正文；范围可以在任务里修改。在你勾选确认前，不会创建或修改任何流程。",
    connect: "去连接 Paseo",
    start: "开始初始化",
    starting: "正在开始…",
    hostLabel: "初始化连接",
    hostNeeded: "添加并连接一台 Paseo 宿主机。已有未连接的宿主机时，点击「连接」；也可以点「测试连接」验证。",
    hostReady: "Paseo 已连接。返回总览即可开始初始化。",
    back: "返回总览",
    returnToSetup: "返回继续初始化",
  },
  en: {
    stepConnect: "Step 1 of 2 · Connect Paseo",
    stepStart: "Step 2 of 2 · Start setup",
    transparency: "Setup analyzes session habits from history and drafts workflow templates for your confirmation; it does not create or modify projects. By default it only reads session overviews on the connected Paseo host, not the message text; you can change that scope in the task. Nothing is created or changed until you confirm.",
    connect: "Connect Paseo",
    start: "Start setup",
    starting: "Starting…",
    hostLabel: "Setup connection",
    hostNeeded: "Add and connect a Paseo host. If one is already listed, choose Connect. You can also use Test connection to check it.",
    hostReady: "Paseo is connected. Return to the overview to start setup.",
    back: "Back to overview",
    returnToSetup: "Return to start setup",
  },
} as const satisfies Record<FolioLanguage, Record<string, string>>;

export function onboardingCopy(language: FolioLanguage) {
  return copy[language];
}
