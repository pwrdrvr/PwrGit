import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  changeRequestNoun,
  FORGE_HOST_LABEL_MAX,
  forgeAllHostsOff,
  forgeInstall,
  forgeProduct,
  forgeSignInCommand,
  forgeSignInMethods,
  type ForgeCapabilities,
  type ForgeHostConfig,
  type ForgeHostRow,
  type ForgeKind,
  type ForgeStatus
} from "@pwrgit/shared";
import {
  SettingsField,
  SettingsSection,
  settingsChipClass,
  type SettingsChipTone
} from "./SettingsLayout";
import { SettingsSwitch } from "./SettingsSwitch";
import { ForgeSelfHostedDoor, ForgeSignedInLine, ForgeSignInDoor, ForgeTerminalLine } from "./ForgeSignIn";
import { copyText } from "../../lib/copyText";
import { currentPlatform } from "../../lib/platform";
import { dispatch } from "../../lib/pwrgit";

/** What each capability buys the user, in their words rather than the API's. */
const CAPABILITY_LABELS: Record<keyof ForgeCapabilities, string> = {
  batchedBranchLookup: "Branch status in bulk",
  batchedCommitAssociation: "Commit links in bulk",
  changeSizeAndTimeline: "Diff size and timeline",
  forkDefaultBranchOnly: "Fork just the default branch",
  commitAuthorIdentity: "Commit author avatars",
  commitSignatures: "Verified commit signatures",
  addToMergeQueue: "Add to merge queue"
};

/**
 * The states a product can be in, in the order they must be checked.
 *
 * `off` is the one that had to exist: a forge whose every host the user
 * switched off is neither connected nor signed out, and reporting it as either
 * sends them somewhere that cannot fix it — to a terminal to sign in to
 * something they are already signed in to, or nowhere at all while the summary
 * claims an ability the transport has given up.
 *
 * `unknown` is the probe not having answered yet. It is not a state the forge
 * is in, which is why it paints no chip rather than a neutral one.
 */
export type ForgeProductState =
  | "unknown"
  | "missing"
  | "connected"
  | "off"
  | "signedOut";

/** Exported for Setup › Forges, whose chips must say the same words. */
export const STATE_LABELS: Record<Exclude<ForgeProductState, "unknown">, string> = {
  missing: "Not installed",
  connected: "Connected",
  off: "Off",
  signedOut: "Signed out"
};

/**
 * One tone per state.
 *
 * `off` is neutral, not a warning: a host the user switched off is a working
 * configuration, and painting it amber would be the app second-guessing a
 * choice somebody made deliberately, next to the switch they made it with.
 *
 * Keyed on the state rather than re-read from `loggedIn`, so the chip's colour
 * and its label can never describe different states — reading `loggedIn` here
 * put an `installed: false` forge in a green pill labelled "Not installed".
 */
const STATE_TONES: Record<
  Exclude<ForgeProductState, "unknown">,
  SettingsChipTone
> = {
  missing: "warn",
  connected: "ok",
  off: "default",
  signedOut: "warn"
};

/** The tones the Settings nav paints a product's dot in. */
export type ForgeNavDot = "ok" | "off" | "warn" | "bad";

/**
 * How the Settings nav renders each state, beside the labels and tones the card
 * uses — so a sixth state cannot be given a chip here and forgotten there.
 *
 * The words are shorter than `STATE_LABELS` because the sub-row is 208px of
 * nav, not a 760px card: "Not installed" does not fit beside a product name.
 * They are also the *remedy* where there is one — "sign in" is what the reader
 * has to go and do, which is more use in a nav than "signed out".
 *
 * `connected` carries no word on purpose. Every state that needs attention says
 * so in text, because the dot is `aria-hidden` and colour must never be the
 * only channel; the one state that needs nothing is the one that can be quiet.
 *
 * `bad` is deliberately not `off`: "you switched this off" and "this is broken"
 * are exactly the two conditions these rows exist to tell apart at a glance.
 */
export const FORGE_STATE_NAV: Record<
  Exclude<ForgeProductState, "unknown">,
  { dot: ForgeNavDot; chip?: string }
> = {
  connected: { dot: "ok" },
  off: { dot: "off", chip: "off" },
  missing: { dot: "bad", chip: "missing" },
  signedOut: { dot: "warn", chip: "sign in" }
};

/**
 * One product's state as a sentence, for the pane's live region — and for the
 * accessible name of the nav row that reports the same thing in a dot.
 *
 * Overloaded rather than always `string | null`, so a caller that has already
 * ruled `unknown` out does not have to re-test for a `null` this cannot return
 * — the nav read as though it had two ways of knowing nothing.
 */
export function forgeStateSentence(
  kind: ForgeKind,
  state: Exclude<ForgeProductState, "unknown">
): string;
export function forgeStateSentence(
  kind: ForgeKind,
  state: ForgeProductState
): string | null;
export function forgeStateSentence(
  kind: ForgeKind,
  state: ForgeProductState
): string | null {
  if (state === "unknown") return null;
  return `${forgeProduct(kind).label}: ${STATE_LABELS[state]}`;
}

export function forgeProductState(
  status: ForgeStatus | undefined
): ForgeProductState {
  if (status === undefined) return "unknown";
  if (!status.installed) return "missing";
  // `loggedIn` stays authoritative — main already derived it from the enabled
  // hosts, and re-deriving it here is how the two drift apart.
  if (status.loggedIn) return "connected";
  if (forgeAllHostsOff(status)) return "off";
  return "signedOut";
}

