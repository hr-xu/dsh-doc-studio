/** Copy for the DSH client shell (typed keys, zh/en). */
export const NS = "docStudio";

export type DocStudioKey =
  | "viewer.title"
  | "tab.title"
  | "guide.title"
  | "guide.description"
  | "menu.open"
  | "menu.unsupported"
  | "status.noSession"
  | "status.noWorkdir"
  | "status.openHint"
  | "workdir.placeholder"
  | "workdir.apply"
  | "workdir.followSession"
  | "compose.copiedFallback"
  | "compose.failed"
  | "compose.busy";

export const en: Record<DocStudioKey, string> = {
  "viewer.title": "Review",
  "tab.title": "Doc Studio",
  "guide.title": "Doc Studio",
  "guide.description": "Review and refine Markdown / LaTeX with inline comments",
  "menu.open": "Review in Doc Studio",
  "menu.unsupported": "Only .md / .tex files",
  "status.noSession": "No session on screen — open a conversation first.",
  "status.noWorkdir": "This session has no workspace directory yet. Enter a local project folder below:",
  "status.openHint": "Choose “Review in Doc Studio” from a Markdown or LaTeX file’s menu.",
  "workdir.placeholder": "/path/to/workspace",
  "workdir.apply": "Open Folder",
  "workdir.followSession": "Reset to session folder",
  "compose.copiedFallback": "Direct Composer insert unavailable (e.g. Group view or busy) — copied pointer prompt to clipboard (⌘V to paste).",
  "compose.failed": "Could not insert into the composer (it may be sending). Try again.",
  "compose.busy": "Composer is busy; copied pointer prompt to clipboard instead.",
};

export const zh: Record<DocStudioKey, string> = {
  "viewer.title": "审阅",
  "tab.title": "Doc Studio",
  "guide.title": "Doc Studio",
  "guide.description": "在右侧审阅与精修 Markdown / LaTeX，支持划词批注",
  "menu.open": "用 Doc Studio 审阅",
  "menu.unsupported": "仅支持 .md / .tex",
  "status.noSession": "屏幕上没有会话，请先打开一个对话。",
  "status.noWorkdir": "当前会话暂未绑定工作目录（例如新建会话或通用 Bot），请在下方输入文档所在目录：",
  "status.openHint": "从 Markdown 或 LaTeX 文件的菜单选择「用 Doc Studio 审阅」。",
  "workdir.placeholder": "/Users/.../你的论文或文档目录",
  "workdir.apply": "切换目录",
  "workdir.followSession": "跟随会话目录",
  "compose.copiedFallback": "当前视图无法直插输入框（如群聊窗口或发送中），已自动复制批注指针指令到剪贴板，直接 ⌘V 粘贴即可。",
  "compose.failed": "插入左侧输入框失败（可能正在发送），请重试。",
  "compose.busy": "输入框正忙，已将批注指针复制到剪贴板。",
};
