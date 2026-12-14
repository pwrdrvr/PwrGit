import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  forgeProduct,
  forgeSignInMethods,
  forgeTokenCreateUrl,
  normalizeForgeToken,
  parseForgeHostInput,
  type ForgeKind,
  type ForgeSignInEvent,
  type ForgeSignInMode
} from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { copyText } from "../../lib/copyText";

/**
 * The sign-in door for one forge host — Forge Sign-In - UX Review, 3a and 4.
 *
 * Swaps its own control in place: a button, then the device code, then the
 * outcome. Nothing above or below it moves and nothing opens over the card.
 * PwrGit stores no credential; every way in here drives the product's CLI,
 * which keeps the token where a terminal sign-in would have.
 *
 * Focus follows the reader's own action only — Sign in → the code's copy
 * button, Use a token → the token field, Cancel → back to the button it came
 * from — so a probe landing in the background never moves it.
 */

/** Where one host's door is. */
export type ForgeSignInView =
  | { step: "idle" }
  | {
      step: "browser";
      attemptId?: string;
      phase: "starting" | "code" | "verifying";
      code?: string;
      url?: string;
    }
  | { step: "token"; busy: boolean; error?: string }
  | { step: "failed"; message: string; via: "browser" | "token" }
  | { step: "done"; account?: string };

/**
 * One pushed sign-in step, folded into a door's view.
 *
 * Pure, and exported for the model test: events arrive from main for EVERY
 * host and every window's attempts, so the fold is where "is this mine" is
 * decided. An event is this door's only while it is mid-browser on this host,
 * and — once `forge:signInStart` has answered — only with that attempt's id.
 * Before the answer, the host is the match: main emits `starting` inside the
 * call, so the id can arrive after the first event that carries it.
 */
export function foldSignInEvent(
  view: ForgeSignInView,
  host: string,
  event: ForgeSignInEvent
): ForgeSignInView {
  if (view.step !== "browser" || event.host !== host) return view;
  if (view.attemptId !== undefined && event.attemptId !== view.attemptId) return view;
  const attemptId = view.attemptId ?? event.attemptId;
  switch (event.phase) {
    case "starting":
      return { ...view, attemptId };
    case "code":
      return {
        step: "browser",
        attemptId,
        phase: "code",
        ...(event.code === undefined ? {} : { code: event.code }),
        ...(event.url === undefined ? {} : { url: event.url })
      };
    case "verifying":
      return { ...view, attemptId, phase: "verifying" };
    case "done":
      return event.account === undefined ? { step: "done" } : { step: "done", account: event.account };
    case "failed":
      return { step: "failed", via: "browser", message: event.message ?? "Sign-in didn’t finish." };
    case "cancelled":
      return { step: "idle" };
  }
}

/**
 * The view a door resumes into from main's latest step for its host
 * (`forge:signInCurrent`), or null when there is nothing to resume.
 */
export function resumeSignInView(event: ForgeSignInEvent | null | undefined): ForgeSignInView | null {
  if (event === null || event === undefined) return null;
  if (event.phase !== "starting" && event.phase !== "code" && event.phase !== "verifying") return null;
  return {
    step: "browser",
    attemptId: event.attemptId,
    phase: event.phase,
    ...(event.code === undefined ? {} : { code: event.code }),
    ...(event.url === undefined ? {} : { url: event.url })
  };
}