/**
 * One product's section of Settings → Forges: its hosts, its way in, and the
 * two questions only a product can answer.
 *
 * The section is what carries the product, so nothing inside it repeats the
 * name: a row's sub-line says "signed in as octo-dev", not
 * "GitHub · signed in as octo-dev". That prefix existed because the list used
 * to interleave both products, sorted by hostname, directly above a card that
 * separated them.
 *
 * Capabilities live here rather than on a host row for the reason
 * `forge/AGENTS.md` gives: per host they would repeat the same sentence once
 * per instance, and a product whose CLI is missing has no host rows at all to
 * carry them. A per-product section is the home that objection asks for — it
 * exists whether or not the product has a single host.
 */
export function ForgeProductSection(props: {
  kind: ForgeKind;
  /** This product's rows, already filtered. `undefined` until the list loads. */
  hosts: ForgeHostRow[] | undefined;
  /** This product's probe. `undefined` until it answers. */
  status: ForgeStatus | undefined;
  /** A write is in flight, or the pane is saving. Controls are refused, not
   *  disabled — see the switch below. */
  blocked: boolean;
  /** The host list has not loaded yet, so Add is genuinely unavailable. */
  loading: boolean;
  copied: string | undefined;
  /**
   * Every host's resolved short name, keyed by hostname — the placeholder each
   * name field states as its default.
   *
   * Resolved by the pane across BOTH products, never per section: a derived
   * name that collides is abandoned for the full hostname, and two hosts can
   * collide across products (`github.acme.example` and `gitlab.acme.example`
   * both derive "acme"). A section that resolved only its own rows would
   * promise a short name the sidebar will not use.
   */
  names: ReadonlyMap<string, string>;
  rowError: { host: string; message: string } | undefined;
  onWrite: (row: ForgeHostRow, value: ForgeHostConfig | null) => void;
  onCopy: (row: ForgeHostRow) => void;
  /** Every product's hostnames, for the add field's duplicate check. */
  listed: readonly string[];
  /** Adds a host of this product; resolves to an error message, or null. */
  onAdd: (host: string) => Promise<string | null>;
  /** A sign-in from one of this card's doors finished: re-read the hosts. */
  onSignedIn: () => void;
}) {
  const { kind, hosts, status } = props;
  const state = forgeProductState(status);
  const { label, cli, saasHost, signIn, accountChoice } = forgeProduct(kind);
  const rows = hosts ?? [];
  const signedIn = new Set(readableHosts(status));
  const probed = state !== "unknown" && state !== "missing";
  // Indexed once, not searched per row: a `gh` signed in to dozens of
  // Enterprise hosts would otherwise scan the list once per row per render.
  const answeredByHost = new Map((status?.hosts ?? []).map((entry) => [entry.host, entry]));
  const rowsWithStatus = rows.map((row) => {
    const connected = signedIn.has(row.host);
    // Enumeration can omit a host that the CLI can authenticate to.
    const needsSignIn = row.origin === "config" && row.enabled &&
      state !== "missing" && !connected;
    // A door wherever the probe has answered "not signed in" FOR THIS HOST —
    // a CLI-reported host whose token expired needs one as much as a
    // hand-added host does. Never on the product's answer alone: rows and
    // status are separate reads, and a row that landed first would show a
    // sign-in button under "signed in as …".
    const answered = answeredByHost.get(row.host);
    // Never where an environment token is the credential: the CLI's own
    // sign-in would store a token PwrGit's reads then ignore in favour of the
    // env one, and fail for a reason the door could not name.
    const offersSignIn =
      probed && row.enabled && row.tokenEnv === undefined &&
      answered !== undefined && answered.enabled && !answered.loggedIn;
    // A second way in on a host that already works: another account where the
    // CLI keeps several (gh), someone else in place of the one there (glab,
    // cafe). Not over an environment token, for the reason above.
    const offersAddAccount =
      probed && row.enabled && row.tokenEnv === undefined && connected && !offersSignIn;
    return { row, connected, needsSignIn, offersSignIn, offersAddAccount };
  });
  /**
   * The hosted service's own row, when nothing else gives it one.
   *
   * The one thing nearly everyone opening a signed-out card came to do, and it
   * used to have no control at all (Forge Sign-In - UX Review, 1a). Shown
   * whenever the hosted service is not readable and has no row of its own —
   * also beside a connected Enterprise host, since signing in there says
   * nothing about github.com.
   */
  const saasDoor =
    props.hosts !== undefined &&
    probed &&
    state !== "off" &&
    !rows.some((row) => row.host === saasHost) &&
    // Signed in through the CLI's default host, or switched off by an env
    // allowlist: either way there is nothing to sign in to here.
    !(status?.assumedHost?.host === saasHost && (status.assumedHost.loggedIn || !status.assumedHost.enabled));
  const [terminalCopied, setTerminalCopied] = useState(false);
  /** The last sign-in a door here finished. Held by the card, not the door:
   *  the host re-read that follows usually replaces the door with a row. */
  const [justSignedIn, setJustSignedIn] = useState<JustSignedIn | null>(null);
  /** The signed-in host whose "another account" door is open, if any, with
   *  what it read as when it opened — so the outcome can offer the way back. */
  const [addingTo, setAddingTo] = useState<{ host: string; previous?: string; pinned: boolean } | null>(null);
  useEffect(() => {
    // An added account's outcome stays until dismissed: it may carry the one
    // click back to the previous account, or say no account was added. A
    // timed action is one a slow reader never gets (WCAG 2.2.1).
    if (justSignedIn === null || justSignedIn.added === true) return;
    const timer = window.setTimeout(() => setJustSignedIn(null), 8000);
    return () => window.clearTimeout(timer);
  }, [justSignedIn]);
  const signedInHere = (host: string, account: string | undefined): void => {
    setJustSignedIn({ host, account });
    props.onSignedIn();
  };
  const accountAddedHere = (host: string, account: string | undefined): void => {
    const opened = addingTo?.host === host ? addingTo : null;
    setAddingTo(null);
    setJustSignedIn({
      host,
      account,
      added: true,
      ...(opened?.previous === undefined ? {} : { previous: opened.previous }),
      pinned: opened?.pinned ?? false
    });
    props.onSignedIn();
  };
  useEffect(() => {
    if (!terminalCopied) return;
    const timer = window.setTimeout(() => setTerminalCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [terminalCopied]);
  // The account select per host, so "Use active account" can hand focus to
  // the control that now shows the choice it just made.
  const [accountSelects] = useState(() => ({
    current: new Map<string, HTMLSelectElement>()
  }));

  /**
   * The hosted service's sign-in row. It leads a signed-out card — it is what
   * nearly everyone came to do — but beside hosts that already work (an
   * Enterprise-only or self-managed-only setup) it is an optional extra, so
   * it sits below the rows and loses the primary button. GitHub's card and
   * GitLab's behave the same; this is one component.
   */
  // Other hosts already work, so this is an optional extra. Keyed on OTHER
  // hosts, so finishing the hosted service's own sign-in never restyles the
  // row under the reader.
  const connectedElsewhere = [...signedIn].some((host) => host !== saasHost);
  const saasDoorField = (
    <SettingsField
      label={saasHost}
      sub={signIn.saasSub}
      control={
        <ForgeSignInDoor
          kind={kind}
          host={saasHost}
          quiet={connectedElsewhere}
          onDone={signedInHere}
          idleHelp={
            <>
              <code>{cli}</code> keeps the credential in your keychain.
              PwrGit never sees a password and stores no token.
            </>
          }
        />
      }
    />
  );

  return (
    <SettingsSection
      // Stable across every state, so a fold survives a probe landing.
      sectionId={kind}
      title={label}
      eyebrow="Integrations"
      description={describeProduct(kind, status, rows, state)}
      // Spread rather than passed as undefined: `exactOptionalPropertyTypes`
      // distinguishes "absent" from "present and undefined", and an unprobed
      // product has no chip at all rather than an empty one.
      {...(state === "unknown"
        ? {}
        : {
            // No `role="status"` / `aria-live` here: this lands inside the
            // disclosure header's `role="button"`, whose children ARIA treats
            // as presentational, so a live region nested in it never fires.
            // The section wires the chip in as the header's description, and
            // the pane announces the CHANGE from its own live region below.
            chip: (
              <span aria-label={`${label}: ${STATE_LABELS[state]}`}>
                {STATE_LABELS[state]}
              </span>
            ),
            chipKind: STATE_TONES[state]
          })}
    >
      {justSignedIn === null ? null : justSignedIn.added === true ? (
        <ForgeAccountAddedLine
          cli={cli}
          accountChoice={accountChoice}
          outcome={justSignedIn}
          blocked={props.blocked}
          onDismiss={() => setJustSignedIn(null)}
          onKeepPrevious={(previous) => {
            const row = rows.find((entry) => entry.host === justSignedIn.host);
            if (row === undefined || props.blocked) return;
            props.onWrite(row, { account: previous });
            setJustSignedIn(null);
          }}
        />
      ) : (
        <ForgeSignedInLine host={justSignedIn.host} account={justSignedIn.account} card />
      )}
      {props.hosts === undefined ? (
        <SettingsField
          label="Checking…"
          control={<span className={settingsChipClass()}>Reading</span>}
        />
      ) : rows.length === 0 && !saasDoor ? (
        <p className="settings-empty">{emptyNote(kind, state)}</p>
      ) : (
        rowsWithStatus.map(({ row, connected, needsSignIn, offersSignIn, offersAddAccount }) => (
          <SettingsField
            key={row.host}
            label={row.host}
            sub={describeRow(row, connected)}
            control={
              <div className="settings-field__actions">
                <ForgeHostNameField
                  row={row}
                  blocked={props.blocked}
                  derived={props.names.get(row.host) ?? row.host}
                  onCommit={(label) => props.onWrite(row, { label })}
                />
                {offersAccountChoice(row) ? (
                  <ForgeHostAccountField
                    row={row}
                    productLabel={label}
                    blocked={props.blocked}
                    selectRef={(element) => {
                      if (element === null) accountSelects.current.delete(row.host);
                      else accountSelects.current.set(row.host, element);
                    }}
                    onChoose={(account) => props.onWrite(row, { account })}
                  />
                ) : null}
                <SettingsSwitch
                  checked={row.enabled}
                  // In-flight is aria-disabled, never disabled: Chromium
                  // blurs a disabled element, throwing keyboard focus to
                  // <body> for the length of the operation. The handler is
                  // guarded instead.
                  busy={props.blocked}
                  label={`Read ${label} status from ${row.host}`}
                  onChange={(next) => {
                    if (props.blocked) return;
                    // Always write the value the user asked for. An earlier
                    // version cleared the entry instead, on the theory that
                    // clearing returns the host to its derived default — but
                    // the derived default can BE the value they are trying to
                    // leave, in which case the switch silently snapped back and
                    // the host could not be turned off at all.
                    props.onWrite(row, { enabled: next });
                  }}
                />
              </div>
            }
            error={
              props.rowError?.host === row.host
                ? props.rowError.message
                : undefined
            }
            help={
              <>
                {offersSignIn ? (
                  <ForgeSignInDoor kind={row.kind} host={row.host} onDone={signedInHere} />
                ) : null}
                {needsSignIn ? (
                  <span>
                    Or run <code>{signInCommand(row)}</code> in a terminal.
                  </span>
                ) : null}
                {/* An env-pinned or switched-off row still needs its
                    explanation, signed in or not; `sourceNote` used to be
                    unreachable for every config row, so the switch that
                    cannot move said nothing about why. */}
                {sourceNote(row) === null ? null : <span>{sourceNote(row)}</span>}
                <ForgeHostAccountNote
                  row={row}
                  copied={props.copied === row.host}
                  blocked={props.blocked}
                  onUseActive={() => {
                    if (props.blocked) return;
                    props.onWrite(row, { account: "" });
                    // The button goes once the write lands; the select is
                    // where the choice now reads.
                    accountSelects.current.get(row.host)?.focus();
                  }}
                  onCopy={() => props.onCopy(row)}
                />
                {offersAddAccount && addingTo?.host === row.host ? (
                  <>
                    {accountChoice ? null : (
                      <span className="forge-door__help">
                        Replaces {row.account ?? "the account signed in here"} on {row.host}:{" "}
                        <code>{row.cli}</code> keeps one account per host.
                      </span>
                    )}
                    <ForgeSignInDoor
                      kind={row.kind}
                      host={row.host}
                      mode="addAccount"
                      backLabel="Cancel"
                      startWithToken={!forgeSignInMethods(row.kind, row.host).browser}
                      onBack={() => setAddingTo(null)}
                      onDone={accountAddedHere}
                      // The code signs in whoever approves it, and the browser
                      // is usually still signed in as the account already
                      // here — approving there just adds it again.
                      idleHelp={
                        <>
                          Approve it in a browser signed in to {row.host} as the other
                          account. A private window keeps your current session out of
                          the way.
                        </>
                      }
                    />
                  </>
                ) : null}
                {needsSignIn || row.kindSource === "config" || (offersAddAccount && addingTo?.host !== row.host) ? (
                  <span className="settings-field__actions">
                    {needsSignIn ? (
                      <button
                        className="settings-inline-button"
                        type="button"
                        onClick={() => props.onCopy(row)}
                      >
                        {props.copied === row.host ? "Copied" : "Copy command"}
                      </button>
                    ) : null}
                    {offersAddAccount && addingTo?.host !== row.host ? (
                      <button
                        aria-label={`${signIn.anotherAccount} on ${row.host}`}
                        className="settings-inline-button"
                        type="button"
                        onClick={() =>
                          setAddingTo({
                            host: row.host,
                            ...(row.account === undefined ? {} : { previous: row.account }),
                            pinned: row.chosenAccount !== undefined
                          })
                        }
                      >
                        {signIn.anotherAccount}
                      </button>
                    ) : null}
                    {row.kindSource === "config" ? (
                      /* "Remove host", not "Remove": it sits beside a command
                         the button above copies, and bare "Remove" reads as if
                         it might take the command or the account instead. The
                         label names the host so several rows are
                         distinguishable, and keeps the visible text as its
                         prefix (SC 2.5.3). */
                      <button
                        aria-disabled={props.blocked}
                        aria-label={`Remove host ${row.host}`}
                        className="settings-inline-button"
                        type="button"
                        onClick={() => {
                          if (props.blocked) return;
                          // `null` clears the entry, and for a hand-added host
                          // the stored kind is the only thing naming its
                          // product — so the row goes rather than lingering as
                          // an unknown forge. Safe to offer without
                          // confirmation only because `kindSource` proves there
                          // is a chosen product to withdraw.
                          props.onWrite(row, null);
                        }}
                      >
                        Remove host
                      </button>
                    ) : null}
                  </span>
                ) : null}
              </>
            }
          />
        ))
      )}
      {rows.length === 0 ? null : (
        <p className="settings-hosts-note" id={shortNameHelpId(kind)}>
          Short name: what repository rows show instead of the hostname.
        </p>
      )}
      {/* One slot, always: moving the row when the card turns Connected
          remounted the door mid-sign-in — main pushes the new status before
          the attempt's "done" — and the outcome was lost. With no rows (a
          signed-out card) this slot is the top of the card anyway. */}
      {saasDoor ? saasDoorField : null}
      {/* A missing CLI is the one state where adding a host helps with nothing:
          there is no binary to sign in with, and the remedy below says so. */}
      {state === "missing" ? null : (
        <SettingsField
          label={signIn.selfHostedLabel}
          sub={signIn.selfHostedSub}
          control={
            <ForgeSelfHostedDoor
              kind={kind}
              listed={props.listed}
              // Genuinely unavailable, not in-flight: until the list has loaded
              // the field cannot tell a new host from one already present, and
              // an add that lands on an existing host rewrites its product —
              // routing that instance at the wrong CLI.
              unavailable={props.loading}
              signedIn={[...signedIn]}
              saasDoorAbove={saasDoor}
              onAdd={props.onAdd}
              onSignedIn={signedInHere}
            />
          }
        />
      )}
      {/* Signed out: the doors above are the remedy, and the terminal is
          the quiet last line rather than a "What to do" row that sent every
          reader there first. */}
      {state === "signedOut" && status !== undefined ? (
        <ForgeTerminalLine
          command={signInCommandFor(status)}
          copied={terminalCopied}
          onCopy={() => {
            void copyText(signInCommandFor(status))
              .then(() => setTerminalCopied(true))
              .catch(() => {});
          }}
        />
      ) : null}
      {state === "unknown" || state === "signedOut" || status === undefined ? null : (
        <SettingsField
          label={blocks(state) ? "What to do" : "Available in PwrGit"}
          control={
            <div className="settings-field__help">
              {/* One sentence, one child. `.settings-field__help` is a flex
                  column, so bare inline content around a <code> becomes three
                  anonymous flex items and the command lands on a line of its
                  own — which is how "Install the GitLab CLI (glab) to see
                  status here." was reading as three stacked fragments. */}
              {blocks(state) ? <p>{remedy(status, state)}</p> : capabilities(status)}
            </div>
          }
        />
      )}
    </SettingsSection>
  );
}

/**
 * What this host is called in a chip, when its own name is too long to draw.
 *
 * A text field rather than a dialog because the answer is one word and the
 * reason to change it is visible right here — the placeholder is exactly what
 * the sidebar will print if this is left empty, so the field states the
 * default instead of describing it.
 *
 * Committed on blur and on Enter, never per keystroke: every write re-reads
 * the whole host list, and doing that on each character would fight the
 * cursor. Escape restores what is stored, which is the only way back from a
 * half-typed name without guessing at it.
 */
function ForgeHostNameField(props: {
  row: ForgeHostRow;
  blocked: boolean;
  /** The name in force while this field is empty. */
  derived: string;
  onCommit: (label: string) => void;
}) {
  const stored = props.row.label ?? "";
  const [value, setValue] = useState(stored);
  // Rows are replaced wholesale by every re-read, so a name written in another
  // window — or the sanitized form of the one just sent — has to land in the
  // field. Keyed on the stored value, not on mount: re-seeding unconditionally
  // would clear what is being typed on every unrelated refresh.
  const lastStored = useRef(stored);
  if (lastStored.current !== stored) {
    lastStored.current = stored;
    setValue(stored);
  }
  const commit = (): void => {
    if (props.blocked) return;
    if (value.trim() === stored.trim()) return;
    props.onCommit(value);
  };
  return (
    // Visibly labelled, not placeholder-labelled: the placeholder here holds
    // the DEFAULT name, so a box with no label beside a switch reads as a box
    // that already has a value in it. The accessible name names the host as
    // well, because several identical "Short name" fields are one list apart —
    // and it keeps the visible words as a substring (SC 2.5.3). What a short
    // name is for is said once per section (`shortNameHelpId`).
    <label className="settings-inline-field">
      <span className="settings-inline-field__label">Short name</span>
      <input
        aria-label={`Short name for ${props.row.host}`}
        aria-describedby={shortNameHelpId(props.row.kind)}
        autoComplete="off"
        className="settings-input settings-input--short"
        maxLength={FORGE_HOST_LABEL_MAX}
        placeholder={props.derived}
        spellCheck={false}
        // In-flight is aria-disabled, never disabled: Chromium blurs a disabled
        // element, and blurring the field being typed in is what commits it.
        aria-disabled={props.blocked}
        value={value}
        onBlur={commit}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            setValue(stored);
          }
        }}
      />
    </label>
  );
}

