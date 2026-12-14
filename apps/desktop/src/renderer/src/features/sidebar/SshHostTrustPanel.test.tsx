// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { ok, err, type SshHostTrustProposal, type SshHostVerification, type SshKeyExchange } from "@pwrgit/shared";
const mocks = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => mocks);
import {
  SshHostTrustCard,
  describeKeyExchange,
  needsAcknowledgement,
  sshCardTone,
  sshPrimaryAction,
  sshTrustTone,
  useSshHostTrust,
  type SshTrustState
} from "./SshHostTrustPanel";
const writeText = vi.fn(async () => {});
Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VERIFICATIONS: SshHostVerification[] = [
  "published-match", "unpublished", "lookup-failed", "mismatch", "existing-key", "changed-published", "changed-unverified"
];
const VOUCHED = new Set<SshHostVerification>(["published-match", "changed-published"]);

function proposalOf(over: Partial<SshHostTrustProposal> = {}): SshHostTrustProposal {
  return {
    id: "server-owned-token", hostname: "git.cafe", port: 22, algorithm: "ssh-ed25519",
    fingerprint: "SHA256:contrived", verification: "unpublished", sourceUrl: null, canTrust: true,
    message: "Verify independently.", previous: [], keyExchange: null, ...over
  };
}

describe("the footer button while the SSH card is open", () => {
  // Oracle, written from the design (2c) rather than from the code: green and
  // one click only for a key the forge publishes; a key nothing vouches for
  // waits for the tick; anything that may not be trusted becomes HTTPS.
  it("is green only for a published key, waits for the tick otherwise, and never trusts what main refused", () => {
    fc.assert(fc.property(
      fc.constantFrom<SshTrustState["phase"]>("checking", "ready", "failed"),
      fc.constantFrom(...VERIFICATIONS),
      fc.boolean(), fc.boolean(), fc.boolean(),
      fc.constantFrom("clone", "fork"),
      (phase, verification, canTrust, acknowledged, saving, verb) => {
        const proposal = phase === "ready" ? proposalOf({ verification, canTrust }) : null;
        const action = sshPrimaryAction({ phase, proposal, error: null, acknowledged, saving }, verb);
        if (phase === "checking") { expect(action).toEqual({ kind: "checking" }); return; }
        if (phase === "failed" || !canTrust) { expect(action).toEqual({ kind: "https" }); return; }
        const vouched = VOUCHED.has(verification);
        const replacing = verification === "changed-published" || verification === "changed-unverified";
        expect(action).toEqual({
          kind: "trust",
          tone: vouched ? "go" : "accent",
          label: saving ? "Saving key…" : `${replacing ? "Replace key" : "Trust"} & ${verb}`,
          enabled: !saving && (vouched || acknowledged)
        });
        expect(needsAcknowledgement(proposal)).toBe(!vouched);
      }
    ), { numRuns: 400 });
  });

  it("paints the card green only for a vouched change, and red only for do-not-connect answers", () => {
    for (const verification of VERIFICATIONS) {
      const tone = sshTrustTone(verification);
      expect(tone === "ok").toBe(VOUCHED.has(verification));
      expect(tone === "danger").toBe(verification === "mismatch" || verification === "existing-key");
    }
    const ready = (verification: SshHostVerification): SshTrustState =>
      ({ phase: "ready", proposal: proposalOf({ verification }), error: null, acknowledged: false, saving: false });
    // The 99% path reads as a step to take, not a success banner or an alarm.
    expect(sshCardTone(ready("published-match"), "check-published")).toBe("calm");
    expect(sshCardTone({ phase: "checking", proposal: null, error: null, acknowledged: false, saving: false }, "check-published")).toBe("calm");
    expect(sshCardTone({ phase: "checking", proposal: null, error: null, acknowledged: false, saving: false }, "changed")).toBe("warn");
  });
});

