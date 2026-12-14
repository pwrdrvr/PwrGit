import { useEffect, useRef, useState } from "react";
import type { ForgeKind, SshHostTrustProposal, SshHostVerification, SshKeyExchange } from "@pwrgit/shared";
import { dispatch } from "../../lib/pwrgit";
import { copyText } from "../../lib/copyText";
import type { SshHostCardStance } from "./clone-dialog";

/*
 * The SSH card in the clone dialog, after `Host key verification failed`.
 * Design: design/SSH First Connection - UX Review.dc.html, option 2c.
 *
 * The card checks the server's key the moment it opens (read-only: a key scan,
 * the forge's published list, a key-exchange probe that stops before
 * authentication), then explains the answer. It never acts: the dialog's own
 * footer button does, so there is one primary and Enter reaches it.
 */

/** The tone a verdict is entitled to. Green is earned only by a key the forge
 *  publishes; red is reserved for the answers that mean "do not connect". */
export function sshTrustTone(verification: SshHostVerification): "ok" | "warn" | "danger" {
  if (verification === "published-match" || verification === "changed-published") return "ok";
  if (verification === "mismatch" || verification === "existing-key") return "danger";
  return "warn";
}

export type SshTrustState = {
  phase: "checking" | "ready" | "failed";
  proposal: SshHostTrustProposal | null;
  /** The inspection's own failure (phase "failed"). */
  error: string | null;
  acknowledged: boolean;
  saving: boolean;
};

/** Whether trusting waits for the user to say they checked the fingerprint:
 *  every proposal nothing can vouch for. */
export function needsAcknowledgement(proposal: SshHostTrustProposal | null): boolean {
  return proposal !== null && proposal.canTrust &&
    proposal.verification !== "published-match" && proposal.verification !== "changed-published";
}

const replaces = (proposal: SshHostTrustProposal): boolean =>
  proposal.verification === "changed-published" || proposal.verification === "changed-unverified";

export type SshPrimaryAction =
  | { kind: "checking" }
  | { kind: "trust"; tone: "go" | "accent"; label: string; enabled: boolean }
  | { kind: "https" };

/**
 * What the dialog's footer button does while the SSH card is open.
 *
 * Green ("go") and enabled-without-a-tick only for a key the forge publishes;
 * a key nothing vouches for keeps the accent and waits for the tick; a key
 * that must not be trusted, or a check that could not run, turns the button
 * into the safe alternative. `verb` is what the retry does ("clone", "fork").
 */
export function sshPrimaryAction(state: SshTrustState, verb: string): SshPrimaryAction {
  if (state.phase === "checking") return { kind: "checking" };
  const proposal = state.proposal;
  if (state.phase === "failed" || proposal === null || !proposal.canTrust) return { kind: "https" };
  const vouched = !needsAcknowledgement(proposal);
  return {
    kind: "trust",
    tone: vouched ? "go" : "accent",
    label: state.saving ? "Saving key…" : `${replaces(proposal) ? "Replace key" : "Trust"} & ${verb}`,
    enabled: !state.saving && (vouched || state.acknowledged)
  };
}

/** Product names for the key-exchange methods OpenSSH reports. */
function kexName(algorithm: string): string {
  const known: Record<string, string> = {
    "mlkem768x25519-sha256": "ML-KEM-768 with X25519",
    "mlkem768nistp256-sha256": "ML-KEM-768 with P-256",
    "mlkem1024nistp384-sha384": "ML-KEM-1024 with P-384",
    "sntrup761x25519-sha512": "sntrup761 with X25519",
    "sntrup761x25519-sha512@openssh.com": "sntrup761 with X25519"
  };
  return known[algorithm] ?? algorithm;
}

/**
 * One sentence on whether this connection is protected against a future
 * quantum computer, or `null` when the probe has nothing to say.
 *
 * It describes the key exchange, because that is where SSH's post-quantum
 * protection lives. It never calls a host key post-quantum: none are.
 */
export function describeKeyExchange(kx: SshKeyExchange | null, hostname: string): { postQuantum: boolean; text: string } | null {
  if (kx === null) return null;
  if (kx.algorithm === null) {
    return kx.clientSupportsPostQuantum
      ? null
      : { postQuantum: false, text: "This computer’s SSH has no post-quantum key exchange. OpenSSH 9.0 or later adds one." };
  }
  if (kx.postQuantum) {
    return { postQuantum: true, text: `Post-quantum key exchange (${kexName(kx.algorithm)}). Traffic recorded today stays private from a future quantum computer.` };
  }
  return kx.clientSupportsPostQuantum
    ? { postQuantum: false, text: `Classical key exchange (${kx.algorithm}). ${hostname} doesn’t offer a post-quantum one yet.` }
    : { postQuantum: false, text: `Classical key exchange (${kx.algorithm}). This computer’s SSH has no post-quantum method; OpenSSH 9.0 or later adds one.` };
}