/** What the card says about the sign-in a door here just finished. */
type JustSignedIn = {
  host: string;
  account: string | undefined;
  /** An `addAccount` sign-in on a host that already worked. */
  added?: boolean;
  /** The account the host read as before it. */
  previous?: string;
  /** The host was pinned to an account, so its reads did not move. */
  pinned?: boolean;
};

/**
 * The outcome of adding an account on a host `gh` already held.
 *
 * `gh` makes the account it just signed in the active one. A host that follows
 * the active account therefore now reads as the new one — which may not be
 * what the reader wanted from "another account", so the way back is one click
 * here rather than a hunt through the select. A pinned host's reads did not
 * move, and the line says so.
 */
function ForgeAccountAddedLine(props: {
  cli: string;
  accountChoice: boolean;
  outcome: JustSignedIn;
  blocked: boolean;
  onKeepPrevious: (previous: string) => void;
  onDismiss: () => void;
}) {
  const { host, account, previous, pinned } = props.outcome;
  // The browser approved as the account already there: the CLI re-signed it,
  // and nothing was added. Say so rather than report a success.
  const same = account !== undefined && account === previous;
  const moved =
    props.accountChoice && pinned !== true && previous !== undefined && account !== undefined && !same;
  const sentence = same
    ? `${host} is still signed in as ${account}: the browser approved as that same account. To add another, open the code in a private window and sign in to ${host} as the other account there.`
    : `${account === undefined ? `Signed in another account on ${host}.` : `Signed in ${account} on ${host}.`}${
        !props.accountChoice
          ? ""
          : pinned === true && previous !== undefined
            ? ` PwrGit still reads ${host} as ${previous}; choose the account below to change it.`
            : moved
              ? ` ${props.cli} made it the active account, so PwrGit now reads ${host} as ${account}.`
              : ""
      }`;
  return (
    <div
      className={`forge-door__done forge-door__done--card forge-door__added${same ? " forge-door__added--same" : ""}`}
      role="status"
    >
      {same ? null : (
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2.5 6.5l2.2 2.2 4.8-5" />
        </svg>
      )}
      <span>{sentence}</span>
      {moved ? (
        <button
          aria-disabled={props.blocked}
          className="settings-inline-button"
          type="button"
          onClick={() => props.onKeepPrevious(previous)}
        >
          Keep reading as {previous}
        </button>
      ) : null}
      <button className="settings-inline-button" type="button" onClick={props.onDismiss}>
        Dismiss
      </button>
    </div>
  );
}