/** A door's state and the actions that move it. */
function useForgeSignIn(kind: ForgeKind, host: string, mode: ForgeSignInMode) {
  const [view, setView] = useState<ForgeSignInView>({ step: "idle" });
  const viewRef = useRef(view);
  viewRef.current = view;
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const stop = subscribe("forge:signInChanged", (event) => {
      setView((current) => foldSignInEvent(current, host, event));
    });
    // Pick up a sign-in already running on this host. Unmounting a door does
    // NOT cancel its attempt: Setup shows one forge's panel at a time, and
    // switching chips while a code waits in the browser used to kill the CLI
    // the reader was about to approve. Only Cancel, a newer attempt on the
    // host, the CLI's own timeout or quitting ends one.
    void Promise.resolve()
      .then(() => dispatch("forge:signInCurrent", { host }))
      .then((result) => {
        if (!mounted.current || result?.ok !== true) return;
        const resumed = resumeSignInView(result.value?.event);
        if (resumed === null) return;
        setView((current) => (current.step === "idle" ? resumed : current));
      })
      .catch(() => {});
    return () => {
      mounted.current = false;
      stop();
    };
  }, [host]);

  const startBrowser = useCallback(() => {
    setView({ step: "browser", phase: "starting" });
    void dispatch("forge:signInStart", { kind, host, ...(mode === "signIn" ? {} : { mode }) })
      .then((result) => {
        if (!mounted.current) {
          // Unmounted before the reply: the attempt is resumable, so leave it.
          return;
        }
        if (!result.ok) {
          setView({ step: "failed", via: "browser", message: result.error.message });
          return;
        }
        const attemptId = result.value.attemptId;
        // Cancelled (or moved on) before the reply named the attempt: nothing
        // else will ever stop it, so stop it here rather than leave a CLI
        // polling for fifteen minutes on a code nobody sees.
        if (viewRef.current.step !== "browser") {
          void dispatch("forge:signInCancel", { attemptId }).catch(() => {});
          return;
        }
        setView((current) => {
          if (current.step !== "browser" || current.attemptId === attemptId) return current;
          // Adopted another window's attempt on this host before the reply
          // arrived: the reply is authoritative, so follow our own.
          if (current.attemptId !== undefined) return { step: "browser", phase: "starting", attemptId };
          return { ...current, attemptId };
        });
      })
      .catch((cause: unknown) => {
        if (!mounted.current) return;
        setView({ step: "failed", via: "browser", message: cause instanceof Error ? cause.message : String(cause) });
      });
  }, [kind, host, mode]);

  const cancel = useCallback(() => {
    const current = viewRef.current;
    if (current.step === "browser" && current.attemptId !== undefined) {
      void dispatch("forge:signInCancel", { attemptId: current.attemptId }).catch(() => {});
    }
    setView({ step: "idle" });
  }, []);

  const openToken = useCallback(() => setView({ step: "token", busy: false }), []);

  /** Hands the token to main and forgets it: the caller clears the field. */
  const submitToken = useCallback(
    async (token: string): Promise<void> => {
      setView({ step: "token", busy: true });
      try {
        const result = await dispatch("forge:signInToken", {
          kind,
          host,
          token,
          ...(mode === "signIn" ? {} : { mode })
        });
        if (!mounted.current) return;
        if (result.ok) {
          setView(result.value.account === undefined ? { step: "done" } : { step: "done", account: result.value.account });
        } else {
          setView({ step: "token", busy: false, error: result.error.message });
        }
      } catch (cause) {
        if (!mounted.current) return;
        setView({ step: "token", busy: false, error: cause instanceof Error ? cause.message : String(cause) });
      }
    },
    [kind, host, mode]
  );

  return { view, startBrowser, cancel, openToken, submitToken, reset: () => setView({ step: "idle" }) };
}

/**
 * The door itself, for a host already known.
 *
 * `label` overrides the browser button's words where the context names the
 * host already (a row labelled `gitlab.com` says "Sign in with browser"; the
 * Setup step, which has no such row, says "Sign in to gitlab.com").
 */