/** The key's algorithm as people know it. */
export function keyAlgorithmLabel(algorithm: string): string {
  const known: Record<string, string> = {
    "ssh-ed25519": "Ed25519",
    "ecdsa-sha2-nistp256": "ECDSA P-256",
    "ecdsa-sha2-nistp384": "ECDSA P-384",
    "ecdsa-sha2-nistp521": "ECDSA P-521",
    "ssh-rsa": "RSA"
  };
  return known[algorithm] ?? algorithm;
}

const CHECKING: SshTrustState = { phase: "checking", proposal: null, error: null, acknowledged: false, saving: false };

/**
 * Inspects `target` whenever it changes (each failed attempt gets a fresh
 * `attempt`), and saves the proposal on `trust()`. A stale answer — the card
 * closed, or a newer attempt started — is dropped.
 */
export function useSshHostTrust(
  target: { kind: ForgeKind; hostname: string; attempt: number } | null,
  onTrusted: () => void
): {
  state: SshTrustState;
  acknowledge: (value: boolean) => void;
  recheck: () => void;
  trust: () => void;
} {
  const [state, setState] = useState<SshTrustState>(CHECKING);
  const [round, setRound] = useState(0);
  const generation = useRef(0);
  const onTrustedRef = useRef(onTrusted);
  onTrustedRef.current = onTrusted;
  const key = target === null ? null : `${target.kind}\u0000${target.hostname}\u0000${target.attempt}\u0000${round}`;
  useEffect(() => {
    const mine = ++generation.current;
    if (target === null) return;
    setState(CHECKING);
    void (async () => {
      try {
        const result = await dispatch("forge:inspectSshHost", { kind: target.kind, hostname: target.hostname });
        if (mine !== generation.current) return;
        setState(result.ok
          ? { phase: "ready", proposal: result.value, error: null, acknowledged: false, saving: false }
          : { phase: "failed", proposal: null, error: result.error.message, acknowledged: false, saving: false });
      } catch {
        if (mine !== generation.current) return;
        setState({ phase: "failed", proposal: null, error: "The host key could not be checked.", acknowledged: false, saving: false });
      }
    })();
    return () => { generation.current++; };
  }, [key]);

  const trust = (): void => {
    const action = sshPrimaryAction(state, "clone");
    const proposal = state.proposal;
    if (proposal === null || action.kind !== "trust" || !action.enabled) return;
    const mine = generation.current;
    setState({ ...state, saving: true });
    void (async () => {
      try {
        const result = await dispatch("forge:trustSshHost", { proposalId: proposal.id });
        if (mine !== generation.current) return;
        if (result.ok) {
          setState((prev) => ({ ...prev, saving: false }));
          onTrustedRef.current();
        } else {
          // A refused save spends the proposal; say why, and let "Check
          // again" (or the footer's HTTPS) take it from there.
          setState({ phase: "failed", proposal: null, error: result.error.message, acknowledged: false, saving: false });
        }
      } catch {
        if (mine !== generation.current) return;
        setState({ phase: "failed", proposal: null, error: "The host key could not be saved.", acknowledged: false, saving: false });
      }
    })();
  };

  return {
    state,
    acknowledge: (value) => setState((prev) => (prev.saving || prev.proposal === null ? prev : { ...prev, acknowledged: value })),
    recheck: () => setRound((value) => value + 1),
    trust
  };
}