/** The one sentence every host's short-name field is described by. */
function shortNameHelpId(kind: ForgeKind): string {
  return `forge-short-name-help-${kind}`;
}

/**
 * Whether a host's row offers an account choice.
 *
 * Only where there is one, the rule `AiFeaturesSettings` uses for a provider
 * with a single option: a product whose CLI can read as a named account
 * (`accountChoice`), no environment token in charge, and either two accounts
 * to choose between or a choice already made — a pinned account that has
 * since signed out still needs a control to move off it.
 */
function offersAccountChoice(row: ForgeHostRow): boolean {
  if (!forgeProduct(row.kind).accountChoice || row.tokenEnv !== undefined) {
    return false;
  }
  return (row.accounts?.length ?? 0) >= 2 || row.chosenAccount !== undefined;
}

/** The account the CLI itself has active here, when it reports one. */
function activeAccount(row: ForgeHostRow): string | undefined {
  return row.accounts?.find((entry) => entry.active)?.login;
}

/** A pinned account the CLI no longer holds. Nothing is read from the host
 *  until it signs in again or another is chosen — `account` is absent then,
 *  because main refuses to fall back. */
function chosenAccountSignedOut(row: ForgeHostRow): boolean {
  return (
    row.chosenAccount !== undefined &&
    row.tokenEnv === undefined &&
    row.account === undefined
  );
}

