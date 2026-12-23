import { useState, useCallback, useRef, useEffect, memo } from "react";
import { createPortal } from "react-dom";
import { Plus, X, RotateCw, Sparkles, Play, History, Loader2 } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { useProjectStore } from "../../stores/projectStore";
import { useFileStore } from "../../stores/fileStore";
import { useI18n } from "../../lib/i18n";
import { Terminal } from "./Terminal";
import { FileViewer } from "./FileViewer";
import { useConfirm } from "../common/ConfirmDialog";
import * as ipc from "../../ipc/commands";
import { useSettingsStore } from "../../stores/settingsStore";
import { CODING_CLI_INFO, type CliLaunchAction, type CodingCli } from "../../lib/codingCli";
import { CodingCliSettings } from "../common/CodingCliSettings";
import { ToolSetupDialog } from "../common/ToolSetupDialog";
import { useToast } from "../common/Toast";
import { fileNameFromPath } from "../../lib/fileTreeGit";
import { isTerminalHostShortcut } from "../../lib/terminalShortcuts";
import {
  LayoutNode, LayoutLeaf,
  countLeaves, splitLeaf, removeLeaf,
  updateLeafAlive, replaceLeaf, findLeafCwd, isLeafAlive,
  findLinkedSplit, updateRatio, collectLeaves,
} from "./layoutTree";

/* ── 数据结构 ────────────────────────────────────────── */

interface TerminalTab {
  id: string;
  title: string;
  layout: LayoutNode;
}

const MAX_TABS = 5;
const MAX_PANES_PER_TAB = 4;

let tabCounter = 0;
function nextTabId(): string {
  tabCounter += 1;
  return `tab-${tabCounter}`;
}
let paneCounter = 0;
function nextPaneId(): string {
  paneCounter += 1;
  return `pane-${paneCounter}`;
}

function makeTab(title: string, cwd?: string): TerminalTab {
  const id = nextTabId();
  const leaf: LayoutLeaf = { type: "leaf", paneId: nextPaneId(), alive: true, cwd };
  return { id, title, layout: leaf };
}

/* ── 右键菜单状态类型 ────────────────────────────────── */

interface ContextMenuPos {
  x: number;
  y: number;
}
interface TabContextMenu extends ContextMenuPos {
  tabId: string;
}

/* ── 检查 layout 中是否有任何存活的 pane ── */
function hasAliveLeaf(node: LayoutNode): boolean {
  if (node.type === "leaf") return node.alive;
  return hasAliveLeaf(node.children[0]) || hasAliveLeaf(node.children[1]);
}

/* ── 获取第一个叶子的 paneId ── */
function firstPaneId(node: LayoutNode): string {
  if (node.type === "leaf") return node.paneId;
  return firstPaneId(node.children[0]);
}

/* ── 组件 ─────────────────────────────────────────────── */

/**
 * Memoized wrapper that bridges CenterPanel's useCallback handlers to Terminal's props.
 * Prevents Terminal re-renders caused by inline arrow functions.
 */
const MemoTerminalWrapper = memo(function MemoTerminalWrapper({
  projectPath, cwd, tabId, paneId,
  onAliveChange, onSessionReady, onFocusReady, visible,
}: {
  projectPath: string | null;
  cwd?: string;
  tabId: string;
  paneId: string;
  onAliveChange: (tabId: string, paneId: string, alive: boolean) => void;
  onSessionReady: (paneId: string, sessionId: string | null) => void;
  onFocusReady: (paneId: string, focusFn: () => void) => void;
  visible: boolean;
}) {
  // Stable callbacks that capture tabId/paneId without creating new functions
  const alive = useCallback((a: boolean) => onAliveChange(tabId, paneId, a), [tabId, paneId, onAliveChange]);
  const session = useCallback((sid: string | null) => onSessionReady(paneId, sid), [paneId, onSessionReady]);
  const focus = useCallback((fn: () => void) => onFocusReady(paneId, fn), [paneId, onFocusReady]);

  return (
    <Terminal
      projectPath={projectPath}
      cwd={cwd}
      onAliveChange={alive}
      onSessionReady={session}
      onFocusReady={focus}
      visible={visible}
    />
  );
});

