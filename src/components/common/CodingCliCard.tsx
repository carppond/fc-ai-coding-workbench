import { CheckCircle, XCircle, Download, ExternalLink } from "lucide-react";
import type { EnvCheckResult } from "../../ipc/commands";
import { useSettingsStore } from "../../stores/settingsStore";
import { useI18n } from "../../lib/i18n";
import { CODING_CLI_INFO, type CodingCli } from "../../lib/codingCli";
import { versionAtLeast } from "../../lib/version";

export type CliInstallMethod = "native" | "bun" | "brew" | "npm";

/** Channels the app can install from; the first one is the default. */
export const CLI_INSTALL_METHODS: Record<CodingCli, readonly CliInstallMethod[]> = {
  omp: ["native", "bun", "brew"],
  pi: ["npm"],
  claude: ["native", "npm"],
};

const METHOD_LABEL_KEYS: Record<CliInstallMethod, string> = {
  native: "cli.installNative",
  bun: "cli.installBun",
  brew: "cli.installBrew",
  npm: "cli.installNpm",
};

const METHOD_HINT_KEYS: Record<CodingCli, Partial<Record<CliInstallMethod, string>>> = {
  omp: { native: "cli.ompNativeHint", bun: "cli.bunRuntimeRequired" },
  pi: { npm: "cli.piRuntimeRequired" },
  claude: { native: "cli.claudeNativeHint", npm: "cli.claudeNpmRequired" },
};

const NPM_NODE_MINIMUM: Partial<Record<CodingCli, readonly number[]>> = {
  pi: [22, 19, 0],
  claude: [18, 0, 0],
};

export function npmChannelReady(env: EnvCheckResult, cli: CodingCli): boolean {
  return env.node_installed && env.npm_installed
    && versionAtLeast(env.node_version, NPM_NODE_MINIMUM[cli] ?? []);
}

interface CodingCliCardProps {
  cli: CodingCli;
  env: EnvCheckResult;
  method: CliInstallMethod;
  installing: boolean;
  installTarget: string | null;
  animationDelay: string;
  onMethodChange: (cli: CodingCli, method: CliInstallMethod) => void;
  onRun: (commandType: string, method: string, cli: CodingCli) => void;
}

export function CodingCliCard({
  cli, env, method, installing, installTarget, animationDelay, onMethodChange, onRun,
}: CodingCliCardProps) {
  const { t } = useI18n();
  const update = useSettingsStore((s) => s.cliUpdates[cli]);
  const updateChecking = useSettingsStore((s) => s.cliUpdateChecking[cli]);
  const updateError = useSettingsStore((s) => s.cliUpdateErrors[cli]);

  const status = env.clis[cli];
  const { label } = CODING_CLI_INFO[cli];
  const brewReady = env.platform === "macos" && env.brew_installed;
  const bunReady = env.bun_installed && versionAtLeast(env.bun_version, [1, 3, 14]);
  const methodReady: Record<CliInstallMethod, boolean> = {
    native: true,
    bun: bunReady,
    brew: brewReady,
    npm: npmChannelReady(env, cli),
  };
  const channels = CLI_INSTALL_METHODS[cli].filter((channel) => channel !== "brew" || brewReady);
  const hintKey = METHOD_HINT_KEYS[cli][method];

  return (
    <div className={`env-card env-card--fade-in ${status.installed ? "env-card--ok" : "env-card--missing"}`} style={{ animationDelay }}>
      <div className="env-card__header">
        <div className="env-card__status">
          {status.installed
            ? <CheckCircle size={18} className="env-card__icon env-card__icon--ok" />
            : <XCircle size={18} className="env-card__icon env-card__icon--missing" />}
          <span className="env-card__name">{label}</span>
        </div>
        {status.installed && status.version && <span className="env-card__version">{status.version}</span>}
      </div>

      {!status.installed && channels.length > 1 && (
        <div className="env-card__method">
          <span className="env-card__method-label">{t("env.installMethod")}:</span>
          {channels.map((channel) => (
            <label className="env-card__radio" key={channel}>
              <input
                type="radio"
                name={`${cli}-install-method`}
                value={channel}
                checked={method === channel}
                onChange={() => onMethodChange(cli, channel)}
                disabled={installing}
              />
              {t(METHOD_LABEL_KEYS[channel])}
            </label>
          ))}
        </div>
      )}
      {!status.installed && hintKey && (
        <div className="env-card__detail">
          {t(hintKey)}{method === "bun" && env.bun_version ? ` (${env.bun_version})` : ""}
        </div>
      )}

      {status.installed && status.install_method && (
        <div className="env-card__detail">{t("env.installedVia")} {status.install_method}</div>
      )}
      {status.installed && updateChecking && (
        <div className="env-card__detail">{t("env.checkingUpdate")}</div>
      )}
      {status.installed && updateError && (
        <div className="env-card__detail" title={updateError}>{t("env.updateCheckFailed")}</div>
      )}

      <div className="env-card__actions">
        {!status.installed ? (
          <button
            className="btn btn--sm btn--primary"
            disabled={installing || !methodReady[method]}
            onClick={() => onRun("install_cli", method, cli)}
          >
            <Download size={14} />
            {installTarget === `install_cli:${cli}` ? t("env.installing") : `${t("cli.install")} ${label}`}
          </button>
        ) : update?.update_available ? (
          <button
            className="btn btn--sm btn--ghost"
            disabled={installing}
            onClick={() => onRun("update_cli", status.install_method || method, cli)}
          >
            {installTarget === `update_cli:${cli}`
              ? t("env.installing") : `${t("env.update")} → ${update.latest_version}`}
          </button>
        ) : null}
        {!status.installed && method === "bun" && !bunReady && (
          <button className="btn btn--sm btn--ghost" onClick={() => window.open("https://bun.sh", "_blank")}>
            <ExternalLink size={14} /> {t("cli.openBun")}
          </button>
        )}
      </div>
    </div>
  );
}