function accountWarningId(row: ForgeHostRow): string {
  return `forge-account-warning-${row.host}`;
}

/**
 * Which account a host is read as.
 *
 * A native select: the choices are a handful of logins, and a native control
 * gets arrow keys, type-ahead and the platform's own announcement for free.
 * "Active gh account (…)" is its own choice, the first one, and saves no
 * account — it follows `gh auth switch`. Picking a login, even the one that is
 * active today, pins it.
 *
 * A choice writes at once, like the switch beside it, and focus stays here.
 * In flight it is aria-disabled, never disabled, for the reason the switch
 * gives: Chromium blurs a disabled element. A switched-off host DOES disable
 * it — nothing is read there, and the select stays visible so the choice is
 * kept rather than looking forgotten.
 */
function ForgeHostAccountField(props: {
  row: ForgeHostRow;
  productLabel: string;
  blocked: boolean;
  selectRef: (element: HTMLSelectElement | null) => void;
  onChoose: (account: string) => void;
}) {
  const { row } = props;
  const accounts = row.accounts ?? [];
  const active = activeAccount(row);
  const chosen = row.chosenAccount;
  const stale = chosen !== undefined && !accounts.some((entry) => entry.login === chosen);
  return (
    <label className="settings-inline-field">
      <span className="settings-inline-field__label">Account</span>
      <select
        ref={props.selectRef}
        aria-label={`${props.productLabel} account for ${row.host}`}
        aria-disabled={props.blocked}
        {...(chosenAccountSignedOut(row) && row.enabled
          ? { "aria-describedby": accountWarningId(row) }
          : {})}
        className="settings-select"
        disabled={!row.enabled}
        value={chosen ?? ""}
        onChange={(event) => {
          if (props.blocked) return;
          props.onChoose(event.target.value);
        }}
      >
        <option value="">
          {active === undefined
            ? `Active ${row.cli} account`
            : `Active ${row.cli} account (${active})`}
        </option>
        {accounts.map((entry) => (
          <option key={entry.login} value={entry.login}>
            {entry.login}
          </option>
        ))}
        {stale ? <option value={chosen}>{`${chosen} (not signed in)`}</option> : null}
      </select>
    </label>
  );
}

