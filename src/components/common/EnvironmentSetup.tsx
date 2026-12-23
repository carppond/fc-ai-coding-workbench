import { useState, useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { CheckCircle, XCircle, RefreshCw, Download, ExternalLink, Loader } from "lucide-react";
import * as ipc from "../../ipc/commands";
import { useSettingsStore } from "../../stores/settingsStore";
import { useI18n } from "../../lib/i18n";
import { CODING_CLI_IDS, type CodingCli } from "../../lib/codingCli";
import { CLI_INSTALL_METHODS, CodingCliCard, npmChannelReady, type CliInstallMethod } from "./CodingCliCard";

export type EnvironmentTool = "git" | CodingCli;

const ENVIRONMENT_CARDS: Record<EnvironmentTool | "all", readonly string[]> = {
  git: ["git"],
  omp: ["omp"],
  pi: ["node", "pi"],
  claude: ["claude"],
  all: ["git", "node", ...CODING_CLI_IDS],
};

interface EnvironmentSetupProps {
  compact?: boolean;
  tool?: EnvironmentTool;
}

function SkeletonCards({ compact = false, tool }: EnvironmentSetupProps) {
  const { t } = useI18n();
  return (
    <div className={`env-setup ${compact ? "env-setup--compact" : ""}`}>
      <div className="env-setup__detecting">
        <Loader size={20} className="env-setup__spinner" />
        <span>{t("env.detecting")}</span>
      </div>
      {ENVIRONMENT_CARDS[tool ?? "all"].map((card) => (
        <div className="env-card env-card--skeleton" key={card}>
          <div className="env-card__header">
            <div className="env-card__status">
              <div className="env-skeleton env-skeleton--icon" />
              <div className="env-skeleton env-skeleton--text" />
            </div>
            <div className="env-skeleton env-skeleton--version" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function EnvironmentSetup({ compact = false, tool }: EnvironmentSetupProps) {
  const { t } = useI18n();
  const env = useSettingsStore((s) => s.envCache);
  const loading = useSettingsStore((s) => s.envChecking);
  const envError = useSettingsStore((s) => s.envError);
  const installedClis = env?.clis;
  const loadEnvironment = useSettingsStore((s) => s.loadEnvironment);
  const detect = useSettingsStore((s) => s.refreshEnvCheck);
  const [installing, setInstalling] = useState(false);
  const [installTarget, setInstallTarget] = useState<string | null>(null);
  const [methods, setMethods] = useState<Record<CodingCli, CliInstallMethod>>({
    omp: "native", pi: "npm", claude: "native",
  });
  const [logs, setLogs] = useState<string[]>([]);
  const logRef = useRef<HTMLDivElement>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const installingRef = useRef(false);

  useEffect(() => {
    void loadEnvironment();
  }, [loadEnvironment]);

  // Preselect the channel an existing installation came from.
  useEffect(() => {
    if (!installedClis) return;
    setMethods((previous) => {
      const next = { ...previous };
      for (const cli of CODING_CLI_IDS) {
        const detected = CLI_INSTALL_METHODS[cli].find((method) => method === installedClis[cli].install_method);
        if (detected) next[cli] = detected;
      }
      return next;
    });
  }, [installedClis]);

  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [logs]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupRef.current?.();
    };
  }, []);

  const runCommand = async (commandType: string, method: string, cli?: CodingCli) => {
    if (installingRef.current) return;
    installingRef.current = true;
    setInstalling(true);
    setInstallTarget(cli ? `${commandType}:${cli}` : commandType);
    setLogs([]);
    let unlistenOutput: (() => void) | undefined;
    let unlistenDone: (() => void) | undefined;
    let finished = false;
    const cleanup = () => {
      unlistenOutput?.();
      unlistenDone?.();
      unlistenOutput = undefined;
      unlistenDone = undefined;
      if (cleanupRef.current === cleanup) cleanupRef.current = null;
    };
    cleanupRef.current = cleanup;

    try {
      unlistenOutput = await listen<{ line: string }>("install-output", (event) => {
        if (mountedRef.current) setLogs((previous) => [...previous, event.payload.line]);
      });
      if (!mountedRef.current) {
        cleanup();
        return;
      }
      unlistenDone = await listen<{ success: boolean; error: string | null }>("install-done", (event) => {
        finished = true;
        cleanup();
        installingRef.current = false;
        if (mountedRef.current) {
          setLogs((previous) => [...previous, event.payload.success
            ? `\n${t("env.installSuccess")}`
            : `\n${t("env.installError")}: ${event.payload.error || t("cli.unknownError")}`]);
          setInstalling(false);
          setInstallTarget(null);
        }
        void detect();
      });
      if (!mountedRef.current) {
        cleanup();
        return;
      }
      await ipc.runInstallCommand(commandType, method, cli);
    } catch (error) {
      cleanup();
      installingRef.current = false;
      if (!finished && mountedRef.current) {
        setLogs((previous) => [...previous, `${t("env.installError")}: ${String(error)}`]);
        setInstalling(false);
        setInstallTarget(null);
        void detect();
      }
    }
  };

  if (!env && (loading || !envError)) {
    return <SkeletonCards compact={compact} tool={tool} />;
  }

  if (!env) {
    return (
      <div className={`env-setup ${compact ? "env-setup--compact" : ""}`}>
        <div className="env-card__detail">{envError}</div>
        <button className="btn btn--sm btn--ghost" onClick={detect}>
          <RefreshCw size={14} /> {t("env.detectRefresh")}
        </button>
      </div>
    );
  }

  const isMac = env.platform === "macos";
  const gitReady = env.git_installed;
  const nodeReady = env.node_installed;
  const piRuntimeReady = npmChannelReady(env, "pi");

  return (
    <div className={`env-setup ${compact ? "env-setup--compact" : ""}`}>
      {/* Git Card */}
      {(!tool || tool === "git") && (
      <div className={`env-card env-card--fade-in ${gitReady ? "env-card--ok" : "env-card--missing"}`}>
        <div className="env-card__header">
          <div className="env-card__status">
            {gitReady ? (
              <CheckCircle size={18} className="env-card__icon env-card__icon--ok" />
            ) : (
              <XCircle size={18} className="env-card__icon env-card__icon--missing" />
            )}
            <span className="env-card__name">Git</span>
          </div>
          {gitReady && env.git_version && (
            <span className="env-card__version">{env.git_version}</span>
          )}
        </div>

        {!gitReady && (
          <div className="env-card__actions">
            {isMac && env.brew_installed ? (
              <button
                className="btn btn--sm btn--primary"
                disabled={installing}
                onClick={() => runCommand("install_git", "brew")}
              >
                <Download size={14} />
                {installTarget === "install_git" ? t("env.installing") : t("env.installViaBrew")}
              </button>
            ) : isMac ? (
              <button
                className="btn btn--sm btn--primary"
                disabled={installing}
                onClick={() => runCommand("install_git", "xcode")}
              >
                <Download size={14} />
                {installTarget === "install_git" ? t("env.installing") : t("env.installXcodeTools")}
              </button>
            ) : null}
            <button
              className="btn btn--sm btn--ghost"
              onClick={() => window.open("https://git-scm.com/downloads", "_blank")}
            >
              <ExternalLink size={14} />
              {t("env.openGitScm")}
            </button>
          </div>
        )}
      </div>
      )}

      {/* Node.js Card */}
      {(!tool || tool === "pi") && (
      <div className={`env-card env-card--fade-in ${piRuntimeReady ? "env-card--ok" : "env-card--missing"}`} style={{ animationDelay: "0.05s" }}>
        <div className="env-card__header">
          <div className="env-card__status">
            {piRuntimeReady ? (
              <CheckCircle size={18} className="env-card__icon env-card__icon--ok" />
            ) : (
              <XCircle size={18} className="env-card__icon env-card__icon--missing" />
            )}
            <span className="env-card__name">Node.js / npm</span>
          </div>
          {nodeReady && env.node_version && (
            <span className="env-card__version">{env.node_version}</span>
          )}
        </div>

        {!piRuntimeReady && (
          <div className="env-card__actions">
            {isMac && env.brew_installed ? (
              <button
                className="btn btn--sm btn--primary"
                disabled={installing}
                onClick={() => runCommand("install_node", "brew")}
              >
                <Download size={14} />
                {installTarget === "install_node" ? t("env.installing") : t("env.installViaBrew")}
              </button>
            ) : null}
            <button
              className="btn btn--sm btn--ghost"
              onClick={() => window.open("https://nodejs.org", "_blank")}
            >
              <ExternalLink size={14} />
              {t("env.openNodejsOrg")}
            </button>
          </div>
        )}

        {env.npm_installed && env.npm_version && (
          <div className="env-card__detail">npm {env.npm_version}</div>
        )}
        {!piRuntimeReady && <div className="env-card__detail">{t("cli.piRuntimeRequired")}</div>}
      </div>
      )}

      {CODING_CLI_IDS.map((cli, index) => (!tool || tool === cli) && (
        <CodingCliCard
          key={cli}
          cli={cli}
          env={env}
          method={methods[cli]}
          installing={installing}
          installTarget={installTarget}
          animationDelay={`${0.1 + index * 0.05}s`}
          onMethodChange={(target, method) => setMethods((previous) => ({ ...previous, [target]: method }))}
          onRun={(commandType, method, target) => void runCommand(commandType, method, target)}
        />
      ))}

      {/* Log area */}
      {logs.length > 0 && (
        <div className="env-log" ref={logRef}>
          {logs.map((line, i) => (
            <div key={i} className="env-log__line">{line}</div>
          ))}
        </div>
      )}

      {/* Refresh button */}
      <button
        className="btn btn--sm btn--ghost env-setup__refresh"
        onClick={detect}
        disabled={loading || installing}
      >
        <RefreshCw size={14} />
        {t("env.detectRefresh")}
      </button>
    </div>
  );
}
