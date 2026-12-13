import { createRoot, type Root } from "react-dom/client";
import "../../../src/renderer/src/styles/app.css";
import { RemoteActivityCard } from "../../../src/renderer/src/features/remote/RemoteActivityCard";
import {
  activitySteps,
  settledActivityView
} from "../../../src/renderer/src/features/remote/remote-activity";

// 100% contrived repo, branch, and SSH key path.
const bridge = {
  profileId: "demo",
  platform: "darwin",
  dispatch: async () => ({ ok: true, value: null }),
  on: () => () => undefined
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["platform"] = "darwin";

const PULL_AUTH_SUMMARY =
  "Pull needs authentication during fetching after 0s. Configure a credential manager, authenticated remote, or SSH key, then retry. PwrGit does not open terminal credential prompts. See Logs for details.";

const SSH_STDERR_LINES = [
  "no such identity: /Users/dev/.ssh/id_ed25519_work: No such file or directory",
  "git@github.com: Permission denied (publickey).",
  "fatal: Could not read from remote repository.",
  "Please make sure you have the correct access rights",
  "and the repository exists."
];

function PullErrorCard({ view }: { view: "before" | "after" }) {
  const outcome =
    view === "before"
      ? {
          kind: "pull" as const,
          repoName: "atlas-api",
          branch: "main",
          status: "error" as const,
          startedAt: 1_000,
          endedAt: 1_140,
          summary: `Pull failed — ${PULL_AUTH_SUMMARY}`,
          command: null,
          output: [PULL_AUTH_SUMMARY],
          steps: activitySteps(["fetch"], "fetch")
        }
      : {
          kind: "pull" as const,
          repoName: "atlas-api",
          branch: "main",
          status: "error" as const,
          startedAt: 1_000,
          endedAt: 1_140,
          summary: `Pull failed — ${PULL_AUTH_SUMMARY}`,
          command: "git fetch --prune --progress",
          output: SSH_STDERR_LINES,
          steps: activitySteps(["fetch"], "fetch")
        };

  return (
    <div style={{ padding: 20, display: "inline-block" }}>
      <div
        className="viewport-tooltip remote-activity-popover"
        role="dialog"
        aria-label="Git operation status"
        style={{ position: "static", transform: "none" }}
      >
        <RemoteActivityCard
          key={view}
          view={settledActivityView(outcome)}
          onClose={() => undefined}
        />
      </div>
    </div>
  );
}

let root: Root | null = null;
const harness = {
  ready: (async () => {
    await Promise.all(
      [
        '400 13px "Geist Sans"',
        '500 12px "Geist Sans"',
        '600 13px "Geist Sans"',
        '400 11px "Geist Mono"'
      ].map((font) => document.fonts.load(font))
    );
    await document.fonts.ready;
  })(),
  mount(view: "before" | "after", theme: "light" | "dark"): void {
    root?.unmount();
    if (theme === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    root = createRoot(document.getElementById("root")!);
    root.render(<PullErrorCard view={view} />);
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
