import { useEffect, useRef, useState } from "react";
import type { MachineGitIdentity } from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";

/**
 * The launch notice: "Git outside PwrGit has no identity".
 *
 * Info-toned, because nothing failed inside PwrGit — its own commits carry the
 * profile's identity either way, and the card says so first. Sticky, because
 * the condition stays true until someone acts on it. Main decides which window
 * shows it (one, ever) and whether it was dismissed this launch; this
 * component only asks, and withdraws the card the moment the answer turns.
 */
export function GitIdentityNotice({
  profile
}: {
  /** This window's profile, for the "PwrGit commits as …" line. */
  profile: { name: string; email: string } | null;
}) {
  const [machine, setMachine] = useState<MachineGitIdentity | null>(null);
  const [error, setError] = useState<string | null>(null);
  const showing = useRef(false);

  useEffect(() => {
    let live = true;
    let sequence = 0;
    const check = (): void => {
      const request = ++sequence;
      void dispatch("identity:machine", { claimNotice: true })
        .then((result) => {
          if (!live || request !== sequence) return;
          setMachine(result.ok && result.value.notice ? result.value : null);
        })
        .catch(() => {
          if (live && request === sequence) setMachine(null);
        });
    };
    check();
    // Fixed in a terminal while the card stood: settle it on return, rather
    // than leave a sticky card reporting a solved problem. With nothing
    // showing, focus asks nothing.
    const focus = (): void => {
      if (showing.current) check();
    };
    const offIdentity = subscribe("identity:changed", check);
    const offSettings = subscribe("settings:changed", () => {
      if (showing.current) check();
    });
    window.addEventListener("focus", focus);
    return () => {
      live = false;
      offIdentity();
      offSettings();
      window.removeEventListener("focus", focus);
    };
  }, []);

  const visible = machine !== null && machine.outside.kind !== "configured";
  useEffect(() => {
    showing.current = visible;
  }, [visible]);
  if (!visible || machine === null) return null;

  const copy = noticeCopy(machine, profile);
  return (
    <aside className="app-toast app-toast--stacked git-identity-notice" role="status" aria-live="polite">
      <div className="app-toast__content">
        <p className="app-toast__message">{copy.message}</p>
        <p className="app-toast__hint">{copy.hint}</p>
        {error !== null && <p className="app-toast__error" role="alert">{error}</p>}
      </div>
      <div className="app-toast__actions">
        <button
          type="button"
          className="app-toast__button app-toast__button--primary"
          onClick={() => {
            void dispatch("settings:open", { page: "profiles", sub: "git-identity" })
              .then((result) => {
                if (!result.ok) setError(result.error.message);
              })
              .catch(() => setError("Couldn’t open Settings."));
          }}
        >
          Set identity…
        </button>
        <button
          type="button"
          className="app-toast__button"
          onClick={() => {
            setMachine(null);
            void dispatch("identity:dismissNotice", undefined).catch(() => undefined);
          }}
        >
          Not now
        </button>
      </div>
    </aside>
  );
}

export function noticeCopy(
  machine: MachineGitIdentity,
  profile: { name: string; email: string } | null
): { message: string; hint: string } {
  if (machine.outside.kind === "guessed") {
    const guessed = machine.outside.author.email;
    // An address from `$EMAIL` may well be right; it is only missing from
    // Git itself, so anything launched without that shell gets nothing.
    return machine.outside.source === "environment"
      ? {
          message: "Git has no identity of its own.",
          hint: `Only shells that export EMAIL can commit, as ${guessed}. Other terminals and agents fail.`
        }
      : {
          message: "Git is guessing your email.",
          hint: `Terminal and agent commits record ${guessed}, which no forge can link to you.`
        };
  }
  const outside = "Terminal and agent commits fail until you set one.";
  return profile !== null && profile.email !== ""
    ? { message: "Git has no name or email set.", hint: `${outside} PwrGit commits as ${profile.email}.` }
    : { message: "Git has no name or email set.", hint: `${outside} Your PwrGit profile has no email either.` };
}
