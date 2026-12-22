import { createRoot } from "react-dom/client";
import { ok, type Commit, type FileSearchHit, type RepoSearchHit, type Req, type SearchHitStatus } from "@pwrgit/shared";
import { RepoSwitcherOverlay } from "../../../src/renderer/src/features/sidebar/RepoSwitcherOverlay";
import "../../../src/renderer/src/styles/app.css";

export type PaletteScene = {
  hits: RepoSearchHit[];
  query?: string;
  commit?: Commit;
  file?: FileSearchHit;
};

const twoFrames = () => new Promise<void>((resolve) =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
);

const controlSelector = "button, [role=button]";

function readControls() {
  return [...document.querySelectorAll<HTMLElement>(`.overlay-result :is(${controlSelector}), .overlay-close`)].map((control) => {
    const { left, right, top, bottom } = control.getBoundingClientRect();
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    return {
      control,
      name: control.getAttribute("aria-label") ?? control.textContent,
      edges: [left, right, top, bottom],
      // Sample inside the target's centre and each edge, clear of rounded corners.
      points: [[x, y], [left + 2, y], [right - 2, y], [x, top + 2], [x, bottom - 2]] as const
    };
  });
}

function overflowProblems() {
  const problems: string[] = [];
  const list = document.querySelector<HTMLElement>(".overlay-results")!;
  if (list.scrollWidth > list.clientWidth) problems.push("results scroll horizontally");
  for (const row of list.querySelectorAll<HTMLElement>(".overlay-result")) {
    const name = row.querySelector<HTMLElement>(".overlay-result__name")!;
    if (row.scrollWidth > row.clientWidth) problems.push(`${name.textContent}: row overflows`);
    if (name.clientWidth < 16) problems.push(`${name.textContent}: name is hidden`);
    // Ellipsis inside text boxes is allowed. Check their laid-out boxes and
    // controls for actual clipping or overlap at each flex group's boundary.
    for (const group of [row, ...row.querySelectorAll(".overlay-result__details")]) {
      const { left, right } = group.getBoundingClientRect();
      const children = [...group.children]
        .filter((child) => !child.matches(".a11y-sr-only"))
        .map((child) => child.getBoundingClientRect())
        .sort((a, b) => a.left - b.left);
      let previousRight = left;
      for (const child of children) {
        if (child.left < previousRight - 0.5 || child.right > right + 0.5) {
          problems.push(`${name.textContent}: children overlap or escape ${group.classList[0]}`);
          break;
        }
        previousRight = child.right;
      }
    }
  }
  return problems;
}

function observeHydration() {
  const list = document.querySelector<HTMLElement>(".overlay-results")!;
  const scrollTop = list.scrollTop;
  const controls = readControls();
  const movement = new Map<string | null, number>();
  const lostTargets = new Set<string | null>();
  const problems = new Set<string>();
  const entries: (PerformanceEntry & { hadRecentInput: boolean; value: number })[] = [];
  const collect = (batch: PerformanceEntry[]) => entries.push(...batch as typeof entries);
  const observer = new PerformanceObserver((list) => collect(list.getEntries()));
  observer.observe({ type: "layout-shift" });

  let frame: number;
  let scrolled = false;
  const sample = () => {
    scrolled ||= list.scrollTop !== scrollTop;
    for (const { control, name, edges, points } of controls) {
      const { left, right, top, bottom } = control.getBoundingClientRect();
      const delta = Math.max(...[left, right, top, bottom].map((edge, i) => Math.abs(edge - edges[i]!)));
      if (delta > 0.5) movement.set(name, Math.max(delta, movement.get(name) ?? 0));
      if (points.some(([x, y]) => !control.contains(document.elementFromPoint(x, y)))) {
        lostTargets.add(name);
      }
    }
    for (const problem of overflowProblems()) problems.add(problem);
  };
  const sampleNextFrame = () => {
    sample();
    frame = requestAnimationFrame(sampleNextFrame);
  };
  sampleNextFrame();

  return () => {
    cancelAnimationFrame(frame);
    sample();
    collect(observer.takeRecords());
    observer.disconnect();
    return {
      movement: [...movement],
      lostTargets: [...lostTargets],
      problems: [...problems],
      scrolled,
      cls: entries.reduce((sum, entry) => sum + (entry.hadRecentInput ? 0 : entry.value), 0),
      recentInputShifts: entries.filter((entry) => entry.hadRecentInput).length
    };
  };
}

const fonts = Promise.all([
  document.fonts.load('500 15px "Geist Sans"'),
  document.fonts.load('600 13px "Geist Sans"'),
  document.fonts.load('500 11px "Geist Mono"'),
  document.fonts.load('600 10px "Geist Mono"'),
  document.fonts.load('500 10px "Geist Sans Symbols"', "↑↓↵")
]).then(() => document.fonts.ready);
const root = createRoot(document.getElementById("root")!);
const pending = new Map<string, (status: SearchHitStatus) => void>();
let finishMeasurement: ReturnType<typeof observeHydration> | undefined;

window.pwrgit = {
  profileId: "studio",
  platform: "darwin",
  appearance: { theme: "dark", resolvedTheme: "dark" },
  dispatch: async () => { throw new Error("Palette fixture has not mounted"); },
  on: () => () => {},
  getAppMenuModel: async () => [],
  popupAppMenu: () => {},
  runWindowControl: async () => {},
  readWindowFrameState: async () => null,
  onWindowFrameState: () => () => {}
};

const harness = {
  async mount(scene: PaletteScene) {
    await fonts;
    window.pwrgit.dispatch = async (name, request) => {
      switch (name) {
        case "settings:read": return ok({ general: { searchAllProfiles: true } });
        case "repo:hiddenList": return ok([]);
        case "repo:search": {
          const { query, allProfiles } = request as Req<"repo:search">;
          return ok(allProfiles && query === (scene.query ?? "") ? scene.hits : []);
        }
        case "file:search": return ok(scene.file ? [scene.file] : []);
        case "remote:discoverBranches":
          return ok({ rows: [], total: 0, unfetchedTotal: 0, remotesChecked: [], failures: [], fromCache: false });
        case "search:branchWorktree": return ok(null);
        case "search:status": {
          const { repoId, worktreeId } = request as Req<"search:status">;
          return ok(await new Promise<SearchHitStatus>((resolve) => pending.set(worktreeId ?? repoId, resolve)));
        }
        default: throw new Error(`Unexpected palette dispatch: ${name}`);
      }
    };
    root.render(<RepoSwitcherOverlay
      commits={scene.commit ? [scene.commit] : []}
      commitContext={scene.file ? { repoId: "atlas", repoName: "atlas-tools", branch: "main", worktreeId: "primary" } : null}
      onClose={() => {}}
      onPick={() => {}}
      onPickCommit={() => {}}
      onPickFile={() => {}}
      profileCount={2}
    />);
  },
  pending: () => [...pending.keys()],
  async settle() {
    // The overlay entrance and status fade are intentional transitions.
    // Wait for the relevant paint and animations before taking a snapshot.
    await twoFrames();
    await Promise.all(document.getAnimations().map((animation) => animation.finished));
    await twoFrames();
  },
  start() {
    finishMeasurement = observeHydration();
  },
  release(key: string, status: SearchHitStatus) {
    const resolve = pending.get(key);
    if (resolve === undefined) throw new Error(`No pending search:status for ${key}`);
    pending.delete(key);
    resolve(status);
  },
  finish() {
    return finishMeasurement!();
  }
};

declare global {
  interface Window {
    __paletteStatusHarness: typeof harness;
  }
}

window.__paletteStatusHarness = harness;