describe("the quantum-safety line", () => {
  // A host key is never post-quantum, so the line only ever speaks about the
  // key exchange; it claims protection only when the probe saw a PQ method.
  it("claims post-quantum protection only for a post-quantum key exchange, and says whose side lacks it", () => {
    fc.assert(fc.property(
      fc.option(fc.constantFrom(
        "mlkem768x25519-sha256", "sntrup761x25519-sha512@openssh.com", "curve25519-sha256", "ecdh-sha2-nistp384"
      ), { nil: null }),
      fc.boolean(),
      (algorithm, clientSupportsPostQuantum) => {
        const postQuantum = algorithm !== null && /^(mlkem|sntrup)/.test(algorithm);
        const kx: SshKeyExchange = { algorithm, postQuantum, clientSupportsPostQuantum };
        const line = describeKeyExchange(kx, "gitlab.com");
        if (algorithm === null && clientSupportsPostQuantum) { expect(line).toBeNull(); return; }
        expect(line).not.toBeNull();
        expect(line!.postQuantum).toBe(postQuantum);
        expect(line!.text.startsWith("Post-quantum")).toBe(postQuantum);
        expect(/host key/i.test(line!.text)).toBe(false);
        if (!postQuantum && algorithm !== null) {
          expect(line!.text.includes("gitlab.com doesn’t offer")).toBe(clientSupportsPostQuantum);
        }
      }
    ), { numRuns: 100 });
    expect(describeKeyExchange(null, "gitlab.com")).toBeNull();
  });
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
const button = (text: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === text);

/** The hook and the card wired as CloneRepoDialog wires them. */
function Harness(props: { attempt: number; onTrusted: () => void; onHttps?: () => void }) {
  const trust = useSshHostTrust({ kind: "gitcafe", hostname: "git.cafe", attempt: props.attempt }, props.onTrusted);
  const action = sshPrimaryAction(trust.state, "clone");
  const [, rerender] = useState(0);
  return (
    <div>
      <SshHostTrustCard
        hostname="git.cafe" forge="GitCafe" stance="check-published" state={trust.state}
        onAcknowledge={trust.acknowledge} onRecheck={trust.recheck}
        terminalCommand="ssh -T -o StrictHostKeyChecking=ask -- 'git@git.cafe'"
        gitError="Host key verification failed."
        onHttps={action.kind === "https" ? null : (props.onHttps ?? (() => rerender(1)))}
        cli={null}
      />
      <button
        type="button"
        className="footer"
        disabled={action.kind === "trust" && !action.enabled && !trust.state.saving}
        onClick={() => { if (action.kind === "trust") trust.trust(); }}
      >{action.kind === "checking" ? "Checking key…" : action.kind === "trust" ? action.label : "Clone over HTTPS"}</button>
    </div>
  );
}
const footer = () => container.querySelector<HTMLButtonElement>(".footer")!;

it("checks the key on open and trusts it from the footer in one click when the forge publishes it", async () => {
  const retry = vi.fn();
  mocks.dispatch.mockImplementation(async (name: string) =>
    name === "forge:inspectSshHost"
      ? ok(proposalOf({
          verification: "published-match", sourceUrl: "https://example.com/keys",
          keyExchange: { algorithm: "mlkem768x25519-sha256", postQuantum: true, clientSupportsPostQuantum: true }
        }))
      : ok(null));
  await act(async () => root.render(<Harness attempt={1} onTrusted={retry} />));
  expect(mocks.dispatch).toHaveBeenCalledWith("forge:inspectSshHost", { kind: "gitcafe", hostname: "git.cafe" });
  expect(container.textContent).toContain("First connection to git.cafe");
  expect(container.textContent).toContain("Matches GitCafe’s published key");
  expect(container.textContent).toContain("Post-quantum connection");
  // The fingerprint is there for whoever wants it, not in the way.
  expect(container.querySelector(".ssh-trust__fingerprint")).toBeNull();
  await act(async () => button("Show key")!.click());
  expect(container.querySelector(".ssh-trust__fingerprint")?.textContent).toBe("SHA256:contrived");
  expect(container.textContent).toContain("ML-KEM-768 with X25519");
  expect(footer().textContent).toBe("Trust & clone");
  await act(async () => footer().click());
  expect(mocks.dispatch).toHaveBeenCalledWith("forge:trustSshHost", { proposalId: "server-owned-token" });
  expect(retry).toHaveBeenCalledTimes(1);
});

it("holds an unvouched key until the user ticks that they checked it", async () => {
  const retry = vi.fn();
  mocks.dispatch.mockImplementation(async (name: string) => name === "forge:inspectSshHost" ? ok(proposalOf()) : ok(null));
  await act(async () => root.render(<Harness attempt={1} onTrusted={retry} />));
  expect(container.querySelector(".ssh-trust__fingerprint")?.textContent).toBe("SHA256:contrived");
  expect(footer().disabled).toBe(true);
  await act(async () => footer().click());
  expect(mocks.dispatch).not.toHaveBeenCalledWith("forge:trustSshHost", expect.anything());
  await act(async () => container.querySelector<HTMLInputElement>(".ssh-trust__ack input")!.click());
  expect(footer().disabled).toBe(false);
  await act(async () => footer().click());
  expect(retry).toHaveBeenCalledTimes(1);
});

it("shows a changed key's old fingerprint beside the new one and offers to replace it", async () => {
  mocks.dispatch.mockImplementation(async (name: string) => name === "forge:inspectSshHost"
    ? ok(proposalOf({
        verification: "changed-published", sourceUrl: "https://example.com/keys",
        previous: [{ algorithm: "ssh-rsa", fingerprint: "SHA256:old-rsa" }]
      }))
    : ok(null));
  await act(async () => root.render(<Harness attempt={1} onTrusted={vi.fn()} />));
  expect(container.textContent).toContain("git.cafe’s key has changed");
  expect(container.textContent).toContain("so the server’s key was rotated");
  expect(footer().textContent).toBe("Replace key & clone");
  expect(footer().disabled).toBe(false);
  await act(async () => button("Show key")!.click());
  expect(container.querySelector(".ssh-trust__old")?.textContent).toContain("RSA SHA256:old-rsa");
  expect(container.textContent).toContain("kept as known_hosts.old");
});

it("never offers trust for a refused key, and a refused save sends the user to check again", async () => {
  mocks.dispatch.mockImplementation(async (name: string) => name === "forge:inspectSshHost"
    ? ok(proposalOf({ verification: "mismatch", canTrust: false, sourceUrl: "https://example.com/keys" }))
    : ok(null));
  await act(async () => root.render(<Harness attempt={1} onTrusted={vi.fn()} />));
  expect(footer().textContent).toBe("Clone over HTTPS");
  expect(container.querySelector(".ssh-trust--danger")).not.toBeNull();
  // HTTPS is the footer's job now, so the row does not repeat it.
  expect(button("Clone over HTTPS instead")).toBeUndefined();

  mocks.dispatch.mockImplementation(async (name: string) => name === "forge:inspectSshHost"
    ? ok(proposalOf({ verification: "published-match" }))
    : err({ code: "unknown", message: "SSH trust changed while approval was open. Inspect the host again." }));
  await act(async () => root.render(<Harness attempt={2} onTrusted={vi.fn()} />));
  await act(async () => footer().click());
  expect(container.textContent).toContain("SSH trust changed while approval was open.");
  expect(footer().textContent).toBe("Clone over HTTPS");
  await act(async () => button("Check again")!.click());
  expect(footer().textContent).toBe("Trust & clone");
});

// Model: inspections answer in any order. Whatever the interleaving, the card
// shows the answer to the LATEST attempt, and a stale answer never lands.
it("shows only the latest attempt's answer, whatever order the checks finish in", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 4 }), async (s, attempts) => {
    await act(async () => root.unmount());
    root = createRoot(container);
    let call = 0;
    mocks.dispatch.mockImplementation((name: string) => {
      if (name !== "forge:inspectSshHost") return Promise.resolve(ok(null));
      const n = ++call;
      return s.schedule(Promise.resolve(ok(proposalOf({ id: `p${n}`, fingerprint: `SHA256:attempt-${n}`, verification: "unpublished" }))));
    });
    for (let attempt = 1; attempt <= attempts; attempt++) {
      await act(async () => root.render(<Harness attempt={attempt} onTrusted={vi.fn()} />));
    }
    await act(async () => { await s.waitAll(); });
    expect(container.querySelector(".ssh-trust__fingerprint")?.textContent).toBe(`SHA256:attempt-${attempts}`);
  }), { numRuns: 40 });
});