export function ForgeSignInDoor(props: {
  kind: ForgeKind;
  host: string;
  browserLabel?: string;
  /** An optional extra sign-in beside hosts that already work: the browser
   *  button is a plain one, not the card's call to action. */
  quiet?: boolean;
  /** The help line under the idle buttons. Omitted where the context says it. */
  idleHelp?: ReactNode;
  /** Replaces the idle state (Back, from the self-hosted door). */
  onBack?: () => void;
  /** The words on the idle state's way out: "Change host" by default, where
   *  `onBack` returns to the hostname box. */
  backLabel?: string;
  /** `addAccount` on a host that already reads as signed in. */
  mode?: ForgeSignInMode;
  /** Starts on the token form (a self-managed GitLab has no other way in). */
  startWithToken?: boolean;
  /**
   * Called once when the host reads as signed in, so the pane can re-read its
   * host list — a token sign-in never leaves the window, so no focus re-check
   * would bring the new row in. A door given this hands its success line to
   * the caller, because the re-read usually unmounts the door with it.
   */
  onDone?: (host: string, account: string | undefined) => void;
}) {
  const { kind, host } = props;
  const { cli } = forgeProduct(kind);
  const methods = forgeSignInMethods(kind, host);
  const door = useForgeSignIn(kind, host, props.mode ?? "signIn");
  const { view } = door;
  const browserButton = useRef<HTMLButtonElement>(null);
  const tokenButton = useRef<HTMLButtonElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const tokenField = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const returnFocus = useRef<"browser" | "token" | null>(null);
  const tokenErrorId = useId();
  const codeId = useId();

  // Self-managed GitLab: the token form is the door, not a second choice.
  const startedWithToken = useRef(false);
  useEffect(() => {
    if (props.startWithToken === true && !startedWithToken.current && methods.token) {
      startedWithToken.current = true;
      door.openToken();
    }
  }, [props.startWithToken, methods.token, door.openToken]);

  // Keyed on `view.step` alone: a parent re-rendering with a new callback
  // must not re-announce the same success.
  const onDone = useRef(props.onDone);
  onDone.current = props.onDone;
  useEffect(() => {
    if (view.step === "done") onDone.current?.(host, view.account);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.step]);

  const code = view.step === "browser" ? view.code : undefined;
  useEffect(() => {
    if (code !== undefined) copyButton.current?.focus();
    setCopied(false);
  }, [code]);
  useEffect(() => {
    if (view.step === "token" && !view.busy) tokenField.current?.focus();
  }, [view.step, view.step === "token" && view.busy]);
  useEffect(() => {
    if (view.step !== "idle" || returnFocus.current === null) return;
    (returnFocus.current === "token" ? tokenButton : browserButton).current?.focus();
    returnFocus.current = null;
  }, [view.step]);

  const back = (from: "browser" | "token"): void => {
    if (props.onBack !== undefined && (props.startWithToken === true || !methods.browser)) {
      door.cancel();
      props.onBack();
      return;
    }
    returnFocus.current = from;
    door.cancel();
  };

  if (view.step === "done") {
    if (props.onDone !== undefined) return null;
    return <ForgeSignedInLine host={host} account={view.account} />;
  }

  if (view.step === "browser") {
    if (view.phase === "code" && view.code !== undefined) {
      const viewCode = view.code;
      const url = view.url;
      return (
        <div className="forge-door__device" aria-label={`Sign in to ${host}`} role="group">
          <span className="forge-door__lead">
            {props.mode === "addAccount" ? (
              <>
                Enter this code on {host} while signed in there as the account you want{" "}
                <code>{cli}</code> to use:
              </>
            ) : (
              <>
                Enter this code on {host} to let <code>{cli}</code> sign in:
              </>
            )}
          </span>
          <span className="forge-door__code" id={codeId}>
            {viewCode}
          </span>
          <div className="settings-field__actions">
            <button
              ref={copyButton}
              // Focus lands here when the code appears; the description is
              // how a screen reader hears the code it is about to copy.
              aria-describedby={codeId}
              className="settings-button settings-button--primary"
              type="button"
              onClick={() => {
                void copyText(viewCode)
                  .then(() => setCopied(true))
                  .catch(() => {});
                if (url !== undefined) {
                  void dispatch("shell:openExternal", { url }).catch(() => {});
                }
              }}
            >
              {url === undefined
                ? copied
                  ? "Copied"
                  : "Copy code"
                : copied
                  ? `Copied — open ${host} again`
                  : `Copy code and open ${host}`}
              {url === undefined ? null : <ExternalGlyph />}
            </button>
            <button className="settings-button settings-button--quiet" type="button" onClick={() => back("browser")}>
              Cancel
            </button>
          </div>
          <span className="forge-door__wait" role="status">
            <span className="forge-door__spinner" aria-hidden="true" />
            Waiting for you to approve in the browser…
          </span>
        </div>
      );
    }
    return (
      <div className="forge-door__pending">
        <span className="forge-door__wait" role="status">
          <span className="forge-door__spinner" aria-hidden="true" />
          {view.phase === "verifying" ? `Checking ${host}…` : <>Starting <code>{cli}</code>…</>}
        </span>
        {view.phase === "verifying" ? null : (
          <button className="settings-button settings-button--quiet" type="button" onClick={() => back("browser")}>
            Cancel
          </button>
        )}
      </div>
    );
  }

  if (view.step === "token") {
    const token = forgeProduct(kind).signIn.token;
    const createUrl = forgeTokenCreateUrl(kind, host);
    const submit = (): void => {
      if (view.busy) return;
      const field = tokenField.current;
      const value = field === null ? null : normalizeForgeToken(field.value);
      if (field === null) return;
      if (value === null) {
        field.focus();
        return;
      }
      // Out of the DOM before the request settles: the token is main's now,
      // and a field still holding it is one more place it can be read from.
      field.value = "";
      void door.submitToken(value);
    };
    return (
      <div className="forge-door__token">
        <div className="settings-field__actions forge-door__token-row">
          <input
            ref={tokenField}
            aria-label={`Access token for ${host}`}
            aria-invalid={view.error !== undefined}
            {...(view.error === undefined ? {} : { "aria-describedby": tokenErrorId })}
            autoComplete="off"
            className="settings-input settings-input--token"
            placeholder={token?.placeholder ?? "Token"}
            spellCheck={false}
            type="password"
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                back("token");
              }
            }}
          />
          <button
            aria-disabled={view.busy}
            className="settings-button settings-button--primary"
            type="button"
            onClick={submit}
          >
            {view.busy ? "Signing in…" : "Sign in"}
          </button>
          <button className="settings-button settings-button--quiet" type="button" onClick={() => back("token")}>
            Cancel
          </button>
        </div>
        {view.error === undefined ? null : (
          <span className="settings-field__error" id={tokenErrorId} role="alert">
            {view.error}
          </span>
        )}
        {token === undefined ? null : (
          <span className="forge-door__help">
            Needs{" "}
            {token.scopes.map((scope) => (
              <code className="forge-door__scope" key={scope}>
                {scope}
              </code>
            ))}
            .{" "}
            {createUrl === null ? null : (
              <>
                <button
                  className="settings-inline-button"
                  type="button"
                  onClick={() => void dispatch("shell:openExternal", { url: createUrl }).catch(() => {})}
                >
                  Create one on {host} ↗
                </button>{" "}
                opens the form with these ticked.{" "}
              </>
            )}
            <code>{cli}</code> stores it; PwrGit doesn’t keep a copy.
          </span>
        )}
      </div>
    );
  }

  // idle or failed: the buttons, with the failure above them.
  return (
    <div className="forge-door">
      {view.step === "failed" ? (
        <span className="settings-field__error" role="alert">
          {view.message}
        </span>
      ) : null}
      <div className="settings-field__actions">
        {methods.browser ? (
          <button
            ref={browserButton}
            className={`settings-button${props.quiet === true ? "" : " settings-button--primary"}`}
            type="button"
            onClick={door.startBrowser}
          >
            {view.step === "failed" && view.via === "browser"
              ? "Try again"
              : (props.browserLabel ?? "Sign in with browser")}
          </button>
        ) : null}
        {methods.token ? (
          <button
            ref={tokenButton}
            className={`settings-button${methods.browser ? "" : " settings-button--primary"}`}
            type="button"
            onClick={door.openToken}
          >
            Use a token
          </button>
        ) : null}
        {props.onBack === undefined ? null : (
          <button className="settings-button settings-button--quiet" type="button" onClick={props.onBack}>
            {props.backLabel ?? "Change host"}
          </button>
        )}
      </div>
      {props.idleHelp === undefined || view.step === "failed" ? null : (
        <span className="forge-door__help">{props.idleHelp}</span>
      )}
    </div>
  );
}