const Check = () => (
  <svg className="ssh-trust__mark" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="7" fill="currentColor" />
    <path d="M4.6 8.2l2.2 2.2 4.6-4.8" stroke="var(--bg-panel-elevated)" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** The card's colour: calm for the normal path, green once a change is
 *  vouched for, amber while nothing vouches, red for "do not connect". */
export function sshCardTone(state: SshTrustState, stance: SshHostCardStance): "calm" | "ok" | "warn" | "danger" {
  if (state.phase === "failed") return "warn";
  const verification = state.proposal?.verification ?? null;
  if (verification === null) return stance === "changed" ? "warn" : "calm";
  if (verification === "published-match") return "calm";
  return sshTrustTone(verification);
}

export function SshHostTrustCard(props: {
  hostname: string;
  /** "GitHub", "GitLab"; `null` for a host whose forge is not known. */
  forge: string | null;
  stance: SshHostCardStance;
  state: SshTrustState;
  onAcknowledge: (value: boolean) => void;
  onRecheck: () => void;
  terminalCommand: string;
  gitError: string;
  /** Present unless the footer button already is "Clone over HTTPS". */
  onHttps: (() => void) | null;
  cli: { label: string; onUse: () => void } | null;
}) {
  const { hostname, forge, stance, state } = props;
  const proposal = state.proposal;
  const [showKey, setShowKey] = useState(false);
  const [showTerminal, setShowTerminal] = useState(false);
  const [copied, setCopied] = useState<"fingerprint" | "command" | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => { setShowKey(false); }, [proposal?.id]);

  const verification = proposal?.verification ?? null;
  const changed = verification === "changed-published" || verification === "changed-unverified" ||
    (verification === null && stance === "changed");
  const forgeName = forge ?? "the forge";
  const tone = sshCardTone(state, stance);

  const title = verification === "mismatch"
    ? `${hostname} sent a key ${forgeName} doesn’t publish`
    : verification === "existing-key"
      ? `SSH refused ${hostname}’s key`
      : changed ? `${hostname}’s key has changed` : `First connection to ${hostname}`;

  const lead = (() => {
    if (state.phase === "checking") {
      return changed ? `SSH remembers a different key for ${hostname}.` : "SSH asks once before it remembers a new server.";
    }
    if (state.phase === "failed" || proposal === null) {
      return `${state.error ?? "The host key could not be checked."} Check it in a terminal, or clone over HTTPS.`;
    }
    switch (proposal.verification) {
      case "published-match":
        return `SSH asks once before it remembers a new server. PwrGit checked the key ${hostname} sent against the list ${forgeName} publishes, and it matches.`;
      case "changed-published":
        return proposal.canTrust
          ? `SSH remembers a different key for ${hostname}. ${forgeName} publishes the new one, and it matches, so the server’s key was rotated.`
          : `${forgeName} publishes ${hostname}’s new key, and it matches. ${proposal.message}`;
      case "changed-unverified":
        return proposal.canTrust
          ? `SSH remembers a different key for ${hostname}. The server may have been rebuilt, or someone may be intercepting the connection. Nothing can vouch for the new key, so confirm the change with the server’s administrator before you replace it.`
          : `SSH remembers a different key for ${hostname}. ${proposal.message}`;
      case "lookup-failed":
        return `PwrGit couldn’t reach ${forgeName}’s published key list, so it can’t vouch for this key. Compare the fingerprint with ${forgeName}’s, or clone over HTTPS.`;
      case "unpublished":
        return "SSH asks once before it remembers a new server. Nothing publishes this server’s key, so compare its fingerprint with the server’s administrator before you trust it.";
      case "mismatch":
        return `Something between this computer and ${forgeName} may be intercepting the connection. PwrGit won’t trust this key. Clone over HTTPS, or try again from another network.`;
      default:
        return proposal.message;
    }
  })();

  const verdict = proposal === null ? null : (() => {
    switch (proposal.verification) {
      case "published-match":
      case "changed-published":
        return { cls: "ok", text: `Matches ${forgeName}’s published key` };
      case "lookup-failed":
        return { cls: "warn", text: `Couldn’t check against ${forgeName}’s list` };
      case "mismatch":
        return { cls: "bad", text: `Not on ${forgeName}’s published list` };
      default:
        return null;
    }
  })();
  const kx = proposal === null ? null : describeKeyExchange(proposal.keyExchange, hostname);
  const keyAlways = needsAcknowledgement(proposal);
  const keyOpen = proposal !== null && (keyAlways || showKey);

  return (
    <div className={`ssh-trust ssh-trust--${tone}`}>
      <strong className="ssh-trust__title" role="alert">{title}</strong>
      <p className="ssh-trust__lead">{lead}</p>
      {state.phase === "checking" && (
        <p className="ssh-trust__checking" role="status">
          <span className="ssh-trust__spin" aria-hidden="true" />
          {forge !== null && stance === "check-published"
            ? `Checking ${hostname}’s key against the list ${forge} publishes…`
            : `Reading ${hostname}’s key…`}
        </p>
      )}
      {proposal !== null && (
        <div className="ssh-trust__verdict-row">
          {verdict !== null && (
            <span className={`ssh-trust__verdict ssh-trust__verdict--${verdict.cls}`}>
              {verdict.cls === "ok" && <Check />}
              {verdict.text}
            </span>
          )}
          <span className="ssh-trust__chip">{keyAlgorithmLabel(proposal.algorithm)}</span>
          {kx?.postQuantum === true && <span className="ssh-trust__chip ssh-trust__chip--pq">Post-quantum connection</span>}
          {proposal.verification === "lookup-failed" && (
            <button type="button" className="ssh-trust__link" onClick={props.onRecheck}>Check again</button>
          )}
          {!keyAlways && (
            <button type="button" className="ssh-trust__link" aria-expanded={showKey} onClick={() => setShowKey(!showKey)}>
              {showKey ? "Hide key" : "Show key"}
            </button>
          )}
        </div>
      )}
      {keyOpen && proposal !== null && (
        <div className="ssh-trust__key">
          {proposal.previous.map((item) => (
            <p key={item.fingerprint} className="ssh-trust__old">
              <span>{proposal.canTrust ? "Saved key, to be replaced" : "Saved key, no longer offered"}</span>
              <code className="selectable">{keyAlgorithmLabel(item.algorithm)} {item.fingerprint}</code>
            </p>
          ))}
          <div className="ssh-trust__endpoint">
            <strong>{proposal.hostname}:{proposal.port}</strong>
            <span className="ssh-trust__algorithm">{proposal.algorithm}</span>
          </div>
          <code className="ssh-trust__fingerprint selectable">{proposal.fingerprint}</code>
          <div>
            <button
              type="button"
              className="ssh-trust__button ssh-trust__button--quiet"
              onClick={() => { void copyText(proposal.fingerprint).then(() => setCopied("fingerprint")).catch(() => setCopied(null)); }}
            >{copied === "fingerprint" ? "Copied" : "Copy fingerprint"}</button>
          </div>
          {proposal.sourceUrl !== null && (
            <p className="ssh-trust__note">
              Compared with{" "}
              <button
                type="button"
                className="ssh-trust__link"
                onClick={() => { void dispatch("shell:openExternal", { url: proposal.sourceUrl! }); }}
              >{proposal.sourceUrl}</button>
            </p>
          )}
          {kx !== null && <p className="ssh-trust__note">{kx.text}</p>}
          {proposal.canTrust && (
            <p className="ssh-trust__note">
              {replaces(proposal)
                ? `Replacing removes the old key for ${hostname} from ~/.ssh/known_hosts and adds this one. The previous file is kept as known_hosts.old.`
                : `Trusting adds this one key to ~/.ssh/known_hosts. SSH will still refuse any other key for ${hostname}.`}
            </p>
          )}
        </div>
      )}
      {proposal !== null && needsAcknowledgement(proposal) && (
        <label className="ssh-trust__ack">
          <input
            type="checkbox"
            checked={state.acknowledged}
            disabled={state.saving}
            onChange={(event) => props.onAcknowledge(event.target.checked)}
          />
          <span>
            {proposal.verification === "changed-unverified"
              ? "I confirmed with the server’s administrator that its key changed."
              : proposal.verification === "lookup-failed"
                ? `I compared this fingerprint with one ${forgeName} publishes.`
                : "I checked this fingerprint with the server’s administrator."}
          </span>
        </label>
      )}
      {showTerminal && (
        <div className="ssh-trust__terminal">
          <p>
            {changed
              ? "Find out why the key changed before you replace it. Then remove the old key with the first command, and run the second to see the new fingerprint. Answer yes only if it is right, then retry."
              : "Run this, compare the fingerprint SSH prints with the server’s published one, answer yes only if it is right, then retry."}
          </p>
          {changed && (
            <code className="selectable">
              ssh-keygen -R {proposal !== null && proposal.port !== 22 ? `'[${hostname}]:${proposal.port}'` : hostname}
            </code>
          )}
          <code className="selectable">{props.terminalCommand}</code>
          <div>
            <button
              type="button"
              className="ssh-trust__button ssh-trust__button--quiet"
              onClick={() => { void copyText(props.terminalCommand).then(() => setCopied("command")).catch(() => setCopied(null)); }}
            >{copied === "command" ? "Copied" : "Copy command"}</button>
          </div>
          <p>Git said: <code className="selectable">{props.gitError}</code></p>
        </div>
      )}
      {state.phase !== "checking" && (
        <div className="ssh-trust__ways">
          <span>Or</span>
          {state.phase === "failed" && (
            <button type="button" className="ssh-trust__link" onClick={props.onRecheck}>Check again</button>
          )}
          {props.onHttps !== null && (
            <button type="button" className="ssh-trust__link" onClick={props.onHttps}>Clone over HTTPS instead</button>
          )}
          {props.cli !== null && (
            <button type="button" className="ssh-trust__link" onClick={props.cli.onUse}>Use {props.cli.label}</button>
          )}
          <button type="button" className="ssh-trust__link" aria-expanded={showTerminal} onClick={() => setShowTerminal(!showTerminal)}>
            {showTerminal ? "Hide terminal steps" : "Check in a terminal"}
          </button>
        </div>
      )}
    </div>
  );
}