// Work count. The clone dialog re-renders on every keystroke and every forge
// answer while the card is open; each re-render rebuilds the target object.
// The card must check once per failed attempt, never once per render.
it("checks once per failed attempt, however often the dialog re-renders", async () => {
  mocks.dispatch.mockImplementation(async (name: string) => name === "forge:inspectSshHost" ? ok(proposalOf()) : ok(null));
  const inspections = () => mocks.dispatch.mock.calls.filter(([name]) => name === "forge:inspectSshHost").length;
  for (const renders of [10, 20, 40]) {
    vi.clearAllMocks();
    for (let i = 0; i < renders; i++) await act(async () => root.render(<Harness attempt={1} onTrusted={vi.fn()} />));
    expect(inspections()).toBe(renders === 10 ? 1 : 0);
  }
  await act(async () => root.render(<Harness attempt={2} onTrusted={vi.fn()} />));
  expect(inspections()).toBe(1);
});

// Review finding: known_hosts keys a non-default port as `[host]:port`, so a
// bare hostname in the terminal steps removes nothing.
it("names the port-qualified entry in the terminal steps for a changed key", async () => {
  mocks.dispatch.mockImplementation(async (name: string) => name === "forge:inspectSshHost"
    ? ok(proposalOf({ verification: "changed-unverified", port: 2222, previous: [{ algorithm: "ssh-ed25519", fingerprint: "SHA256:old" }] }))
    : ok(null));
  await act(async () => root.render(<Harness attempt={1} onTrusted={vi.fn()} />));
  await act(async () => button("Check in a terminal")!.click());
  expect(container.querySelector(".ssh-trust__terminal code")?.textContent).toBe("ssh-keygen -R '[git.cafe]:2222'");
  // Self-hosted: nothing is "checked against a published list".
  expect(container.textContent).not.toContain("list GitCafe publishes");
});