export function CenterPanel() {
  const { activeProject, loaded: projectsLoaded } = useProjectStore();
  const openFilePath = useFileStore((s) => s.openFilePath);
  const closeFile = useFileStore((s) => s.closeFile);
  const isDirty = useFileStore((s) => s.isDirty);
  const { t } = useI18n();
  const { confirm } = useConfirm();
  const { toast } = useToast();
  const codingCli = useSettingsStore((s) => s.codingCli);
  const ompApprovalMode = useSettingsStore((s) => s.ompApprovalMode);
  const envCache = useSettingsStore((s) => s.envCache);
  const loadEnvironment = useSettingsStore((s) => s.loadEnvironment);
  const [setupTool, setSetupTool] = useState<CodingCli | null>(null);
  const [launching, setLaunching] = useState(false);
  const launchInFlightRef = useRef(false);

  // Tab 管理
  const [tabs, setTabs] = useState<TerminalTab[]>(() => [makeTab("Terminal 1")]);
  const [activeTabId, setActiveTabId] = useState(() => tabs[0].id);
  const tabCounterRef = useRef(1);

  // 焦点 pane 追踪（state 仅驱动 header 高亮重绘）
  const activePaneIdRef = useRef<Map<string, string>>(new Map());
  const [focusedPaneId, setFocusedPaneId] = useState<string | null>(null);

  // 右键菜单
  const [tabContextMenu, setTabContextMenu] = useState<TabContextMenu | null>(null);
  const [addMenuPos, setAddMenuPos] = useState<ContextMenuPos | null>(null);

  // 双击重命名
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const tabInputRef = useRef<HTMLInputElement>(null);

  const activeTab = openFilePath ? "file" : "terminal";
  const projectPath = activeProject?.path ?? null;
  const projectId = activeProject?.id ?? null;

  // split DOM 元素 ref（用于拖拽时直接操作 DOM flex）
  const splitDomRef = useRef<Map<string, HTMLDivElement>>(new Map());

  // tabs ref（供 effect 读取最新值而不加入依赖）
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  // 延迟聚焦（拆分后新 pane 需要等 Terminal mount 完成才能 focus）
  const pendingFocusPaneRef = useRef<string | null>(null);

  // 持久化 portal host 元素（每个 pane 一个，layout 变化时不重建）
  const portalHostRef = useRef<Map<string, HTMLDivElement>>(new Map());

  function ensurePortalHost(paneId: string): HTMLDivElement {
    let host = portalHostRef.current.get(paneId);
    if (!host) {
      host = document.createElement("div");
      host.style.width = "100%";
      host.style.height = "100%";
      portalHostRef.current.set(paneId, host);
    }
    return host;
  }

  /* ── pane 级别的 session/focus 映射（key = paneId）── */
  const sessionMapRef = useRef<Map<string, string>>(new Map());
  const focusMapRef = useRef<Map<string, () => void>>(new Map());
  const [readyPaneIds, setReadyPaneIds] = useState<Set<string>>(() => new Set());

  const handlePaneSessionReady = useCallback((paneId: string, sessionId: string | null) => {
    if (sessionId) sessionMapRef.current.set(paneId, sessionId);
    else sessionMapRef.current.delete(paneId);
    setReadyPaneIds((previous) => {
      if (previous.has(paneId) === Boolean(sessionId)) return previous;
      const next = new Set(previous);
      if (sessionId) next.add(paneId);
      else next.delete(paneId);
      return next;
    });
  }, []);

  const handlePaneFocusReady = useCallback((paneId: string, focusFn: () => void) => {
    focusMapRef.current.set(paneId, focusFn);
  }, []);

  /* ── 获取 tab 的活跃 pane ── */
  const getActivePaneId = useCallback((tab: TerminalTab): string => {
    return activePaneIdRef.current.get(tab.id) || firstPaneId(tab.layout);
  }, []);

  /* ── 项目切换重置 ──
   * Terminals mount only after the restored project is known, so the first
   * resolved projectId is the starting point, not a switch. */
  const prevProjectIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!projectsLoaded) return;
    const previous = prevProjectIdRef.current;
    prevProjectIdRef.current = projectId;
    if (previous === undefined || projectId === null || projectId === previous) return;
    tabCounterRef.current = 1;
    const tab = makeTab("Terminal 1");
    setTabs([tab]);
    setActiveTabId(tab.id);
    activePaneIdRef.current.clear();
    portalHostRef.current.clear();
    setFocusedPaneId(null);
  }, [projectId, projectsLoaded]);

  /* ── 右键菜单 click-outside dismiss ── */
  useEffect(() => {
    if (!tabContextMenu && !addMenuPos) return;
    const handler = () => { setTabContextMenu(null); setAddMenuPos(null); };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [tabContextMenu, addMenuPos]);

  /* ── 聚焦管理 ──
   * Terminal 自身的 visible effect 会在 visible→true 时 auto-focus（处理首次启动、tab 切换）。
   * CenterPanel 通过 pendingFocusPaneRef 在以下场景覆盖为正确的 pane：
   *   - 拆分后 → 聚焦新 pane
   *   - 新建 tab → 聚焦新 tab 的 pane
   *   - 关闭 pane → 聚焦剩余 pane
   *   - 切到多 pane tab → 聚焦上次活跃 pane（覆盖 Terminal 的 auto-focus）
   */
  // 切到多 pane tab 时，覆盖 Terminal 的 auto-focus 为正确的 pane
  useEffect(() => {
    if (activeTab !== "terminal") return;
    const tab = tabsRef.current.find((t) => t.id === activeTabId);
    if (!tab || countLeaves(tab.layout) <= 1) return;
    // 单 pane 不干预（Terminal auto-focus 已经正确）
    const paneId = activePaneIdRef.current.get(activeTabId) || firstPaneId(tab.layout);
    pendingFocusPaneRef.current = paneId;
  }, [activeTab, activeTabId]);

  // 执行延迟聚焦（拆分/关闭/多 pane tab 切换时，覆盖 Terminal auto-focus）
  useEffect(() => {
    const paneId = pendingFocusPaneRef.current;
    if (!paneId) return;
    pendingFocusPaneRef.current = null;
    // Terminal auto-focus 用 rAF，这里也用 rAF 但排在后面（parent effect 晚于 child effect 注册 rAF）
    requestAnimationFrame(() => {
      focusMapRef.current.get(paneId)?.();
    });
  });

  /* ── Pane alive 变化 ── */
  const handlePaneAliveChange = useCallback((tabId: string, paneId: string, alive: boolean) => {
    setTabs((prev) => prev.map((tab) => {
      if (tab.id !== tabId) return tab;
      const newLayout = updateLeafAlive(tab.layout, paneId, alive);
      if (newLayout === tab.layout) return tab;
      return { ...tab, layout: newLayout };
    }));
  }, []);

  /* ── 新建 Tab ── */
  const handleAddTab = useCallback((cwd?: string) => {
    if (openFilePath) closeFile();
    tabCounterRef.current += 1;
    const title = cwd ? fileNameFromPath(cwd) : `Terminal ${tabCounterRef.current}`;
    const tab = makeTab(title, cwd);
    setTabs((prev) => {
      if (prev.length >= MAX_TABS) return prev;
      return [...prev, tab];
    });
    setActiveTabId(tab.id);
    // 聚焦新 tab 的 pane
    pendingFocusPaneRef.current = firstPaneId(tab.layout);
  }, [openFilePath, closeFile]);

  /* ── 右键 + 选择目录新建 ── */
  const handleAddTabWithDir = useCallback(async () => {
    setAddMenuPos(null);
    try {
      const selected = await open({ directory: true, multiple: false });
      if (!selected) return;
      handleAddTab(selected as string);
    } catch {
      // 用户取消或对话框失败
    }
  }, [handleAddTab]);

  /* ── 关闭 Tab ── */
  const handleCloseTab = useCallback((tabId: string) => {
    setTabs((prev) => {
      if (prev.length <= 1) return prev;
      const idx = prev.findIndex((t) => t.id === tabId);
      const next = prev.filter((t) => t.id !== tabId);
      setActiveTabId((cur) => {
        if (cur !== tabId) return cur;
        const newIdx = Math.min(idx, next.length - 1);
        return next[newIdx]?.id ?? next[0]?.id ?? cur;
      });
      return next;
    });
    activePaneIdRef.current.delete(tabId);
  }, []);

  /* ── 关闭 Pane（二叉树版）── */
  const handleClosePane = useCallback((tabId: string, paneId: string) => {
    setTabs((prev) => {
      const tab = prev.find((t) => t.id === tabId);
      if (!tab) return prev;
      const newLayout = removeLeaf(tab.layout, paneId);
      // Keeping the last pane must also keep its live session and portal.
      if (newLayout === null && prev.length <= 1) return prev;
      sessionMapRef.current.delete(paneId);
      focusMapRef.current.delete(paneId);
      portalHostRef.current.delete(paneId);
      if (newLayout === null) {
        // 最后一个 pane → 关闭 tab
        const idx = prev.findIndex((t) => t.id === tabId);
        const next = prev.filter((t) => t.id !== tabId);
        setActiveTabId((cur) => {
          if (cur !== tabId) return cur;
          const newIdx = Math.min(idx, next.length - 1);
          return next[newIdx]?.id ?? cur;
        });
        activePaneIdRef.current.delete(tabId);
        return next;
      }
      // 更新焦点 pane 并聚焦
      const curFocus = activePaneIdRef.current.get(tabId);
      if (curFocus === paneId) {
        const nextId = firstPaneId(newLayout);
        activePaneIdRef.current.set(tabId, nextId);
        setFocusedPaneId(nextId);
        pendingFocusPaneRef.current = nextId;
      }
      return prev.map((t) => t.id !== tabId ? t : { ...t, layout: newLayout });
    });
  }, []);

  /* ── 分屏（二叉树版）── */
  const handleSplitPane = useCallback((tabId: string, paneId: string, direction: "horizontal" | "vertical") => {
    setTabContextMenu(null);
    const newPaneId = nextPaneId();
    let didSplit = false;
    setTabs((prev) => prev.map((tab) => {
      if (tab.id !== tabId) return tab;
      if (countLeaves(tab.layout) >= MAX_PANES_PER_TAB) return tab;
      const sourceCwd = findLeafCwd(tab.layout, paneId);
      const newLayout = splitLeaf(tab.layout, paneId, direction, newPaneId, sourceCwd);
      if (newLayout === tab.layout) return tab;
      didSplit = true;
      return { ...tab, layout: newLayout };
    }));
    if (didSplit) {
      // 将焦点切到新 pane（header 高亮 + 延迟 xterm focus）
      activePaneIdRef.current.set(tabId, newPaneId);
      setFocusedPaneId(newPaneId);
      pendingFocusPaneRef.current = newPaneId;
    }
  }, []);

  /* ── Close pane without stealing terminal Ctrl+W ── */
  useEffect(() => {
    const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);
    const handler = (e: KeyboardEvent) => {
      const closeShortcut = activeTab === "file"
        ? e.key.toLowerCase() === "w" && !e.altKey && (isMac ? e.metaKey : e.ctrlKey)
        : isTerminalHostShortcut(e, "w", isMac);
      if (closeShortcut) {
        e.preventDefault();
        if (activeTab === "file") {
          if (isDirty) {
            confirm({
              message: t("fileViewer.unsavedChanges"),
              confirmLabel: t("fileViewer.dontSave"),
              cancelLabel: t("confirm.cancel"),
            }).then((result) => { if (result) closeFile(); });
          } else {
            closeFile();
          }
        } else {
          const curTab = tabs.find((tab) => tab.id === activeTabId);
          if (!curTab) return;
          const paneId = activePaneIdRef.current.get(activeTabId) || firstPaneId(curTab.layout);
          if (paneId) handleClosePane(activeTabId, paneId);
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [activeTab, activeTabId, tabs, isDirty, closeFile, confirm, t, handleClosePane]);

  /* ── Pane 焦点 ── */
  const handlePaneFocus = useCallback((tabId: string, paneId: string) => {
    // 已聚焦则跳过，避免不必要的 re-render
    if (activePaneIdRef.current.get(tabId) === paneId) return;
    activePaneIdRef.current.set(tabId, paneId);
    setFocusedPaneId(paneId);
  }, []);

  /* ── 双击重命名 ── */
  const startTabRename = useCallback((tabId: string) => {
    setTabContextMenu(null);
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    setEditValue(tab.title);
    setEditingTabId(tabId);
    requestAnimationFrame(() => {
      tabInputRef.current?.focus();
      tabInputRef.current?.select();
    });
  }, [tabs]);

  const commitTabRename = useCallback((tabId: string) => {
    const val = editValue.trim();
    setEditingTabId(null);
    if (!val) return;
    setTabs((prev) => prev.map((tab) => (tab.id === tabId ? { ...tab, title: val } : tab)));
  }, [editValue]);

  /* ── Start the selected CLI in the current idle pane; preserve its real cwd. ── */
  const handleLaunchCli = useCallback(async (action: CliLaunchAction) => {
    if (launchInFlightRef.current) return;
    const curTab = tabs.find((tab) => tab.id === activeTabId);
    if (!curTab) return;
    const paneId = getActivePaneId(curTab);
    const sessionId = sessionMapRef.current.get(paneId);
    if (!sessionId || !isLeafAlive(curTab.layout, paneId)) return;

    launchInFlightRef.current = true;
    setLaunching(true);
    try {
      await loadEnvironment();
      const settings = useSettingsStore.getState();
      if (settings.codingCli !== codingCli || sessionMapRef.current.get(paneId) !== sessionId) return;
      if (!settings.envCache?.clis[codingCli].installed) {
        setSetupTool(codingCli);
        return;
      }
      const file = useFileStore.getState();
      if (file.openFilePath && file.isDirty) {
        const discard = await confirm({
          message: t("fileViewer.unsavedChanges"),
          confirmLabel: t("fileViewer.dontSave"),
          cancelLabel: t("confirm.cancel"),
        });
        if (discard !== true || useFileStore.getState().openFileVersion !== file.openFileVersion) return;
      }
      await ipc.launchCodingCli(
        sessionId,
        codingCli,
        action,
        codingCli === "omp" ? ompApprovalMode : "default",
      );
      if (file.openFilePath && useFileStore.getState().openFileVersion === file.openFileVersion) closeFile();
      requestAnimationFrame(() => {
        if (sessionMapRef.current.get(paneId) === sessionId) focusMapRef.current.get(paneId)?.();
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message
        : error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
      toast(`${t("cli.launchFailed").replace("{cli}", CODING_CLI_INFO[codingCli].label)}: ${message}`, "error");
    } finally {
      launchInFlightRef.current = false;
      setLaunching(false);
    }
  }, [activeTabId, tabs, codingCli, ompApprovalMode, closeFile, getActivePaneId, confirm, t, toast, loadEnvironment]);

  const selectedTab = tabs.find((tab) => tab.id === activeTabId);
  const selectedPaneId = selectedTab ? getActivePaneId(selectedTab) : "";
  const cliAvailable = envCache?.clis[codingCli].installed !== false;
  const launchDisabled = launching || !cliAvailable || !selectedTab
    || !readyPaneIds.has(selectedPaneId) || !isLeafAlive(selectedTab.layout, selectedPaneId);

  /* ── 重启 Pane（二叉树版）── */
  const handleRestartPane = useCallback((tabId: string, paneId: string) => {
    const newId = nextPaneId();
    // 清理旧 pane 的 portal host
    portalHostRef.current.delete(paneId);
    // 更新 activePaneIdRef
    if (activePaneIdRef.current.get(tabId) === paneId) {
      activePaneIdRef.current.set(tabId, newId);
    }
    setTabs((prev) => prev.map((tab) => {
      if (tab.id !== tabId) return tab;
      const newLayout = replaceLeaf(tab.layout, paneId, newId);
      if (newLayout === tab.layout) return tab;
      return { ...tab, layout: newLayout };
    }));
  }, []);

  /* ── 分割线拖拽（二叉树版）── */
  const handleDividerDrag = useCallback((e: React.MouseEvent, splitId: string, vertical: boolean, tabLayout: LayoutNode) => {
    e.preventDefault();
    const container = splitDomRef.current.get(splitId);
    if (!container) return;
    const child1 = container.children[0] as HTMLElement;
    const child2 = container.children[2] as HTMLElement; // [0]=child1, [1]=handle, [2]=child2
    if (!child1 || !child2) return;

    // 4-pane 联动检测
    const linkedSplitId = findLinkedSplit(tabLayout, splitId);
    let linkedChild1: HTMLElement | null = null;
    let linkedChild2: HTMLElement | null = null;
    if (linkedSplitId) {
      const linkedContainer = splitDomRef.current.get(linkedSplitId);
      if (linkedContainer) {
        linkedChild1 = linkedContainer.children[0] as HTMLElement;
        linkedChild2 = linkedContainer.children[2] as HTMLElement;
      }
    }

    const startPos = vertical ? e.clientY : e.clientX;
    const size1 = vertical ? child1.offsetHeight : child1.offsetWidth;
    const size2 = vertical ? child2.offsetHeight : child2.offsetWidth;
    const total = size1 + size2;

    const onMove = (ev: MouseEvent) => {
      const delta = (vertical ? ev.clientY : ev.clientX) - startPos;
      // Floor of 120px — ~5 rows at the default font. TUI applications
      // need enough rows to render their UI. xterm still keeps scrollback
      // for partial views, but the pane stays visible and usable.
      const MIN_PANE = 120;
      const newSize1 = Math.max(MIN_PANE, Math.min(total - MIN_PANE, size1 + delta));
      const ratio = newSize1 / total;
      child1.style.flex = String(ratio);
      child2.style.flex = String(1 - ratio);
      // 联动
      if (linkedChild1 && linkedChild2) {
        linkedChild1.style.flex = String(ratio);
        linkedChild2.style.flex = String(1 - ratio);
      }
    };

    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      // 将最终 ratio 写入 state
      const finalSize1 = vertical ? child1.offsetHeight : child1.offsetWidth;
      const finalSize2 = vertical ? child2.offsetHeight : child2.offsetWidth;
      const finalTotal = finalSize1 + finalSize2;
      if (finalTotal > 0) {
        const finalRatio = finalSize1 / finalTotal;
        setTabs((prev) => prev.map((tab) => {
          let newLayout = updateRatio(tab.layout, splitId, finalRatio);
          if (linkedSplitId) {
            newLayout = updateRatio(newLayout, linkedSplitId, finalRatio);
          }
          if (newLayout === tab.layout) return tab;
          return { ...tab, layout: newLayout };
        }));
      }
      // Force every Terminal to re-fit + re-sync PTY after React commits the
      // final ratio. rAF lets React flush the re-render first so xterm reads
      // the authoritative container size, not a 1px-off live-drag value.
      requestAnimationFrame(() => {
        window.dispatchEvent(new Event("terminal-drag-end"));
      });
    };
    document.body.style.cursor = vertical ? "row-resize" : "col-resize";
    document.body.style.userSelect = "none";
    window.dispatchEvent(new Event("terminal-drag-start"));
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, []);

  /* ── 右键菜单定位工具 ── */
  const clampMenu = (e: React.MouseEvent, w: number, h: number): ContextMenuPos => ({
    x: Math.min(e.clientX, window.innerWidth - w - 8),
    y: Math.min(e.clientY, window.innerHeight - h - 8),
  });

  /* ── 递归渲染布局树（不含 Terminal，Terminal 通过 portal 单独渲染）── */
  const renderLayout = useCallback((
    node: LayoutNode,
    tabId: string,
    isActive: boolean,
    showPaneHeader: boolean,
    tabLayout: LayoutNode,
  ): React.ReactNode => {
    if (node.type === "leaf") {
      const isFocused = focusedPaneId === node.paneId
        || (!activePaneIdRef.current.has(tabId) && node.paneId === firstPaneId(tabLayout));
      return (
        <div
          key={node.paneId}
          style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}
          onClick={showPaneHeader ? () => handlePaneFocus(tabId, node.paneId) : undefined}
        >
          {/* Pane header — 仅多 pane 时显示 */}
          {showPaneHeader && (
            <div className={`pane-header ${isFocused ? "pane-header--active" : ""}`}>
              <span className="pane-header__title">
                {node.cwd ? fileNameFromPath(node.cwd) : "Terminal"}
              </span>
              <span
                className="pane-header__close"
                onClick={(e) => {
                  e.stopPropagation();
                  handleClosePane(tabId, node.paneId);
                }}
              >
                <X size={11} />
              </span>
            </div>
          )}
          {/* Terminal 挂载点 — portal host 会被 appendChild 到此处 */}
          <div
            style={{ flex: 1, minHeight: 0, position: "relative" }}
            ref={(el) => {
              const host = ensurePortalHost(node.paneId);
              if (el && host.parentElement !== el) {
                el.appendChild(host);
              }
            }}
          >
            {/* 退出覆盖层（叠加在 portal host 之上）*/}
            {isActive && !node.alive && (
              <div className={showPaneHeader ? "pane-exited-overlay" : "terminal-exited-overlay"}
                style={showPaneHeader
                  ? { position: "absolute", bottom: 0, left: 0, right: 0, zIndex: 1 }
                  : undefined}
              >
                <span>{t("terminal.exited")}</span>
                <button
                  className="btn btn--primary btn--sm"
                  onClick={() => handleRestartPane(tabId, node.paneId)}
                >
                  <RotateCw size={13} />
                  {t("terminal.restart")}
                </button>
              </div>
            )}
          </div>
        </div>
      );
    }

    // Split 节点：flex 容器 + 分割线
    const isVertical = node.direction === "vertical";
    return (
      <div
        key={node.id}
        ref={(el) => {
          if (el) splitDomRef.current.set(node.id, el);
          else splitDomRef.current.delete(node.id);
        }}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          display: "flex",
          flexDirection: isVertical ? "column" : "row",
        }}
      >
        <div style={{ flex: node.ratio, minWidth: 0, minHeight: 0, display: "flex", flexDirection: isVertical ? "column" : "row" }}>
          {renderLayout(node.children[0], tabId, isActive, showPaneHeader, tabLayout)}
        </div>
        <div
          className={`pane-resize-handle ${isVertical ? "pane-resize-handle--vertical" : ""}`}
          onMouseDown={(e) => handleDividerDrag(e, node.id, isVertical, tabLayout)}
        />
        <div style={{ flex: 1 - node.ratio, minWidth: 0, minHeight: 0, display: "flex", flexDirection: isVertical ? "column" : "row" }}>
          {renderLayout(node.children[1], tabId, isActive, showPaneHeader, tabLayout)}
        </div>
      </div>
    );
  }, [focusedPaneId, t, handlePaneFocus, handleClosePane, handleRestartPane, handleDividerDrag]);

  /* ── 渲染 ── */
  return (
    <div className="panel" style={{ background: "var(--bg-primary)", display: "flex", flexDirection: "column" }}>
      {/* Tab bar */}
      <div className="center-panel-tabs">
        {/* Terminal tabs */}
        {tabs.map((tab) => (
          <button
            key={tab.id}
            className={`panel-tab ${activeTab === "terminal" && activeTabId === tab.id ? "panel-tab--active" : ""}`}
            onClick={() => {
              if (openFilePath) closeFile();
              setActiveTabId(tab.id);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setAddMenuPos(null);
              setTabContextMenu({ ...clampMenu(e, 170, 160), tabId: tab.id });
            }}
            title={t("terminal.tooltipRename")}
            onDoubleClick={(e) => {
              e.stopPropagation();
              startTabRename(tab.id);
            }}
          >
            <span
              className="panel-tab__label"
              style={{ opacity: hasAliveLeaf(tab.layout) ? 1 : 0.5 }}
            >
              {editingTabId === tab.id ? (
                <input
                  ref={tabInputRef}
                  className="panel-tab__rename-input"
                  value={editValue}
                  onChange={(e) => setEditValue(e.target.value)}
                  onBlur={() => commitTabRename(tab.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commitTabRename(tab.id);
                    if (e.key === "Escape") setEditingTabId(null);
                  }}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                />
              ) : (
                tab.title
              )}
            </span>
            {tabs.length > 1 && (
              <span
                className="panel-tab__close"
                onClick={(e) => {
                  e.stopPropagation();
                  handleCloseTab(tab.id);
                }}
              >
                <X size={12} />
              </span>
            )}
          </button>
        ))}

        {/* Add tab button */}
        {tabs.length < MAX_TABS && (
          <button
            className="panel-tab panel-tab--add"
            onClick={() => handleAddTab()}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setTabContextMenu(null);
              setAddMenuPos(clampMenu(e, 200, 70));
            }}
            title={t("terminal.tooltipNew")}
          >
            <Plus size={14} />
          </button>
        )}

        {/* File tab (when a file is open) */}
        {openFilePath && (
          <button
            className="panel-tab panel-tab--active"
            style={{ maxWidth: 200, display: "flex", alignItems: "center", gap: 6 }}
          >
            {isDirty && <span className="panel-tab__dirty-dot" />}
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {fileNameFromPath(openFilePath)}
            </span>
            <span
              className="panel-tab__close"
              onClick={async (e) => {
                e.stopPropagation();
                if (isDirty) {
                  const result = await confirm({
                    message: t("fileViewer.unsavedChanges"),
                    confirmLabel: t("fileViewer.dontSave"),
                    cancelLabel: t("confirm.cancel"),
                  });
                  if (result) closeFile();
                } else {
                  closeFile();
                }
              }}
            >
              <X size={12} />
            </span>
          </button>
        )}

      </div>
        <div className="cli-launcher" role="group" aria-label={t("cli.sessionActions")}>
          <CodingCliSettings compact />
          <div className="cli-launcher__actions">
            <button
              className="cli-launch-btn cli-launch-btn--ghost"
              disabled={launchDisabled}
              onClick={() => handleLaunchCli("continue")}
              title={t("cli.continue")}
            >
              <Play size={13} />
              <span>{t("cli.continue")}</span>
            </button>
            <button
              className="cli-launch-btn cli-launch-btn--ghost"
              disabled={launchDisabled}
              onClick={() => handleLaunchCli("resume")}
              title={t("cli.resume")}
            >
              <History size={13} />
              <span>{t("cli.resume")}</span>
            </button>
            <button
              className="cli-launch-btn"
              disabled={launchDisabled}
              onClick={() => handleLaunchCli("new")}
              title={t("cli.newSession")}
            >
              {launching ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
              <span>{t("cli.newSession")}</span>
            </button>
          </div>
          {!cliAvailable && (
            <div className="cli-launcher__hint">
              <span>{t("cli.notInstalled").replace("{cli}", CODING_CLI_INFO[codingCli].label)}</span>
              <button className="btn btn--ghost btn--sm" onClick={() => setSetupTool(codingCli)}>
                {t("env.configureTool").replace("{tool}", CODING_CLI_INFO[codingCli].label)}
              </button>
            </div>
          )}
        </div>

      {/* Content area */}
      <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
        {/* File viewer */}
        {openFilePath && (
          <div style={{ width: "100%", height: "100%", display: activeTab === "file" ? "block" : "none" }}>
            <FileViewer />
          </div>
        )}

        {/* Terminal panes — 二叉树递归布局（仅骨架，Terminal 通过 portal 挂载）*/}
        <div style={{ width: "100%", height: "100%", display: activeTab === "terminal" ? "block" : "none" }}>
          {tabs.map((tab) => {
            const isActive = activeTabId === tab.id && activeTab === "terminal";
            const showPaneHeader = countLeaves(tab.layout) > 1;

            return (
              <div
                key={tab.id}
                style={{
                  width: "100%", height: "100%",
                  display: isActive ? "flex" : "none",
                }}
              >
                {renderLayout(tab.layout, tab.id, isActive, showPaneHeader, tab.layout)}
              </div>
            );
          })}
        </div>
      </div>

      {/* Terminal 实例 — 通过 portal 渲染到持久化 DOM 容器，layout 变化不会卸载。
          项目列表就绪前不生成 PTY：此前首个 shell 会先在 HOME 启动再被替换。 */}
      {projectsLoaded && tabs.flatMap((tab) => {
        const isTabActive = activeTabId === tab.id && activeTab === "terminal";
        const multiPane = countLeaves(tab.layout) > 1;
        return collectLeaves(tab.layout).map((leaf) => {
          // ensurePortalHost 保证 render 阶段就创建好 host（ref callback 会将其挂载到 DOM）
          const host = ensurePortalHost(leaf.paneId);
          return createPortal(
            <div
              style={{ width: "100%", height: "100%" }}
              // Portal 内的 React 事件不会冒泡到 layout 树的叶子 wrapper，
              // 需要在此处追踪焦点，确保"开启CC"等功能作用于正确的 pane
              onMouseDown={multiPane ? () => handlePaneFocus(tab.id, leaf.paneId) : undefined}
            >
              <MemoTerminalWrapper
                projectPath={projectPath}
                cwd={leaf.cwd}
                tabId={tab.id}
                paneId={leaf.paneId}
                onAliveChange={handlePaneAliveChange}
                onSessionReady={handlePaneSessionReady}
                onFocusReady={handlePaneFocusReady}
                visible={isTabActive}
              />
            </div>,
            host,
            leaf.paneId, // key — 确保拆分导致数组 index 变化时 React 不会卸载已有 Terminal
          );
        });
      })}

      {/* ── Tab 右键菜单 ── */}
      {tabContextMenu && (() => {
        const tab = tabs.find((t) => t.id === tabContextMenu.tabId);
        const leafCount = tab ? countLeaves(tab.layout) : 0;
        const canSplit = leafCount < MAX_PANES_PER_TAB;
        const focusPaneId = tab ? (activePaneIdRef.current.get(tab.id) || firstPaneId(tab.layout)) : "";
        return (
          <div
            className="context-menu"
            style={{ position: "fixed", top: tabContextMenu.y, left: tabContextMenu.x, zIndex: 300 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="context-menu__item" onClick={() => startTabRename(tabContextMenu.tabId)}>
              {t("terminal.rename")}
            </div>
            <div
              className={`context-menu__item ${!canSplit ? "context-menu__item--disabled" : ""}`}
              onClick={() => canSplit && handleSplitPane(tabContextMenu.tabId, focusPaneId, "horizontal")}
              style={!canSplit ? { opacity: 0.4, cursor: "default" } : undefined}
            >
              {t("terminal.splitRight")}
            </div>
            <div
              className={`context-menu__item ${!canSplit ? "context-menu__item--disabled" : ""}`}
              onClick={() => canSplit && handleSplitPane(tabContextMenu.tabId, focusPaneId, "vertical")}
              style={!canSplit ? { opacity: 0.4, cursor: "default" } : undefined}
            >
              {t("terminal.splitDown")}
            </div>
            <div className="context-menu__separator" />
            <div
              className="context-menu__item context-menu__item--danger"
              onClick={() => { setTabContextMenu(null); handleCloseTab(tabContextMenu.tabId); }}
            >
              {t("terminal.closePane")}
            </div>
          </div>
        );
      })()}

      {/* ── + 按钮右键菜单 ── */}
      {addMenuPos && (
        <div
          className="context-menu"
          style={{ position: "fixed", top: addMenuPos.y, left: addMenuPos.x, zIndex: 300 }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="context-menu__item" onClick={() => { setAddMenuPos(null); handleAddTab(); }}>
            {t("terminal.newTerminal")}
          </div>
          <div className="context-menu__item" onClick={handleAddTabWithDir}>
            {t("terminal.chooseDir")}
          </div>
        </div>
      )}
      {setupTool && <ToolSetupDialog tool={setupTool} onClose={() => setSetupTool(null)} />}
    </div>
  );
}