/**
 * What the account choice means for this host, in the row's help.
 *
 * A signed-out pinned account is a warning line, not an alert: it describes a
 * saved state, not something that just happened, and the select names it as
 * its description so it is heard where the fix is made.
 */
function ForgeHostAccountNote(props: {
  row: ForgeHostRow;
  copied: boolean;
  blocked: boolean;
  onUseActive: () => void;
  onCopy: () => void;
}) {
  const { row } = props;
  if (!forgeProduct(row.kind).accountChoice) return null;
  if (row.tokenEnv !== undefined) {
    return (
      <span>
        Token from <code>{row.tokenEnv}</code>. The account choice does not
        apply.
      </span>
    );
  }
  // Off reads nothing, with any account; the select keeps the choice for
  // when the host comes back on, and the switch's own note says why.
  if (!row.enabled) return null;
  const chosen = row.chosenAccount;
  if (chosen === undefined) return null;
  if (!chosenAccountSignedOut(row)) {
    return (
      <span>
        Uses {chosen}, whichever <code>{row.cli}</code> account is active.
      </span>
    );
  }
  const active = activeAccount(row);
  return (
    <>
      <span className="settings-field__warning" id={accountWarningId(row)}>
        {chosen} is not signed in to <code>{row.cli}</code> here. PwrGit reads
        nothing from this host until {chosen} signs in again or you choose
        another account.
      </span>
      <span className="settings-field__actions">
        {active === undefined ? null : (
          <button
            aria-disabled={props.blocked}
            aria-label={`Use the active ${row.cli} account for ${row.host}`}
            className="settings-inline-button"
            type="button"
            onClick={props.onUseActive}
          >
            Use active account ({active})
          </button>
        )}
        <button
          className="settings-inline-button"
          type="button"
          onClick={props.onCopy}
        >
          {props.copied ? "Copied" : "Copy sign-in command"}
        </button>
      </span>
    </>
  );
}

/** The per-host sign-in command. Exported because the row RENDERS it and the
 *  pane's Copy button puts it on the clipboard — two places that must never
 *  print different commands. */