/**
 * The self-hosted door: a hostname, then the same ways in as the hosted
 * service, plus "Add without signing in" — the old add-host behaviour, kept for
 * the reader who will sign in from a terminal.
 *
 * A labelled field sized like one (design 3a): 32px, an `https://` prefix that
 * is not part of the value, and a pasted address-bar URL is taken as its host.
 */
export function ForgeSelfHostedDoor(props: {
  kind: ForgeKind;
  /** Every product's listed hostnames, so the add path refuses a duplicate
   *  instead of rewriting an existing host's product. */
  listed: readonly string[];
  /** The host list has not loaded: the duplicate check cannot run yet. */
  unavailable: boolean;
  /** Hosts that already read as signed in, for an honest refusal. */
  signedIn: readonly string[];
  /** The hosted service has its own door above this one. Only then is typing
   *  it here a mistake; with the CLI connected through its default host there
   *  is no row above, and adding it is how it gets a switch of its own. */
  saasDoorAbove: boolean;
  onAdd: (host: string) => Promise<string | null>;
  onSignedIn?: (host: string, account: string | undefined) => void;
}) {
  const { kind } = props;
  const product = forgeProduct(kind);
  const [value, setValue] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; seq: number } | undefined>();
  const [adding, setAdding] = useState(false);
  // A ref, not `adding`: a double-click delivers both clicks before React has
  // re-rendered, and the second must not dispatch a second write.
  const addingNow = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const reject = (text: string): void => setError((current) => ({ text, seq: (current?.seq ?? 0) + 1 }));

  const proceed = (): void => {
    if (props.unavailable || value.trim() === "") return;
    const host = parseForgeHostInput(value);
    if (host === null) {
      reject(`That is not a hostname. Enter one like ${product.addHost.placeholder}.`);
      return;
    }
    // Any product's row, not just this one's: a host `gh` reports must not
    // be signed in to with `glab`, and an add on it would rewrite its
    // product. A listed host has its own row — and its own door — above.
    if (props.listed.includes(host) || props.signedIn.includes(host)) {
      reject(`${host} is already on the list.`);
      return;
    }
    if (host === product.saasHost && props.saasDoorAbove) {
      reject(`${host} has its own row above.`);
      return;
    }
    setError(undefined);
    setChosen(host);
  };

  if (chosen !== null) {
    const methods = forgeSignInMethods(kind, chosen);
    // Listed since it was chosen — signed in just now, or added in another
    // window. The add would then rewrite a host that already has a row.
    const listedNow = props.listed.includes(chosen);
    return (
      <div className="forge-door__self">
        <span className="forge-door__chosen">
          <span className="forge-door__chosen-pre">https://</span>
          {chosen}
        </span>
        <ForgeSignInDoor
          kind={kind}
          host={chosen}
          startWithToken={!methods.browser}
          onDone={(signedHost, account) => {
            // Back to an empty field: the card announces the sign-in and the
            // host arrives as a row, and the next instance is typed here.
            // Keeping `chosen` left a bare hostname with no controls.
            setChosen(null);
            setValue("");
            props.onSignedIn?.(signedHost, account);
          }}
          onBack={() => {
            setChosen(null);
            requestAnimationFrame(() => field.current?.focus());
          }}
        />
        {listedNow ? null : (
          <span className="forge-door__help">
            <button
              aria-disabled={adding}
              className="settings-inline-button"
              type="button"
              onClick={() => {
                if (addingNow.current || props.listed.includes(chosen)) return;
                addingNow.current = true;
                setAdding(true);
                void props
                  .onAdd(chosen)
                  .then((message) => {
                    if (message === null) {
                      setChosen(null);
                      setValue("");
                    } else {
                      setChosen(null);
                      reject(message);
                    }
                  })
                  .finally(() => {
                    addingNow.current = false;
                    setAdding(false);
                  });
              }}
            >
              {adding ? "Adding…" : "Add without signing in"}
            </button>{" "}
            lists the host now; a terminal sign-in with <code>{product.cli}</code> lights it up later.
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="forge-door__self">
      <div className="settings-field__actions forge-door__host-row">
        <label className="settings-hostbox">
          <span className="settings-hostbox__pre" aria-hidden="true">
            https://
          </span>
          <input
            ref={field}
            aria-label={product.addHost.field}
            aria-invalid={error !== undefined}
            {...(error === undefined ? {} : { "aria-describedby": errorId })}
            autoComplete="off"
            className="settings-hostbox__input"
            placeholder={product.addHost.placeholder}
            spellCheck={false}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setError(undefined);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                proceed();
              }
            }}
          />
        </label>
        <button
          className="settings-button"
          type="button"
          disabled={props.unavailable || value.trim() === ""}
          onClick={proceed}
        >
          Continue
        </button>
      </div>
      {error === undefined ? null : (
        <span className="settings-field__error" id={errorId} key={error.seq} role="alert">
          {error.text}
        </span>
      )}
    </div>
  );
}

/** "Signed in to … as …" — the outcome line, owned by whoever outlives the
 *  door that produced it. */
export function ForgeSignedInLine(props: { host: string; account: string | undefined; card?: boolean }) {
  return (
    <p className={`forge-door__done${props.card === true ? " forge-door__done--card" : ""}`} role="status">
      <svg viewBox="0 0 12 12" aria-hidden="true">
        <path d="M2.5 6.5l2.2 2.2 4.8-5" />
      </svg>
      {props.account === undefined
        ? `Signed in to ${props.host}.`
        : `Signed in to ${props.host} as ${props.account}.`}
    </p>
  );
}

/** The terminal, demoted to the quiet last line of a card (design 3a). */
export function ForgeTerminalLine(props: { command: string; copied: boolean; onCopy: () => void }) {
  return (
    <p className="forge-door__terminal">
      Prefer a terminal? <code>{props.command}</code>
      <button className="settings-inline-button" type="button" onClick={props.onCopy}>
        {props.copied ? "Copied" : "Copy"}
      </button>
      — this card updates when you come back.
    </p>
  );
}

function ExternalGlyph() {
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
      <path
        d="M4.5 2.5h-2v7h7v-2M7 2.5h2.5V5M9.5 2.5 5.5 6.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
