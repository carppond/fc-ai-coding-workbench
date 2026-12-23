export type CodingCli = "omp" | "pi" | "claude";
export type CliLaunchAction = "new" | "continue" | "resume";
export type CliApprovalMode = "default" | "always-ask" | "auto-approve";

export const CODING_CLI_IDS: readonly CodingCli[] = ["omp", "pi", "claude"];

interface CodingCliInfo {
  label: string;
  supportsApproval: boolean;
  /** i18n keys for the settings hint and the guide's approval section. */
  approvalHintKey: string;
  approvalGuideKey: string;
  /** Project rules file this CLI reads natively. */
  rulesFile: string;
}

export const CODING_CLI_INFO: Record<CodingCli, CodingCliInfo> = {
  omp: {
    label: "OMP",
    supportsApproval: true,
    approvalHintKey: "cli.ompApprovalHint",
    approvalGuideKey: "cli.guide.ompApproval",
    rulesFile: "AGENTS.md",
  },
  pi: {
    label: "Pi",
    supportsApproval: false,
    approvalHintKey: "cli.piTrustHint",
    approvalGuideKey: "cli.guide.piApproval",
    rulesFile: "AGENTS.md",
  },
  claude: {
    label: "Claude Code",
    supportsApproval: true,
    approvalHintKey: "cli.claudeApprovalHint",
    approvalGuideKey: "cli.guide.claudeApproval",
    rulesFile: "CLAUDE.md",
  },
};

export function parseCodingCli(value: unknown): CodingCli {
  return CODING_CLI_IDS.find((cli) => cli === value) ?? "omp";
}

export function parseApprovalMode(value: unknown): CliApprovalMode {
  return value === "always-ask" || value === "auto-approve" ? value : "default";
}