export function signInCommand(row: ForgeHostRow): string {
  return forgeSignInCommand(row.kind, row.host);
}

/**
 * The row's own sub-line. The product is the section's to say, so this only
 * carries what differs between two hosts of the same product.
 *
 * "added by you" is NOT conditional on the account being absent, which was a
 * bug on the way here: `kindSource` flips nothing when a CLI later signs in to
 * a hand-added host, so hiding the note behind "no account" would take away the
 * only thing on the row explaining why it, alone, can be removed.
 */
function describeRow(row: ForgeHostRow, connected: boolean): string {
  const parts: string[] = [];
  const several = forgeProduct(row.kind).accountChoice && (row.accounts?.length ?? 0) > 1;
  if (several) {
    // "reads as", not "signed in as", once there is more than one account:
    // the row must never name one account while PwrGit reads with another.
    // A pinned account that has signed out reads as nobody, so only the
    // count is said.
    if (row.account !== undefined) parts.push(`reads as ${row.account}`);
    parts.push(`${row.accounts?.length ?? 0} accounts`);
  } else if (row.account !== undefined) {
    parts.push(`signed in as ${row.account}`);
  }
  if (row.kindSource === "config") parts.push("added by you");
  if (parts.length === 0 && row.origin === "cli") parts.push(`reported by ${row.cli}`);
  if (parts.length === 0 && connected) parts.push(`connected through ${row.cli}`);
  return parts.join(" · ");
}

/**
 * The switch's note, only where the switch alone does not say enough: a value
 * an environment variable pins, or off. On needs no sentence, default or
 * chosen; the token's scopes are the one thing worth adding there.
 *
 * The "off" sentence names the one thing off does NOT stop — the CLI sign-in
 * check that discovered the host in the first place. Claiming a clean "runs no
 * command" is the same lie as an "off" that still shells out, and this is the
 * only line the user reads before deciding whether the switch means anything.
 */
function sourceNote(row: ForgeHostRow): string | null {
  if (row.enabledSource === "env") {
    return "Set by an environment variable; the switch cannot change it.";
  }
  if (!row.enabled) {
    return "Off. PwrGit doesn't read from, clone from or fork on this host. Only the sign-in check that lists it here still runs.";
  }
  // On needs no sentence: the switch says it. The token's scopes are the one
  // thing worth adding, and only a signed-in host has any.
  return row.scopes === undefined ? null : `Scopes: ${row.scopes.join(", ")}`;
}

/**
 * The section's one-line summary — and the only thing visible when it is
 * folded, which is why it carries the host tally rather than leaving it to a
 * chip that has a state to report instead.
 */
function describeProduct(
  kind: ForgeKind,
  status: ForgeStatus | undefined,
  rows: readonly ForgeHostRow[],
  state: ForgeProductState
): ReactNode {
  const noun = `${changeRequestNoun(kind)}s`;
  const { label, cli } = forgeProduct(kind);
  if (state === "unknown") {
    return (
      <>
        {label} {noun}, read through <code>{cli}</code>.
      </>
    );
  }
  // A missing CLI reports no hosts at all — and saying "no host is signed in"
  // beside a "Not installed" chip blames the login for a missing binary, which
  // the remedy correctly does not.
  if (state === "missing") {
    return (
      <>
        {label} {noun} need the <code>{cli}</code> CLI.
      </>
    );
  }
  if (state === "off") return `Every ${label} host is switched off.`;

  const readable = readableHosts(status);
  const tally = hostTally(rows);
  if (readable.length > 0) {
    return (
      <>
        Reading {noun} from {hostsPhrase(readable)} through <code>{cli}</code>.
        {tally}
      </>
    );
  }
  if (state === "connected") {
    // Connected through the CLI's own default host, which has no row here and
    // so is not named. Claiming "no host is signed in" beside a "Connected"
    // chip would be the two halves of this header contradicting each other.
    return (
      <>
        Reading {noun} through the <code>{cli}</code> CLI’s default host.
      </>
    );
  }
  return `Sign in to read ${noun}.${tally}`;
}

/** Only said when it is not already obvious from the rows — with every host on,
 *  the switches say it better than a count does. */
function hostTally(rows: readonly ForgeHostRow[]): string {
  const on = rows.filter((row) => row.enabled).length;
  if (rows.length === 0 || on === rows.length) return "";
  return ` ${on} of ${rows.length} hosts on.`;
}

/** Name a few hosts, then count the rest — a header is a sentence, and `gh` can
 *  be signed in to a dozen Enterprise instances. Mirrors the cap
 *  `ownersPhrase` applies to the fork dialog's owner list. */
function hostsPhrase(hosts: string[]): string {
  if (hosts.length <= 3) return hosts.join(", ");
  return `${hosts.slice(0, 3).join(", ")} and ${hosts.length - 3} more`;
}

/** Enabled hosts that answered with a credential — what "Connected" is made of,
 *  and the only hosts this section may claim anything about. */
function readableHosts(status: ForgeStatus | undefined): string[] {
  return (status?.hosts ?? [])
    .filter((host) => host.enabled && host.loggedIn)
    .map((host) => host.host);
}

/** Hosts the user could sign in to: allowed by the switch, no credential yet. */
function awaitingSignIn(status: ForgeStatus): string[] {
  return status.hosts
    .filter((host) => host.enabled && !host.loggedIn)
    .map((host) => host.host);
}

/** The body a product with no rows of its own still owes the reader. */
function emptyNote(kind: ForgeKind, state: ForgeProductState): ReactNode {
  const { label, cli } = forgeProduct(kind);
  if (state === "missing") {
    return (
      <>
        The <code>{cli}</code> CLI is not installed, so no {label} host can be
        listed.
      </>
    );
  }
  if (state === "connected") {
    return (
      <>
        <code>{cli}</code> is signed in to its own default host, which has no
        switch of its own.
      </>
    );
  }
  return (
    <>
      <code>{cli}</code> is not signed in to a {label} host yet.
    </>
  );
}

/** Whether this product can be read at all. A blocked one owes the user a
 *  remedy; a working one lists what it is able to report. */
function blocks(state: ForgeProductState): boolean {
  return state === "missing" || state === "off" || state === "signedOut";
}

/**
 * Render a product's install `note` the way the hand-written branches beside it
 * render theirs: commands in a `<code>`.
 *
 * The registry is plain data shared with the main process, so it marks its
 * commands the only way a string can — backticks. Rendered as text those reach
 * the user literally, which is how `` `bun i -g @gitcafe/cli` `` was showing up
 * with its quotes in Settings → Forges.
 */
export function codeSpans(text: string): ReactNode {
  const parts = text.split("`");
  // An odd count means an unclosed backtick, which would otherwise render the
  // whole rest of the sentence as the command to run — prose the reader would
  // paste into a shell. Print it verbatim instead.
  if (parts.length % 2 === 0) return text;
  return parts.map((part, index) =>
    index % 2 === 0 ? part : <code key={index}>{part}</code>
  );
}

/**
 * A blocked product gets the exact thing that unblocks it — install the CLI,
 * sign in, or turn a host back on. Only called when `blocks` says so.
 */
function remedy(status: ForgeStatus, state: ForgeProductState): ReactNode {
  const label = forgeProduct(status.kind).label;
  const noun = changeRequestNoun(status.kind);
  if (state === "missing") {
    // The wizard's Forges step reads the same entry, so the two surfaces
    // cannot name different commands for one machine.
    const install = forgeInstall(status.kind, currentPlatform());
    return (
      <>
        {install.note === undefined ? (
          <>
            Install the {label} CLI, <code>{status.cli}</code>, to see status
            here.
          </>
        ) : (
          codeSpans(install.note)
        )}{" "}
        In a terminal, run{" "}
        {install.steps.map((step, index) => (
          <span key={step}>
            {index > 0 ? ", then " : ""}
            <code>{step}</code>
          </span>
        ))}
        .{install.via === undefined ? "" : ` Uses ${install.via}.`}{" "}
        {/* The guide is the way in for anyone without that package manager —
            on Linux, most people. */}
        <button
          type="button"
          className="settings-inline-button"
          onClick={() =>
            void dispatch("shell:openExternal", { url: install.guideUrl }).catch(
              () => {}
            )
          }
        >
          {install.guideLabel ?? "Install guide"} ↗
        </button>
      </>
    );
  }
  if (state === "off") {
    // Says what is actually true: no host is read and no token is minted. The
    // earlier wording claimed no `${cli}` command runs at all, while the probe
    // spawns `--version` on every pass to learn the CLI is there — which is how
    // this section knows to say "Off" rather than "Not installed".
    return `Turn a host on above to read ${noun} status. PwrGit reads no host and mints no token while every host is off.`;
  }
  return (
    <>
      Run <code>{signInCommandFor(status)}</code> in a terminal, then this
      updates on its own.
    </>
  );
}

/** Core workflows are available even when every optional capability is false. */
function capabilities(status: ForgeStatus): ReactNode {
  const keys = Object.keys(CAPABILITY_LABELS) as (keyof ForgeCapabilities)[];
  const supported = keys.filter((key) => status.capabilities[key]);
  const missing = keys.filter((key) => !status.capabilities[key]);
  // Lowercased like the missing list below it: these are sentence fragments
  // after "Also available:", not headings, and the two lines sit adjacent.
  const supportedText = supported
    .map((key) => CAPABILITY_LABELS[key].toLowerCase())
    .join(" · ");
  const missingText =
    missing.length === 0
      ? ""
      : `Not available through this integration: ${missing
          .map((key) => CAPABILITY_LABELS[key].toLowerCase())
          .join(", ")}.`;
  return (
    <>
      <p>
        {forgeProduct(status.kind).changeRequestLabel} lookup by branch or number
        {" · Repository lookup · Clone · Fork"}
      </p>
      {supportedText !== "" && <p>Also available: {supportedText}.</p>}
      {missingText !== "" && <p>{missingText}</p>}
    </>
  );
}

/**
 * The sign-in command for a signed-out product.
 *
 * The bare command authenticates the forge's SaaS host, so it is only right
 * when that host is one of the ones waiting. Otherwise it names a host
 * explicitly — `glab auth login` would send someone to gitlab.com when the
 * instance they are missing is a self-managed one, or when an env allowlist has
 * switched gitlab.com off entirely. With several waiting, the first is named:
 * any of them moves the state, and the rows above own the full per-host list.
 */
export function signInCommandFor(status: ForgeStatus): string {
  const host = signInHostFor(status);
  return host === forgeProduct(status.kind).saasHost
    ? forgeSignInCommand(status.kind)
    : forgeSignInCommand(status.kind, host);
}

/**
 * The host a signed-out product's one door signs in to — the same host
 * `signInCommandFor` names, so the button and the command beside it can never
 * point at two different instances.
 */
export function signInHostFor(status: ForgeStatus): string {
  const saas = forgeProduct(status.kind).saasHost;
  const waiting = awaitingSignIn(status);
  if (waiting.length === 0 || waiting.includes(saas)) return saas;
  return waiting[0] ?? saas;
}
